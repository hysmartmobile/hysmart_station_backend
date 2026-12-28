import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const sql = readFileSync(
  new URL('supabase/migrations/0053_atg_telemetry_retention.sql', root),
  'utf8'
);

test('ATG foreign keys prevent deletion from cascading through telemetry history', () => {
  assert.match(sql, /atg_devices_station_id_fkey[\s\S]*?references public\.stations\(id\)\s+on delete restrict/i);
  assert.match(sql, /atg_devices_station_id_tank_id_fkey[\s\S]*?references public\.station_tanks\(station_id,\s*id\)\s+on delete restrict/i);
  assert.match(sql, /atg_readings_device_id_fkey[\s\S]*?references public\.atg_devices\(id\)\s+on delete restrict/i);
  assert.match(sql, /atg_readings_station_id_fkey[\s\S]*?references public\.stations\(id\)\s+on delete restrict/i);
  assert.match(sql, /atg_readings_station_id_tank_id_fkey[\s\S]*?references public\.station_tanks\(station_id,\s*id\)\s+on delete restrict/i);
});

test('ATG readings are protected against updates and deletions', () => {
  assert.match(sql, /create trigger atg_readings_no_update\s+before update on public\.atg_readings/i);
  assert.match(sql, /create trigger atg_readings_no_delete\s+before delete on public\.atg_readings/i);
  assert.match(sql, /ATG_RECORD_PROTECTED/i);
});

test('ATG device records cannot be physically deleted', () => {
  assert.match(sql, /create trigger atg_devices_no_delete\s+before delete on public\.atg_devices/i);
  assert.match(sql, /retire devices by setting status to disabled/i);
});

test('ATG tables are accessible to the service role but not direct client roles', () => {
  assert.match(sql, /revoke all on table public\.atg_devices from public,\s*anon,\s*authenticated/i);
  assert.match(sql, /revoke all on table public\.atg_readings from public,\s*anon,\s*authenticated/i);
  assert.match(sql, /grant all on table public\.atg_devices to service_role/i);
  assert.match(sql, /grant all on table public\.atg_readings to service_role/i);
});
