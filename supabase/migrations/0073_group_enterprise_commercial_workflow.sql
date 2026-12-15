-- HySmart Station v2.31.0: negotiated Group Enterprise commercial workflow.
-- This is additive. Existing single-company Enterprise tables and RPCs are untouched.

CREATE TABLE IF NOT EXISTS public.group_enterprise_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requested_by uuid NOT NULL REFERENCES auth.users(id),
  source_company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  group_name text NOT NULL CHECK (length(trim(group_name)) BETWEEN 2 AND 180),
  legal_name text,
  requested_company_count integer NOT NULL CHECK (requested_company_count BETWEEN 2 AND 500),
  requested_station_count integer NOT NULL CHECK (requested_station_count BETWEEN 2 AND 5000),
  requirements text,
  customer_note text,
  status text NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','needs_information','approved_for_quote','rejected','quoted','closed')),
  admin_note text,
  reviewed_by uuid REFERENCES auth.users(id),
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS group_enterprise_requests_company_idx ON public.group_enterprise_requests(source_company_id,created_at DESC);
CREATE INDEX IF NOT EXISTS group_enterprise_requests_status_idx ON public.group_enterprise_requests(status,created_at DESC);

CREATE TABLE IF NOT EXISTS public.group_enterprise_quotes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL REFERENCES public.group_enterprise_requests(id) ON DELETE RESTRICT,
  quote_reference text NOT NULL UNIQUE,
  amount_naira integer NOT NULL CHECK (amount_naira > 0),
  company_limit integer NOT NULL CHECK (company_limit BETWEEN 2 AND 500),
  station_limit integer NOT NULL CHECK (station_limit BETWEEN 2 AND 5000),
  allocations jsonb NOT NULL DEFAULT '{}'::jsonb,
  scope text NOT NULL,
  payment_instructions text,
  accepted_payment_methods text[] NOT NULL DEFAULT ARRAY['bank_transfer','payment_proof']::text[],
  billing_period_months integer NOT NULL DEFAULT 1 CHECK (billing_period_months BETWEEN 1 AND 24),
  onboarding_terms text,
  support_terms text,
  renewal_terms text,
  expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sent','accepted','declined','revision_requested','expired','paid','activated','cancelled')),
  created_by uuid NOT NULL REFERENCES auth.users(id),
  sent_at timestamptz,
  responded_by uuid REFERENCES auth.users(id),
  responded_at timestamptz,
  response_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (jsonb_typeof(allocations) = 'object'),
  CHECK (accepted_payment_methods <@ ARRAY['paystack','bank_transfer','payment_proof']::text[])
);
CREATE INDEX IF NOT EXISTS group_enterprise_quotes_request_idx ON public.group_enterprise_quotes(request_id,created_at DESC);

CREATE TABLE IF NOT EXISTS public.group_enterprise_payment_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_id uuid NOT NULL REFERENCES public.group_enterprise_quotes(id) ON DELETE RESTRICT,
  submitted_by uuid NOT NULL REFERENCES auth.users(id),
  payment_method text NOT NULL CHECK (payment_method IN ('bank_transfer','payment_proof','paystack')),
  amount_naira integer NOT NULL CHECK (amount_naira > 0),
  payment_reference text,
  paid_at timestamptz,
  proof_path text,
  paystack_reference text UNIQUE,
  paystack_transaction_id text,
  status text NOT NULL DEFAULT 'submitted' CHECK (status IN ('pending','submitted','verified','rejected')),
  rejection_reason text,
  reviewed_by uuid REFERENCES auth.users(id),
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((payment_method <> 'payment_proof') OR proof_path IS NOT NULL),
  CHECK ((payment_method <> 'bank_transfer') OR payment_reference IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS group_enterprise_payments_quote_idx ON public.group_enterprise_payment_submissions(quote_id,created_at DESC);

-- Existing company owners/directors must explicitly consent before a company is linked.
CREATE TABLE IF NOT EXISTS public.petroleum_group_company_link_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES public.petroleum_groups(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  requested_by uuid NOT NULL REFERENCES auth.users(id),
  company_owner_user_id uuid NOT NULL REFERENCES auth.users(id),
  station_limit integer NOT NULL CHECK (station_limit >= 1),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
  response_note text,
  responded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(group_id,company_id)
);
CREATE INDEX IF NOT EXISTS petroleum_group_link_requests_owner_idx ON public.petroleum_group_company_link_requests(company_owner_user_id,status,created_at DESC);

ALTER TABLE public.group_enterprise_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.group_enterprise_quotes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.group_enterprise_payment_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.petroleum_group_company_link_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.group_enterprise_requests,public.group_enterprise_quotes,public.group_enterprise_payment_submissions,public.petroleum_group_company_link_requests FROM anon,authenticated;
GRANT SELECT,INSERT,UPDATE ON public.group_enterprise_requests,public.group_enterprise_quotes,public.group_enterprise_payment_submissions,public.petroleum_group_company_link_requests TO service_role;

-- Transactional activation: only a quote accepted by the customer and linked to a
-- verified payment can create an active group workspace and subscription.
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
  IF v_quote.status='activated' THEN
    SELECT id INTO v_group_id FROM public.petroleum_groups WHERE created_by=p_actor_user_id AND legal_name=(SELECT legal_name FROM public.group_enterprise_requests WHERE id=v_quote.request_id) ORDER BY created_at DESC LIMIT 1;
    RETURN jsonb_build_object('alreadyProcessed',true,'groupId',v_group_id);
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
  UPDATE public.group_enterprise_quotes SET status='activated' WHERE id=p_quote_id;
  UPDATE public.group_enterprise_requests SET status='closed',updated_at=now() WHERE id=v_request.id;
  INSERT INTO public.petroleum_group_audit_events(group_id,actor_user_id,action,entity_type,entity_id,metadata)
    VALUES(v_group_id,p_actor_user_id,'GROUP_ENTERPRISE_ACTIVATED','group',v_group_id::text,
      jsonb_build_object('quoteId',p_quote_id,'companyLimit',v_quote.company_limit,'stationLimit',v_quote.station_limit,'amountNaira',v_quote.amount_naira));
  RETURN jsonb_build_object('alreadyProcessed',false,'groupId',v_group_id,'status','active','companyLimit',v_quote.company_limit,'stationLimit',v_quote.station_limit,'periodEnd',v_period_end);
END $$;
REVOKE ALL ON FUNCTION public.activate_group_enterprise_quote(uuid,uuid,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.activate_group_enterprise_quote(uuid,uuid,timestamptz) TO service_role;

COMMENT ON TABLE public.group_enterprise_requests IS 'Negotiated Group Enterprise requests; separate from single-company Enterprise requests.';
COMMENT ON TABLE public.group_enterprise_quotes IS 'Exact negotiated group company/station capacity and commercial terms.';
COMMENT ON TABLE public.petroleum_group_company_link_requests IS 'Explicit consent workflow before an existing company tenant joins a group.';
