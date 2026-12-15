-- HySmart Station v2.38.0: make Group alert escalation delivery transactional and lifecycle-aware.
-- This function only writes Group escalation clocks, the existing per-user inbox,
-- and the Group audit log. It never changes source-company anomaly status or clocks.
CREATE OR REPLACE FUNCTION public.process_petroleum_group_anomaly_escalations(
  p_now timestamptz DEFAULT now(),
  p_limit integer DEFAULT 500
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_item record;
  v_policy public.petroleum_group_alert_policies%ROWTYPE;
  v_anomaly public.operational_anomaly_cases%ROWTYPE;
  v_next_level integer;
  v_next_at timestamptz;
  v_severity_rank integer;
  v_threshold integer;
  v_scanned integer := 0;
  v_escalated integer := 0;
  v_recipients integer := 0;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 2000 THEN
    RAISE EXCEPTION 'INVALID_GROUP_ESCALATION_BATCH_LIMIT';
  END IF;

  FOR v_item IN
    SELECT e.group_id,e.anomaly_case_id,e.company_id,e.station_id,
           e.escalation_level,e.next_escalation_at
      FROM public.petroleum_group_anomaly_escalations e
      JOIN public.petroleum_groups g ON g.id=e.group_id AND g.status='active'
      JOIN public.petroleum_group_subscriptions s ON s.group_id=e.group_id
        AND s.status='active' AND s.current_period_end > p_now
     WHERE e.next_escalation_at IS NOT NULL AND e.next_escalation_at <= p_now
     ORDER BY e.next_escalation_at,e.group_id,e.anomaly_case_id
     LIMIT p_limit
     FOR UPDATE OF e SKIP LOCKED
  LOOP
    v_scanned := v_scanned + 1;
    SELECT enabled,minimum_severity,notify_in_app,escalation_delays_minutes
      INTO v_policy FROM public.petroleum_group_alert_policies
     WHERE group_id=v_item.group_id;
    IF NOT FOUND THEN
      v_policy.enabled := true;
      v_policy.minimum_severity := 'warning';
      v_policy.notify_in_app := true;
      v_policy.escalation_delays_minutes := ARRAY[60,240,1440];
    END IF;
    IF NOT v_policy.enabled THEN CONTINUE; END IF;

    SELECT id,company_id,station_id,severity,title,description,status
      INTO v_anomaly FROM public.operational_anomaly_cases
     WHERE id=v_item.anomaly_case_id
       AND company_id=v_item.company_id AND station_id=v_item.station_id;
    IF NOT FOUND OR v_anomaly.status NOT IN ('open','acknowledged') THEN
      UPDATE public.petroleum_group_anomaly_escalations
         SET next_escalation_at=NULL,updated_at=p_now
       WHERE group_id=v_item.group_id AND anomaly_case_id=v_item.anomaly_case_id;
      CONTINUE;
    END IF;

    v_severity_rank := CASE v_anomaly.severity WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END;
    v_threshold := CASE v_policy.minimum_severity WHEN 'critical' THEN 2 WHEN 'info' THEN 0 ELSE 1 END;
    IF v_severity_rank < v_threshold THEN
      UPDATE public.petroleum_group_anomaly_escalations
         SET next_escalation_at=NULL,updated_at=p_now
       WHERE group_id=v_item.group_id AND anomaly_case_id=v_item.anomaly_case_id;
      CONTINUE;
    END IF;

    v_next_level := v_item.escalation_level + 1;
    v_next_at := CASE WHEN v_next_level < 3
      THEN p_now + (v_policy.escalation_delays_minutes[v_next_level+1] * interval '1 minute')
      ELSE NULL END;

    UPDATE public.petroleum_group_anomaly_escalations
       SET escalation_level=v_next_level,next_escalation_at=v_next_at,
           last_escalated_at=p_now,updated_at=p_now
     WHERE group_id=v_item.group_id AND anomaly_case_id=v_item.anomaly_case_id;

    IF v_policy.notify_in_app THEN
      INSERT INTO public.notification_inbox(
        user_id,company_id,station_id,fingerprint,title,message,severity,notification_type,action_path
      )
      SELECT m.user_id,v_anomaly.company_id,v_anomaly.station_id,
             'group-anomaly:'||v_item.group_id::text||':'||v_anomaly.id::text||':level-'||v_next_level||':'||m.user_id::text,
             'Group escalation: '||v_anomaly.title,
             coalesce(st.name,'Station')||' · group escalation level '||v_next_level||'. '
               ||v_anomaly.description||' Source-company teams retain responsibility for investigation and resolution.',
             v_anomaly.severity,'group_anomaly_escalation','/group-enterprise'
        FROM public.petroleum_group_members m
        LEFT JOIN public.stations st ON st.id=v_anomaly.station_id
       WHERE m.group_id=v_item.group_id AND m.status='active'
         AND (m.role IN ('GROUP_OWNER','GROUP_DIRECTOR')
              OR v_anomaly.company_id = ANY(coalesce(m.company_scope_ids,'{}'::uuid[])))
      ON CONFLICT (user_id,fingerprint) DO NOTHING;
      GET DIAGNOSTICS v_recipients = ROW_COUNT;
    ELSE
      v_recipients := 0;
    END IF;

    INSERT INTO public.petroleum_group_audit_events(
      group_id,actor_user_id,action,entity_type,entity_id,metadata
    ) VALUES (
      v_item.group_id,NULL,'GROUP_ANOMALY_ESCALATED','operational_anomaly_case',v_anomaly.id::text,
      jsonb_build_object('companyId',v_anomaly.company_id,'stationId',v_anomaly.station_id,
        'escalationLevel',v_next_level,'severity',v_anomaly.severity,'inboxRowsInserted',v_recipients)
    );
    v_escalated := v_escalated + 1;
  END LOOP;

  RETURN jsonb_build_object('scanned',v_scanned,'escalated',v_escalated,'processedAt',p_now);
END;
$$;

REVOKE ALL ON FUNCTION public.process_petroleum_group_anomaly_escalations(timestamptz,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.process_petroleum_group_anomaly_escalations(timestamptz,integer) TO service_role;
COMMENT ON FUNCTION public.process_petroleum_group_anomaly_escalations(timestamptz,integer) IS
  'Atomically advances due Group escalation clocks and inserts scoped inbox/audit records; source-company anomalies are read-only.';
