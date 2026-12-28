import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');

const migration = read('../supabase/migrations/0101_atomic_attendance_review_audit.sql');
const route = read('../src/routes/attendance.js');

test('attendance review writes its audit event inside the same database function', () => {
  const updatePosition = migration.indexOf('update public.attendance_records');
  const auditPosition = migration.indexOf('insert into public.audit_events');
  const returnPosition = migration.indexOf('return to_jsonb(v)');

  assert.ok(updatePosition >= 0, 'Attendance update must exist');
  assert.ok(auditPosition > updatePosition, 'Audit insert must follow attendance update');
  assert.ok(returnPosition > auditPosition, 'RPC must return only after audit insertion');

  assert.match(migration, /create or replace function public\.review_attendance_record\s*\(\s*p_attendance_id uuid,\s*p_reviewer uuid,\s*p_approve boolean,\s*p_note text default null\s*\)\s*returns jsonb/i);
  assert.match(migration, /if p_approve is null then\s+raise exception 'INVALID_ATTENDANCE_REVIEW'/i);
  assert.match(route, /INVALID_ATTENDANCE_REVIEW[\s\S]*fail\(res, 400, 'VALIDATION_ERROR'/);
  assert.match(migration, /for update/i);
  assert.match(migration, /ATTENDANCE_APPROVED/);
  assert.match(migration, /ATTENDANCE_REJECTED/);
  assert.match(migration, /entity_type[\s\S]*'attendance_record'/);
  assert.match(migration, /'target_user_id', v\.user_id/);
  assert.match(migration, /'target_role', v_target_role/);
  assert.match(migration, /'reviewer_role', v_reviewer_role/);
  assert.match(migration, /'branch_name', v_branch_name/);
  assert.match(migration, /'reviewed_at', v\.reviewed_at/);
});

test('atomic review preserves branch and company leadership authorization', () => {
  assert.match(migration, /SELF_APPROVAL_NOT_ALLOWED/);
  assert.match(migration, /EXACT_BRANCH_MANAGER_REQUIRED/);
  assert.match(migration, /COMPANY_LEADERSHIP_REVIEW_REQUIRED/);
  assert.match(migration, /ACTIVE_STAFF_ASSIGNMENT_REQUIRED/);
  assert.match(migration, /sm\.station_id=v\.station_id/);
  assert.match(migration, /sm\.role='STATION_MANAGER'/);
  assert.match(migration, /sm\.status='active'/);
  assert.match(migration, /cm\.company_id=v_company_id/);
  assert.match(migration, /cm\.role in \('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR'\)/);
  assert.match(migration, /ATTENDANCE_NOT_CLOSED/);
  assert.match(migration, /ATTENDANCE_NOT_PENDING/);
  assert.match(migration, /REJECTION_REASON_REQUIRED/);
});

test('review RPC retains service-role-only execution permissions', () => {
  assert.match(migration, /security definer/i);
  assert.match(migration, /set search_path=public,pg_temp/i);
  assert.match(migration, /revoke all on function public\.review_attendance_record\(uuid,uuid,boolean,text\)\s+from public,anon,authenticated/i);
  assert.match(migration, /grant execute on function public\.review_attendance_record\(uuid,uuid,boolean,text\)\s+to service_role/i);
});

test('API delegates review auditing to the atomic database function without a duplicate insert', () => {
  assert.match(route, /rpc\('review_attendance_record'/);
  assert.doesNotMatch(route, /ATTENDANCE_APPROVED|ATTENDANCE_REJECTED/);
  assert.doesNotMatch(route, /audit_events[\s\S]{0,300}attendance_review/);
});


const correctionMigration = read('../supabase/migrations/0103_atomic_attendance_correction_audit.sql');

test('attendance correction resubmission is branch-scoped and audited atomically', () => {
  const normalizedMigration = correctionMigration.toLowerCase();
  const updatePosition = normalizedMigration.indexOf('update public.attendance_records');
  const auditPosition = normalizedMigration.indexOf('insert into public.audit_events');
  const returnPosition = normalizedMigration.indexOf('return to_jsonb(v_record)');

  assert.ok(updatePosition >= 0, 'Attendance correction update must exist');
  assert.ok(auditPosition > updatePosition, 'Audit insert must follow the correction update');
  assert.ok(returnPosition > auditPosition, 'RPC must return only after audit insertion');

  assert.match(correctionMigration, /create or replace function public\.resubmit_attendance_correction\s*\(\s*p_attendance_id uuid,\s*p_station_id uuid,\s*p_actor uuid,\s*p_clock_in_at timestamptz,\s*p_clock_out_at timestamptz,\s*p_note text\s*\)\s*returns jsonb/i);
  assert.match(correctionMigration, /where id=p_attendance_id\s+and station_id=p_station_id\s+for update/i);
  assert.match(correctionMigration, /v_record\.user_id <> p_actor/i);
  assert.match(correctionMigration, /v_record\.approval_status <> 'rejected'/i);
  assert.match(correctionMigration, /approval_status='pending'/i);
  assert.match(correctionMigration, /status='closed'/i);
  assert.match(correctionMigration, /reviewed_by=null/i);
  assert.match(correctionMigration, /reviewed_at=null/i);
  assert.match(correctionMigration, /review_note=null/i);
  assert.match(correctionMigration, /correction_note=trim\(p_note\)/i);
  assert.match(correctionMigration, /sm|station_members/i);
  assert.match(correctionMigration, /user_id=p_actor/i);
  assert.match(correctionMigration, /status='active'/i);
  assert.match(correctionMigration, /role in \('ATTENDANT','STATION_MANAGER'\)/i);
  assert.match(correctionMigration, /for update/i);

  assert.match(correctionMigration, /'ATTENDANCE_CORRECTED_AND_RESUBMITTED'/);
  assert.match(correctionMigration, /'actor_role', v_member\.role/);
  assert.match(correctionMigration, /'branch_name', v_station\.name/);
  assert.match(correctionMigration, /'submission_category', 'attendance'/);
  assert.match(correctionMigration, /'approval_status', 'pending'/);
  assert.match(correctionMigration, /'note', trim\(p_note\)/i);
});

test('attendance correction RPC is restricted to the service role', () => {
  assert.match(correctionMigration, /security definer/i);
  assert.match(correctionMigration, /set search_path=public,pg_temp/i);
  assert.match(correctionMigration, /revoke all on function public\.resubmit_attendance_correction\(uuid,uuid,uuid,timestamptz,timestamptz,text\)\s+from public,anon,authenticated/i);
  assert.match(correctionMigration, /grant execute on function public\.resubmit_attendance_correction\(uuid,uuid,uuid,timestamptz,timestamptz,text\)\s+to service_role/i);
});

test('attendance correction API delegates update and audit to the atomic RPC', () => {
  const start = route.indexOf("r.post('/:id/resubmit'");
  const end = route.indexOf('\n  return r;', start);
  assert.ok(start >= 0 && end > start, 'Resubmission route must exist');
  const handler = route.slice(start, end);

  assert.match(handler, /rpc\('resubmit_attendance_correction'/);
  for (const argument of [
    'p_attendance_id',
    'p_station_id',
    'p_actor',
    'p_clock_in_at',
    'p_clock_out_at',
    'p_note'
  ]) {
    assert.ok(handler.includes(argument), `RPC must pass ${argument}`);
  }

  assert.doesNotMatch(handler, /\.from\(['"]attendance_records['"]\)\s*\.update/);
  assert.doesNotMatch(handler, /audit_events/);
  assert.match(handler, /ATTENDANCE_NOT_REJECTED/);
  assert.match(handler, /ACTIVE_STAFF_ASSIGNMENT_REQUIRED/);
  assert.match(handler, /notification.*best-effort/i);
  assert.match(handler, /req\.log\?\.\s*warn\?/);
});
