import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const read=p=>readFile(resolve(root,p),'utf8');

test('director parity covers delivery resubmission and approval notifications',async()=>{
 const sql=await read('supabase/migrations/0067_director_delivery_resubmission_and_notifications.sql');
 assert.match(sql,/resubmit_tank_delivery_gauge[\s\S]*COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR/);
 assert.match(sql,/alert_tank_delivery_gauge_variance[\s\S]*COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR/);
 assert.match(sql,/notify_fuel_price_change[\s\S]*COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR/);
});

test('reports separate full calendar year from year to date',async()=>{
 const page=await read('../station_pwa/src/pages/ReportsPage.jsx');
 assert.match(page,/\['year','This year'\]/);
 assert.match(page,/\['ytd','Year to date'\]/);
 assert.match(page,/period==='year'\)end\.setMonth\(11,31\)/);
});
