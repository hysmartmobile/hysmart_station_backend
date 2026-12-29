import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

test('completed attendance is submitted for approval and only the exact active branch manager can review it', () => {
  const route = read('../src/routes/attendance.js');
  const migration = read('../supabase/migrations/0066_attendance_manager_review.sql');
  assert.match(route, /approval_status:\s*'pending'/);
  assert.match(route, /ATTENDANCE_SUBMITTED_FOR_MANAGER_REVIEW/);
  assert.match(route, /notification_inbox/);
  assert.match(route, /attendance-review:/);
  assert.match(route, /targetMembership\.data\.role === 'ATTENDANT' && \(!a\.manager \|\| a\.owner\)/);
  assert.match(route, /targetMembership\.data\.role === 'STATION_MANAGER' && !a\.owner/);
  assert.match(route, /\.eq\('id',\s*req\.params\.id\)\.eq\('station_id',\s*p\.data\.stationId\)/);
  assert.match(route, /SELF_APPROVAL_NOT_ALLOWED/);
  assert.match(route, /REJECTION_REASON_REQUIRED/);
  assert.match(route, /:id\/resubmit/);
  assert.match(migration, /sm\.station_id=v\.station_id/);
  assert.match(migration, /sm\.user_id=p_reviewer/);
  assert.match(migration, /sm\.role='STATION_MANAGER'/);
  assert.match(migration, /sm\.status='active'/);
  assert.match(migration, /cm\.company_id=v_company_id[\s\S]*cm\.role in \('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR'\)/);
  assert.match(migration, /grant execute on function public\.review_attendance_record\(uuid,uuid,boolean,text\) to service_role/i);
});

test('attendance screen exposes role-specific manager approval and rejected-record correction', () => {
  const page = read('../../station_pwa/src/pages/AttendancePage.jsx');
  assert.match(page, /permissions\.canReview/);
  assert.match(page, /permissions\.isCompanyLeadership/);
  assert.match(page, /Correct & resubmit/);
  assert.match(page, /\/attendance/);
  assert.match(page, /\/\$\{row\.id\}\/review/);
});
