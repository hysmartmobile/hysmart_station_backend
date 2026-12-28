import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here=dirname(fileURLToPath(import.meta.url));
const read=p=>readFileSync(resolve(here,p),'utf8');
const route=read('../src/routes/payroll.js');
const page=read('../../station_pwa/src/pages/PayrollPage.jsx');
const migration=read('../supabase/migrations/0114_payroll_staff_identity_and_iou.sql');
const authFix=read('../supabase/migrations/0115_payroll_staff_service_role_identity_fix.sql');

test('payroll staff identity is returned through an access-checked RPC, not browser auth access',()=>{
  assert.match(route,/rpc\('get_payroll_staff_for_stations'/);
  assert.match(migration,/SECURITY DEFINER/);
  assert.match(route,/p_actor_user_id:req\.user\.id/);
  assert.match(authFix,/p_actor_user_id uuid/);
  assert.doesNotMatch(authFix,/v_actor\s+uuid\s*:=\s*auth\.uid/);
  assert.match(authFix,/GRANT EXECUTE .* TO service_role/);
  assert.match(authFix,/FROM authenticated/);
  assert.match(migration,/COMPANY_OWNER.*COMPANY_ADMIN.*COMPANY_DIRECTOR/);
  assert.match(migration,/manager_membership\.role = 'STATION_MANAGER'/);
  assert.match(migration,/u\.email::text AS email/);
  assert.match(migration,/raw_user_meta_data->>'full_name'/);
});

test('payroll IOU is separate, referenced, immutable and included in generated net salary',()=>{
  assert.match(route,/iouDeduction/);
  assert.match(route,/IOU_REFERENCE_REQUIRED/);
  assert.match(migration,/iou_deduction numeric\(14,2\) NOT NULL DEFAULT 0/);
  assert.match(migration,/basic_salary \+ allowances - deductions - iou_deduction/);
  assert.match(migration,/NEW\.iou_deduction,NEW\.iou_reference/);
  assert.match(migration,/branch_payroll_iou_reference_check/);
});

test('manager payroll UI shows staff names, emails, IOU and calculated totals',()=>{
  assert.match(page,/s\.full_name/);
  assert.match(page,/s\.email/);
  assert.match(page,/IOU deduction/);
  assert.match(page,/pendingBranchPayrollTotal/);
  assert.match(page,/employeeFor\(p\)/);
});
