-- HySmart Station: formal Enterprise payment verification.
-- Local migration only. Do not apply without separate staging approval.

CREATE TABLE IF NOT EXISTS public.enterprise_payment_verifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  quote_reference text NOT NULL,
  amount_naira integer NOT NULL CHECK (amount_naira > 0),
  payment_reference text NOT NULL,
  payment_method text NOT NULL
    CHECK (payment_method IN ('bank_transfer', 'cash', 'card', 'other')),
  paid_at timestamptz NOT NULL,
  verified_by uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  verified_at timestamptz NOT NULL DEFAULT now(),
  evidence_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT enterprise_payment_quote_reference_valid
    CHECK (length(trim(quote_reference)) BETWEEN 4 AND 120),
  CONSTRAINT enterprise_payment_reference_valid
    CHECK (length(trim(payment_reference)) BETWEEN 4 AND 120),
  CONSTRAINT enterprise_payment_evidence_note_valid
    CHECK (evidence_note IS NULL OR length(evidence_note) <= 1000)
);

CREATE UNIQUE INDEX IF NOT EXISTS enterprise_payment_quote_reference_uidx
  ON public.enterprise_payment_verifications (lower(trim(quote_reference)));

CREATE UNIQUE INDEX IF NOT EXISTS enterprise_payment_reference_uidx
  ON public.enterprise_payment_verifications (lower(trim(payment_reference)));

CREATE INDEX IF NOT EXISTS enterprise_payment_company_verified_idx
  ON public.enterprise_payment_verifications(company_id, verified_at DESC);

ALTER TABLE public.enterprise_payment_verifications ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.enterprise_payment_verifications
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.enterprise_payment_verifications IS
  'Immutable creator-admin records of manually verified Enterprise customer payments.';

CREATE OR REPLACE FUNCTION public.prevent_enterprise_payment_verification_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'ENTERPRISE_PAYMENT_VERIFICATION_IMMUTABLE: payment verification history cannot be changed or deleted';
END;
$$;

DROP TRIGGER IF EXISTS enterprise_payment_verifications_no_update
  ON public.enterprise_payment_verifications;
DROP TRIGGER IF EXISTS enterprise_payment_verifications_no_delete
  ON public.enterprise_payment_verifications;

CREATE TRIGGER enterprise_payment_verifications_no_update
  BEFORE UPDATE ON public.enterprise_payment_verifications
  FOR EACH ROW EXECUTE FUNCTION public.prevent_enterprise_payment_verification_mutation();

CREATE TRIGGER enterprise_payment_verifications_no_delete
  BEFORE DELETE ON public.enterprise_payment_verifications
  FOR EACH ROW EXECUTE FUNCTION public.prevent_enterprise_payment_verification_mutation();

REVOKE ALL ON FUNCTION public.prevent_enterprise_payment_verification_mutation()
  FROM PUBLIC, anon, authenticated, service_role;

-- A quotation activation must point to the exact verified payment record.
ALTER TABLE public.enterprise_subscription_quotes
  ADD COLUMN IF NOT EXISTS payment_verification_id uuid
  REFERENCES public.enterprise_payment_verifications(id) ON DELETE RESTRICT;

CREATE UNIQUE INDEX IF NOT EXISTS enterprise_subscription_quotes_payment_verification_uidx
  ON public.enterprise_subscription_quotes(payment_verification_id)
  WHERE payment_verification_id IS NOT NULL;

-- Only the service-role API can record a verification. The function independently
-- checks active creator-admin status and writes the audit event atomically.
CREATE OR REPLACE FUNCTION public.record_enterprise_payment_verification(
  p_company_id uuid,
  p_quote_reference text,
  p_amount_naira integer,
  p_payment_reference text,
  p_payment_method text,
  p_paid_at timestamptz,
  p_evidence_note text,
  p_actor_user_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_verification public.enterprise_payment_verifications%rowtype;
BEGIN
  IF p_company_id IS NULL
     OR p_actor_user_id IS NULL
     OR p_quote_reference IS NULL
     OR length(trim(p_quote_reference)) NOT BETWEEN 4 AND 120
     OR p_amount_naira IS NULL
     OR p_amount_naira <= 0
     OR p_payment_reference IS NULL
     OR length(trim(p_payment_reference)) NOT BETWEEN 4 AND 120
     OR p_payment_method IS NULL
     OR p_payment_method NOT IN ('bank_transfer', 'cash', 'card', 'other')
     OR p_paid_at IS NULL
     OR (p_evidence_note IS NOT NULL AND length(p_evidence_note) > 1000) THEN
    RAISE EXCEPTION 'INVALID_ENTERPRISE_PAYMENT: valid company, quotation, amount, payment reference, method and payment date are required';
  END IF;

  PERFORM 1
  FROM public.companies
  WHERE id = p_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'COMPANY_NOT_FOUND: the selected company does not exist';
  END IF;

  PERFORM 1
  FROM public.creator_admins
  WHERE user_id = p_actor_user_id
    AND active = true
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'CREATOR_ACCESS_DENIED: active creator administrator approval is required';
  END IF;

  INSERT INTO public.enterprise_payment_verifications (
    company_id,
    quote_reference,
    amount_naira,
    payment_reference,
    payment_method,
    paid_at,
    verified_by,
    evidence_note
  )
  VALUES (
    p_company_id,
    trim(p_quote_reference),
    p_amount_naira,
    trim(p_payment_reference),
    p_payment_method,
    p_paid_at,
    p_actor_user_id,
    NULLIF(trim(p_evidence_note), '')
  )
  RETURNING * INTO v_verification;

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
    'ENTERPRISE_PAYMENT_VERIFIED',
    'enterprise_payment_verification',
    v_verification.id::text,
    jsonb_build_object(
      'quoteReference', v_verification.quote_reference,
      'amountNaira', v_verification.amount_naira,
      'paymentReference', v_verification.payment_reference,
      'paymentMethod', v_verification.payment_method,
      'paidAt', v_verification.paid_at,
      'verifiedAt', v_verification.verified_at
    )
  );

  RETURN jsonb_build_object(
    'verified', true,
    'verificationId', v_verification.id,
    'companyId', v_verification.company_id,
    'quoteReference', v_verification.quote_reference,
    'amountNaira', v_verification.amount_naira,
    'paymentReference', v_verification.payment_reference,
    'paymentMethod', v_verification.payment_method,
    'paidAt', v_verification.paid_at,
    'verifiedAt', v_verification.verified_at
  );

EXCEPTION
  WHEN unique_violation THEN
    RAISE EXCEPTION 'ENTERPRISE_PAYMENT_VERIFICATION_ALREADY_EXISTS: quotation or payment reference has already been recorded';
END;
$$;

REVOKE ALL ON FUNCTION public.record_enterprise_payment_verification(
  uuid, text, integer, text, text, timestamptz, text, uuid
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.record_enterprise_payment_verification(
  uuid, text, integer, text, text, timestamptz, text, uuid
) TO service_role;

-- Replace the previous activation function. An exact verified payment is now
-- mandatory before an Enterprise subscription can be activated.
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
  v_payment public.enterprise_payment_verifications%rowtype;
  v_start timestamptz;
  v_end timestamptz;
  v_inserted integer;
BEGIN
  IF p_company_id IS NULL
     OR p_actor_user_id IS NULL
     OR p_quote_reference IS NULL
     OR length(trim(p_quote_reference)) NOT BETWEEN 4 AND 120
     OR p_amount_naira IS NULL
     OR p_amount_naira <= 0
     OR p_branch_limit IS NULL
     OR p_branch_limit < 6 THEN
    RAISE EXCEPTION 'INVALID_ENTERPRISE_TERMS: valid company, quotation reference, positive amount and at least six branches are required';
  END IF;

  -- Serialize all activations for this company.
  PERFORM 1
  FROM public.companies
  WHERE id = p_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'COMPANY_NOT_FOUND: the selected company does not exist';
  END IF;

  PERFORM 1
  FROM public.creator_admins
  WHERE user_id = p_actor_user_id
    AND active = true
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'CREATOR_ACCESS_DENIED: active creator administrator approval is required';
  END IF;

  -- Require a verified payment matching the company, quote and agreed amount.
  SELECT * INTO v_payment
  FROM public.enterprise_payment_verifications
  WHERE company_id = p_company_id
    AND lower(trim(quote_reference)) = lower(trim(p_quote_reference))
    AND amount_naira = p_amount_naira
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ENTERPRISE_PAYMENT_NOT_VERIFIED: matching verified payment is required before activation';
  END IF;

  -- A previously activated quote is idempotent only when it points to this
  -- exact payment verification and the original activation terms.
  SELECT * INTO v_quote
  FROM public.enterprise_subscription_quotes
  WHERE lower(trim(quote_reference)) = lower(trim(p_quote_reference))
  FOR UPDATE;

  IF FOUND THEN
    IF v_quote.company_id = p_company_id
       AND v_quote.amount_naira = p_amount_naira
       AND v_quote.branch_limit = p_branch_limit
       AND v_quote.payment_verification_id = v_payment.id THEN
      RETURN jsonb_build_object(
        'processed', false,
        'alreadyProcessed', true,
        'companyId', v_quote.company_id,
        'plan', 'enterprise',
        'quoteReference', v_quote.quote_reference,
        'paymentVerificationId', v_quote.payment_verification_id,
        'periodStart', v_quote.current_period_start,
        'periodEnd', v_quote.current_period_end
      );
    END IF;

    RAISE EXCEPTION 'ENTERPRISE_QUOTE_ALREADY_USED: quotation reference belongs to different activation terms or payment';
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

  INSERT INTO public.enterprise_subscription_quotes (
    company_id,
    quote_reference,
    amount_naira,
    branch_limit,
    activated_by,
    current_period_start,
    current_period_end,
    payment_verification_id
  )
  VALUES (
    p_company_id,
    trim(p_quote_reference),
    p_amount_naira,
    p_branch_limit,
    p_actor_user_id,
    v_start,
    v_end,
    v_payment.id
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
       AND v_quote.branch_limit = p_branch_limit
       AND v_quote.payment_verification_id = v_payment.id THEN
      RETURN jsonb_build_object(
        'processed', false,
        'alreadyProcessed', true,
        'companyId', v_quote.company_id,
        'plan', 'enterprise',
        'quoteReference', v_quote.quote_reference,
        'paymentVerificationId', v_quote.payment_verification_id,
        'periodStart', v_quote.current_period_start,
        'periodEnd', v_quote.current_period_end
      );
    END IF;

    RAISE EXCEPTION 'ENTERPRISE_QUOTE_ALREADY_USED: quotation reference belongs to different activation terms or payment';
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
      'paymentVerificationId', v_payment.id,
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
    'paymentVerificationId', v_payment.id,
    'periodStart', v_start,
    'periodEnd', v_end
  );
END;
$$;

REVOKE ALL ON FUNCTION public.activate_enterprise_subscription_from_quote(
  uuid, text, integer, integer, uuid
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.activate_enterprise_subscription_from_quote(
  uuid, text, integer, integer, uuid
) TO service_role;
