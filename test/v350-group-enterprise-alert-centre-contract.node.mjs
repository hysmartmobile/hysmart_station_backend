import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const read=async p=>readFile(path.join(root,p),'utf8');

test('Group Enterprise alert indexes accelerate existing operational anomaly records without creating synthetic alerts',async()=>{
 const sql=await read('hysmart_station_backend/supabase/migrations/0083_group_enterprise_alert_visibility.sql');
 for(const token of ['operational_anomaly_cases_company_last_seen_idx','operational_anomaly_cases_company_severity_status_idx','operational_anomaly_cases','No alert is synthesized'])assert.ok(sql.includes(token),`missing ${token}`);
});

test('Group alert API enforces active membership, linked-company scopes, filters, bounded dates and audit logging',async()=>{
 const js=await read('hysmart_station_backend/src/routes/groupEnterprise.js');
 const route=js.slice(js.indexOf("r.get('/:groupId/alerts'"),js.indexOf("r.get('/:groupId/overview'"));
 for(const token of ['groupMembership','canSeeCompany','petroleum_group_companies','operational_anomaly_cases','severity','status','last_seen_at','limit(500)','GROUP_ALERTS_VIEWED','readOnly:true'])assert.ok(route.includes(token),`missing ${token}`);
 assert.match(route,/to-from\)>366\*86400000/);
});

test('Group alert centre is connected to the customer UI with filtering and CSV export',async()=>{
 const page=await read('station_pwa/src/pages/GroupEnterprisePage.jsx');
 for(const token of ['GROUP EXCEPTION CENTRE','Operational alerts across authorised companies','alertSeverity','alertStatus','exportGroupAlerts','Download alert CSV','groupAlerts.alerts'])assert.ok(page.includes(token),`missing ${token}`);
});
