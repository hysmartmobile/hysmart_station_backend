-- HySmart Station: secure, quote-based Enterprise subscription activation.
-- Local migration only. Do not apply without separate staging approval.

CREATE TABLE IF NOT EXISTS public.enterprise_subscription_quotes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  quote_reference text NOT NULL,
  amount_naira integer NOT NULL CHECK (amount_naira > 0),
  branch_limit integer NOT NULL CHECK (branch_limit >= 6),
  activated_by uuid REFERENCES auth.users(id) ON DELETE RESTRICT,
  activated_at timestamptz NOT NULL DEFAULT now(),
  current_period_start timestamptz NOT NULL,
  current_period_end timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT enterprise_quote_reference_not_blank
    CHECK (length(trim(quote_reference)) BETWEEN 4 AND 120),
  CONSTRAINT enterprise_quote_period_valid
    CHECK (current_period_end > current_period_start)
);

CREATE UNIQUE INDEX IF NOT EXISTS enterprise_subscription_quotes_reference_uidx
  ON public.enterprise_subscription_quotes (lower(trim(quote_reference)));

CREATE INDEX IF NOT EXISTS enterprise_subscription_quotes_company_created_idx
  ON public.enterprise_subscription_quotes(company_id, created_at DESC);

ALTER TABLE public.enterprise_subscription_quotes ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.enterprise_subscription_quotes
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.enterprise_subscription_quotes IS
  'Immutable record of creator-authorized Enterprise quotations and activation terms.';

-- Prevent quotation history from being changed or deleted.
CREATE OR REPLACE FUNCTION public.prevent_enterprise_quote_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'ENTERPRISE_QUOTE_IMMUTABLE: quotation activation history cannot be changed or deleted';
END;
$$;

DROP TRIGGER IF EXISTS enterprise_quotes_no_update
  ON public.enterprise_subscription_quotes;
DROP TRIGGER IF EXISTS enterprise_quotes_no_delete
  ON public.enterprise_subscription_quotes;

CREATE TRIGGER enterprise_quotes_no_update
  BEFORE UPDATE ON public.enterprise_subscription_quotes
  FOR EACH ROW EXECUTE FUNCTION public.prevent_enterprise_quote_mutation();

CREATE TRIGGER enterprise_quotes_no_delete
  BEFORE DELETE ON public.enterprise_subscription_quotes
  FOR EACH ROW EXECUTE FUNCTION public.prevent_enterprise_quote_mutation();

REVOKE ALL ON FUNCTION public.prevent_enterprise_quote_mutation()
  FROM PUBLIC, anon, authenticated, service_role;

-- Quote-based Enterprise activation. The company row serializes all activations
-- for that company, including the first activation when no subscription exists.
CREATE OR REPLACE FUNCTION public.activate_enterprise_subscription_from_quote(
  p_company_id uuid,
  p_quote_reference text,
  p_amount_naira integer,
  p_branch_limit integer,
  p_actor_user_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_existing public.company_subscriptions%rowtype;
  v_quote public.enterprise_subscription_quotes%rowtype;
  v_start timestamptz;
  v_end timestamptz;
  v_inserted integer;
BEGIN
  IF p_company_id IS NULL
     OR p_actor_user_id IS NULL
     OR p_quote_reference IS NULL
     OR length(trim(p_quote_reference)) < 4
     OR length(trim(p_quote_reference)) > 120
     OR p_amount_naira IS NULL
     OR p_amount_naira <= 0
     OR p_branch_limit IS NULL
     OR p_branch_limit < 6 THEN
    RAISE EXCEPTION 'INVALID_ENTERPRISE_TERMS: valid company, quotation reference, positive amount and at least six branches are required';
  END IF;

  -- Serialize activations for this company, including initial activations.
  PERFORM 1
  FROM public.companies
  WHERE id = p_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'COMPANY_NOT_FOUND: the selected company does not exist';
  END IF;

  -- The API must pass the authenticated creator administrator's user ID.
  -- Lock the admin record so it cannot be deactivated during this transaction.
  PERFORM 1
  FROM public.creator_admins
  WHERE user_id = p_actor_user_id
    AND active = true
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'CREATOR_ACCESS_DENIED: active creator administrator approval is required';
  END IF;

  SELECT * INTO v_existing
  FROM public.company_subscriptions
  WHERE company_id = p_company_id
  FOR UPDATE;

  IF FOUND
     AND v_existing.status = 'active'
     AND v_existing.plan = 'enterprise'
     AND v_existing.current_period_end IS NOT NULL
     AND v_existing.current_period_end > now() THEN
    v_start := v_existing.current_period_end;
  ELSE
    v_start := now();
  END IF;

  v_end := v_start + interval '1 month';

  -- A quotation reference can authorize only one activation.
  INSERT INTO public.enterprise_subscription_quotes (
    company_id,
    quote_reference,
    amount_naira,
    branch_limit,
    activated_by,
    current_period_start,
    current_period_end
  )
  VALUES (
    p_company_id,
    trim(p_quote_reference),
    p_amount_naira,
    p_branch_limit,
    p_actor_user_id,
    v_start,
    v_end
  )
  ON CONFLICT DO NOTHING;

  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  IF v_inserted = 0 THEN
    SELECT * INTO v_quote
    FROM public.enterprise_subscription_quotes
    WHERE lower(trim(quote_reference)) = lower(trim(p_quote_reference))
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'ENTERPRISE_QUOTE_ERROR: quotation could not be retrieved';
    END IF;

    IF v_quote.company_id = p_company_id
       AND v_quote.amount_naira = p_amount_naira
       AND v_quote.branch_limit = p_branch_limit THEN
      RETURN jsonb_build_object(
        'processed', false,
        'alreadyProcessed', true,
        'companyId', v_quote.company_id,
        'plan', 'enterprise',
        'quoteReference', v_quote.quote_reference,
        'periodStart', v_quote.current_period_start,
        'periodEnd', v_quote.current_period_end
      );
    END IF;

    RAISE EXCEPTION 'ENTERPRISE_QUOTE_ALREADY_USED: quotation reference belongs to different activation terms';
  END IF;

  INSERT INTO public.company_subscriptions (
    company_id,
    plan,
    status,
    amount_naira,
    branch_limit,
    paystack_reference,
    paystack_transaction_id,
    current_period_start,
    current_period_end,
    updated_at
  )
  VALUES (
    p_company_id,
    'enterprise',
    'active',
    p_amount_naira,
    p_branch_limit,
    NULL,
    NULL,
    v_start,
    v_end,
    now()
  )
  ON CONFLICT (company_id) DO UPDATE SET
    plan = EXCLUDED.plan,
    status = 'active',
    amount_naira = EXCLUDED.amount_naira,
    branch_limit = EXCLUDED.branch_limit,
    paystack_reference = NULL,
    paystack_transaction_id = NULL,
    current_period_start = EXCLUDED.current_period_start,
    current_period_end = EXCLUDED.current_period_end,
    updated_at = now();

  INSERT INTO public.audit_events (
    company_id,
    actor_user_id,
    action,
    entity_type,
    entity_id,
    metadata
  )
  VALUES (
    p_company_id,
    p_actor_user_id,
    'ENTERPRISE_SUBSCRIPTION_ACTIVATED',
    'company_subscription',
    p_company_id::text,
    jsonb_build_object(
      'plan', 'enterprise',
      'quoteReference', trim(p_quote_reference),
      'amountNaira', p_amount_naira,
      'branchLimit', p_branch_limit,
      'periodStart', v_start,
      'periodEnd', v_end
    )
  );

  RETURN jsonb_build_object(
    'processed', true,
    'alreadyProcessed', false,
    'companyId', p_company_id,
    'plan', 'enterprise',
    'quoteReference', trim(p_quote_reference),
    'periodStart', v_start,
    'periodEnd', v_end
  );
END;
$$;

REVOKE ALL ON FUNCTION public.activate_enterprise_subscription_from_quote(uuid,text,integer,integer,uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activate_enterprise_subscription_from_quote(uuid,text,integer,integer,uuid)
  TO service_role;

-- Paystack may activate Starter and Multi only. Enterprise requires a quotation.
CREATE OR REPLACE FUNCTION public.activate_company_subscription_from_payment(
  p_reference text,
  p_transaction_id text,
  p_paid_at timestamptz,
  p_actor_user_id uuid,
  p_source text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_attempt public.company_payment_attempts%rowtype;
  v_company_id uuid;
  v_existing public.company_subscriptions%rowtype;
  v_plan_name text;
  v_start timestamptz;
  v_end timestamptz;
  v_paid_at timestamptz := coalesce(p_paid_at, now());
BEGIN
  IF p_reference IS NULL OR length(p_reference) < 8
     OR p_transaction_id IS NULL OR length(p_transaction_id) = 0 THEN
    RAISE EXCEPTION 'INVALID_PAYMENT: payment reference and transaction id are required';
  END IF;

  IF p_source IS NULL OR p_source NOT IN ('paystack_webhook','browser_verify') THEN
    RAISE EXCEPTION 'INVALID_PAYMENT_SOURCE: unsupported payment activation source';
  END IF;

  -- Read the company ID, then acquire the shared company lock first.
  SELECT company_id INTO v_company_id
  FROM public.company_payment_attempts
  WHERE paystack_reference = p_reference;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PAYMENT_ATTEMPT_NOT_FOUND: no checkout attempt matches this reference';
  END IF;

  PERFORM 1
  FROM public.companies
  WHERE id = v_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'COMPANY_NOT_FOUND: payment attempt company does not exist';
  END IF;

  -- Lock and revalidate the attempt after acquiring the company lock.
  SELECT * INTO v_attempt
  FROM public.company_payment_attempts
  WHERE paystack_reference = p_reference
  FOR UPDATE;

  IF NOT FOUND OR v_attempt.company_id <> v_company_id THEN
    RAISE EXCEPTION 'PAYMENT_ATTEMPT_CHANGED: payment attempt changed during activation';
  END IF;

  IF v_attempt.plan NOT IN ('starter', 'multi') THEN
    RAISE EXCEPTION 'UNSUPPORTED_PAYMENT_PLAN: Paystack activation is restricted to Starter and Multi';
  END IF;

  IF v_attempt.status = 'paid' THEN
    IF v_attempt.paystack_transaction_id = p_transaction_id THEN
      RETURN jsonb_build_object(
        'processed', false,
        'alreadyProcessed', true,
        'companyId', v_attempt.company_id
      );
    END IF;
    RAISE EXCEPTION 'PAYMENT_ALREADY_APPLIED: this reference was applied to a different transaction';
  END IF;

  IF v_attempt.status <> 'pending' THEN
    RAISE EXCEPTION 'PAYMENT_ATTEMPT_NOT_PENDING: failed or abandoned checkout cannot activate a subscription';
  END IF;

  IF (v_attempt.plan = 'starter'
      AND (v_attempt.amount_naira <> 30000 OR v_attempt.branch_limit <> 1))
     OR (v_attempt.plan = 'multi'
      AND (v_attempt.amount_naira <> 120000 OR v_attempt.branch_limit <> 5)) THEN
    RAISE EXCEPTION 'PAYMENT_ATTEMPT_INVALID: stored plan, amount and branch limit do not match';
  END IF;

  SELECT * INTO v_existing
  FROM public.company_subscriptions
  WHERE company_id = v_attempt.company_id
  FOR UPDATE;

  IF FOUND
     AND v_existing.status = 'active'
     AND v_existing.plan = v_attempt.plan
     AND v_existing.current_period_end IS NOT NULL
     AND v_existing.current_period_end > now() THEN
    v_start := v_existing.current_period_end;
  ELSE
    v_start := now();
  END IF;

  v_end := v_start + interval '1 month';

  INSERT INTO public.company_subscriptions (
    company_id, plan, status, amount_naira, branch_limit,
    paystack_reference, paystack_transaction_id,
    current_period_start, current_period_end, updated_at
  )
  VALUES (
    v_attempt.company_id, v_attempt.plan, 'active',
    v_attempt.amount_naira, v_attempt.branch_limit,
    p_reference, p_transaction_id, v_start, v_end, now()
  )
  ON CONFLICT (company_id) DO UPDATE SET
    plan = EXCLUDED.plan,
    status = 'active',
    amount_naira = EXCLUDED.amount_naira,
    branch_limit = EXCLUDED.branch_limit,
    paystack_reference = EXCLUDED.paystack_reference,
    paystack_transaction_id = EXCLUDED.paystack_transaction_id,
    current_period_start = EXCLUDED.current_period_start,
    current_period_end = EXCLUDED.current_period_end,
    updated_at = now();

  UPDATE public.company_payment_attempts
  SET status = 'paid',
      paid_at = v_paid_at,
      paystack_transaction_id = p_transaction_id
  WHERE id = v_attempt.id
    AND status = 'pending';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PAYMENT_ATTEMPT_RACE: payment attempt changed during activation';
  END IF;

  v_plan_name := CASE v_attempt.plan
    WHEN 'starter' THEN 'Starter'
    WHEN 'multi' THEN 'Multi-Branch'
  END;

  INSERT INTO public.audit_events (
    company_id, actor_user_id, action, entity_type, entity_id, metadata
  )
  VALUES (
    v_attempt.company_id,
    p_actor_user_id,
    'SUBSCRIPTION_ACTIVATED',
    'company_subscription',
    v_attempt.company_id::text,
    jsonb_build_object(
      'plan', v_attempt.plan,
      'amountNaira', v_attempt.amount_naira,
      'reference', p_reference,
      'transactionId', p_transaction_id,
      'source', p_source,
      'periodStart', v_start,
      'periodEnd', v_end
    )
  );

  RETURN jsonb_build_object(
    'processed', true,
    'alreadyProcessed', false,
    'companyId', v_attempt.company_id,
    'plan', v_attempt.plan,
    'periodStart', v_start,
    'periodEnd', v_end,
    'planName', v_plan_name
  );
END;
$$;

REVOKE ALL ON FUNCTION public.activate_company_subscription_from_payment(text,text,timestamptz,uuid,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activate_company_subscription_from_payment(text,text,timestamptz,uuid,text)
  TO service_role;
