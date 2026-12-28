-- Atomic Platform Admin group suspend/reopen/close operation.
CREATE OR REPLACE FUNCTION public.set_petroleum_group_admin_status(
  p_group_id uuid,p_actor_user_id uuid,p_status text,p_note text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_group public.petroleum_groups%ROWTYPE; v_subscription public.petroleum_group_subscriptions%ROWTYPE; v_subscription_status text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.creator_admins WHERE user_id=p_actor_user_id AND active=true) THEN
    RAISE EXCEPTION 'GROUP_PLATFORM_ADMIN_REQUIRED';
  END IF;
  IF p_status NOT IN ('active','suspended','closed') OR length(trim(coalesce(p_note,'')))<3 THEN RAISE EXCEPTION 'INVALID_GROUP_STATUS_CHANGE'; END IF;
  SELECT * INTO v_group FROM public.petroleum_groups WHERE id=p_group_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'GROUP_NOT_FOUND'; END IF;
  IF v_group.status='closed' AND p_status<>'closed' THEN RAISE EXCEPTION 'GROUP_CLOSED_PERMANENTLY'; END IF;
  UPDATE public.petroleum_groups SET status=p_status,updated_at=now() WHERE id=p_group_id;
  SELECT * INTO v_subscription FROM public.petroleum_group_subscriptions WHERE group_id=p_group_id FOR UPDATE;
  IF FOUND THEN
    IF p_status='suspended' THEN UPDATE public.petroleum_group_subscriptions SET status='suspended',updated_at=now() WHERE group_id=p_group_id;
    ELSIF p_status='closed' THEN UPDATE public.petroleum_group_subscriptions SET status='cancelled',updated_at=now() WHERE group_id=p_group_id;
    ELSIF p_status='active' AND v_subscription.current_period_end>now() THEN UPDATE public.petroleum_group_subscriptions SET status='active',updated_at=now() WHERE group_id=p_group_id;
    END IF;
    SELECT status INTO v_subscription_status FROM public.petroleum_group_subscriptions WHERE group_id=p_group_id;
  END IF;
  INSERT INTO public.petroleum_group_audit_events(group_id,actor_user_id,action,entity_type,entity_id,metadata)
    VALUES(p_group_id,p_actor_user_id,'GROUP_STATUS_'||upper(p_status),'group',p_group_id::text,jsonb_build_object('note',p_note,'subscriptionStatus',v_subscription_status));
  RETURN jsonb_build_object('groupId',p_group_id,'status',p_status,'subscriptionStatus',v_subscription_status,'operationalAccess',(p_status='active' AND v_subscription_status='active'));
END $$;
REVOKE ALL ON FUNCTION public.set_petroleum_group_admin_status(uuid,uuid,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.set_petroleum_group_admin_status(uuid,uuid,text,text) TO service_role;
