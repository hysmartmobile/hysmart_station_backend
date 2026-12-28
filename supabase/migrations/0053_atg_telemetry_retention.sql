-- HySmart Station: protect ATG telemetry and device history.
-- This migration is intentionally separate from hosted database deployment.

-- Retain ATG device, station, tank and reading relationships.
-- Physical deletion must not cascade through telemetry history.
ALTER TABLE public.atg_devices
  DROP CONSTRAINT IF EXISTS atg_devices_station_id_fkey,
  DROP CONSTRAINT IF EXISTS atg_devices_station_id_tank_id_fkey;

ALTER TABLE public.atg_devices
  ADD CONSTRAINT atg_devices_station_id_fkey
    FOREIGN KEY (station_id)
    REFERENCES public.stations(id)
    ON DELETE RESTRICT,
  ADD CONSTRAINT atg_devices_station_id_tank_id_fkey
    FOREIGN KEY (station_id, tank_id)
    REFERENCES public.station_tanks(station_id, id)
    ON DELETE RESTRICT;

ALTER TABLE public.atg_readings
  DROP CONSTRAINT IF EXISTS atg_readings_device_id_fkey,
  DROP CONSTRAINT IF EXISTS atg_readings_station_id_fkey,
  DROP CONSTRAINT IF EXISTS atg_readings_station_id_tank_id_fkey;

ALTER TABLE public.atg_readings
  ADD CONSTRAINT atg_readings_device_id_fkey
    FOREIGN KEY (device_id)
    REFERENCES public.atg_devices(id)
    ON DELETE RESTRICT,
  ADD CONSTRAINT atg_readings_station_id_fkey
    FOREIGN KEY (station_id)
    REFERENCES public.stations(id)
    ON DELETE RESTRICT,
  ADD CONSTRAINT atg_readings_station_id_tank_id_fkey
    FOREIGN KEY (station_id, tank_id)
    REFERENCES public.station_tanks(station_id, id)
    ON DELETE RESTRICT;

-- ATG readings are historical telemetry and must never be rewritten or deleted.
CREATE OR REPLACE FUNCTION public.prevent_atg_history_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'ATG_RECORD_PROTECTED: historical readings are immutable and device records cannot be deleted';
END;
$$;

DROP TRIGGER IF EXISTS atg_readings_no_update ON public.atg_readings;
DROP TRIGGER IF EXISTS atg_readings_no_delete ON public.atg_readings;

CREATE TRIGGER atg_readings_no_update
  BEFORE UPDATE ON public.atg_readings
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_atg_history_mutation();

CREATE TRIGGER atg_readings_no_delete
  BEFORE DELETE ON public.atg_readings
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_atg_history_mutation();

-- Keep device records for traceability; retire devices by disabling them.
DROP TRIGGER IF EXISTS atg_devices_no_delete ON public.atg_devices;

CREATE TRIGGER atg_devices_no_delete
  BEFORE DELETE ON public.atg_devices
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_atg_history_mutation();

REVOKE ALL ON FUNCTION public.prevent_atg_history_mutation() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.prevent_atg_history_mutation() FROM anon, authenticated;

-- All ATG table access is mediated by the authenticated server API.
REVOKE ALL ON TABLE public.atg_devices FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.atg_readings FROM PUBLIC, anon, authenticated;

GRANT ALL ON TABLE public.atg_devices TO service_role;
GRANT ALL ON TABLE public.atg_readings TO service_role;

COMMENT ON TABLE public.atg_devices IS
  'ATG device registry. Retire devices by setting status to disabled; physical deletion is blocked.';

COMMENT ON TABLE public.atg_readings IS
  'Append-only ATG telemetry history. Updates, deletes and cascading history removal are blocked.';
