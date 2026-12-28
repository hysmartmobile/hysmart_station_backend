-- Atomic company-owner consent and group-capacity allocation.
CREATE OR REPLACE FUNCTION public.approve_petroleum_group_company_link_request(
  p_request_id uuid, p_actor_user_id uuid, p_response_note text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_request public.petroleum_group_company_link_requests%ROWTYPE;
        v_subscription public.petroleum_group_subscriptions%ROWTYPE;
        v_company_count integer; v_allocated integer; v_station_count integer; v_link_id uuid;
BEGIN
  SELECT * INTO v_request FROM public.petroleum_group_company_link_requests WHERE id=p_request_id FOR UPDATE;
  IF NOT FOUND OR v_request.status<>'pending' THEN RAISE EXCEPTION 'GROUP_LINK_REQUEST_NOT_PENDING'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.company_members cm WHERE cm.company_id=v_request.company_id
    AND cm.user_id=p_actor_user_id AND cm.status='active' AND cm.role IN ('COMPANY_OWNER','COMPANY_DIRECTOR')) THEN
    RAISE EXCEPTION 'COMPANY_OWNER_CONSENT_REQUIRED';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.petroleum_groups WHERE id=v_request.group_id AND status='active') THEN RAISE EXCEPTION 'GROUP_NOT_ACTIVE'; END IF;
  SELECT * INTO v_subscription FROM public.petroleum_group_subscriptions
    WHERE group_id=v_request.group_id AND status='active' AND current_period_end>now() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'GROUP_SUBSCRIPTION_INACTIVE'; END IF;
  SELECT count(*),coalesce(sum(station_limit),0) INTO v_company_count,v_allocated
    FROM public.petroleum_group_companies WHERE group_id=v_request.group_id AND status='active';
  IF v_company_count>=v_subscription.company_limit THEN RAISE EXCEPTION 'GROUP_COMPANY_LIMIT_REACHED'; END IF;
  IF v_allocated+v_request.station_limit>v_subscription.station_limit THEN RAISE EXCEPTION 'GROUP_STATION_LIMIT_REACHED'; END IF;
  SELECT count(*) INTO v_station_count FROM public.stations WHERE company_id=v_request.company_id AND status='active';
  IF v_station_count>v_request.station_limit THEN RAISE EXCEPTION 'COMPANY_HAS_TOO_MANY_STATIONS'; END IF;
  INSERT INTO public.petroleum_group_companies(group_id,company_id,status,station_limit,linked_by)
    VALUES(v_request.group_id,v_request.company_id,'active',v_request.station_limit,p_actor_user_id)
    RETURNING id INTO v_link_id;
  UPDATE public.petroleum_group_company_link_requests SET status='approved',response_note=left(coalesce(p_response_note,''),1000),responded_at=now()
    WHERE id=v_request.id;
  INSERT INTO public.petroleum_group_audit_events(group_id,actor_user_id,action,entity_type,entity_id,metadata)
    VALUES(v_request.group_id,p_actor_user_id,'COMPANY_LINK_APPROVED','company',v_request.company_id::text,
      jsonb_build_object('stationLimit',v_request.station_limit,'linkRequestId',v_request.id,'linkId',v_link_id));
  RETURN jsonb_build_object('requestId',v_request.id,'linkId',v_link_id,'companyId',v_request.company_id,'status','approved','stationLimit',v_request.station_limit);
END $$;
REVOKE ALL ON FUNCTION public.approve_petroleum_group_company_link_request(uuid,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.approve_petroleum_group_company_link_request(uuid,uuid,text) TO service_role;
