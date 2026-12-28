-- HySmart Station v2.30.6: strict negotiated branch capacity (1 / 5 / 6-20).
-- Apply after migration 0068. Additive and preserves existing commercial workflow.

-- Enterprise activation records and active subscription entitlements may never exceed 20.
ALTER TABLE public.enterprise_subscription_quotes
  DROP CONSTRAINT IF EXISTS enterprise_subscription_quotes_branch_limit_check;
ALTER TABLE public.enterprise_subscription_quotes
  ADD CONSTRAINT enterprise_subscription_quotes_branch_limit_check
  CHECK (branch_limit BETWEEN 6 AND 20);

-- Existing company subscription rows are validated without changing their current terms.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.company_subscriptions
    WHERE (plan='starter' AND branch_limit<>1)
       OR (plan='multi' AND branch_limit<>5)
       OR (plan='enterprise' AND branch_limit NOT BETWEEN 6 AND 20)
  ) THEN
    RAISE EXCEPTION 'PLAN_BRANCH_CAPACITY_DATA_INVALID: reconcile existing subscription limits before applying v2.30.6';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.guard_company_subscription_branch_capacity()
RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
DECLARE v_active_branches integer;
BEGIN
  IF NEW.plan='starter' AND NEW.branch_limit<>1 THEN
    RAISE EXCEPTION 'STARTER_BRANCH_LIMIT_INVALID: Starter permits exactly one filling station';
  ELSIF NEW.plan='multi' AND NEW.branch_limit<>5 THEN
    RAISE EXCEPTION 'MULTI_BRANCH_LIMIT_INVALID: Multi-Branch permits up to five filling stations';
  ELSIF NEW.plan='enterprise' AND (NEW.branch_limit IS NULL OR NEW.branch_limit NOT BETWEEN 6 AND 20) THEN
    RAISE EXCEPTION 'ENTERPRISE_BRANCH_LIMIT_INVALID: Enterprise capacity must be between 6 and 20 agreed filling stations';
  ELSIF NEW.plan NOT IN ('starter','multi','enterprise') THEN
    RAISE EXCEPTION 'INVALID_SUBSCRIPTION_PLAN';
  END IF;
  IF NEW.status='active' THEN
    PERFORM 1 FROM public.companies WHERE id=NEW.company_id FOR UPDATE;
    SELECT count(*) INTO v_active_branches FROM public.stations WHERE company_id=NEW.company_id AND status='active';
    IF v_active_branches > NEW.branch_limit THEN
      RAISE EXCEPTION 'ACTIVE_BRANCHES_EXCEED_SUBSCRIPTION_CAPACITY: reduce active branches or negotiate a higher capacity before activation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS company_subscription_branch_capacity_guard ON public.company_subscriptions;
CREATE TRIGGER company_subscription_branch_capacity_guard
  BEFORE INSERT OR UPDATE OF plan,branch_limit ON public.company_subscriptions
  FOR EACH ROW EXECUTE FUNCTION public.guard_company_subscription_branch_capacity();

-- Restrict Creator-issued quotation capacity to the supported Enterprise range.
DO $$
DECLARE r record; v_def text; v_new text;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS signature
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname='create_enterprise_commercial_quote'
  LOOP
    v_def:=pg_get_functiondef(r.signature);
    v_new:=replace(v_def,
      'p_branch_limit < 6',
      'p_branch_limit < 6 OR p_branch_limit > 20');
    IF v_new=v_def THEN
      RAISE EXCEPTION 'ENTERPRISE_QUOTE_CAPACITY_PATCH_FAILED: %',r.signature;
    END IF;
    EXECUTE v_new;
  END LOOP;
END $$;

-- Harden the v2 quotation wrapper too; it must not delegate an out-of-range capacity.
CREATE OR REPLACE FUNCTION public.create_enterprise_commercial_quote_v2(
  p_request_id uuid,p_actor_user_id uuid,p_quote_reference text,p_amount_naira integer,
  p_branch_limit integer,p_scope text,p_payment_instructions text,p_expires_at timestamptz,
  p_accepted_payment_methods text[],p_billing_period_months integer,p_renewal_terms text,
  p_onboarding_terms text,p_support_terms text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_result jsonb; v_quote_id uuid;
BEGIN
  IF p_branch_limit IS NULL OR p_branch_limit NOT BETWEEN 6 AND 20 THEN
    RAISE EXCEPTION 'ENTERPRISE_BRANCH_CAPACITY_INVALID: Enterprise quotation capacity must be between 6 and 20';
  END IF;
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
     AND (NULLIF(trim(COALESCE(p_payment_instructions,'')),'') IS NULL
       OR length(trim(p_payment_instructions))<10
       OR lower(trim(p_payment_instructions)) IN ('nil','nill','none','n/a','na','tbd','to be confirmed')) THEN
    RAISE EXCEPTION 'ENTERPRISE_BANK_INSTRUCTIONS_REQUIRED';
  END IF;
  v_result:=public.create_enterprise_commercial_quote(
    p_request_id,p_actor_user_id,p_quote_reference,p_amount_naira,p_branch_limit,
    p_scope,p_payment_instructions,p_expires_at);
  v_quote_id:=(v_result->>'quoteId')::uuid;
  UPDATE public.enterprise_commercial_quotes SET
    accepted_payment_methods=p_accepted_payment_methods,
    billing_period_months=p_billing_period_months,
    renewal_terms=trim(p_renewal_terms),onboarding_terms=trim(p_onboarding_terms),
    support_terms=trim(p_support_terms)
  WHERE id=v_quote_id;
  RETURN v_result||jsonb_build_object('paymentMethods',p_accepted_payment_methods,'billingPeriodMonths',p_billing_period_months);
END $$;
REVOKE ALL ON FUNCTION public.create_enterprise_commercial_quote_v2(uuid,uuid,text,integer,integer,text,text,timestamptz,text[],integer,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.create_enterprise_commercial_quote_v2(uuid,uuid,text,integer,integer,text,text,timestamptz,text[],integer,text,text,text) TO service_role;

-- Activation must match the accepted quote's exact capacity and cannot strand a company
-- with more active branches than the negotiated entitlement.
DO $$
DECLARE r record; v_def text; v_new text;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS signature
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname='activate_enterprise_subscription_from_quote'
  LOOP
    v_def:=pg_get_functiondef(r.signature);
    v_new:=replace(v_def,'OR p_branch_limit < 6 THEN','OR p_branch_limit < 6 OR p_branch_limit > 20 THEN');
    IF v_new=v_def THEN RAISE EXCEPTION 'ENTERPRISE_ACTIVATION_RANGE_PATCH_FAILED: %',r.signature; END IF;
    -- Count under the already-held company row lock; exact quotation capacity is the entitlement.
    v_new:=replace(v_new,
      '  INSERT INTO public.company_subscriptions (',
      $patch$  IF (SELECT count(*) FROM public.stations WHERE company_id=p_company_id AND status='active') > p_branch_limit THEN
    RAISE EXCEPTION 'ENTERPRISE_BRANCHES_EXCEED_QUOTE: active branch count exceeds the accepted quotation capacity';
  END IF;

  INSERT INTO public.company_subscriptions ($patch$);
    EXECUTE v_new;
  END LOOP;
END $$;

-- Branch creation is serialized by the company row lock and always checks the
-- active subscription's exact limit, including when the original trial end date
-- has not yet elapsed. Owner/Director only; legacy COMPANY_ADMIN
-- is intentionally not granted branch-creation authority in this release.
DO $$
DECLARE r record; v_def text; v_new text;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS signature
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname='create_station_for_owner'
  LOOP
    v_def:=pg_get_functiondef(r.signature);
    v_new:=replace(v_def,
      $old$role in ('COMPANY_OWNER','COMPANY_ADMIN')$old$,
      $new$role in ('COMPANY_OWNER','COMPANY_DIRECTOR')$new$);
    v_new:=replace(v_new,
      $old$role in ('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR')$old$,
      $new$role in ('COMPANY_OWNER','COMPANY_DIRECTOR')$new$);
    v_new:=replace(v_new,
      'if not v_trial_active then',
      'if not v_trial_active or exists (select 1 from public.company_subscriptions where company_id=p_company_id and status=''active'' and current_period_end > now()) then');
    IF v_new=v_def THEN RAISE EXCEPTION 'BRANCH_CREATION_ROLE_PATCH_FAILED: %',r.signature; END IF;
    EXECUTE v_new;
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION public.guard_company_subscription_branch_capacity() FROM PUBLIC,anon,authenticated;
