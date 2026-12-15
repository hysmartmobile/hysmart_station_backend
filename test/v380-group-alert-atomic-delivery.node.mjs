import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const read=async p=>readFile(path.join(root,p),'utf8');

test('Group escalation processing is atomic and restricted to service role',async()=>{
 const sql=await read('hysmart_station_backend/supabase/migrations/0086_group_alert_escalation_atomicity.sql');
 for(const token of ['process_petroleum_group_anomaly_escalations','SECURITY DEFINER','FOR UPDATE OF e SKIP LOCKED','ON CONFLICT (user_id,fingerprint) DO NOTHING','petroleum_group_audit_events','TO service_role','s.status=\'active\'','s.current_period_end > p_now'])assert.ok(sql.includes(token),`missing ${token}`);
 assert.match(sql,/REVOKE ALL ON FUNCTION public\.process_petroleum_group_anomaly_escalations\(timestamptz,integer\) FROM PUBLIC,anon,authenticated/);
});

test('Group escalation delivery never mutates company anomaly lifecycle fields',async()=>{
 const sql=await read('hysmart_station_backend/supabase/migrations/0086_group_alert_escalation_atomicity.sql');
 assert.match(sql,/UPDATE public\.petroleum_group_anomaly_escalations/);
 assert.doesNotMatch(sql,/UPDATE public\.operational_anomaly_cases/);
 assert.match(sql,/m\.role IN \('GROUP_OWNER','GROUP_DIRECTOR'\)/);
 assert.match(sql,/company_scope_ids/);
});

test('Worker paginates group links and delegates delivery to transactional RPC',async()=>{
 const js=await read('hysmart_station_backend/src/workers/anomaly-escalation.js');
 assert.match(js,/\.range\(linkOffset,linkOffset\+499\)/);
 assert.match(js,/process_petroleum_group_anomaly_escalations/);
 assert.match(js,/petroleum_group_subscriptions/);
 assert.match(js,/current_period_end/);
 assert.doesNotMatch(js,/const advanced = await supabase\.from\('petroleum_group_anomaly_escalations'\)/);
});

 test('Existing company-level escalation path remains in place',async()=>{
 const js=await read('hysmart_station_backend/src/workers/anomaly-escalation.js');
 for(const token of ["from('operational_anomaly_cases')","from('company_members')","from('station_members')","ANOMALY_CASE_ESCALATED","anomaly-escalation:"])assert.ok(js.includes(token),`missing ${token}`);
});
