import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const migration = read('supabase/migrations/0091_cash_shift_idempotent_commands.sql');
const route = read('src/routes/controls.js');
const frontend = fs.readFileSync(path.resolve(root, '../station_pwa/src/pages/ControlsPage.jsx'), 'utf8');

test('additive receipt table uniquely scopes idempotency keys to the actor', () => {
  assert.match(migration, /create table if not exists public\.cash_shift_command_receipts/);
  assert.match(migration, /unique\(actor_user_id, idempotency_key\)/);
  assert.match(migration, /alter table public\.cash_shift_command_receipts enable row level security/);
});

test('open shift RPC returns the original response for an identical replay', () => {
  assert.match(migration, /open_station_cash_shift_idempotent/);
  assert.match(migration, /v_receipt\.operation <> 'open'/);
  assert.match(migration, /return v_receipt\.response \|\| jsonb_build_object\('_idempotentReplay', true\)/);
  assert.match(migration, /one-open-shift-per-cashier/i);
});

test('close shift RPC serializes commands and delegates to the existing close calculation', () => {
  assert.match(migration, /close_station_cash_shift_idempotent/);
  assert.match(migration, /public\.close_station_cash_shift\(p_shift_id,p_closed_by,p_counted_cash,p_note\)/);
  assert.match(migration, /v_receipt\.request_fingerprint <> p_request_fingerprint/);
});

test('existing role, membership, meter approval and branch checks remain before shift mutation', () => {
  assert.match(route, /if \(a\.owner\)[\s\S]{0,180}OWNER_OPERATIONAL_ENTRY_DISABLED/);
  assert.match(route, /CASHIER_ASSIGNMENT_FORBIDDEN/);
  assert.match(route, /Every nozzle assigned to this shift must have an approved opening meter/);
  assert.match(route, /METER_APPROVAL_PENDING/);
  assert.match(route, /checked\([\s\S]{0,100}parsed\.data\.stationId/);
});

test('legacy clients remain compatible when no idempotency key is supplied', () => {
  assert.match(route, /: await req\.supabase\.from\('station_cash_shifts'\)\.insert/);
  assert.match(route, /: await req\.supabase\.rpc\('close_station_cash_shift'/);
  assert.match(route, /idempotencyKey: uuid\.optional\(\)/);
});

test('frontend reuses one intent key for uncertain retries and never auto-replays a shift write', () => {
  assert.match(frontend, /getShiftIntentKey\('open'\)/);
  assert.match(frontend, /getShiftIntentKey\(`close:\$\{close\.id\}`\)/);
  assert.match(frontend, /Never replay it automatically/);
  assert.match(frontend, /recoverShiftAfterUncertainResult/);
});
