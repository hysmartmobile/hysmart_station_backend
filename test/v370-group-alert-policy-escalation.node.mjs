import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const read=async p=>readFile(path.join(root,p),'utf8');

test('Group alert policy migration is scoped, bounded and service-role managed',async()=>{
 const sql=await read('hysmart_station_backend/supabase/migrations/0085_group_alert_policy_management.sql');
 for(const token of ['petroleum_group_alert_policies','minimum_severity','notify_in_app','escalation_delays_minutes','cardinality(escalation_delays_minutes)=3','ENABLE ROW LEVEL SECURITY','REVOKE ALL','TO service_role','petroleum_group_anomaly_escalations','PRIMARY KEY(group_id,anomaly_case_id)','source-company operational_anomaly_cases escalation fields'])assert.ok(sql.includes(token),`missing ${token}`);
 assert.match(sql,/REFERENCES public\.petroleum_groups\(id\) ON DELETE CASCADE/);
});

test('Group alert policy API is leader-only for writes and audited',async()=>{
 const js=await read('hysmart_station_backend/src/routes/groupEnterprise.js');
 assert.match(js,/r\.get\('\/:groupId\/alert-policy'/);
 assert.match(js,/r\.put\('\/:groupId\/alert-policy'/);
 assert.match(js,/if\(!isLeader\(member\)\)return fail\(res,403,'GROUP_LEADER_REQUIRED'/);
 assert.match(js,/GROUP_ALERT_POLICY_UPDATED/);
 assert.match(js,/group_escalation_level:schedule\?\.escalation_level/);
 assert.match(js,/petroleum_group_anomaly_escalations/);
 assert.match(js,/escalationDelaysMinutes:z\.array\(z\.number\(\)\.int\(\)\.min\(5\)\.max\(10080\)\)\.length\(3\)/);
});

test('Escalation worker uses transactional Group delivery with bounded policy delays and company scopes',async()=>{
 const js=await read('hysmart_station_backend/src/workers/anomaly-escalation.js');
 const sql=await read('hysmart_station_backend/supabase/migrations/0086_group_alert_escalation_atomicity.sql');
 for(const token of ['petroleum_group_companies','petroleum_group_alert_policies','petroleum_group_anomaly_escalations','escalation_delays_minutes','process_petroleum_group_anomaly_escalations','runGroupEscalations'])assert.ok(js.includes(token),`missing ${token}`);
 assert.match(sql,/m\.role IN \('GROUP_OWNER','GROUP_DIRECTOR'\)/);
 assert.match(sql,/company_scope_ids/);
 assert.match(sql,/v_policy\.escalation_delays_minutes\[v_next_level\+1\]/);
});

test('Group dashboard exposes policy controls only when backend grants management',async()=>{
 const page=await read('station_pwa/src/pages/GroupEnterprisePage.jsx');
 for(const token of ['GROUP ALERT GOVERNANCE','Escalation and notification policy','saveGroupAlertPolicy','groupAlertPolicy.canManage','escalationDelaysMinutes','minimumSeverity'])assert.ok(page.includes(token),`missing ${token}`);
});
