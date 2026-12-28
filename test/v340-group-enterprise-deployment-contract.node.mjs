import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const read=async p=>readFile(path.join(root,p),'utf8');

test('Group Enterprise deployment migration creates audited, scoped delivery records',async()=>{
 const sql=await read('hysmart_station_backend/supabase/migrations/0081_group_enterprise_deployment_management.sql');
 for(const token of ['petroleum_group_deployments','petroleum_group_deployment_milestones','create_petroleum_group_deployment','accept_petroleum_group_deployment','GROUP_PLATFORM_ADMIN_REQUIRED','GROUP_LEADER_REQUIRED','end_to_end_testing','customer_acceptance','GRANT EXECUTE'])assert.ok(sql.includes(token),`missing ${token}`);
 assert.match(sql,/REVOKE ALL ON public\.petroleum_group_deployments[\s\S]*FROM anon,authenticated/);
});

test('Group Enterprise API protects deployment creation and milestone updates with Platform Admin checks',async()=>{
 const js=await read('hysmart_station_backend/src/routes/groupEnterprise.js');
 assert.match(js,/r\.get\('\/admin\/deployments'/);
 assert.match(js,/r\.post\('\/admin\/deployments'/);
 assert.match(js,/r\.post\('\/admin\/deployments\/milestones'/);
 assert.match(js,/isActiveCreatorAdmin\(req\.supabase,req\.user\.id\)/);
 assert.match(js,/r\.get\('\/:groupId\/deployment'/);
 assert.match(js,/r\.post\('\/:groupId\/deployment\/acceptance'/);
 assert.match(js,/accept_petroleum_group_deployment/);
});

test('Customer and Platform Admin frontends expose deployment tracking and acceptance',async()=>{
 const customer=await read('station_pwa/src/pages/GroupEnterprisePage.jsx');
 const admin=await read('station_pwa/src/pages/GroupEnterpriseAdminPage.jsx');
 for(const token of ['Group deployment tracker','Accept completed deployment','deployment.milestones'])assert.ok(customer.includes(token),`customer UI missing ${token}`);
 for(const token of ['Deployment and customer delivery management','Create deployment record','Save milestone'])assert.ok(admin.includes(token),`admin UI missing ${token}`);
});


test('Group Control Tower uses authorised company scopes and currency-safe operational source ledgers',async()=>{
 const sql=await read('hysmart_station_backend/supabase/migrations/0082_group_enterprise_control_tower.sql');
 for(const token of ['get_petroleum_group_control_tower','GROUP_ACCESS_DENIED','company_scope_ids','nozzle_meter_readings','kg_nozzle_meter_readings','sales_collection_reversals','operating_expenses','branch_payroll','tank_delivery_gauge_reviews','shift_reconciliations','calculate_station_tank_book_stock_units','currencyTotals','Payroll is shown separately in NGN','No net profit is calculated'])assert.ok(sql.includes(token),`missing ${token}`);
 assert.match(sql,/REVOKE ALL ON FUNCTION public\.get_petroleum_group_control_tower[\s\S]*FROM PUBLIC,anon,authenticated/);
});

test('Group Control Tower API and customer page are connected',async()=>{
 const js=await read('hysmart_station_backend/src/routes/groupEnterprise.js');
 const page=await read('station_pwa/src/pages/GroupEnterprisePage.jsx');
 assert.match(js,/r\.get\('\/:groupId\/control-tower'/);
 assert.match(js,/get_petroleum_group_control_tower/);
 for(const token of ['GROUP CONTROL TOWER','Operational and financial signals','pendingDeliveryGaugeReviews','lowBookStockTanks','Latest physical variance'])assert.ok(page.includes(token),`customer dashboard missing ${token}`);
});
