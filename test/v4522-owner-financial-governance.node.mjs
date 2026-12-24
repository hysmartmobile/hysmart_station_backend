import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const read=path=>readFile(resolve(root,path),'utf8');

test('branch expenses are manager-submitted and independently reviewed/paid by company leadership',async()=>{
 const route=await read('src/routes/companies.js');
 const migration=await read('supabase/migrations/0095_operating_expense_payment_verification.sql');
 assert.match(route,/BRANCH_MANAGER_SUBMISSION_REQUIRED/);
 assert.match(route,/r\.post\('\/expenses\/:id\/pay'/);
 assert.match(route,/EXPENSE_SUBMITTER_PAYMENT_REVIEW/);
 assert.match(route,/payment_status:'paid'/);
 assert.match(migration,/operating_expenses_payment_integrity/);
 assert.match(migration,/OPERATING_EXPENSE_MARKED_PAID/);
 assert.match(migration,/EXPENSE_PAYMENT_EVIDENCE_REQUIRED/);

 // Owner/director expense register must identify each submitter.
 assert.match(route,/r\.get\('\/expenses'/);
 assert.match(route,/from\('station_members'\)/);
 assert.match(route,/select\('station_id,user_id,role,status'\)/);
 assert.match(route,/getUserById\(userId\)/);
 assert.match(route,/metadata\.full_name\s*\|\|\s*metadata\.name\s*\|\|\s*metadata\.display_name/);
 assert.match(route,/requested_by_name:/);
 assert.match(route,/requested_by_current_role:/);
 assert.match(route,/requested_by_membership_status:/);
 assert.match(route,/no_current_membership/);
});

test('company-wide inventory and dispute endpoints are owner/director protected',async()=>{
 const operations=await read('src/routes/operations.js');
 const governance=await read('src/routes/governance.js');
 const inventoryMigration=await read('supabase/migrations/0096_company_inventory_overview.sql');
 assert.match(operations,/r\.get\('\/company-overview'/);
 assert.match(operations,/get_company_inventory_overview/);
 assert.match(governance,/r\.get\('\/disputes\/company'/);
 assert.match(governance,/Company owner or director access is required for the company-wide dispute register/);
 assert.match(inventoryMigration,/get_company_inventory_overview/);
 assert.match(inventoryMigration,/unit_of_measure='litre'/);
 assert.match(inventoryMigration,/unit_of_measure='kg'/);
});
