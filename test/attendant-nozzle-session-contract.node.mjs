import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migration = fs.readFileSync(path.join(root, 'supabase/migrations/0109_attendant_nozzle_sessions.sql'), 'utf8');
const routes = fs.readFileSync(path.join(root, 'src/routes/operations.js'), 'utf8');

test('attendant nozzle claim is database-exclusive and one live session per attendant', () => {
  assert.match(migration, /nozzle_sessions_one_live_owner_per_nozzle/);
  assert.match(migration, /nozzle_sessions_one_live_session_per_attendant/);
  assert.match(migration, /for update of n/);
  assert.match(migration, /ATTENDANT_SESSION_ALREADY_ACTIVE/);
});

test('opening approval activates the session and rejection releases its nozzle', () => {
  assert.match(migration, /sync_nozzle_session_opening_review/);
  assert.match(migration, /new\.status='approved' then 'active' else 'opening_rejected'/);
});

test('closing uses the existing litre and kg meter ledgers and only approved checkout completes', () => {
  assert.match(migration, /record_shift_meter_reading/);
  assert.match(migration, /record_shift_kg_meter_reading/);
  assert.match(migration, /sync_nozzle_session_checkout_review/);
  assert.match(migration, /new\.status='approved' then 'completed' else 'closing_pending'/);
  assert.match(migration, /submit_nozzle_session_checkout/);
  assert.match(migration, /get_attendant_nozzle_sales_summary/);
  assert.match(migration, /NOZZLE_SESSIONS_MUST_BE_COMPLETED/);
  assert.match(migration, /create or replace function public\.reconcile_station_cash_shift/);
  assert.match(migration, /not exists\(select 1 from public\.nozzle_sessions s where s\.cash_shift_id=p_shift_id\)/);
});

test('API exposes session claim, checkout and live nozzle availability', () => {
  assert.ok(routes.includes("r.get('/nozzle-sessions'"));
  assert.ok(routes.includes("r.post('/nozzle-sessions/claim'"));
  assert.ok(routes.includes("r.post('/nozzle-sessions/:id/checkout'"));
  assert.match(routes, /pump_nozzles[\s\S]*?\.eq\('status','active'\)/);
  assert.match(routes, /data\.assignedNozzleIds=assignedNozzles\.map\(row=>row\.id\)/);
  assert.match(routes, /get_attendant_nozzle_sales_summary/);
});
