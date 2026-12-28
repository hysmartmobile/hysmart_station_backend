-- Enforce one tank and one fuel product per physical pump.
-- Lock pump rows to serialize concurrent nozzle assignments.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.pump_nozzles
    GROUP BY station_id, pump_id
    HAVING COUNT(DISTINCT tank_id) > 1
        OR COUNT(DISTINCT product_id) > 1
  ) THEN
    RAISE EXCEPTION
      'V107_PUMP_NOZZLE_MISMATCH: existing pumps connect to multiple tanks or products; reconcile them before applying this migration';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.validate_nozzle_asset_consistency()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_tank_product uuid;
  v_product_company uuid;
  v_station_company uuid;
  v_pump_station uuid;
  v_excluded_nozzle_id uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    v_excluded_nozzle_id := OLD.id;
  END IF;
  -- Lock old and new pump records in a consistent order.
  IF TG_OP = 'UPDATE' THEN
    PERFORM p.id
    FROM public.station_pumps p
    WHERE p.id IN (OLD.pump_id, NEW.pump_id)
    ORDER BY p.id
    FOR UPDATE;
  ELSE
    PERFORM p.id
    FROM public.station_pumps p
    WHERE p.id = NEW.pump_id
    FOR UPDATE;
  END IF;

  SELECT station_id
  INTO v_pump_station
  FROM public.station_pumps
  WHERE id = NEW.pump_id;

  SELECT product_id
  INTO v_tank_product
  FROM public.station_tanks
  WHERE id = NEW.tank_id
    AND station_id = NEW.station_id;

  SELECT company_id
  INTO v_station_company
  FROM public.stations
  WHERE id = NEW.station_id;

  SELECT company_id
  INTO v_product_company
  FROM public.fuel_products
  WHERE id = NEW.product_id;

  IF v_pump_station IS NULL
     OR v_pump_station <> NEW.station_id
     OR v_tank_product IS NULL
     OR v_tank_product <> NEW.product_id
     OR v_station_company IS NULL
     OR v_product_company IS NULL
     OR v_station_company <> v_product_company THEN
    RAISE EXCEPTION 'NOZZLE_ASSET_MISMATCH';
  END IF;

  -- Every nozzle attached to this pump must use the same tank and product.
  IF EXISTS (
    SELECT 1
    FROM public.pump_nozzles n
    WHERE n.station_id = NEW.station_id
      AND n.pump_id = NEW.pump_id
      AND n.id IS DISTINCT FROM v_excluded_nozzle_id
      AND n.tank_id <> NEW.tank_id
  ) OR EXISTS (
    SELECT 1
    FROM public.pump_nozzles n
    WHERE n.station_id = NEW.station_id
      AND n.pump_id = NEW.pump_id
      AND n.id IS DISTINCT FROM v_excluded_nozzle_id
      AND n.product_id <> NEW.product_id
  ) THEN
    RAISE EXCEPTION 'PUMP_NOZZLE_TANK_PRODUCT_MISMATCH';
  END IF;

  IF TG_OP = 'UPDATE'
     AND (
       NEW.station_id IS DISTINCT FROM OLD.station_id
       OR NEW.pump_id IS DISTINCT FROM OLD.pump_id
       OR NEW.tank_id IS DISTINCT FROM OLD.tank_id
       OR NEW.product_id IS DISTINCT FROM OLD.product_id
     )
     AND (
       EXISTS (
         SELECT 1
         FROM public.nozzle_meter_readings r
         WHERE r.nozzle_id = OLD.id
       )
       OR EXISTS (
         SELECT 1
         FROM public.kg_nozzle_meter_readings r
         WHERE r.nozzle_id = OLD.id
       )
     ) THEN
    RAISE EXCEPTION 'NOZZLE_ASSET_HAS_HISTORY';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS nozzle_asset_consistency_guard
ON public.pump_nozzles;

CREATE TRIGGER nozzle_asset_consistency_guard
BEFORE INSERT OR UPDATE OF station_id, pump_id, tank_id, product_id
ON public.pump_nozzles
FOR EACH ROW
EXECUTE FUNCTION public.validate_nozzle_asset_consistency();
