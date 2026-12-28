-- Fair Enterprise quotation lifecycle: prevent overlapping active quotations and
-- honor payments made within the quote validity window even when review is later.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.enterprise_commercial_quotes
    WHERE status IN ('sent','accepted')
    GROUP BY request_id HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'ENTERPRISE_DUPLICATE_ACTIVE_QUOTES: resolve overlapping sent or accepted quotes before applying migration 0059';
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS enterprise_one_active_quote_per_request_uidx
  ON public.enterprise_commercial_quotes(request_id)
  WHERE status IN ('sent','accepted');

CREATE OR REPLACE FUNCTION public.verify_enterprise_payment_submission(
  p_submission_id uuid,
  p_actor_user_id uuid,
  p_paystack_transaction_id text DEFAULT NULL,
  p_paid_at timestamptz DEFAULT NULL,
  p_evidence_note text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_submission record;
  v_verification_id uuid;
  v_reference text;
  v_paid_at timestamptz;
BEGIN
  IF p_actor_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.creator_admins
    WHERE user_id = p_actor_user_id AND active = true
  ) THEN
    RAISE EXCEPTION 'CREATOR_ACCESS_DENIED';
  END IF;

  SELECT
    s.*,
    q.quote_reference,
    q.amount_naira AS quote_amount,
    q.branch_limit,
    q.status AS quote_status,
    q.expires_at
  INTO v_submission
  FROM public.enterprise_payment_submissions s
  JOIN public.enterprise_commercial_quotes q
    ON q.id = s.quote_id AND q.company_id = s.company_id
  WHERE s.id = p_submission_id
  FOR UPDATE OF s, q;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ENTERPRISE_PAYMENT_SUBMISSION_NOT_FOUND';
  END IF;

  IF v_submission.status <> 'pending' THEN
    RAISE EXCEPTION 'ENTERPRISE_PAYMENT_SUBMISSION_NOT_PENDING';
  END IF;

  v_paid_at := COALESCE(p_paid_at, v_submission.paid_at, now());

  -- A customer who paid within the quote validity window must not be penalized
  -- because the independent review happens after the quote's expiry timestamp.
  IF v_submission.quote_status <> 'accepted'
     OR v_submission.amount_naira <> v_submission.quote_amount
     OR v_paid_at > v_submission.expires_at THEN
    RAISE EXCEPTION 'INVALID_ENTERPRISE_PAYMENT_SUBMISSION';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.enterprise_payment_verifications
    WHERE quote_reference = v_submission.quote_reference
  ) THEN
    RAISE EXCEPTION 'ENTERPRISE_PAYMENT_VERIFICATION_ALREADY_EXISTS';
  END IF;

  IF v_submission.payment_method = 'paystack' THEN
    IF NULLIF(trim(v_submission.paystack_reference), '') IS NULL
       OR NULLIF(trim(COALESCE(p_paystack_transaction_id, '')), '') IS NULL THEN
      RAISE EXCEPTION 'INVALID_ENTERPRISE_PAYSTACK_VERIFICATION';
    END IF;
    v_reference := v_submission.paystack_reference;
  ELSIF v_submission.payment_method = 'bank_transfer' THEN
    IF NULLIF(trim(v_submission.payment_reference), '') IS NULL THEN
      RAISE EXCEPTION 'INVALID_ENTERPRISE_BANK_TRANSFER';
    END IF;
    v_reference := v_submission.payment_reference;
  ELSIF v_submission.payment_method = 'payment_proof' THEN
    IF NULLIF(trim(v_submission.proof_path), '') IS NULL THEN
      RAISE EXCEPTION 'INVALID_ENTERPRISE_PAYMENT_PROOF';
    END IF;
    v_reference := COALESCE(
      NULLIF(trim(v_submission.payment_reference), ''),
      'PROOF-' || replace(p_submission_id::text, '-', '')
    );
  ELSE
    RAISE EXCEPTION 'INVALID_ENTERPRISE_PAYMENT_METHOD';
  END IF;

  INSERT INTO public.enterprise_payment_verifications (
    company_id,
    quote_reference,
    amount_naira,
    payment_reference,
    payment_method,
    paid_at,
    verified_by,
    evidence_note,
    payment_submission_id
  )
  VALUES (
    v_submission.company_id,
    v_submission.quote_reference,
    v_submission.quote_amount,
    v_reference,
    v_submission.payment_method,
    v_paid_at,
    p_actor_user_id,
    NULLIF(trim(COALESCE(p_evidence_note, '')), ''),
    p_submission_id
  )
  RETURNING id INTO v_verification_id;

  UPDATE public.enterprise_payment_submissions
  SET status = 'verified',
      reviewed_by = p_actor_user_id,
      reviewed_at = now(),
      paystack_transaction_id = CASE
        WHEN payment_method = 'paystack' THEN p_paystack_transaction_id
        ELSE paystack_transaction_id
      END,
      paid_at = v_paid_at,
      updated_at = now()
  WHERE id = p_submission_id;

  INSERT INTO public.audit_events (
    company_id, actor_user_id, action, entity_type, entity_id, metadata
  )
  VALUES (
    v_submission.company_id,
    p_actor_user_id,
    'ENTERPRISE_PAYMENT_SUBMISSION_VERIFIED',
    'enterprise_payment_submission',
    p_submission_id::text,
    jsonb_build_object(
      'verificationId', v_verification_id,
      'quoteReference', v_submission.quote_reference,
      'paymentMethod', v_submission.payment_method,
      'amountNaira', v_submission.quote_amount
    )
  );

  RETURN jsonb_build_object(
    'submissionId', p_submission_id,
    'verificationId', v_verification_id,
    'status', 'verified',
    'quoteReference', v_submission.quote_reference
  );
END;
$$;

REVOKE ALL ON FUNCTION public.verify_enterprise_payment_submission(uuid, uuid, text, timestamptz, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.verify_enterprise_payment_submission(uuid, uuid, text, timestamptz, text) TO service_role;

COMMENT ON FUNCTION public.verify_enterprise_payment_submission(uuid, uuid, text, timestamptz, text) IS
  'Creator-admin verifies payment against exact quote terms; a payment made before quote expiry remains reviewable after expiry.';


-- Activation remains available after expiry when the linked payment was made
-- within the quotation's valid period and was independently verified.
CREATE OR REPLACE FUNCTION public.activate_accepted_enterprise_quote(
  p_quote_id uuid,
  p_actor_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_quote record;
  v_submission_id uuid;
  v_result jsonb;
BEGIN
  IF p_actor_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.creator_admins
    WHERE user_id = p_actor_user_id AND active = true
  ) THEN
    RAISE EXCEPTION 'CREATOR_ACCESS_DENIED';
  END IF;

  SELECT *
  INTO v_quote
  FROM public.enterprise_commercial_quotes
  WHERE id = p_quote_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ENTERPRISE_QUOTE_NOT_FOUND';
  END IF;

  IF v_quote.status <> 'accepted' THEN
    RAISE EXCEPTION 'ENTERPRISE_QUOTE_NOT_ACCEPTED';
  END IF;

  SELECT s.id
  INTO v_submission_id
  FROM public.enterprise_payment_submissions s
  JOIN public.enterprise_payment_verifications v
    ON v.payment_submission_id = s.id
  WHERE s.quote_id = p_quote_id
    AND s.company_id = v_quote.company_id
    AND s.status = 'verified'
    AND s.amount_naira = v_quote.amount_naira
    AND s.paid_at <= v_quote.expires_at
  ORDER BY s.reviewed_at DESC
  LIMIT 1;

  IF v_submission_id IS NULL THEN
    RAISE EXCEPTION 'ENTERPRISE_PAYMENT_NOT_VERIFIED';
  END IF;

  v_result := public.activate_enterprise_subscription_from_quote(
    v_quote.company_id,
    v_quote.quote_reference,
    v_quote.amount_naira,
    v_quote.branch_limit,
    p_actor_user_id
  );

  RETURN v_result || jsonb_build_object(
    'quoteId', p_quote_id,
    'paymentSubmissionId', v_submission_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.activate_accepted_enterprise_quote(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activate_accepted_enterprise_quote(uuid, uuid) TO service_role;


-- Require a written, auditable rationale for every request decision, including approval.
CREATE OR REPLACE FUNCTION public.review_enterprise_subscription_request(
  p_request_id uuid,
  p_actor_user_id uuid,
  p_status text,
  p_admin_note text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_request record;
BEGIN
  IF p_actor_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.creator_admins
    WHERE user_id = p_actor_user_id AND active = true
  ) THEN
    RAISE EXCEPTION 'CREATOR_ACCESS_DENIED';
  END IF;

  IF p_status NOT IN ('needs_information', 'approved_for_quote', 'rejected') THEN
    RAISE EXCEPTION 'INVALID_ENTERPRISE_REQUEST_REVIEW';
  END IF;

  SELECT * INTO v_request
  FROM public.enterprise_subscription_requests
  WHERE id = p_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ENTERPRISE_REQUEST_NOT_FOUND';
  END IF;

  IF v_request.status NOT IN ('submitted', 'needs_information') THEN
    RAISE EXCEPTION 'ENTERPRISE_REQUEST_NOT_REVIEWABLE';
  END IF;

  IF NULLIF(trim(COALESCE(p_admin_note, '')), '') IS NULL THEN
    RAISE EXCEPTION 'ENTERPRISE_REVIEW_NOTE_REQUIRED';
  END IF;

  UPDATE public.enterprise_subscription_requests
  SET status = p_status,
      admin_note = NULLIF(trim(COALESCE(p_admin_note, '')), ''),
      reviewed_by = p_actor_user_id,
      reviewed_at = now(),
      updated_at = now()
  WHERE id = p_request_id;

  INSERT INTO public.audit_events (
    company_id, actor_user_id, action, entity_type, entity_id, metadata
  )
  VALUES (
    v_request.company_id, p_actor_user_id, 'ENTERPRISE_REQUEST_REVIEWED',
    'enterprise_subscription_request', p_request_id::text,
    jsonb_build_object('status', p_status, 'adminNote', p_admin_note)
  );

  RETURN jsonb_build_object('requestId', p_request_id, 'status', p_status);
END;
$$;

REVOKE ALL ON FUNCTION public.review_enterprise_subscription_request(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.review_enterprise_subscription_request(uuid, uuid, text, text) TO service_role;


-- Allow a replacement quote after an unanswered quotation has actually expired.
CREATE OR REPLACE FUNCTION public.create_enterprise_commercial_quote(
  p_request_id uuid,
  p_actor_user_id uuid,
  p_quote_reference text,
  p_amount_naira integer,
  p_branch_limit integer,
  p_scope text,
  p_payment_instructions text,
  p_expires_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_request record;
  v_quote_id uuid;
BEGIN
  IF p_actor_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.creator_admins
    WHERE user_id = p_actor_user_id AND active = true
  ) THEN
    RAISE EXCEPTION 'CREATOR_ACCESS_DENIED';
  END IF;

  IF p_amount_naira IS NULL OR p_amount_naira <= 0
     OR p_branch_limit IS NULL OR p_branch_limit < 6
     OR NULLIF(trim(COALESCE(p_quote_reference, '')), '') IS NULL
     OR length(trim(p_quote_reference)) NOT BETWEEN 4 AND 120
     OR NULLIF(trim(COALESCE(p_scope, '')), '') IS NULL
     OR length(p_scope) > 5000
     OR NULLIF(trim(COALESCE(p_payment_instructions, '')), '') IS NULL
     OR length(p_payment_instructions) > 3000
     OR p_expires_at IS NULL OR p_expires_at <= now() THEN
    RAISE EXCEPTION 'INVALID_ENTERPRISE_QUOTE';
  END IF;

  SELECT * INTO v_request
  FROM public.enterprise_subscription_requests
  WHERE id = p_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ENTERPRISE_REQUEST_NOT_FOUND';
  END IF;

  IF v_request.status <> 'approved_for_quote' THEN
    RAISE EXCEPTION 'ENTERPRISE_REQUEST_NOT_APPROVED_FOR_QUOTE';
  END IF;

  -- Expire a previous unanswered quote before issuing a replacement.
  UPDATE public.enterprise_commercial_quotes
  SET status = 'expired', updated_at = now()
  WHERE request_id = p_request_id
    AND status IN ('sent','accepted')
    AND expires_at <= now()
    AND NOT EXISTS (
      SELECT 1 FROM public.enterprise_payment_submissions s
      WHERE s.quote_id = public.enterprise_commercial_quotes.id
        AND s.status IN ('pending','verified')
    );

  INSERT INTO public.enterprise_commercial_quotes (
    request_id, company_id, quote_reference, amount_naira, branch_limit,
    scope, payment_instructions, expires_at, status, created_by, sent_at
  )
  VALUES (
    p_request_id, v_request.company_id, trim(p_quote_reference),
    p_amount_naira, p_branch_limit, trim(p_scope),
    trim(p_payment_instructions), p_expires_at, 'sent',
    p_actor_user_id, now()
  )
  RETURNING id INTO v_quote_id;

  INSERT INTO public.audit_events (
    company_id, actor_user_id, action, entity_type, entity_id, metadata
  )
  VALUES (
    v_request.company_id, p_actor_user_id, 'ENTERPRISE_QUOTE_SENT',
    'enterprise_commercial_quote', v_quote_id::text,
    jsonb_build_object(
      'requestId', p_request_id,
      'quoteReference', trim(p_quote_reference),
      'amountNaira', p_amount_naira,
      'branchLimit', p_branch_limit,
      'expiresAt', p_expires_at
    )
  );

  RETURN jsonb_build_object(
    'quoteId', v_quote_id,
    'quoteReference', trim(p_quote_reference),
    'status', 'sent'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_enterprise_commercial_quote(uuid, uuid, text, integer, integer, text, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_enterprise_commercial_quote(uuid, uuid, text, integer, integer, text, text, timestamptz) TO service_role;
