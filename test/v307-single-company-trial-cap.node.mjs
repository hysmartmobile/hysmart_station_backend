import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
const root=resolve(import.meta.dirname,'../..');
const migration=readFileSync(resolve(root,'hysmart_station_backend/supabase/migrations/0070_single_company_identity_and_trial_branch_cap.sql'),'utf8');
const login=readFileSync(resolve(root,'station_pwa/src/pages/LoginPage.jsx'),'utf8');
const companies=readFileSync(resolve(root,'hysmart_station_backend/src/routes/companies.js'),'utf8');
const stations=readFileSync(resolve(root,'hysmart_station_backend/src/routes/stations.js'),'utf8');
test('trial permits only one active station at the database boundary',()=>{
 assert.match(migration,/v_trial_active then[\s\S]*v_count >= 1/);
 assert.match(migration,/TRIAL_BRANCH_LIMIT_REACHED/);
 assert.match(migration,/create_station_for_owner/);
});
test('company identity is unique and bootstrap prevents a second company per account',()=>{
 assert.match(migration,/companies_normalized_name_unique/);
 assert.match(migration,/lower\(regexp_replace\(trim\(name\)/);
 assert.match(migration,/ACCOUNT_ALREADY_HAS_COMPANY/);
 assert.match(migration,/COMPANY_NAME_ALREADY_EXISTS/);
});
test('signup presents a clear existing-email message without a public email lookup',()=>{
 assert.match(login,/data\.user\.identities\.length === 0/);
 assert.match(login,/This email address already exists/);
 assert.doesNotMatch(login,/fetch\(.+email-exists/i);
});
test('company setup API reports duplicate company and account conflicts clearly',()=>{
 assert.match(companies,/COMPANY_NAME_ALREADY_EXISTS/);
 assert.match(companies,/ACCOUNT_ALREADY_HAS_COMPANY/);
 assert.match(stations,/TRIAL_BRANCH_LIMIT_REACHED/);
});
