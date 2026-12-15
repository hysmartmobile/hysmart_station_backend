import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const tenancy = read('supabase/migrations/0071_group_enterprise_tenancy_foundation.sql');
const capacity = read('supabase/migrations/0072_group_enterprise_station_capacity.sql');

test('Group Enterprise adds a separate parent tenancy without replacing company roles', () => {
  for (const table of ['petroleum_groups','petroleum_group_members','petroleum_group_companies','petroleum_group_subscriptions','petroleum_group_audit_events']) {
    assert.match(tenancy, new RegExp(`CREATE TABLE IF NOT EXISTS public\\.${table}`));
  }
  for (const role of ['GROUP_OWNER','GROUP_DIRECTOR','GROUP_EXECUTIVE','GROUP_FINANCE']) assert.ok(tenancy.includes(role));
  assert.ok(tenancy.includes('REFERENCES public.companies(id) ON DELETE RESTRICT'));
  assert.ok(tenancy.includes('company_id uuid NOT NULL UNIQUE'));
  assert.ok(tenancy.includes('company_scope_ids uuid[]'));
  assert.ok(tenancy.includes('ENABLE ROW LEVEL SECURITY'));
  assert.ok(tenancy.includes('SECURITY DEFINER'));
});

test('Group allocations enforce exact company and total station limits', () => {
  assert.ok(tenancy.includes('GROUP_COMPANY_LIMIT_REACHED'));
  assert.ok(tenancy.includes('GROUP_STATION_LIMIT_REACHED'));
  assert.ok(tenancy.includes('GROUP_STATION_LIMIT_BELOW_CURRENT_ALLOCATION'));
  assert.ok(capacity.includes('GROUP_COMPANY_STATION_LIMIT_REACHED'));
  assert.ok(capacity.includes('GROUP_STATION_LIMIT_REACHED'));
  assert.ok(capacity.includes('GROUP_SUBSCRIPTION_REQUIRED'));
});

test('Standalone company trial and paid-plan gates remain present', () => {
  assert.ok(capacity.includes('TRIAL_BRANCH_LIMIT_REACHED'));
  assert.ok(capacity.includes('SUBSCRIPTION_REQUIRED'));
  assert.ok(capacity.includes('BRANCH_LIMIT_REACHED'));
  assert.ok(capacity.includes("role IN ('COMPANY_OWNER','COMPANY_DIRECTOR')"));
});
