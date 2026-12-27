-- HySmart Station: correct official tank book-stock calculations.
-- Preserve legacy deliveries without gauge-review rows.
-- For reviewed deliveries, only approved gauge reviews enter official stock.
-- Disputed/rejected receipt checks must not replace the recorded delivery quantity.

CREATE OR REPLACE FUNCTION public.calculate_tank_book_stock(p_tank_id uuid)
RETURNS numeric(16,2)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_tank public.station_tanks%rowtype;
  v_delivered numeric(16,2);
  v_sold numeric(16,2);
  v_adjustments numeric(16,2);
BEGIN
  SELECT *
  INTO v_tank
  FROM public.station_tanks
  WHERE id = p_tank_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'TANK_NOT_FOUND';
  END IF;

  IF v_tank.unit_of_measure IS DISTINCT FROM 'litre' THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(
    SUM(
      CASE
        WHEN rc.status IN ('matched', 'short', 'over')
          THEN rc.actual_quantity
        ELSE d.quantity_litres
      END
    ),
    0
  )
  INTO v_delivered
  FROM public.tank_deliveries d
  LEFT JOIN public.tank_delivery_gauge_reviews g
    ON g.delivery_id = d.id
  LEFT JOIN public.delivery_receipt_checks rc
    ON rc.delivery_id = d.id
  WHERE d.tank_id = p_tank_id
    AND d.station_id = v_tank.station_id
    AND (g.id IS NULL OR g.status = 'approved');

  SELECT COALESCE(SUM(r.litres_sold), 0)
  INTO v_sold
  FROM public.nozzle_meter_readings r
  JOIN public.pump_nozzles n
    ON n.id = r.nozzle_id
   AND n.station_id = r.station_id
  WHERE n.tank_id = p_tank_id
    AND r.station_id = v_tank.station_id
    AND r.status = 'approved';

  SELECT COALESCE(
    SUM(
      CASE
        WHEN movement_type = 'adjustment_in'
          THEN quantity_litres
        ELSE -quantity_litres
      END
    ),
    0
  )
  INTO v_adjustments
  FROM public.tank_stock_movements
  WHERE tank_id = p_tank_id
    AND station_id = v_tank.station_id;

  RETURN ROUND(
    COALESCE(v_tank.opening_stock_litres, 0)
    + v_delivered
    - v_sold
    + v_adjustments,
    2
  );
END;
$$;

REVOKE ALL ON FUNCTION public.calculate_tank_book_stock(uuid)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.calculate_tank_book_stock(uuid)
TO service_role;


CREATE OR REPLACE FUNCTION public.calculate_station_tank_book_stock_units(
  p_tank_id uuid
)
RETURNS numeric(16,2)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_tank public.station_tanks%rowtype;
  v_delivered numeric(16,2);
  v_sold numeric(16,2);
  v_adjustments numeric(16,2);
BEGIN
  SELECT *
  INTO v_tank
  FROM public.station_tanks
  WHERE id = p_tank_id
    AND status = 'active';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ACTIVE_TANK_NOT_FOUND';
  END IF;

  SELECT COALESCE(
    SUM(
      CASE
        WHEN rc.status IN ('matched', 'short', 'over')
          THEN rc.actual_quantity
        ELSE d.quantity_units
      END
    ),
    0
  )
  INTO v_delivered
  FROM public.tank_deliveries d
  LEFT JOIN public.tank_delivery_gauge_reviews g
    ON g.delivery_id = d.id
  LEFT JOIN public.delivery_receipt_checks rc
    ON rc.delivery_id = d.id
  WHERE d.tank_id = p_tank_id
    AND d.station_id = v_tank.station_id
    AND (g.id IS NULL OR g.status = 'approved');

  IF v_tank.unit_of_measure = 'kg' THEN
    SELECT COALESCE(SUM(r.kg_sold), 0)
    INTO v_sold
    FROM public.kg_nozzle_meter_readings r
    JOIN public.pump_nozzles n
      ON n.id = r.nozzle_id
     AND n.station_id = r.station_id
    WHERE n.tank_id = p_tank_id
      AND r.station_id = v_tank.station_id
      AND r.status = 'approved';

    SELECT COALESCE(
      SUM(
        CASE
          WHEN movement_type = 'adjustment_in'
            THEN quantity_kg
          ELSE -quantity_kg
        END
      ),
      0
    )
    INTO v_adjustments
    FROM public.kg_tank_stock_movements
    WHERE tank_id = p_tank_id
      AND station_id = v_tank.station_id;
  ELSE
    SELECT COALESCE(SUM(r.litres_sold), 0)
    INTO v_sold
    FROM public.nozzle_meter_readings r
    JOIN public.pump_nozzles n
      ON n.id = r.nozzle_id
     AND n.station_id = r.station_id
    WHERE n.tank_id = p_tank_id
      AND r.station_id = v_tank.station_id
      AND r.status = 'approved';

    SELECT COALESCE(
      SUM(
        CASE
          WHEN movement_type = 'adjustment_in'
            THEN quantity_litres
          ELSE -quantity_litres
        END
      ),
      0
    )
    INTO v_adjustments
    FROM public.tank_stock_movements
    WHERE tank_id = p_tank_id
      AND station_id = v_tank.station_id;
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

REVOKE ALL ON FUNCTION public.calculate_station_tank_book_stock_units(uuid)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.calculate_station_tank_book_stock_units(uuid)
TO service_role;

-- Keep KG delivery capacity validation consistent with approved book stock.
CREATE OR REPLACE FUNCTION public.guard_unit_aware_tank_delivery_capacity()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_capacity numeric;
  v_opening numeric;
  v_unit text;
  v_prior_deliveries numeric;
  v_kg_sold numeric;
  v_adjustments numeric;
  v_book numeric;
BEGIN
  SELECT capacity_units, opening_stock_units, unit_of_measure
  INTO v_capacity, v_opening, v_unit
  FROM public.station_tanks
  WHERE id = NEW.tank_id
    AND station_id = NEW.station_id
  FOR UPDATE;

  IF v_unit = 'kg' THEN
    SELECT COALESCE(
      SUM(
        CASE
          WHEN rc.status IN ('matched', 'short', 'over')
            THEN rc.actual_quantity
          ELSE d.quantity_units
        END
      ),
      0
    )
    INTO v_prior_deliveries
    FROM public.tank_deliveries d
    LEFT JOIN public.tank_delivery_gauge_reviews g
      ON g.delivery_id = d.id
    LEFT JOIN public.delivery_receipt_checks rc
      ON rc.delivery_id = d.id
    WHERE d.tank_id = NEW.tank_id
      AND d.station_id = NEW.station_id
      AND d.id IS DISTINCT FROM NEW.id
      AND (g.id IS NULL OR g.status = 'approved');

    SELECT COALESCE(SUM(r.kg_sold), 0)
    INTO v_kg_sold
    FROM public.kg_nozzle_meter_readings r
    JOIN public.pump_nozzles n
      ON n.id = r.nozzle_id
     AND n.station_id = r.station_id
    WHERE n.tank_id = NEW.tank_id
      AND r.station_id = NEW.station_id
      AND r.status = 'approved';

    SELECT COALESCE(
      SUM(
        CASE
          WHEN movement_type = 'adjustment_in'
            THEN quantity_kg
          ELSE -quantity_kg
        END
      ),
      0
    )
    INTO v_adjustments
    FROM public.kg_tank_stock_movements
    WHERE tank_id = NEW.tank_id
      AND station_id = NEW.station_id;

    v_book := COALESCE(v_opening, 0)
      + v_prior_deliveries
      - v_kg_sold
      + v_adjustments;

    IF v_book + NEW.quantity_units > v_capacity THEN
      RAISE EXCEPTION 'TANK_CAPACITY_EXCEEDED';
    END IF;

    IF v_book < 0 THEN
      RAISE EXCEPTION 'NEGATIVE_BOOK_STOCK_REQUIRES_RECONCILIATION';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
