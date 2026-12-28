import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const migration = readFileSync(new URL('../supabase/migrations/0111_attendant_outstanding_shift_protection.sql', import.meta.url), 'utf8');
const attendance = readFileSync(new URL('../src/routes/attendance.js', import.meta.url), 'utf8');

test('outstanding shift migration protects live nozzle and financial obligations', () => {
  for (const marker of [
    'LIVE_NOZZLE_SESSION_BLOCKS_NEW_SHIFT',
    'SALES_SUBMISSION_UNRESOLVED',
    'CASH_HANDOVER_UNRESOLVED',
    'ATTENDANCE_REVIEW_UNRESOLVED',
    "status in ('opening_pending','active','closing_pending')",
    "status in ('pending','rejected')",
    "status in ('pending_acknowledgement','disputed')"
  ]) assert.ok(migration.includes(marker), `missing SQL protection: ${marker}`);
});

test('manager exception is branch-scoped, reasoned, one-time and attendance-only', () => {
  assert.match(migration, /role='STATION_MANAGER'.*status='active'/s);
  assert.match(migration, /length\(trim\(coalesce\(p_reason,''\)\)\)<10/);
  assert.match(migration, /status='consumed',consumed_at=now\(\),consumed_by_attendance_id=new.id/);
  assert.match(migration, /scope','pending_attendance_review_only'/);
  assert.match(migration, /LIVE_NOZZLE_SESSION_BLOCKS_EXCEPTION/);
  assert.match(migration, /SALES_SUBMISSION_UNRESOLVED/);
  assert.match(migration, /CASH_HANDOVER_UNRESOLVED/);
});

test('attendance API exposes actionable outstanding records and manager authorization', () => {
  assert.match(attendance, /r\.get\('\/outstanding'/);
  assert.match(attendance, /r\.post\('\/exceptions'/);
  assert.match(attendance, /ATTENDANCE_REVIEW_OUTSTANDING/);
  assert.match(attendance, /CASH_HANDOVER_OUTSTANDING/);
  assert.match(attendance, /LIVE_NOZZLE_SESSION_OUTSTANDING/);
});
