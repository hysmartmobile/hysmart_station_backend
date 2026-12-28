-- HySmart Station: allow Enterprise discussions before the customer creates its first branch.
-- A company may be evaluating HySmart or preparing a new network and therefore have 0 current branches.
-- This does not grant a subscription or change any trial / paid entitlement.

ALTER TABLE public.enterprise_subscription_requests
  DROP CONSTRAINT IF EXISTS enterprise_subscription_requests_branch_count_check;

ALTER TABLE public.enterprise_subscription_requests
  ADD CONSTRAINT enterprise_subscription_requests_branch_count_check
  CHECK (branch_count IS NULL OR branch_count >= 0);

CREATE OR REPLACE FUNCTION public.submit_enterprise_subscription_request(
  p_company_id uuid,
  p_actor_user_id uuid,
  p_branch_count integer DEFAULT NULL,
  p_requirements text DEFAULT NULL,
  p_customer_note text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_request_id uuid;
BEGIN
  IF p_actor_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.company_members
    WHERE company_id = p_company_id
      AND user_id = p_actor_user_id
      AND status = 'active'
      AND role IN ('COMPANY_OWNER', 'COMPANY_ADMIN')
  ) THEN
    RAISE EXCEPTION 'ENTERPRISE_COMPANY_ACCESS_DENIED';
  END IF;

  IF p_branch_count IS NOT NULL AND p_branch_count < 0 THEN
    RAISE EXCEPTION 'INVALID_ENTERPRISE_REQUEST';
  END IF;

  IF length(COALESCE(p_requirements, '')) > 5000
     OR length(COALESCE(p_customer_note, '')) > 2000 THEN
    RAISE EXCEPTION 'INVALID_ENTERPRISE_REQUEST';
  END IF;

  INSERT INTO public.enterprise_subscription_requests (
    company_id, requested_by, branch_count, requirements, customer_note
  )
  VALUES (
    p_company_id, p_actor_user_id, p_branch_count,
    NULLIF(trim(COALESCE(p_requirements, '')), ''),
    NULLIF(trim(COALESCE(p_customer_note, '')), '')
  )
  RETURNING id INTO v_request_id;

  INSERT INTO public.audit_events (
    company_id, actor_user_id, action, entity_type, entity_id, metadata
  )
  VALUES (
    p_company_id, p_actor_user_id, 'ENTERPRISE_REQUEST_SUBMITTED',
    'enterprise_subscription_request', v_request_id::text,
    jsonb_build_object('branchCount', p_branch_count)
  );

  RETURN jsonb_build_object('requestId', v_request_id, 'status', 'submitted');
END;
$$;

REVOKE ALL ON FUNCTION public.submit_enterprise_subscription_request(uuid, uuid, integer, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_enterprise_subscription_request(uuid, uuid, integer, text, text)
  TO service_role;

COMMENT ON FUNCTION public.submit_enterprise_subscription_request(uuid, uuid, integer, text, text)
  IS 'Creates a quote-only Enterprise discussion request for an active company owner/admin; zero existing branches is valid and grants no subscription entitlement.';
