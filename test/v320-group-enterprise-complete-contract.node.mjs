import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL(path, import.meta.url), 'utf8');
const migration = async name => read(`../supabase/migrations/${name}`);

test('Group Enterprise commercial journey is separate and gated by negotiated quote and verified payment', async () => {
  const sql = await migration('0073_group_enterprise_commercial_workflow.sql');
  const route = await read('../src/routes/groupEnterprise.js');
  for (const token of ['group_enterprise_requests','group_enterprise_quotes','group_enterprise_payment_submissions','activate_group_enterprise_quote']) assert.match(sql, new RegExp(token));
  for (const token of ["status IN ('submitted','needs_information','approved_for_quote','rejected','quoted','closed')", "status IN ('draft','sent','accepted','declined','revision_requested','expired','paid','activated','cancelled')", "status='verified'", 'GROUP_PAYMENT_NOT_VERIFIED']) assert.ok(sql.includes(token) || route.includes(token), `Missing workflow guard: ${token}`);
  assert.match(route, /\/admin\/requests\/review/);
  assert.match(route, /\/admin\/quotes/);
  assert.match(route, /\/payments\/submit/);
  assert.match(route, /\/admin\/payments\/review/);
  assert.match(route, /\/admin\/activate/);
  assert.match(route, /renewal-requests/);
  const renewal = await migration('0078_group_enterprise_renewals_and_payment_idempotency.sql');
  assert.match(renewal, /GROUP_ENTERPRISE_RENEWED/);
  assert.match(renewal, /group_enterprise_one_open_payment_per_quote/);
  const lifecycle = await migration('0080_atomic_group_admin_status.sql');
  assert.match(lifecycle, /set_petroleum_group_admin_status/);
  assert.match(lifecycle, /GROUP_PLATFORM_ADMIN_REQUIRED/);
});

test('Company linking requires an active company Owner/Director consent and exact negotiated group capacity', async () => {
  const sql = await migration('0071_group_enterprise_tenancy_foundation.sql');
  const commercial = await migration('0073_group_enterprise_commercial_workflow.sql');
  const route = await read('../src/routes/groupEnterprise.js');
  assert.match(sql, /company_id uuid NOT NULL UNIQUE REFERENCES public\.companies\(id\)/);
  assert.match(sql, /GROUP_COMPANY_LIMIT_REACHED/);
  assert.match(sql, /GROUP_STATION_LIMIT_REACHED/);
  assert.match(commercial, /petroleum_group_company_link_requests/);
  assert.match(route, /companyLeadership\(req\.supabase,req\.user\.id,q\.data\.company_id\)/);
  const approval = await migration('0077_atomic_group_company_link_approval.sql');
  assert.match(approval, /GROUP_COMPANY_LIMIT_REACHED/);
  assert.match(approval, /GROUP_STATION_LIMIT_REACHED/);
  assert.match(approval, /COMPANY_HAS_TOO_MANY_STATIONS/);
});

test('Group executive roles remain additive and explicitly scoped', async () => {
  const sql = await migration('0071_group_enterprise_tenancy_foundation.sql');
  const invites = await migration('0074_group_enterprise_scoped_members_and_paystack.sql');
  const route = await read('../src/routes/groupEnterprise.js');
  for (const role of ['GROUP_OWNER','GROUP_DIRECTOR','GROUP_EXECUTIVE','GROUP_FINANCE']) assert.ok(sql.includes(role));
  assert.match(invites, /company_scope_ids uuid\[\]/);
  assert.match(route, /GROUP_SCOPE_REQUIRED/);
  assert.match(route, /GROUP_INVITATION_EMAIL_MISMATCH/);
  assert.match(route, /company_scope_ids/);
});

test('Group reporting is read-only, scope checked and currency-safe', async () => {
  const sql = await migration('0076_group_enterprise_operational_reporting.sql');
  const route = await read('../src/routes/groupEnterprise.js');
  const page = await read('../../station_pwa/src/pages/GroupEnterprisePage.jsx');
  assert.match(sql, /GROUP_ACCESS_DENIED/);
  assert.match(sql, /currencyTotals/);
  assert.ok(sql.includes("gm.role IN ('GROUP_OWNER','GROUP_DIRECTOR') OR gc.company_id=ANY(gm.company_scope_ids)"));
  assert.match(route, /get_petroleum_group_operational_report/);
  assert.match(page, /Daily/);
  assert.match(page, /Weekly/);
  assert.match(page, /Monthly/);
  assert.match(page, /never summed across different currencies/);
});

test('Existing standalone plan/trial station enforcement remains unchanged', async () => {
  const original = await migration('0070_single_company_identity_and_trial_branch_cap.sql');
  const capacity = await migration('0072_group_enterprise_station_capacity.sql');
  assert.match(original, /TRIAL_BRANCH_LIMIT_REACHED/);
  assert.match(original, /BRANCH_LIMIT_REACHED/);
  assert.match(capacity, /TRIAL_BRANCH_LIMIT_REACHED/);
  assert.match(capacity, /BRANCH_LIMIT_REACHED/);
  assert.match(capacity, /GROUP_COMPANY_STATION_LIMIT_REACHED/);
});

test('Group company discovery is leader-only, subscription-gated, minimal and excludes already-linked companies', async () => {
  const route = await read('../src/routes/groupEnterprise.js');
  const page = await read('../../station_pwa/src/pages/GroupEnterprisePage.jsx');
  assert.match(route, /r\.get\('\/companies\/search'/);
  assert.match(route, /groupMembership\(req\.supabase,req\.user\.id,p\.data\.groupId\)/);
  assert.match(route, /if\(!isLeader\(member\)\)/);
  assert.match(route, /GROUP_SUBSCRIPTION_INACTIVE/);
  assert.match(route, /petroleum_group_companies.*in\('company_id',candidateIds\)/s);
  assert.match(route, /map\(c=>\(\{id:c\.id,name:c\.name\}\)\)/);
  assert.match(page, /companies\/search\?q=/);
  assert.doesNotMatch(page, /window\.prompt|window\.confirm/);
  assert.doesNotMatch(page, /placeholder="Company UUID"/);
});
