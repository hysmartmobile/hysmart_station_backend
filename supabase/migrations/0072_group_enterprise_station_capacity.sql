-- HySmart Station v2.31.0 — enforce Group Enterprise capacity at branch creation.
-- Single-company trial and paid plan behavior is retained unchanged.
CREATE OR REPLACE FUNCTION public.create_station_for_owner(
  p_actor_user_id uuid,
  p_company_id uuid,
  p_name text,
  p_address text
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE
  v_station public.stations%ROWTYPE;
  v_sub public.company_subscriptions%ROWTYPE;
  v_trial_ends_at timestamptz;
  v_trial_active boolean := false;
  v_count integer := 0;
  v_name text := trim(p_name);
  v_address text := trim(p_address);
  v_group_id uuid;
  v_group_sub public.petroleum_group_subscriptions%ROWTYPE;
  v_company_allocation integer;
  v_group_station_count integer;
  v_group_status text;
BEGIN
  IF p_actor_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.company_members
    WHERE company_id=p_company_id AND user_id=p_actor_user_id AND status='active'
      AND role IN ('COMPANY_OWNER','COMPANY_DIRECTOR')
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN: only an active company owner or director can create branches';
  END IF;
  IF length(v_name)<2 OR length(v_name)>120 OR length(v_address)<2 OR length(v_address)>240 THEN
    RAISE EXCEPTION 'INVALID_STATION_DETAILS';
  END IF;

  -- Lock the company row first, serializing branch creation for this company.
  SELECT trial_ends_at INTO v_trial_ends_at
    FROM public.companies WHERE id=p_company_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'COMPANY_NOT_FOUND'; END IF;
  -- Resolve group tenancy before applying the single-company subscription gate.
  SELECT gc.group_id,gc.station_limit INTO v_group_id,v_company_allocation
    FROM public.petroleum_group_companies gc
    WHERE gc.company_id=p_company_id AND gc.status='active';

  IF v_group_id IS NOT NULL THEN
    SELECT status INTO v_group_status FROM public.petroleum_groups WHERE id=v_group_id FOR UPDATE;
    IF v_group_status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'GROUP_NOT_ACTIVE: the Group Enterprise workspace is not active';
    END IF;
    SELECT * INTO v_group_sub FROM public.petroleum_group_subscriptions
      WHERE group_id=v_group_id AND status='active' AND current_period_end > now() FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'GROUP_SUBSCRIPTION_REQUIRED: the group's subscription is not active';
    END IF;
    SELECT count(*) INTO v_count FROM public.stations WHERE company_id=p_company_id AND status='active';
    IF v_count >= v_company_allocation THEN
      RAISE EXCEPTION 'GROUP_COMPANY_STATION_LIMIT_REACHED: this company has reached its agreed station allocation';
    END IF;
    SELECT count(*) INTO v_group_station_count
      FROM public.stations s
      JOIN public.petroleum_group_companies gc ON gc.company_id=s.company_id
      WHERE gc.group_id=v_group_id AND gc.status='active' AND s.status='active';
    IF v_group_station_count >= v_group_sub.station_limit THEN
      RAISE EXCEPTION 'GROUP_STATION_LIMIT_REACHED: the group has reached its total agreed station capacity';
    END IF;
  ELSE
    -- Existing standalone company trial and subscription rules are unchanged.
    v_trial_active := v_trial_ends_at IS NOT NULL AND v_trial_ends_at > now();
    IF NOT v_trial_active THEN
      SELECT * INTO v_sub FROM public.company_subscriptions WHERE company_id=p_company_id FOR UPDATE;
      IF NOT FOUND OR v_sub.status <> 'active' OR v_sub.current_period_end IS NULL OR v_sub.current_period_end <= now() THEN
        RAISE EXCEPTION 'SUBSCRIPTION_REQUIRED: activate the company paid plan to create branches';
      END IF;
      SELECT count(*) INTO v_count FROM public.stations WHERE company_id=p_company_id AND status='active';
      IF v_count >= v_sub.branch_limit THEN
        RAISE EXCEPTION 'BRANCH_LIMIT_REACHED: the company subscribed station capacity has been reached';
      END IF;
    ELSE
      SELECT count(*) INTO v_count FROM public.stations WHERE company_id=p_company_id AND status='active';
      IF v_count >= 1 THEN
        RAISE EXCEPTION 'TRIAL_BRANCH_LIMIT_REACHED: the seven-day trial permits one filling station only';
      END IF;
    END IF;
  END IF;

  INSERT INTO public.stations(company_id,name,address,created_by)
    VALUES(p_company_id,v_name,v_address,p_actor_user_id)
    RETURNING * INTO v_station;
  INSERT INTO public.audit_events(company_id,station_id,actor_user_id,action,entity_type,entity_id,metadata)
    VALUES(p_company_id,v_station.id,p_actor_user_id,'STATION_CREATED','station',v_station.id::text,
      jsonb_build_object('name',v_station.name,'trialCreation',v_trial_active,
        'plan',CASE WHEN v_group_id IS NOT NULL THEN 'group_enterprise' WHEN v_trial_active THEN 'trial' ELSE v_sub.plan END,
        'groupId',v_group_id,'groupStationLimit',v_company_allocation,
        'actorRole',(SELECT role FROM public.company_members WHERE company_id=p_company_id AND user_id=p_actor_user_id AND status='active')));
  IF v_group_id IS NOT NULL THEN
    INSERT INTO public.petroleum_group_audit_events(group_id,actor_user_id,action,entity_type,entity_id,metadata)
      VALUES(v_group_id,p_actor_user_id,'GROUP_STATION_CREATED','station',v_station.id::text,
        jsonb_build_object('companyId',p_company_id,'stationName',v_station.name));
  END IF;
  RETURN jsonb_build_object('id',v_station.id,'company_id',v_station.company_id,'name',v_station.name,
    'address',v_station.address,'status',v_station.status,'created_at',v_station.created_at);
END $$;
REVOKE ALL ON FUNCTION public.create_station_for_owner(uuid,uuid,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.create_station_for_owner(uuid,uuid,text,text) TO service_role;
