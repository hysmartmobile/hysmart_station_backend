import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const read=async p=>readFile(path.join(root,p),'utf8');

test('Group equipment performance reads approved litre and kg source records separately',async()=>{
 const sql=await read('hysmart_station_backend/supabase/migrations/0084_group_equipment_performance.sql');
 for(const token of ['get_petroleum_group_equipment_performance','company_scope_ids','nozzle_meter_readings','kg_nozzle_meter_readings','status=\'approved\'','station_pumps','pump_nozzles','currency','unit_of_measure','GROUP_ACCESS_DENIED','REVOKE ALL','GRANT EXECUTE'])assert.ok(sql.includes(token),`missing ${token}`);
 assert.match(sql,/REVOKE ALL ON FUNCTION public\.get_petroleum_group_equipment_performance[\s\S]*FROM PUBLIC,anon,authenticated/);
 assert.match(sql,/GROUP BY company_id,company_name,currency,station_id,station_name,pump_id,pump_name,nozzle_id,nozzle_name,product_name,unit_of_measure/);
});

test('Group equipment performance endpoint enforces membership, bounded dates and audit',async()=>{
 const js=await read('hysmart_station_backend/src/routes/groupEnterprise.js');
 assert.match(js,/r\.get\('\/:groupId\/equipment-performance'/);
 assert.match(js,/groupMembership\(req\.supabase,req\.user\.id,req\.params\.groupId\)/);
 assert.match(js,/get_petroleum_group_equipment_performance/);
 assert.match(js,/GROUP_EQUIPMENT_PERFORMANCE_VIEWED/);
});

test('Group customer dashboard presents scoped pump/nozzle and station comparison with CSV export',async()=>{
 const page=await read('station_pwa/src/pages/GroupEnterprisePage.jsx');
 for(const token of ['equipment-performance?from=','PUMP & NOZZLE PERFORMANCE','Station comparison','Download equipment CSV','approved meter records only','Litres and kilograms are reported separately'])assert.ok(page.includes(token),`missing ${token}`);
});
