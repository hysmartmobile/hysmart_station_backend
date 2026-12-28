-- Group Enterprise renewals and one live payment per quotation.
ALTER TABLE public.group_enterprise_requests
  ADD COLUMN IF NOT EXISTS renewal_group_id uuid REFERENCES public.petroleum_groups(id) ON DELETE RESTRICT;

CREATE UNIQUE INDEX IF NOT EXISTS group_enterprise_one_open_payment_per_quote
  ON public.group_enterprise_payment_submissions(quote_id)
  WHERE status IN ('pending','submitted','verified');

CREATE OR REPLACE FUNCTION public.activate_group_enterprise_quote(
  p_quote_id uuid, p_actor_user_id uuid, p_period_start timestamptz DEFAULT now()
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_quote public.group_enterprise_quotes%ROWTYPE; v_request public.group_enterprise_requests%ROWTYPE;
        v_payment public.group_enterprise_payment_submissions%ROWTYPE; v_group_id uuid; v_period_start timestamptz;
        v_period_end timestamptz; v_group public.petroleum_groups%ROWTYPE; v_subscription public.petroleum_group_subscriptions%ROWTYPE;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.creator_admins WHERE user_id=p_actor_user_id AND active=true) THEN
    RAISE EXCEPTION 'GROUP_PLATFORM_ADMIN_REQUIRED';
  END IF;
  SELECT * INTO v_quote FROM public.group_enterprise_quotes WHERE id=p_quote_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'GROUP_QUOTE_NOT_FOUND'; END IF;
  IF v_quote.activated_group_id IS NOT NULL THEN
    RETURN jsonb_build_object('alreadyProcessed',true,'groupId',v_quote.activated_group_id);
  END IF;
  IF v_quote.status NOT IN ('accepted','paid') THEN RAISE EXCEPTION 'GROUP_QUOTE_NOT_ACCEPTED_OR_EXPIRED'; END IF;
  SELECT * INTO v_request FROM public.group_enterprise_requests WHERE id=v_quote.request_id FOR UPDATE;
  SELECT * INTO v_payment FROM public.group_enterprise_payment_submissions WHERE quote_id=p_quote_id AND status='verified' ORDER BY reviewed_at DESC LIMIT 1;
  IF NOT FOUND OR v_payment.amount_naira <> v_quote.amount_naira THEN RAISE EXCEPTION 'GROUP_PAYMENT_NOT_VERIFIED'; END IF;
  IF v_quote.expires_at <= now() AND v_payment.created_at > v_quote.expires_at THEN RAISE EXCEPTION 'GROUP_QUOTE_NOT_ACCEPTED_OR_EXPIRED'; END IF;
  IF v_quote.company_limit < 2 OR v_quote.station_limit < 2 THEN RAISE EXCEPTION 'INVALID_GROUP_CAPACITY'; END IF;
  v_period_start := p_period_start;
  IF v_request.renewal_group_id IS NOT NULL THEN
    v_group_id := v_request.renewal_group_id;
    SELECT * INTO v_group FROM public.petroleum_groups WHERE id=v_group_id FOR UPDATE;
    IF NOT FOUND OR v_group.status<>'active' THEN RAISE EXCEPTION 'GROUP_NOT_ACTIVE'; END IF;
    SELECT * INTO v_subscription FROM public.petroleum_group_subscriptions WHERE group_id=v_group_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'GROUP_SUBSCRIPTION_NOT_FOUND'; END IF;
    IF v_subscription.current_period_end IS NOT NULL AND v_subscription.current_period_end>v_period_start THEN
      v_period_start := v_subscription.current_period_end;
    END IF;
    v_period_end := v_period_start + make_interval(months => v_quote.billing_period_months);
    UPDATE public.petroleum_group_subscriptions SET status='active',amount_naira=v_quote.amount_naira,
      company_limit=v_quote.company_limit,station_limit=v_quote.station_limit,current_period_start=v_period_start,
      current_period_end=v_period_end,accepted_quote_id=p_quote_id,activated_by=p_actor_user_id,activated_at=now(),updated_at=now()
      WHERE group_id=v_group_id;
    UPDATE public.group_enterprise_quotes SET status='activated',activated_group_id=v_group_id WHERE id=p_quote_id;
    UPDATE public.group_enterprise_requests SET status='closed',updated_at=now() WHERE id=v_request.id;
    INSERT INTO public.petroleum_group_audit_events(group_id,actor_user_id,action,entity_type,entity_id,metadata)
      VALUES(v_group_id,p_actor_user_id,'GROUP_ENTERPRISE_RENEWED','subscription',v_subscription.id::text,
        jsonb_build_object('quoteId',p_quote_id,'companyLimit',v_quote.company_limit,'stationLimit',v_quote.station_limit,'amountNaira',v_quote.amount_naira,'periodEnd',v_period_end));
    RETURN jsonb_build_object('alreadyProcessed',false,'renewed',true,'groupId',v_group_id,'status','active','companyLimit',v_quote.company_limit,'stationLimit',v_quote.station_limit,'periodEnd',v_period_end);
  END IF;

  v_period_end := v_period_start + make_interval(months => v_quote.billing_period_months);
  INSERT INTO public.petroleum_groups(name,legal_name,status,created_by)
    VALUES(v_request.group_name,v_request.legal_name,'active',v_request.requested_by) RETURNING id INTO v_group_id;
  INSERT INTO public.petroleum_group_members(group_id,user_id,role,status)
    VALUES(v_group_id,v_request.requested_by,'GROUP_OWNER','active');
  INSERT INTO public.petroleum_group_subscriptions(group_id,status,amount_naira,company_limit,station_limit,current_period_start,current_period_end,accepted_quote_id,activated_by,activated_at)
    VALUES(v_group_id,'active',v_quote.amount_naira,v_quote.company_limit,v_quote.station_limit,v_period_start,v_period_end,p_quote_id,p_actor_user_id,now());
  UPDATE public.group_enterprise_quotes SET status='activated',activated_group_id=v_group_id WHERE id=p_quote_id;
  UPDATE public.group_enterprise_requests SET status='closed',updated_at=now() WHERE id=v_request.id;
  INSERT INTO public.petroleum_group_audit_events(group_id,actor_user_id,action,entity_type,entity_id,metadata)
    VALUES(v_group_id,p_actor_user_id,'GROUP_ENTERPRISE_ACTIVATED','group',v_group_id::text,
      jsonb_build_object('quoteId',p_quote_id,'companyLimit',v_quote.company_limit,'stationLimit',v_quote.station_limit,'amountNaira',v_quote.amount_naira));
  RETURN jsonb_build_object('alreadyProcessed',false,'renewed',false,'groupId',v_group_id,'status','active','companyLimit',v_quote.company_limit,'stationLimit',v_quote.station_limit,'periodEnd',v_period_end);
END $$;
REVOKE ALL ON FUNCTION public.activate_group_enterprise_quote(uuid,uuid,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.activate_group_enterprise_quote(uuid,uuid,timestamptz) TO service_role;
