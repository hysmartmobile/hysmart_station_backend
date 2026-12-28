import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
const root=resolve(import.meta.dirname,'../..');
const migration=readFileSync(resolve(root,'hysmart_station_backend/supabase/migrations/0069_strict_enterprise_branch_capacity.sql'),'utf8');
const upgrade=readFileSync(resolve(root,'hysmart_station_backend/supabase/migrations/0087_enterprise_licensing_terms.sql'),'utf8');
const creator=readFileSync(resolve(root,'hysmart_station_backend/src/routes/creatorAdmin.js'),'utf8');
const stations=readFileSync(resolve(root,'hysmart_station_backend/src/routes/stations.js'),'utf8');
const creatorUi=readFileSync(resolve(root,'station_pwa/src/pages/EnterpriseAdminPanel.jsx'),'utf8');
const billingUi=readFileSync(resolve(root,'station_pwa/src/pages/BillingPage.jsx'),'utf8');
test('historical database migration enforces original Starter=1, Multi=5 and Enterprise=6..20',()=>{
 assert.match(migration,/NEW\.plan='starter' AND NEW\.branch_limit<>1/);
 assert.match(migration,/NEW\.plan='multi' AND NEW\.branch_limit<>5/);
 assert.match(migration,/NEW\.branch_limit NOT BETWEEN 6 AND 20/);
 assert.match(migration,/ACTIVE_BRANCHES_EXCEED_SUBSCRIPTION_CAPACITY/);
});
test('v2.40 expands Enterprise to negotiated 20+ capacity while preserving exact contracted limits',()=>{
 assert.match(upgrade,/branch_limit BETWEEN 6 AND 1000/);
 assert.match(upgrade,/p_branch_limit NOT BETWEEN 6 AND 1000/);
 assert.match(upgrade,/p_branch_limit > 1000/);
 assert.match(upgrade,/ACTIVE_BRANCHES_EXCEED_SUBSCRIPTION_CAPACITY/);
 assert.match(upgrade,/ENTERPRISE_BRANCHES_EXCEED_QUOTE/);
});
test('branch creation remains database RPC-backed and Owner/Director gated',()=>{
 assert.match(migration,/create_station_for_owner/);
 assert.match(migration,/if not v_trial_active or exists/);
 assert.match(migration,/COMPANY_OWNER','COMPANY_DIRECTOR/);
 assert.match(stations,/create_station_for_owner/);
});
test('Creator Admin backend and UI support negotiated capacities above 20',()=>{
 assert.match(creator,/branchLimit:z\.number\(\)\.int\(\)\.min\(6\)\.max\(1000\)/);
 assert.match(creatorUi,/branchLimit > 1000/);
});
test('customer billing describes exact quoted capacity',()=>{
 assert.match(billingUi,/exact capacity/);
});
