import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');

test('company manager oversight is company-leadership scoped and returns branch manager identity plus attendance aggregates', () => {
  const route = read('../src/routes/companies.js');
  const migration = read('../supabase/migrations/0093_company_manager_oversight.sql');
  assert.match(route, /r\.get\('\/manager-oversight'/);
  assert.match(route, /r\.get\('\/manager-oversight\/:stationId\/attendance'/);
  assert.match(route, /const leader = await companyLeadership\(req\)/);
  assert.match(route, /auth\.admin\.getUserById/);
  assert.match(route, /metadata\.full_name \|\| metadata\.name \|\| metadata\.display_name/);
  assert.match(route, /managerCount: managers\.length/);
  assert.match(route, /staffRole: membership\?\.role \|\| 'FORMER_OR_UNASSIGNED'/);
  assert.match(route, /count: 'exact'/);
  assert.match(migration, /COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR/);
  assert.match(migration, /Africa\/Lagos/);
  assert.match(migration, /grant execute on function public\.get_company_manager_attendance_summary\(uuid,date,date\) to service_role/i);
  assert.match(migration, /attendance_branch_clockin_user_idx/);
});

test('direct manager messages persist acknowledgement requests in the existing inbox', () => {
  const route = read('../src/routes/messages.js');
  assert.match(route, /requiresAcknowledgement: z\.boolean\(\)\.optional\(\)\.default\(false\)/);
  assert.match(route, /requires_acknowledgement: parsed\.data\.requiresAcknowledgement/);
  assert.match(route, /RECIPIENT_OUT_OF_SCOPE/);
});
