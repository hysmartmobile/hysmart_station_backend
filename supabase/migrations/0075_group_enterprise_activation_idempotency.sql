-- Stable activation pointer prevents duplicate group workspaces on retries.
ALTER TABLE public.group_enterprise_quotes
  ADD COLUMN IF NOT EXISTS activated_group_id uuid REFERENCES public.petroleum_groups(id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX IF NOT EXISTS group_enterprise_quotes_activated_group_unique
  ON public.group_enterprise_quotes(activated_group_id) WHERE activated_group_id IS NOT NULL;
CREATE OR REPLACE FUNCTION public.activate_group_enterprise_quote(
  p_quote_id uuid, p_actor_user_id uuid, p_period_start timestamptz DEFAULT now()
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_quote public.group_enterprise_quotes%ROWTYPE; v_request public.group_enterprise_requests%ROWTYPE;
        v_payment public.group_enterprise_payment_submissions%ROWTYPE; v_group_id uuid; v_period_end timestamptz;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.creator_admins WHERE user_id=p_actor_user_id AND active=true) THEN
    RAISE EXCEPTION 'GROUP_PLATFORM_ADMIN_REQUIRED';
  END IF;
  SELECT * INTO v_quote FROM public.group_enterprise_quotes WHERE id=p_quote_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'GROUP_QUOTE_NOT_FOUND'; END IF;
  IF v_quote.activated_group_id IS NOT NULL THEN
    RETURN jsonb_build_object('alreadyProcessed',true,'groupId',v_quote.activated_group_id);
  END IF;
  IF v_quote.status NOT IN ('accepted','paid') OR v_quote.expires_at <= now() THEN RAISE EXCEPTION 'GROUP_QUOTE_NOT_ACCEPTED_OR_EXPIRED'; END IF;
  SELECT * INTO v_request FROM public.group_enterprise_requests WHERE id=v_quote.request_id FOR UPDATE;
  SELECT * INTO v_payment FROM public.group_enterprise_payment_submissions WHERE quote_id=p_quote_id AND status='verified' ORDER BY reviewed_at DESC LIMIT 1;
  IF NOT FOUND OR v_payment.amount_naira <> v_quote.amount_naira THEN RAISE EXCEPTION 'GROUP_PAYMENT_NOT_VERIFIED'; END IF;
  IF v_quote.company_limit < 2 OR v_quote.station_limit < 2 THEN RAISE EXCEPTION 'INVALID_GROUP_CAPACITY'; END IF;
  v_period_end := p_period_start + make_interval(months => v_quote.billing_period_months);
  INSERT INTO public.petroleum_groups(name,legal_name,status,created_by)
    VALUES(v_request.group_name,v_request.legal_name,'active',v_request.requested_by) RETURNING id INTO v_group_id;
  INSERT INTO public.petroleum_group_members(group_id,user_id,role,status)
    VALUES(v_group_id,v_request.requested_by,'GROUP_OWNER','active');
  INSERT INTO public.petroleum_group_subscriptions(group_id,status,amount_naira,company_limit,station_limit,current_period_start,current_period_end,accepted_quote_id,activated_by,activated_at)
    VALUES(v_group_id,'active',v_quote.amount_naira,v_quote.company_limit,v_quote.station_limit,p_period_start,v_period_end,p_quote_id,p_actor_user_id,now());
  UPDATE public.group_enterprise_quotes SET status='activated',activated_group_id=v_group_id WHERE id=p_quote_id;
  UPDATE public.group_enterprise_requests SET status='closed',updated_at=now() WHERE id=v_request.id;
  INSERT INTO public.petroleum_group_audit_events(group_id,actor_user_id,action,entity_type,entity_id,metadata)
    VALUES(v_group_id,p_actor_user_id,'GROUP_ENTERPRISE_ACTIVATED','group',v_group_id::text,
      jsonb_build_object('quoteId',p_quote_id,'companyLimit',v_quote.company_limit,'stationLimit',v_quote.station_limit,'amountNaira',v_quote.amount_naira));
  RETURN jsonb_build_object('alreadyProcessed',false,'groupId',v_group_id,'status','active','companyLimit',v_quote.company_limit,'stationLimit',v_quote.station_limit,'periodEnd',v_period_end);
END $$;
REVOKE ALL ON FUNCTION public.activate_group_enterprise_quote(uuid,uuid,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.activate_group_enterprise_quote(uuid,uuid,timestamptz) TO service_role;
