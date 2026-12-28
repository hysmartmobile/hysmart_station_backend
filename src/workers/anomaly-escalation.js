import 'dotenv/config';
import { getConfig } from '../config/env.js';
import { createSupabase } from '../services/supabase.js';

const config = getConfig();
const supabase = createSupabase(config);
if (!supabase) throw new Error('Supabase service configuration is required for anomaly escalation.');

async function runGroupEscalations(now) {
  let seeded = 0;
  let linkOffset = 0;
  // Paginate active links so large petroleum groups are not silently skipped.
  while (true) {
    const linksQ = await supabase.from('petroleum_group_companies')
      .select('group_id,company_id').eq('status','active')
      .order('group_id',{ascending:true}).order('company_id',{ascending:true})
      .range(linkOffset,linkOffset+499);
    if (linksQ.error) throw linksQ.error;
    const links = linksQ.data || [];
    for (const link of links) {
      const [policyQ,groupQ,subscriptionQ] = await Promise.all([
        supabase.from('petroleum_group_alert_policies').select('enabled,minimum_severity,escalation_delays_minutes').eq('group_id',link.group_id).maybeSingle(),
        supabase.from('petroleum_groups').select('status').eq('id',link.group_id).maybeSingle(),
        supabase.from('petroleum_group_subscriptions').select('status,current_period_end').eq('group_id',link.group_id).maybeSingle(),
      ]);
      for (const q of [policyQ,groupQ,subscriptionQ]) if(q.error) throw q.error;
      const policy=policyQ.data||{enabled:true,minimum_severity:'warning',escalation_delays_minutes:[60,240,1440]};
      if (!policy.enabled || groupQ.data?.status!=='active' || subscriptionQ.data?.status!=='active' || !subscriptionQ.data?.current_period_end || new Date(subscriptionQ.data.current_period_end)<=now) continue;
      const severityRank={info:0,warning:1,critical:2};
      const threshold=severityRank[policy.minimum_severity]??1;
      let caseOffset=0;
      while(true){
        const casesQ=await supabase.from('operational_anomaly_cases')
          .select('id,company_id,station_id,severity,first_seen_at')
          .eq('company_id',link.company_id).in('status',['open','acknowledged'])
          .order('first_seen_at',{ascending:true}).range(caseOffset,caseOffset+499);
        if(casesQ.error)throw casesQ.error;
        const eligible=(casesQ.data||[]).filter(item=>(severityRank[item.severity]??0)>=threshold);
        if(eligible.length){
          const initialDelay=policy.escalation_delays_minutes?.[0]||60;
          const seedRows=eligible.map(item=>({group_id:link.group_id,anomaly_case_id:item.id,company_id:item.company_id,station_id:item.station_id,escalation_level:0,next_escalation_at:new Date(new Date(item.first_seen_at).getTime()+initialDelay*60000).toISOString()}));
          const seededQ=await supabase.from('petroleum_group_anomaly_escalations').upsert(seedRows,{onConflict:'group_id,anomaly_case_id',ignoreDuplicates:true});
          if(seededQ.error)throw seededQ.error;
          seeded+=seedRows.length;
        }
        if((casesQ.data||[]).length<500)break;
        caseOffset+=500;
      }
    }
    if(links.length<500)break;
    linkOffset+=500;
  }
  // Clock advancement, inbox insertion and audit commit in one PostgreSQL transaction.
  const processed=await supabase.rpc('process_petroleum_group_anomaly_escalations',{p_now:now.toISOString(),p_limit:500});
  if(processed.error)throw processed.error;
  return {seeded,scanned:Number(processed.data?.scanned||0),escalated:Number(processed.data?.escalated||0)};
}

async function run() {
  const now = new Date();
  const dueQ = await supabase.from('operational_anomaly_cases')
    .select('id,company_id,station_id,fingerprint,severity,title,description,status,escalation_level,next_escalation_at')
    .in('status', ['open', 'acknowledged']).not('next_escalation_at', 'is', null).lte('next_escalation_at', now.toISOString())
    .order('next_escalation_at', { ascending: true }).limit(200);
  if (dueQ.error) throw dueQ.error;
  let escalated = 0;
  for (const item of dueQ.data || []) {
    if (item.escalation_level >= 3) {
      const defer = await supabase.from('operational_anomaly_cases').update({ next_escalation_at: new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString(), updated_at: now.toISOString() }).eq('id', item.id).eq('escalation_level', item.escalation_level);
      if (defer.error) throw defer.error;
      continue;
    }
    const nextLevel = item.escalation_level + 1;
    const delayMs = nextLevel === 1 ? 60 * 60 * 1000 : nextLevel === 2 ? 4 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
    const update = await supabase.from('operational_anomaly_cases').update({ escalation_level: nextLevel, next_escalation_at: new Date(now.getTime() + delayMs).toISOString(), updated_at: now.toISOString() }).eq('id', item.id).eq('escalation_level', item.escalation_level).in('status', ['open', 'acknowledged']).select('id').maybeSingle();
    if (update.error) throw update.error;
    if (!update.data) continue; // Another worker handled this case.
    const [ownersQ, managersQ, stationQ] = await Promise.all([
      supabase.from('company_members').select('user_id').eq('company_id', item.company_id).in('role', ['COMPANY_OWNER', 'COMPANY_ADMIN', 'COMPANY_DIRECTOR']).eq('status', 'active'),
      supabase.from('station_members').select('user_id').eq('station_id', item.station_id).eq('role', 'STATION_MANAGER').eq('status', 'active'),
      supabase.from('stations').select('name').eq('id', item.station_id).maybeSingle(),
    ]);
    for (const q of [ownersQ, managersQ, stationQ]) if (q.error) throw q.error;
    const recipients = [...new Set([...(ownersQ.data || []).map(row => row.user_id), ...(managersQ.data || []).map(row => row.user_id)])];
    const severity = item.severity === 'critical' ? 'critical' : 'warning';
    if (recipients.length) {
      const rows = recipients.map(user_id => ({ user_id, company_id: item.company_id, station_id: item.station_id, fingerprint: `anomaly-escalation:${item.id}:level-${nextLevel}:${user_id}`, title: `Escalated: ${item.title}`, message: `${stationQ.data?.name || 'Station'} · escalation level ${nextLevel}. ${item.description} This issue remains ${item.status}; review the evidence and record a decision.`, severity, notification_type: 'anomaly_escalation', action_path: '/advanced-operations' }));
      const inbox = await supabase.from('notification_inbox').upsert(rows, { onConflict: 'user_id,fingerprint', ignoreDuplicates: true });
      if (inbox.error) throw inbox.error;
    }
    if (item.severity === 'critical') {
      const prefsQ = await supabase.from('notification_delivery_preferences').select('station_id,recipient').eq('company_id', item.company_id).eq('channel', 'email').eq('enabled', true).eq('critical_alerts', true);
      if (prefsQ.error) throw prefsQ.error;
      const jobs = [];
      for (const pref of prefsQ.data || []) {
        if (!pref.recipient || (pref.station_id && pref.station_id !== item.station_id)) continue;
        const fingerprint = `anomaly-escalation:${item.id}:level-${nextLevel}:${pref.recipient.toLowerCase()}`;
        jobs.push({ company_id: item.company_id, station_id: item.station_id, channel: 'email', notification_type: 'anomaly_escalation', status: 'queued', recipient_masked: String(pref.recipient).replace(/^(.{1,2}).*(@.*)$/, '$1***$2'), metadata: { to: pref.recipient, subject: `[HySmart CRITICAL] Escalated: ${item.title}`, text: `${stationQ.data?.name || 'Station'} · escalation level ${nextLevel}. ${item.description} Please review the evidence in HySmart Station.`, fingerprint } });
      }
      for (const job of jobs) {
        const existingJob = await supabase.from('notification_delivery_log').select('id').eq('channel', 'email').contains('metadata', { fingerprint: job.metadata.fingerprint }).limit(1).maybeSingle();
        if (existingJob.error) throw existingJob.error;
        if (existingJob.data) continue;
        const queued = await supabase.from('notification_delivery_log').insert(job);
        if (queued.error && queued.error.code !== '23505') throw queued.error;
      }

    }
    const audit = await supabase.from('audit_events').insert({ company_id: item.company_id, station_id: item.station_id, actor_user_id: null, action: 'ANOMALY_CASE_ESCALATED', entity_type: 'operational_anomaly_case', entity_id: item.id, metadata: { escalationLevel: nextLevel, severity: item.severity, recipientCount: recipients.length } });
    if (audit.error) throw audit.error;
    escalated++;
  }
  const groupResult = await runGroupEscalations(now);
  process.stdout.write(JSON.stringify({ scanned: dueQ.data?.length || 0, escalated, groupSeeded:groupResult.seeded, groupSeeded:groupResult.seeded, groupScanned:groupResult.scanned, groupEscalated:groupResult.escalated, ranAt: now.toISOString() }) + '\n');
}

run().catch(error => { console.error('[anomaly-escalation] failed', error.message || error); process.exitCode = 1; });
