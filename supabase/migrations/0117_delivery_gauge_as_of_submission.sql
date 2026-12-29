-- HySmart Station v2.47.13: calculate a post-delivery gauge against the current
-- approved ledger at submission time, rather than a timeless/current aggregate
-- that can accidentally include future-dated deliveries or ignore sales since
-- the delivery timestamp.

CREATE OR REPLACE FUNCTION public.calculate_station_tank_book_stock_units_as_of(
  p_tank_id uuid,
  p_as_of timestamptz
)
RETURNS numeric(16,2)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_tank public.station_tanks%rowtype;
  v_delivered numeric(16,2) := 0;
  v_sold numeric(16,2) := 0;
  v_adjustments numeric(16,2) := 0;
BEGIN
  IF p_as_of IS NULL THEN
    RAISE EXCEPTION 'STOCK_AS_OF_TIME_REQUIRED';
  END IF;

  SELECT * INTO v_tank
  FROM public.station_tanks
  WHERE id = p_tank_id AND status = 'active';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ACTIVE_TANK_NOT_FOUND';
  END IF;

  SELECT COALESCE(SUM(
    CASE
      WHEN rc.status IN ('matched', 'short', 'over') THEN rc.actual_quantity
      ELSE d.quantity_units
    END
  ), 0)
  INTO v_delivered
  FROM public.tank_deliveries d
  LEFT JOIN public.tank_delivery_gauge_reviews g ON g.delivery_id = d.id
  LEFT JOIN public.delivery_receipt_checks rc ON rc.delivery_id = d.id
  WHERE d.tank_id = p_tank_id
    AND d.station_id = v_tank.station_id
    AND d.delivered_at <= p_as_of
    AND (g.id IS NULL OR g.status = 'approved');

  IF v_tank.unit_of_measure = 'kg' THEN
    SELECT COALESCE(SUM(r.kg_sold), 0)
    INTO v_sold
    FROM public.kg_nozzle_meter_readings r
    JOIN public.pump_nozzles n ON n.id = r.nozzle_id AND n.station_id = r.station_id
    WHERE n.tank_id = p_tank_id
      AND r.station_id = v_tank.station_id
      AND r.status = 'approved'
      AND r.recorded_at <= p_as_of;

    SELECT COALESCE(SUM(
      CASE WHEN movement_type = 'adjustment_in' THEN quantity_kg ELSE -quantity_kg END
    ), 0)
    INTO v_adjustments
    FROM public.kg_tank_stock_movements
    WHERE tank_id = p_tank_id
      AND station_id = v_tank.station_id
      AND created_at <= p_as_of;
  ELSE
    SELECT COALESCE(SUM(r.litres_sold), 0)
    INTO v_sold
    FROM public.nozzle_meter_readings r
    JOIN public.pump_nozzles n ON n.id = r.nozzle_id AND n.station_id = r.station_id
    WHERE n.tank_id = p_tank_id
      AND r.station_id = v_tank.station_id
      AND r.status = 'approved'
      AND r.recorded_at <= p_as_of;

    SELECT COALESCE(SUM(
      CASE WHEN movement_type = 'adjustment_in' THEN quantity_litres ELSE -quantity_litres END
    ), 0)
    INTO v_adjustments
    FROM public.tank_stock_movements
    WHERE tank_id = p_tank_id
      AND station_id = v_tank.station_id
      AND created_at <= p_as_of;
  END IF;

  RETURN ROUND(
    COALESCE(v_tank.opening_stock_units, 0)
    + v_delivered
    - v_sold
    + v_adjustments,
    2
  );
END;
$$;

REVOKE ALL ON FUNCTION public.calculate_station_tank_book_stock_units_as_of(uuid, timestamptz)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.calculate_station_tank_book_stock_units_as_of(uuid, timestamptz)
TO service_role;

CREATE OR REPLACE FUNCTION public.record_delivery_with_gauge(
  p_station_id uuid,
  p_tank_id uuid,
  p_supplier_name text,
  p_delivery_reference text,
  p_quantity_units numeric,
  p_unit_cost_per_unit numeric,
  p_delivered_at timestamptz,
  p_notes text,
  p_submitted_by uuid,
  p_measured_stock_units numeric,
  p_measurement_method text,
  p_gauge_notes text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_tank public.station_tanks%rowtype;
  v_company uuid;
  v_before numeric(16,3);
  v_expected numeric(16,3);
  v_delivery_at timestamptz := COALESCE(p_delivered_at, now());
  v_delivery public.tank_deliveries%rowtype;
  v_review public.tank_delivery_gauge_reviews%rowtype;
BEGIN
  IF p_quantity_units IS NULL OR p_quantity_units <= 0
     OR p_unit_cost_per_unit IS NULL OR p_unit_cost_per_unit < 0
     OR p_measured_stock_units IS NULL OR p_measured_stock_units < 0 THEN
    RAISE EXCEPTION 'INVALID_DELIVERY_OR_GAUGE_VALUE';
  END IF;
  IF length(trim(COALESCE(p_supplier_name, ''))) NOT BETWEEN 2 AND 160
     OR length(trim(COALESCE(p_delivery_reference, ''))) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'INVALID_DELIVERY_REFERENCE';
  END IF;
  IF p_measurement_method NOT IN ('dip_stick', 'manual_estimate', 'electronic_gauge', 'weigh_scale') THEN
    RAISE EXCEPTION 'INVALID_MEASUREMENT_METHOD';
  END IF;
  IF v_delivery_at > now() + interval '5 minutes' THEN
    RAISE EXCEPTION 'FUTURE_DELIVERY_TIME_NOT_ALLOWED';
  END IF;

  SELECT t, s.company_id
  INTO v_tank, v_company
  FROM public.station_tanks t
  JOIN public.stations s ON s.id = t.station_id
  WHERE t.id = p_tank_id
    AND t.station_id = p_station_id
    AND t.status = 'active'
  FOR UPDATE OF t;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ACTIVE_TANK_NOT_FOUND';
  END IF;
  IF p_measured_stock_units > v_tank.capacity_units THEN
    RAISE EXCEPTION 'MEASURED_STOCK_EXCEEDS_CAPACITY';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM public.tank_delivery_gauge_reviews g
    WHERE g.tank_id = p_tank_id
      AND g.station_id = p_station_id
      AND g.status IN ('pending', 'rejected')
  ) THEN
    RAISE EXCEPTION 'TANK_HAS_UNRESOLVED_DELIVERY_GAUGE_REVIEW';
  END IF;

  -- Snapshot the approved ledger as of the physical measurement submission.
  -- This includes approved sales and adjustments recorded since the supplier
  -- delivery time, while excluding future-dated deliveries and pending receipts.
  v_before := public.calculate_station_tank_book_stock_units_as_of(p_tank_id, now());
  IF v_before < 0 THEN
    RAISE EXCEPTION 'NEGATIVE_BOOK_STOCK_REQUIRES_RECONCILIATION';
  END IF;

  v_expected := ROUND(v_before + p_quantity_units, 3);
  IF v_expected > v_tank.capacity_units THEN
    RAISE EXCEPTION 'TANK_CAPACITY_EXCEEDED';
  END IF;

  INSERT INTO public.tank_deliveries(
    station_id, tank_id, supplier_name, delivery_reference,
    quantity_litres, unit_cost_per_litre, unit_of_measure,
    quantity_units, unit_cost_per_unit, delivered_at, entered_by, notes
  ) VALUES (
    p_station_id, p_tank_id, trim(p_supplier_name), trim(p_delivery_reference),
    CASE WHEN v_tank.unit_of_measure = 'litre' THEN p_quantity_units ELSE NULL END,
    CASE WHEN v_tank.unit_of_measure = 'litre' THEN p_unit_cost_per_unit ELSE NULL END,
    v_tank.unit_of_measure, p_quantity_units, p_unit_cost_per_unit,
    v_delivery_at, p_submitted_by, NULLIF(trim(p_notes), '')
  ) RETURNING * INTO v_delivery;

  INSERT INTO public.tank_delivery_gauge_reviews(
    company_id, station_id, tank_id, delivery_id, unit_of_measure,
    expected_stock_units, measured_stock_units, measurement_method,
    submitted_by, submission_notes
  ) VALUES (
    v_company, p_station_id, p_tank_id, v_delivery.id, v_tank.unit_of_measure,
    v_expected, p_measured_stock_units, p_measurement_method,
    p_submitted_by, NULLIF(trim(p_gauge_notes), '')
  ) RETURNING * INTO v_review;

  RETURN jsonb_build_object(
    'delivery', to_jsonb(v_delivery),
    'gaugeReview', to_jsonb(v_review),
    'previousBookStock', v_before,
    'expectedStock', v_expected,
    'variance', ROUND(p_measured_stock_units - v_expected, 3),
    'stockAsOf', now()
  );
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'DUPLICATE_DELIVERY_REFERENCE';
END;
$$;

REVOKE ALL ON FUNCTION public.record_delivery_with_gauge(
  uuid, uuid, text, text, numeric, numeric, timestamptz, text, uuid, numeric, text, text
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_delivery_with_gauge(
  uuid, uuid, text, text, numeric, numeric, timestamptz, text, uuid, numeric, text, text
) TO service_role;

-- Keep discrepancy triage neutral: the sign and amount describe direction;
-- neither a shortage nor an overage is treated as a finding of misconduct.
CREATE OR REPLACE FUNCTION public.alert_tank_delivery_gauge_variance()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_delivery public.tank_deliveries%rowtype;
  v_station_name text;
  v_fingerprint text;
BEGIN
  SELECT * INTO v_delivery FROM public.tank_deliveries WHERE id = new.delivery_id;
  SELECT name INTO v_station_name FROM public.stations WHERE id = new.station_id;

  IF ABS(new.variance_units) <= 0.001 THEN
    UPDATE public.operational_anomaly_cases
    SET status = 'acknowledged',
        description = 'The corrected physical tank gauge matches the expected balance. The delivery still requires owner/director approval before entering official stock.',
        next_escalation_at = NULL,
        updated_at = now()
    WHERE station_id = new.station_id
      AND fingerprint = 'tank_delivery_gauge_variance:' || new.delivery_id::text
      AND status = 'open';

    INSERT INTO public.notification_inbox(
      user_id, company_id, station_id, fingerprint, title, message,
      severity, notification_type, action_path
    )
    SELECT cm.user_id, new.company_id, new.station_id,
      'delivery-gauge-review:' || new.id::text || ':' || cm.user_id::text,
      'Delivery gauge approval required',
      COALESCE(v_station_name, 'Branch') || ' submitted delivery ' || COALESCE(v_delivery.delivery_reference, 'unknown') ||
      '. Expected and measured tank balances match (' || new.expected_stock_units || ' ' || new.unit_of_measure ||
      '). Review and approve the delivery before it enters official stock.',
      'info', 'delivery_gauge_approval', '/inventory'
    FROM public.company_members cm
    WHERE cm.company_id = new.company_id
      AND cm.status = 'active'
      AND cm.role IN ('COMPANY_OWNER', 'COMPANY_ADMIN', 'COMPANY_DIRECTOR')
    ON CONFLICT (user_id, fingerprint)
    DO UPDATE SET message = excluded.message, read_at = NULL, created_at = now();
    RETURN new;
  END IF;

  v_fingerprint := 'tank_delivery_gauge_variance:' || new.delivery_id::text;
  INSERT INTO public.operational_anomaly_cases(
    company_id, station_id, fingerprint, anomaly_type, severity, title,
    description, source_table, source_id, status, next_escalation_at, updated_at
  ) VALUES (
    new.company_id, new.station_id, v_fingerprint,
    'tank_delivery_gauge_variance', 'warning',
    'Post-delivery tank-gauge variance',
    COALESCE(v_station_name, 'Branch') || ' · delivery ' || COALESCE(v_delivery.delivery_reference, 'unknown') ||
    ': expected tank balance ' || new.expected_stock_units || ' ' || new.unit_of_measure ||
    ', physical gauge ' || new.measured_stock_units || ' ' || new.unit_of_measure ||
    ', signed variance ' || new.variance_units || ' ' || new.unit_of_measure ||
    '. This is an evidence flag requiring owner/director review, not a conclusion about misconduct.',
    'tank_delivery_gauge_reviews', new.id, 'open', now() + interval '1 hour', now()
  )
  ON CONFLICT (station_id, fingerprint)
  DO UPDATE SET severity = 'warning', title = excluded.title,
    description = excluded.description, source_id = excluded.source_id,
    status = 'open', occurrence_count = operational_anomaly_cases.occurrence_count + 1,
    last_seen_at = now(), next_escalation_at = now() + interval '1 hour', updated_at = now();

  INSERT INTO public.notification_inbox(
    user_id, company_id, station_id, fingerprint, title, message,
    severity, notification_type, action_path
  )
  SELECT recipients.user_id, new.company_id, new.station_id,
    'tank-gauge-variance:' || new.delivery_id::text || ':' || recipients.user_id::text,
    'Post-delivery tank-gauge variance',
    COALESCE(v_station_name, 'Branch') || ' has a signed delivery gauge variance of ' ||
    new.variance_units || ' ' || new.unit_of_measure || '. Expected ' || new.expected_stock_units ||
    '; measured ' || new.measured_stock_units ||
    '. Review the measurement and evidence before deciding. The sign indicates direction, not fault.',
    'warning', 'operational_anomaly', '/inventory'
  FROM (
    SELECT user_id FROM public.company_members
    WHERE company_id = new.company_id AND status = 'active'
      AND role IN ('COMPANY_OWNER', 'COMPANY_ADMIN', 'COMPANY_DIRECTOR')
    UNION
    SELECT user_id FROM public.station_members
    WHERE station_id = new.station_id AND status = 'active' AND role = 'STATION_MANAGER'
  ) recipients
  ON CONFLICT (user_id, fingerprint)
  DO UPDATE SET title = excluded.title, message = excluded.message,
    severity = 'warning', read_at = NULL, created_at = now();

  RETURN new;
END;
$$;
