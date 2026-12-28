import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const read = path => readFile(new URL(path, root), 'utf8');

test('v2.47 migration binds nozzle sessions to attendance and gates checkout', async () => {
  const sql = await read('supabase/migrations/0110_attendance_sales_submission_and_cash_handover.sql');
  assert.match(sql, /attendance_record_id uuid references public\.attendance_records/);
  assert.match(sql, /ATTENDANCE_CHECK_IN_REQUIRED/);
  assert.match(sql, /ATTENDANCE_CHECKOUT_REQUIRED/);
  assert.match(sql, /clock_out_at is null/);
  assert.match(sql, /v_attendance\.clock_out_at is null/);
});

test('v2.47 sales submissions snapshot approved meter-derived sales and payment channels', async () => {
  const sql = await read('supabase/migrations/0110_attendance_sales_submission_and_cash_handover.sql');
  for (const field of ['cash_amount','pos_amount','bank_transfer_amount','expected_quantity','expected_sales','sales_variance']) {
    assert.match(sql, new RegExp(`\\b${field}\\b`));
  }
  assert.match(sql, /status text not null default 'pending'/);
  assert.match(sql, /review_attendant_sales_submission/);
  assert.match(sql, /record_shift_sales_collection/);
  assert.match(sql, /record_kg_sales_collection/);
  assert.match(sql, /VARIANCE_REVIEW_NOTE_REQUIRED/);
});

test('v2.47 physical cash requires an authorized recipient and separate acknowledgement', async () => {
  const sql = await read('supabase/migrations/0110_attendance_sales_submission_and_cash_handover.sql');
  assert.match(sql, /CASH_RECIPIENT_NOT_AUTHORIZED/);
  assert.match(sql, /branch_accountability_transactions/);
  assert.match(sql, /cash_handover_id/);
  assert.match(sql, /CASH_HANDOVER_UNRESOLVED/);
  assert.match(sql, /ATTENDANT_SALES_SUBMISSION_REQUIRED/);
  assert.match(sql, /sub\.status='approved'/);
  assert.doesNotMatch(sql, /v_cash\+v_pos\+v_bank\+v_other<=0/);
});

test('attendant direct meter and collection routes cannot bypass the new workflow', async () => {
  const routes = await read('src/routes/operations.js');
  assert.match(routes, /ATTENDANT_NOZZLE_SESSION_REQUIRED/);
  assert.match(routes, /ATTENDANT_SALES_SUBMISSION_REQUIRED/);
  assert.match(routes, /attendant-sales-submissions\/\:id\/review/);
  assert.doesNotMatch(routes, /EMPTY_COLLECTION/);
});

test('cashier shift closure refuses unresolved attendant submissions and handovers', async () => {
  const controls = await read('src/routes/controls.js');
  assert.match(controls, /attendant_sales_submissions/);
  assert.match(controls, /\['pending','rejected'\]/);
  assert.match(controls, /CASH_HANDOVER_UNRESOLVED/);
});


test('attendants can only see active branch managers as cash handover recipients', async () => {
  const team = await read('src/routes/team.js');
  assert.match(team, /isAttendant=sm\?\.role==='ATTENDANT'/);
  assert.match(team, /if\(isAttendant&&!isLeader&&!isManager\)query=query\.eq\('role','STATION_MANAGER'\)\.eq\('status','active'\)/);
  assert.match(team, /full_name:names\.get\(row\.user_id\)/);
});
