-- HySmart Station v2.40.0: Enterprise licence terms, multi-year activation and perpetual maintenance foundation.
-- Additive migration. Existing Starter/Multi-Branch prices and Group Enterprise records are untouched.

ALTER TABLE public.enterprise_commercial_quotes
  ADD COLUMN IF NOT EXISTS commercial_option text NOT NULL DEFAULT 'monthly',
  ADD COLUMN IF NOT EXISTS licence_term_months integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS managed_services_included boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS annual_maintenance_naira integer,
  ADD COLUMN IF NOT EXISTS confidential_quote boolean NOT NULL DEFAULT false;

ALTER TABLE public.enterprise_commercial_quotes
  DROP CONSTRAINT IF EXISTS enterprise_commercial_option_check;
ALTER TABLE public.enterprise_commercial_quotes
  ADD CONSTRAINT enterprise_commercial_option_check CHECK (
    (commercial_option='monthly' AND licence_term_months=1 AND managed_services_included=true AND annual_maintenance_naira IS NULL AND confidential_quote=false)
    OR (commercial_option='five_year' AND licence_term_months=60 AND managed_services_included=true AND annual_maintenance_naira IS NULL AND confidential_quote=false)
    OR (commercial_option='perpetual' AND licence_term_months=0 AND managed_services_included=false AND annual_maintenance_naira=1500000 AND confidential_quote=true)
  );

ALTER TABLE public.enterprise_subscription_quotes
  ADD COLUMN IF NOT EXISTS commercial_option text NOT NULL DEFAULT 'monthly',
  ADD COLUMN IF NOT EXISTS licence_term_months integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS managed_services_included boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS annual_maintenance_naira integer,
  ADD COLUMN IF NOT EXISTS confidential_quote boolean NOT NULL DEFAULT false;
ALTER TABLE public.enterprise_subscription_quotes
  DROP CONSTRAINT IF EXISTS enterprise_subscription_quotes_branch_limit_check;
ALTER TABLE public.enterprise_subscription_quotes
  ADD CONSTRAINT enterprise_subscription_quotes_branch_limit_check CHECK (branch_limit BETWEEN 6 AND 1000);
ALTER TABLE public.enterprise_subscription_quotes
  DROP CONSTRAINT IF EXISTS enterprise_subscription_quotes_commercial_option_check;
ALTER TABLE public.enterprise_subscription_quotes
  ADD CONSTRAINT enterprise_subscription_quotes_commercial_option_check CHECK (
    (commercial_option='monthly' AND licence_term_months=1 AND managed_services_included=true AND annual_maintenance_naira IS NULL AND confidential_quote=false)
    OR (commercial_option='five_year' AND licence_term_months=60 AND managed_services_included=true AND annual_maintenance_naira IS NULL AND confidential_quote=false)
    OR (commercial_option='perpetual' AND licence_term_months=0 AND managed_services_included=false AND annual_maintenance_naira=1500000 AND confidential_quote=true)
  );

ALTER TABLE public.company_subscriptions
  ADD COLUMN IF NOT EXISTS commercial_option text,
  ADD COLUMN IF NOT EXISTS licence_term_months integer,
  ADD COLUMN IF NOT EXISTS perpetual_licence boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS managed_services_included boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS annual_maintenance_naira integer,
  ADD COLUMN IF NOT EXISTS annual_maintenance_due_at timestamptz,
  ADD COLUMN IF NOT EXISTS annual_maintenance_status text NOT NULL DEFAULT 'not_applicable';
ALTER TABLE public.company_subscriptions
  DROP CONSTRAINT IF EXISTS company_subscriptions_enterprise_commercial_option_check;
ALTER TABLE public.company_subscriptions
  ADD CONSTRAINT company_subscriptions_enterprise_commercial_option_check CHECK (
    commercial_option IS NULL OR
    (commercial_option='monthly' AND licence_term_months=1 AND perpetual_licence=false AND managed_services_included=true AND annual_maintenance_naira IS NULL)
    OR (commercial_option='five_year' AND licence_term_months=60 AND perpetual_licence=false AND managed_services_included=true AND annual_maintenance_naira IS NULL)
    OR (commercial_option='perpetual' AND licence_term_months=0 AND perpetual_licence=true AND managed_services_included=false AND annual_maintenance_naira=1500000)
  );
ALTER TABLE public.company_subscriptions
  DROP CONSTRAINT IF EXISTS company_subscriptions_maintenance_status_check;
ALTER TABLE public.company_subscriptions
  ADD CONSTRAINT company_subscriptions_maintenance_status_check CHECK (annual_maintenance_status IN ('not_applicable','included','not_due','due','pending_verification','past_due','paid'));

-- Preserve existing commercial activation history while recording the exact licence type.
CREATE TABLE IF NOT EXISTS public.enterprise_maintenance_invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  invoice_reference text NOT NULL UNIQUE,
  amount_naira integer NOT NULL CHECK (amount_naira=1500000),
  service_period_start timestamptz NOT NULL,
  service_period_end timestamptz NOT NULL,
  due_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'due' CHECK (status IN ('due','submitted','verified','rejected','paid','cancelled')),
  payment_method text CHECK (payment_method IN ('bank_transfer','payment_proof')),
  payment_reference text,
  proof_path text,
  submitted_by uuid REFERENCES auth.users(id) ON DELETE RESTRICT,
  paid_at timestamptz,
  verified_by uuid REFERENCES auth.users(id) ON DELETE RESTRICT,
  verified_at timestamptz,
  review_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (service_period_end > service_period_start)
);
CREATE INDEX IF NOT EXISTS enterprise_maintenance_invoices_company_idx
  ON public.enterprise_maintenance_invoices(company_id, created_at DESC);
ALTER TABLE public.enterprise_maintenance_invoices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.enterprise_maintenance_invoices FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.enterprise_maintenance_invoices TO service_role;

-- Expand negotiated Enterprise capacity for 20+ branch networks. The quoted capacity remains exact.
DO $$
DECLARE r record; v_def text; v_new text;
BEGIN
  FOR r IN SELECT p.oid::regprocedure AS signature FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname='create_enterprise_commercial_quote'
  LOOP
    v_def:=pg_get_functiondef(r.signature);
    v_new:=replace(v_def,'p_branch_limit > 20','p_branch_limit > 1000');
    IF v_new=v_def THEN
      IF position('p_branch_limit > 20' in v_def)>0 THEN RAISE EXCEPTION 'ENTERPRISE_QUOTE_CAPACITY_PATCH_FAILED'; END IF;
    ELSE EXECUTE v_new; END IF;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.guard_company_subscription_branch_capacity()
RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
DECLARE v_active_branches integer;
BEGIN
  IF NEW.plan='starter' AND NEW.branch_limit<>1 THEN
    RAISE EXCEPTION 'STARTER_BRANCH_LIMIT_INVALID: Starter permits exactly one filling station';
  ELSIF NEW.plan='multi' AND NEW.branch_limit<>5 THEN
    RAISE EXCEPTION 'MULTI_BRANCH_LIMIT_INVALID: Multi-Branch permits up to five filling stations';
  ELSIF NEW.plan='enterprise' AND (NEW.branch_limit IS NULL OR NEW.branch_limit NOT BETWEEN 6 AND 1000) THEN
    RAISE EXCEPTION 'ENTERPRISE_BRANCH_LIMIT_INVALID: Enterprise capacity must match the negotiated quotation';
  ELSIF NEW.plan NOT IN ('starter','multi','enterprise') THEN
    RAISE EXCEPTION 'INVALID_SUBSCRIPTION_PLAN';
  END IF;
  IF NEW.status='active' THEN
    PERFORM 1 FROM public.companies WHERE id=NEW.company_id FOR UPDATE;
    SELECT count(*) INTO v_active_branches FROM public.stations WHERE company_id=NEW.company_id AND status='active';
    IF v_active_branches > NEW.branch_limit THEN
      RAISE EXCEPTION 'ACTIVE_BRANCHES_EXCEED_SUBSCRIPTION_CAPACITY: active branch count exceeds the accepted quotation capacity';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- Re-open the existing v2 capacity range without changing its monthly contract semantics.
CREATE OR REPLACE FUNCTION public.create_enterprise_commercial_quote_v2(
  p_request_id uuid,p_actor_user_id uuid,p_quote_reference text,p_amount_naira integer,
  p_branch_limit integer,p_scope text,p_payment_instructions text,p_expires_at timestamptz,
  p_accepted_payment_methods text[],p_billing_period_months integer,p_renewal_terms text,
  p_onboarding_terms text,p_support_terms text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_result jsonb; v_quote_id uuid;
BEGIN
  IF p_branch_limit IS NULL OR p_branch_limit NOT BETWEEN 6 AND 1000 THEN RAISE EXCEPTION 'ENTERPRISE_BRANCH_CAPACITY_INVALID'; END IF;
  IF p_accepted_payment_methods IS NULL OR cardinality(p_accepted_payment_methods) NOT BETWEEN 1 AND 3
     OR NOT (p_accepted_payment_methods <@ ARRAY['paystack','bank_transfer','payment_proof']::text[])
     OR p_billing_period_months IS DISTINCT FROM 1
     OR NULLIF(trim(COALESCE(p_renewal_terms,'')),'') IS NULL
     OR NULLIF(trim(COALESCE(p_onboarding_terms,'')),'') IS NULL
     OR NULLIF(trim(COALESCE(p_support_terms,'')),'') IS NULL
     OR length(p_renewal_terms)>1000 OR length(p_onboarding_terms)>2000 OR length(p_support_terms)>2000 THEN
    RAISE EXCEPTION 'INVALID_ENTERPRISE_QUOTE_TERMS';
  END IF;
  IF 'bank_transfer'=ANY(p_accepted_payment_methods)
     AND (NULLIF(trim(COALESCE(p_payment_instructions,'')),'') IS NULL OR length(trim(p_payment_instructions))<10
       OR lower(trim(p_payment_instructions)) IN ('nil','nill','none','n/a','na','tbd','to be confirmed')) THEN
    RAISE EXCEPTION 'ENTERPRISE_BANK_INSTRUCTIONS_REQUIRED';
  END IF;
  v_result:=public.create_enterprise_commercial_quote(p_request_id,p_actor_user_id,p_quote_reference,p_amount_naira,
    p_branch_limit,p_scope,p_payment_instructions,p_expires_at);
  v_quote_id:=(v_result->>'quoteId')::uuid;
  UPDATE public.enterprise_commercial_quotes SET accepted_payment_methods=p_accepted_payment_methods,
    billing_period_months=1,renewal_terms=trim(p_renewal_terms),onboarding_terms=trim(p_onboarding_terms),
    support_terms=trim(p_support_terms) WHERE id=v_quote_id;
  RETURN v_result||jsonb_build_object('paymentMethods',p_accepted_payment_methods,'billingPeriodMonths',1);
END $$;
REVOKE ALL ON FUNCTION public.create_enterprise_commercial_quote_v2(uuid,uuid,text,integer,integer,text,text,timestamptz,text[],integer,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.create_enterprise_commercial_quote_v2(uuid,uuid,text,integer,integer,text,text,timestamptz,text[],integer,text,text,text) TO service_role;

-- Versioned quote creator. Legacy v2 remains the entry point for the established workflow;
-- its billing_period_months remains 1 for schema compatibility, while licence_term_months
-- records the actual contracted term.
CREATE OR REPLACE FUNCTION public.create_enterprise_commercial_quote_v3(
  p_request_id uuid,p_actor_user_id uuid,p_quote_reference text,p_amount_naira integer,
  p_branch_limit integer,p_scope text,p_payment_instructions text,p_expires_at timestamptz,
  p_accepted_payment_methods text[],p_commercial_option text,
  p_renewal_terms text,p_onboarding_terms text,p_support_terms text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_result jsonb; v_quote_id uuid; v_term integer; v_maintenance integer; v_included boolean; v_confidential boolean;
BEGIN
  IF p_branch_limit IS NULL OR p_branch_limit NOT BETWEEN 6 AND 1000 THEN RAISE EXCEPTION 'ENTERPRISE_BRANCH_CAPACITY_INVALID'; END IF;
  IF p_amount_naira IS NULL OR p_amount_naira<=0 THEN RAISE EXCEPTION 'INVALID_ENTERPRISE_QUOTE_AMOUNT'; END IF;
  CASE p_commercial_option
    WHEN 'monthly' THEN v_term:=1; v_maintenance:=NULL; v_included:=true; v_confidential:=false;
      IF p_branch_limit<=20 AND p_amount_naira<>p_branch_limit*25000 THEN RAISE EXCEPTION 'ENTERPRISE_MONTHLY_PRICE_MISMATCH'; END IF;
    WHEN 'five_year' THEN v_term:=60; v_maintenance:=NULL; v_included:=true; v_confidential:=false;
      IF p_branch_limit<=20 AND p_amount_naira<>p_branch_limit*1500000 THEN RAISE EXCEPTION 'ENTERPRISE_FIVE_YEAR_PRICE_MISMATCH'; END IF;
    WHEN 'perpetual' THEN v_term:=0; v_maintenance:=1500000; v_included:=false; v_confidential:=true;
      IF p_amount_naira<1 THEN RAISE EXCEPTION 'INVALID_PERPETUAL_LICENCE_PRICE'; END IF;
    ELSE RAISE EXCEPTION 'INVALID_ENTERPRISE_COMMERCIAL_OPTION';
  END CASE;
  -- v2's legacy monthly period field is retained; new option and duration are written atomically below.
  v_result:=public.create_enterprise_commercial_quote_v2(
    p_request_id,p_actor_user_id,p_quote_reference,p_amount_naira,p_branch_limit,p_scope,
    p_payment_instructions,p_expires_at,p_accepted_payment_methods,1,
    p_renewal_terms,p_onboarding_terms,p_support_terms);
  v_quote_id:=(v_result->>'quoteId')::uuid;
  UPDATE public.enterprise_commercial_quotes SET commercial_option=p_commercial_option,
    licence_term_months=v_term,managed_services_included=v_included,
    annual_maintenance_naira=v_maintenance,confidential_quote=v_confidential
    WHERE id=v_quote_id;
  RETURN v_result||jsonb_build_object('commercialOption',p_commercial_option,'licenceTermMonths',v_term,
    'managedServicesIncluded',v_included,'annualMaintenanceNaira',v_maintenance,'confidentialQuote',v_confidential);
END $$;
REVOKE ALL ON FUNCTION public.create_enterprise_commercial_quote_v3(uuid,uuid,text,integer,integer,text,text,timestamptz,text[],text,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.create_enterprise_commercial_quote_v3(uuid,uuid,text,integer,integer,text,text,timestamptz,text[],text,text,text,text) TO service_role;

-- Activation now uses the accepted commercial quote's stored term, not a hard-coded one-month period.
CREATE OR REPLACE FUNCTION public.activate_enterprise_subscription_from_quote(
  p_company_id uuid,p_quote_reference text,p_amount_naira integer,p_branch_limit integer,p_actor_user_id uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE
  v_existing public.company_subscriptions%rowtype; v_activation public.enterprise_subscription_quotes%rowtype;
  v_payment public.enterprise_payment_verifications%rowtype; v_commercial record;
  v_start timestamptz; v_end timestamptz; v_inserted integer;
BEGIN
  IF p_company_id IS NULL OR p_actor_user_id IS NULL OR p_quote_reference IS NULL
     OR length(trim(p_quote_reference)) NOT BETWEEN 4 AND 120 OR p_amount_naira IS NULL OR p_amount_naira<=0
     OR p_branch_limit IS NULL OR p_branch_limit NOT BETWEEN 6 AND 1000 THEN RAISE EXCEPTION 'INVALID_ENTERPRISE_TERMS'; END IF;
  PERFORM 1 FROM public.companies WHERE id=p_company_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'COMPANY_NOT_FOUND'; END IF;
  PERFORM 1 FROM public.creator_admins WHERE user_id=p_actor_user_id AND active=true FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'CREATOR_ACCESS_DENIED'; END IF;
  SELECT commercial_option,licence_term_months,managed_services_included,annual_maintenance_naira,confidential_quote
    INTO v_commercial FROM public.enterprise_commercial_quotes
    WHERE company_id=p_company_id AND lower(trim(quote_reference))=lower(trim(p_quote_reference))
      AND amount_naira=p_amount_naira AND branch_limit=p_branch_limit AND status='accepted' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ACCEPTED_ENTERPRISE_COMMERCIAL_QUOTE_NOT_FOUND'; END IF;
  SELECT * INTO v_payment FROM public.enterprise_payment_verifications
    WHERE company_id=p_company_id AND lower(trim(quote_reference))=lower(trim(p_quote_reference)) AND amount_naira=p_amount_naira FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ENTERPRISE_PAYMENT_NOT_VERIFIED'; END IF;
  SELECT * INTO v_activation FROM public.enterprise_subscription_quotes
    WHERE lower(trim(quote_reference))=lower(trim(p_quote_reference)) FOR UPDATE;
  IF FOUND THEN
    IF v_activation.company_id=p_company_id AND v_activation.amount_naira=p_amount_naira
       AND v_activation.branch_limit=p_branch_limit AND v_activation.payment_verification_id=v_payment.id
       AND v_activation.commercial_option=v_commercial.commercial_option THEN
      RETURN jsonb_build_object('processed',false,'alreadyProcessed',true,'companyId',v_activation.company_id,
        'plan','enterprise','quoteReference',v_activation.quote_reference,'periodStart',v_activation.current_period_start,
        'periodEnd',v_activation.current_period_end,'commercialOption',v_activation.commercial_option);
    END IF;
    RAISE EXCEPTION 'ENTERPRISE_QUOTE_ALREADY_USED';
  END IF;
  SELECT * INTO v_existing FROM public.company_subscriptions WHERE company_id=p_company_id FOR UPDATE;
  IF FOUND AND v_existing.status='active' AND v_existing.plan='enterprise'
     AND v_existing.current_period_end IS NOT NULL AND v_existing.current_period_end>now() AND NOT v_existing.perpetual_licence THEN
    v_start:=v_existing.current_period_end;
  ELSE v_start:=now(); END IF;
  IF v_commercial.commercial_option='perpetual' THEN
    v_end:=timestamptz '9999-12-31 00:00:00+00';
  ELSE
    v_end:=v_start+make_interval(months=>v_commercial.licence_term_months);
  END IF;
  IF (SELECT count(*) FROM public.stations WHERE company_id=p_company_id AND status='active')>p_branch_limit THEN
    RAISE EXCEPTION 'ENTERPRISE_BRANCHES_EXCEED_QUOTE';
  END IF;
  INSERT INTO public.enterprise_subscription_quotes(company_id,quote_reference,amount_naira,branch_limit,activated_by,
    current_period_start,current_period_end,payment_verification_id,commercial_option,licence_term_months,
    managed_services_included,annual_maintenance_naira,confidential_quote)
  VALUES(p_company_id,trim(p_quote_reference),p_amount_naira,p_branch_limit,p_actor_user_id,v_start,v_end,v_payment.id,
    v_commercial.commercial_option,v_commercial.licence_term_months,v_commercial.managed_services_included,
    v_commercial.annual_maintenance_naira,v_commercial.confidential_quote);
  INSERT INTO public.company_subscriptions(company_id,plan,status,amount_naira,branch_limit,paystack_reference,
    paystack_transaction_id,current_period_start,current_period_end,updated_at,commercial_option,licence_term_months,
    perpetual_licence,managed_services_included,annual_maintenance_naira,annual_maintenance_due_at,annual_maintenance_status)
  VALUES(p_company_id,'enterprise','active',p_amount_naira,p_branch_limit,NULL,NULL,v_start,v_end,now(),
    v_commercial.commercial_option,v_commercial.licence_term_months,v_commercial.commercial_option='perpetual',
    v_commercial.managed_services_included,v_commercial.annual_maintenance_naira,
    CASE WHEN v_commercial.commercial_option='perpetual' THEN v_start+interval '1 year' ELSE NULL END,
    CASE WHEN v_commercial.commercial_option='perpetual' THEN 'not_due' WHEN v_commercial.managed_services_included THEN 'included' ELSE 'not_applicable' END)
  ON CONFLICT(company_id) DO UPDATE SET plan='enterprise',status='active',amount_naira=EXCLUDED.amount_naira,
    branch_limit=EXCLUDED.branch_limit,paystack_reference=NULL,paystack_transaction_id=NULL,
    current_period_start=EXCLUDED.current_period_start,current_period_end=EXCLUDED.current_period_end,updated_at=now(),
    commercial_option=EXCLUDED.commercial_option,licence_term_months=EXCLUDED.licence_term_months,
    perpetual_licence=EXCLUDED.perpetual_licence,managed_services_included=EXCLUDED.managed_services_included,
    annual_maintenance_naira=EXCLUDED.annual_maintenance_naira,annual_maintenance_due_at=EXCLUDED.annual_maintenance_due_at,
    annual_maintenance_status=EXCLUDED.annual_maintenance_status;
  INSERT INTO public.audit_events(company_id,actor_user_id,action,entity_type,entity_id,metadata)
  VALUES(p_company_id,p_actor_user_id,'ENTERPRISE_SUBSCRIPTION_ACTIVATED','company_subscription',p_company_id::text,
    jsonb_build_object('plan','enterprise','quoteReference',trim(p_quote_reference),'amountNaira',p_amount_naira,
      'branchLimit',p_branch_limit,'paymentVerificationId',v_payment.id,'periodStart',v_start,'periodEnd',v_end,
      'commercialOption',v_commercial.commercial_option,'licenceTermMonths',v_commercial.licence_term_months,
      'managedServicesIncluded',v_commercial.managed_services_included,'annualMaintenanceNaira',v_commercial.annual_maintenance_naira));
  RETURN jsonb_build_object('processed',true,'alreadyProcessed',false,'companyId',p_company_id,'plan','enterprise',
    'quoteReference',trim(p_quote_reference),'paymentVerificationId',v_payment.id,'periodStart',v_start,'periodEnd',v_end,
    'commercialOption',v_commercial.commercial_option,'licenceTermMonths',v_commercial.licence_term_months,
    'perpetualLicence',v_commercial.commercial_option='perpetual');
END $$;
REVOKE ALL ON FUNCTION public.activate_enterprise_subscription_from_quote(uuid,text,integer,integer,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.activate_enterprise_subscription_from_quote(uuid,text,integer,integer,uuid) TO service_role;

-- A perpetual licence's annual maintenance becomes due once per year after the included first year.
CREATE OR REPLACE FUNCTION public.generate_enterprise_maintenance_invoice(p_company_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_sub public.company_subscriptions%rowtype; v_start timestamptz; v_end timestamptz; v_due timestamptz; v_ref text; v_invoice public.enterprise_maintenance_invoices%rowtype;
BEGIN
  SELECT * INTO v_sub FROM public.company_subscriptions WHERE company_id=p_company_id FOR UPDATE;
  IF NOT FOUND OR v_sub.plan<>'enterprise' OR NOT v_sub.perpetual_licence THEN RAISE EXCEPTION 'PERPETUAL_LICENCE_REQUIRED'; END IF;
  IF v_sub.annual_maintenance_due_at IS NULL OR v_sub.annual_maintenance_due_at>now() THEN
    RETURN jsonb_build_object('created',false,'status',v_sub.annual_maintenance_status,'dueAt',v_sub.annual_maintenance_due_at);
  END IF;
  SELECT * INTO v_invoice FROM public.enterprise_maintenance_invoices
    WHERE company_id=p_company_id AND service_period_start=v_sub.annual_maintenance_due_at-interval '1 year'
    FOR UPDATE;
  IF FOUND THEN RETURN jsonb_build_object('created',false,'invoiceId',v_invoice.id,'status',v_invoice.status,'dueAt',v_invoice.due_at); END IF;
  v_start:=v_sub.annual_maintenance_due_at-interval '1 year'; v_end:=v_sub.annual_maintenance_due_at;
  v_due:=v_end+interval '7 days'; v_ref:='HS-MNT-'||upper(substr(replace(gen_random_uuid()::text,'-',''),1,16));
  INSERT INTO public.enterprise_maintenance_invoices(company_id,invoice_reference,amount_naira,service_period_start,service_period_end,due_at)
    VALUES(p_company_id,v_ref,1500000,v_start,v_end,v_due) RETURNING * INTO v_invoice;
  UPDATE public.company_subscriptions SET annual_maintenance_status='due',updated_at=now() WHERE company_id=p_company_id;
  INSERT INTO public.audit_events(company_id,action,entity_type,entity_id,metadata)
    VALUES(p_company_id,'ENTERPRISE_ANNUAL_MAINTENANCE_INVOICED','enterprise_maintenance_invoice',v_invoice.id::text,
      jsonb_build_object('invoiceReference',v_ref,'amountNaira',1500000,'dueAt',v_due));
  RETURN jsonb_build_object('created',true,'invoiceId',v_invoice.id,'invoiceReference',v_ref,'amountNaira',1500000,'dueAt',v_due);
END $$;
REVOKE ALL ON FUNCTION public.generate_enterprise_maintenance_invoice(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.generate_enterprise_maintenance_invoice(uuid) TO service_role;

COMMENT ON COLUMN public.enterprise_commercial_quotes.commercial_option IS 'monthly, five_year or confidential perpetual licence.';
COMMENT ON COLUMN public.company_subscriptions.branch_limit IS 'Exact contracted branch capacity; Enterprise may exceed 20 only by explicit negotiated quotation.';
COMMENT ON TABLE public.enterprise_maintenance_invoices IS 'Annual company-wide maintenance invoices for perpetual Enterprise licences; one invoice per service year.';

-- Generate the annual maintenance invoice seven days before its due date so the customer receives notice.
CREATE OR REPLACE FUNCTION public.generate_enterprise_maintenance_invoice(p_company_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_sub public.company_subscriptions%rowtype; v_start timestamptz; v_end timestamptz; v_ref text; v_invoice public.enterprise_maintenance_invoices%rowtype;
BEGIN
  SELECT * INTO v_sub FROM public.company_subscriptions WHERE company_id=p_company_id FOR UPDATE;
  IF NOT FOUND OR v_sub.plan<>'enterprise' OR NOT v_sub.perpetual_licence THEN RAISE EXCEPTION 'PERPETUAL_LICENCE_REQUIRED'; END IF;
  IF v_sub.annual_maintenance_due_at IS NULL OR v_sub.annual_maintenance_due_at-interval '7 days'>now() THEN
    RETURN jsonb_build_object('created',false,'status',v_sub.annual_maintenance_status,'dueAt',v_sub.annual_maintenance_due_at);
  END IF;
  v_start:=v_sub.annual_maintenance_due_at-interval '1 year'; v_end:=v_sub.annual_maintenance_due_at;
  SELECT * INTO v_invoice FROM public.enterprise_maintenance_invoices
    WHERE company_id=p_company_id AND service_period_start=v_start FOR UPDATE;
  IF FOUND THEN
    IF v_invoice.status IN ('due','rejected') AND now()>v_invoice.due_at+interval '7 days' THEN
      UPDATE public.company_subscriptions SET annual_maintenance_status='past_due',updated_at=now() WHERE company_id=p_company_id;
    END IF;
    RETURN jsonb_build_object('created',false,'invoiceId',v_invoice.id,'invoiceReference',v_invoice.invoice_reference,
      'status',v_invoice.status,'dueAt',v_invoice.due_at,'graceEndsAt',v_invoice.due_at+interval '7 days');
  END IF;
  v_ref:='HS-MNT-'||upper(substr(replace(gen_random_uuid()::text,'-',''),1,16));
  INSERT INTO public.enterprise_maintenance_invoices(company_id,invoice_reference,amount_naira,service_period_start,service_period_end,due_at)
    VALUES(p_company_id,v_ref,1500000,v_start,v_end,v_end) RETURNING * INTO v_invoice;
  UPDATE public.company_subscriptions SET annual_maintenance_status='due',updated_at=now() WHERE company_id=p_company_id;
  INSERT INTO public.audit_events(company_id,action,entity_type,entity_id,metadata)
    VALUES(p_company_id,'ENTERPRISE_ANNUAL_MAINTENANCE_INVOICED','enterprise_maintenance_invoice',v_invoice.id::text,
      jsonb_build_object('invoiceReference',v_ref,'amountNaira',1500000,'dueAt',v_end,'noticeDays',7));
  RETURN jsonb_build_object('created',true,'invoiceId',v_invoice.id,'invoiceReference',v_ref,'amountNaira',1500000,
    'dueAt',v_end,'graceEndsAt',v_end+interval '7 days');
END $$;

CREATE OR REPLACE FUNCTION public.submit_enterprise_maintenance_payment(
  p_invoice_id uuid,p_actor_user_id uuid,p_payment_reference text,p_paid_at timestamptz
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_invoice public.enterprise_maintenance_invoices%rowtype;
BEGIN
  SELECT * INTO v_invoice FROM public.enterprise_maintenance_invoices WHERE id=p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ENTERPRISE_MAINTENANCE_INVOICE_NOT_FOUND'; END IF;
  IF p_actor_user_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.company_members WHERE company_id=v_invoice.company_id AND user_id=p_actor_user_id AND status='active' AND role IN ('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR')) THEN
    RAISE EXCEPTION 'ENTERPRISE_COMPANY_ACCESS_DENIED';
  END IF;
  IF v_invoice.status NOT IN ('due','rejected') THEN RAISE EXCEPTION 'ENTERPRISE_MAINTENANCE_PAYMENT_NOT_SUBMITTABLE'; END IF;
  IF NULLIF(trim(COALESCE(p_payment_reference,'')),'') IS NULL OR length(trim(p_payment_reference))<4 OR length(p_payment_reference)>120 OR p_paid_at IS NULL THEN
    RAISE EXCEPTION 'INVALID_ENTERPRISE_MAINTENANCE_PAYMENT';
  END IF;
  UPDATE public.enterprise_maintenance_invoices SET status='submitted',payment_method='bank_transfer',
    payment_reference=trim(p_payment_reference),paid_at=p_paid_at,submitted_by=p_actor_user_id,review_note=NULL,updated_at=now()
    WHERE id=p_invoice_id;
  UPDATE public.company_subscriptions SET annual_maintenance_status='pending_verification',updated_at=now() WHERE company_id=v_invoice.company_id;
  INSERT INTO public.audit_events(company_id,actor_user_id,action,entity_type,entity_id,metadata)
    VALUES(v_invoice.company_id,p_actor_user_id,'ENTERPRISE_MAINTENANCE_PAYMENT_SUBMITTED','enterprise_maintenance_invoice',p_invoice_id::text,
      jsonb_build_object('invoiceReference',v_invoice.invoice_reference,'paymentReference',trim(p_payment_reference),'amountNaira',v_invoice.amount_naira));
  RETURN jsonb_build_object('invoiceId',p_invoice_id,'status','submitted');
END $$;

CREATE OR REPLACE FUNCTION public.verify_enterprise_maintenance_payment(
  p_invoice_id uuid,p_actor_user_id uuid,p_review_note text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_invoice public.enterprise_maintenance_invoices%rowtype; v_next_due timestamptz;
BEGIN
  IF p_actor_user_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.creator_admins WHERE user_id=p_actor_user_id AND active=true) THEN RAISE EXCEPTION 'CREATOR_ACCESS_DENIED'; END IF;
  SELECT * INTO v_invoice FROM public.enterprise_maintenance_invoices WHERE id=p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ENTERPRISE_MAINTENANCE_INVOICE_NOT_FOUND'; END IF;
  IF v_invoice.status<>'submitted' THEN RAISE EXCEPTION 'ENTERPRISE_MAINTENANCE_PAYMENT_NOT_PENDING'; END IF;
  v_next_due:=v_invoice.due_at+interval '1 year';
  UPDATE public.enterprise_maintenance_invoices SET status='paid',verified_by=p_actor_user_id,verified_at=now(),review_note=NULLIF(trim(COALESCE(p_review_note,'')),''),updated_at=now() WHERE id=p_invoice_id;
  UPDATE public.company_subscriptions SET annual_maintenance_status='not_due',annual_maintenance_due_at=v_next_due,updated_at=now() WHERE company_id=v_invoice.company_id AND perpetual_licence=true;
  INSERT INTO public.audit_events(company_id,actor_user_id,action,entity_type,entity_id,metadata)
    VALUES(v_invoice.company_id,p_actor_user_id,'ENTERPRISE_MAINTENANCE_PAYMENT_VERIFIED','enterprise_maintenance_invoice',p_invoice_id::text,
      jsonb_build_object('invoiceReference',v_invoice.invoice_reference,'amountNaira',v_invoice.amount_naira,'nextDueAt',v_next_due));
  RETURN jsonb_build_object('invoiceId',p_invoice_id,'status','paid','nextDueAt',v_next_due);
END $$;

CREATE OR REPLACE FUNCTION public.reject_enterprise_maintenance_payment(
  p_invoice_id uuid,p_actor_user_id uuid,p_reason text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_invoice public.enterprise_maintenance_invoices%rowtype;
BEGIN
  IF p_actor_user_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.creator_admins WHERE user_id=p_actor_user_id AND active=true) THEN RAISE EXCEPTION 'CREATOR_ACCESS_DENIED'; END IF;
  IF NULLIF(trim(COALESCE(p_reason,'')),'') IS NULL OR length(p_reason)>1000 THEN RAISE EXCEPTION 'MAINTENANCE_REJECTION_REASON_REQUIRED'; END IF;
  SELECT * INTO v_invoice FROM public.enterprise_maintenance_invoices WHERE id=p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ENTERPRISE_MAINTENANCE_INVOICE_NOT_FOUND'; END IF;
  IF v_invoice.status<>'submitted' THEN RAISE EXCEPTION 'ENTERPRISE_MAINTENANCE_PAYMENT_NOT_PENDING'; END IF;
  UPDATE public.enterprise_maintenance_invoices SET status='rejected',verified_by=p_actor_user_id,verified_at=now(),review_note=trim(p_reason),updated_at=now() WHERE id=p_invoice_id;
  UPDATE public.company_subscriptions SET annual_maintenance_status=CASE WHEN now()>v_invoice.due_at+interval '7 days' THEN 'past_due' ELSE 'due' END,updated_at=now() WHERE company_id=v_invoice.company_id;
  INSERT INTO public.audit_events(company_id,actor_user_id,action,entity_type,entity_id,metadata)
    VALUES(v_invoice.company_id,p_actor_user_id,'ENTERPRISE_MAINTENANCE_PAYMENT_REJECTED','enterprise_maintenance_invoice',p_invoice_id::text,
      jsonb_build_object('invoiceReference',v_invoice.invoice_reference,'reason',trim(p_reason)));
  RETURN jsonb_build_object('invoiceId',p_invoice_id,'status','rejected');
END $$;

REVOKE ALL ON FUNCTION public.submit_enterprise_maintenance_payment(uuid,uuid,text,timestamptz) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.verify_enterprise_maintenance_payment(uuid,uuid,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.reject_enterprise_maintenance_payment(uuid,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.submit_enterprise_maintenance_payment(uuid,uuid,text,timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.verify_enterprise_maintenance_payment(uuid,uuid,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.reject_enterprise_maintenance_payment(uuid,uuid,text) TO service_role;
