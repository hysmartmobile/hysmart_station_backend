-- HySmart Station: Enterprise request, quotation and payment submission workflow.
-- Local migration only. Do not apply without separate staging approval.
-- Existing Starter/Multi billing and Enterprise activation history remain intact.

CREATE TABLE IF NOT EXISTS public.enterprise_subscription_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  requested_by uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'submitted'
    CHECK (status IN ('submitted','needs_information','approved_for_quote','rejected')),
  branch_count integer CHECK (branch_count IS NULL OR branch_count >= 1),
  requirements text CHECK (requirements IS NULL OR length(requirements) <= 5000),
  customer_note text CHECK (customer_note IS NULL OR length(customer_note) <= 2000),
  admin_note text CHECK (admin_note IS NULL OR length(admin_note) <= 2000),
  reviewed_by uuid REFERENCES auth.users(id) ON DELETE RESTRICT,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS enterprise_requests_company_created_idx
  ON public.enterprise_subscription_requests(company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS enterprise_requests_status_created_idx
  ON public.enterprise_subscription_requests(status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.enterprise_commercial_quotes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL REFERENCES public.enterprise_subscription_requests(id) ON DELETE RESTRICT,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  quote_reference text NOT NULL,
  amount_naira integer NOT NULL CHECK (amount_naira > 0),
  branch_limit integer NOT NULL CHECK (branch_limit >= 6),
  scope text NOT NULL CHECK (length(trim(scope)) BETWEEN 1 AND 5000),
  payment_instructions text NOT NULL CHECK (length(trim(payment_instructions)) BETWEEN 1 AND 3000),
  expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','sent','accepted','declined','revision_requested','expired')),
  created_by uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  sent_at timestamptz,
  responded_by uuid REFERENCES auth.users(id) ON DELETE RESTRICT,
  responded_at timestamptz,
  response_note text CHECK (response_note IS NULL OR length(response_note) <= 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT enterprise_commercial_quote_reference_valid
    CHECK (length(trim(quote_reference)) BETWEEN 4 AND 120),
  CONSTRAINT enterprise_commercial_quote_expiry_valid
    CHECK (expires_at > created_at)
);

CREATE UNIQUE INDEX IF NOT EXISTS enterprise_commercial_quotes_reference_uidx
  ON public.enterprise_commercial_quotes(lower(trim(quote_reference)));
CREATE INDEX IF NOT EXISTS enterprise_commercial_quotes_company_created_idx
  ON public.enterprise_commercial_quotes(company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS enterprise_commercial_quotes_request_idx
  ON public.enterprise_commercial_quotes(request_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.enterprise_payment_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_id uuid NOT NULL REFERENCES public.enterprise_commercial_quotes(id) ON DELETE RESTRICT,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  submitted_by uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  payment_method text NOT NULL
    CHECK (payment_method IN ('bank_transfer','paystack','payment_proof')),
  amount_naira integer NOT NULL CHECK (amount_naira > 0),
  payment_reference text,
  paid_at timestamptz,
  proof_path text,
  paystack_reference text,
  paystack_transaction_id text,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','rejected','verified')),
  rejection_reason text CHECK (rejection_reason IS NULL OR length(rejection_reason) BETWEEN 1 AND 1000),
  reviewed_by uuid REFERENCES auth.users(id) ON DELETE RESTRICT,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT enterprise_payment_submission_reference_valid
    CHECK (payment_reference IS NULL OR length(trim(payment_reference)) BETWEEN 4 AND 120),
  CONSTRAINT enterprise_payment_submission_method_details CHECK (
    (payment_method = 'bank_transfer' AND payment_reference IS NOT NULL AND paid_at IS NOT NULL)
    OR
    (payment_method = 'paystack' AND paystack_reference IS NOT NULL)
    OR
    (payment_method = 'payment_proof' AND proof_path IS NOT NULL AND paid_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS enterprise_payment_submissions_company_created_idx
  ON public.enterprise_payment_submissions(company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS enterprise_payment_submissions_quote_created_idx
  ON public.enterprise_payment_submissions(quote_id, created_at DESC);
CREATE INDEX IF NOT EXISTS enterprise_payment_submissions_status_created_idx
  ON public.enterprise_payment_submissions(status, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS enterprise_payment_submissions_paystack_reference_uidx
  ON public.enterprise_payment_submissions(paystack_reference)
  WHERE paystack_reference IS NOT NULL;

ALTER TABLE public.enterprise_subscription_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.enterprise_commercial_quotes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.enterprise_payment_submissions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.enterprise_subscription_requests
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE public.enterprise_commercial_quotes
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE public.enterprise_payment_submissions
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.enterprise_subscription_requests IS
  'Enterprise plan requests submitted by active company owners or company admins.';
COMMENT ON TABLE public.enterprise_commercial_quotes IS
  'Mutable customer-facing commercial quotations; distinct from immutable activation history.';
COMMENT ON TABLE public.enterprise_payment_submissions IS
  'Customer-submitted Enterprise payment claims awaiting independent verification.';

-- Private bucket. Access is mediated by authenticated API routes and signed URLs.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'enterprise-payment-evidence',
  'enterprise-payment-evidence',
  false,
  5242880,
  ARRAY['image/jpeg','image/png','application/pdf']
)
ON CONFLICT (id) DO UPDATE SET
  public = false,
  file_size_limit = 5242880,
  allowed_mime_types = ARRAY['image/jpeg','image/png','application/pdf'];

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.enterprise_subscription_requests TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.enterprise_commercial_quotes TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.enterprise_payment_submissions TO service_role;

-- Connect customer payment submissions to immutable Enterprise verification.
ALTER TABLE public.enterprise_payment_verifications
  ADD COLUMN IF NOT EXISTS payment_submission_id uuid
  REFERENCES public.enterprise_payment_submissions(id) ON DELETE RESTRICT;

CREATE UNIQUE INDEX IF NOT EXISTS enterprise_payment_verifications_submission_uidx
  ON public.enterprise_payment_verifications(payment_submission_id)
  WHERE payment_submission_id IS NOT NULL;

-- Preserve the legacy verification constraint and historical payment records.


-- Customer request submission: exact active company owner/admin only.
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

  IF p_branch_count IS NOT NULL AND p_branch_count < 1 THEN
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

-- Creator review is restricted to active creator administrators.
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

  IF p_status IN ('needs_information', 'rejected')
     AND NULLIF(trim(COALESCE(p_admin_note, '')), '') IS NULL THEN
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

-- Customer responds to a request for more information.
CREATE OR REPLACE FUNCTION public.respond_to_enterprise_subscription_request(
  p_request_id uuid,
  p_actor_user_id uuid,
  p_requirements text DEFAULT NULL,
  p_customer_note text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_request record;
BEGIN
  SELECT * INTO v_request
  FROM public.enterprise_subscription_requests
  WHERE id = p_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ENTERPRISE_REQUEST_NOT_FOUND';
  END IF;

  IF p_actor_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.company_members
    WHERE company_id = v_request.company_id
      AND user_id = p_actor_user_id
      AND status = 'active'
      AND role IN ('COMPANY_OWNER', 'COMPANY_ADMIN')
  ) THEN
    RAISE EXCEPTION 'ENTERPRISE_COMPANY_ACCESS_DENIED';
  END IF;

  IF v_request.status <> 'needs_information' THEN
    RAISE EXCEPTION 'ENTERPRISE_REQUEST_NOT_AWAITING_CUSTOMER';
  END IF;

  IF NULLIF(trim(COALESCE(p_requirements, '')), '') IS NULL
     AND NULLIF(trim(COALESCE(p_customer_note, '')), '') IS NULL THEN
    RAISE EXCEPTION 'ENTERPRISE_CUSTOMER_RESPONSE_REQUIRED';
  END IF;

  UPDATE public.enterprise_subscription_requests
  SET requirements = COALESCE(
        NULLIF(trim(COALESCE(p_requirements, '')), ''),
        requirements
      ),
      customer_note = COALESCE(
        NULLIF(trim(COALESCE(p_customer_note, '')), ''),
        customer_note
      ),
      status = 'submitted',
      updated_at = now()
  WHERE id = p_request_id;

  INSERT INTO public.audit_events (
    company_id, actor_user_id, action, entity_type, entity_id, metadata
  )
  VALUES (
    v_request.company_id,
    p_actor_user_id,
    'ENTERPRISE_REQUEST_CUSTOMER_RESPONSE',
    'enterprise_subscription_request',
    p_request_id::text,
    jsonb_build_object(
      'requirementsUpdated', NULLIF(trim(COALESCE(p_requirements, '')), '') IS NOT NULL,
      'customerNoteUpdated', NULLIF(trim(COALESCE(p_customer_note, '')), '') IS NOT NULL
    )
  );

  RETURN jsonb_build_object(
    'requestId', p_request_id,
    'status', 'submitted'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.submit_enterprise_subscription_request(uuid, uuid, integer, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.review_enterprise_subscription_request(uuid, uuid, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_enterprise_subscription_request(uuid, uuid, integer, text, text)
  TO service_role;
REVOKE ALL ON FUNCTION public.respond_to_enterprise_subscription_request(uuid, uuid, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.respond_to_enterprise_subscription_request(uuid, uuid, text, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.review_enterprise_subscription_request(uuid, uuid, text, text)
  TO service_role;


-- Creator creates and sends a quotation only for an approved request.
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

-- Customer response is limited to an active owner/admin of the quote's company.
CREATE OR REPLACE FUNCTION public.respond_to_enterprise_commercial_quote(
  p_quote_id uuid,
  p_actor_user_id uuid,
  p_response text,
  p_response_note text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_quote record;
BEGIN
  SELECT * INTO v_quote
  FROM public.enterprise_commercial_quotes
  WHERE id = p_quote_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ENTERPRISE_QUOTE_NOT_FOUND';
  END IF;

  IF p_actor_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.company_members
    WHERE company_id = v_quote.company_id
      AND user_id = p_actor_user_id
      AND status = 'active'
      AND role IN ('COMPANY_OWNER', 'COMPANY_ADMIN')
  ) THEN
    RAISE EXCEPTION 'ENTERPRISE_COMPANY_ACCESS_DENIED';
  END IF;

  IF p_response NOT IN ('accepted', 'declined', 'revision_requested') THEN
    RAISE EXCEPTION 'INVALID_ENTERPRISE_QUOTE_RESPONSE';
  END IF;

  IF v_quote.status <> 'sent' OR v_quote.expires_at <= now() THEN
    RAISE EXCEPTION 'ENTERPRISE_QUOTE_NOT_RESPONDABLE';
  END IF;

  IF p_response IN ('declined', 'revision_requested')
     AND NULLIF(trim(COALESCE(p_response_note, '')), '') IS NULL THEN
    RAISE EXCEPTION 'ENTERPRISE_RESPONSE_NOTE_REQUIRED';
  END IF;

  UPDATE public.enterprise_commercial_quotes
  SET status = p_response,
      responded_by = p_actor_user_id,
      responded_at = now(),
      response_note = NULLIF(trim(COALESCE(p_response_note, '')), ''),
      updated_at = now()
  WHERE id = p_quote_id;

  INSERT INTO public.audit_events (
    company_id, actor_user_id, action, entity_type, entity_id, metadata
  )
  VALUES (
    v_quote.company_id, p_actor_user_id, 'ENTERPRISE_QUOTE_CUSTOMER_RESPONSE',
    'enterprise_commercial_quote', p_quote_id::text,
    jsonb_build_object('status', p_response, 'responseNote', p_response_note)
  );

  RETURN jsonb_build_object('quoteId', p_quote_id, 'status', p_response);
END;
$$;

REVOKE ALL ON FUNCTION public.create_enterprise_commercial_quote(uuid, uuid, text, integer, integer, text, text, timestamptz)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.respond_to_enterprise_commercial_quote(uuid, uuid, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_enterprise_commercial_quote(uuid, uuid, text, integer, integer, text, text, timestamptz)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.respond_to_enterprise_commercial_quote(uuid, uuid, text, text)
  TO service_role;

-- A creator admin verifies one exact customer submission, never free-typed payment details.

-- Extend the legacy method constraint without removing any historical method.
DO $$
DECLARE
  v_constraint record;
BEGIN
  FOR v_constraint IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.enterprise_payment_verifications'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%payment_method%'
  LOOP
    EXECUTE format(
      'ALTER TABLE public.enterprise_payment_verifications DROP CONSTRAINT %I',
      v_constraint.conname
    );
  END LOOP;
END;
$$;

ALTER TABLE public.enterprise_payment_verifications
  ADD CONSTRAINT enterprise_payment_verifications_payment_method_all_check
  CHECK (payment_method IN (
    'bank_transfer', 'cash', 'card', 'other', 'paystack', 'payment_proof'
  ));

-- Customer submits a payment claim against an accepted, unexpired quote.
CREATE OR REPLACE FUNCTION public.submit_enterprise_payment_submission(
  p_quote_id uuid,
  p_actor_user_id uuid,
  p_payment_method text,
  p_amount_naira integer,
  p_payment_reference text DEFAULT NULL,
  p_paid_at timestamptz DEFAULT NULL,
  p_proof_path text DEFAULT NULL,
  p_paystack_reference text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_quote record;
  v_submission_id uuid;
BEGIN
  SELECT * INTO v_quote
  FROM public.enterprise_commercial_quotes
  WHERE id = p_quote_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ENTERPRISE_QUOTE_NOT_FOUND';
  END IF;

  IF p_actor_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.company_members
    WHERE company_id = v_quote.company_id
      AND user_id = p_actor_user_id
      AND status = 'active'
      AND role IN ('COMPANY_OWNER', 'COMPANY_ADMIN')
  ) THEN
    RAISE EXCEPTION 'ENTERPRISE_COMPANY_ACCESS_DENIED';
  END IF;

  IF v_quote.status <> 'accepted' OR v_quote.expires_at <= now()
     OR p_amount_naira IS NULL OR p_amount_naira <> v_quote.amount_naira THEN
    RAISE EXCEPTION 'INVALID_ENTERPRISE_PAYMENT_SUBMISSION';
  END IF;

  IF p_payment_method IS NULL
     OR p_payment_method NOT IN ('bank_transfer', 'paystack', 'payment_proof') THEN
    RAISE EXCEPTION 'INVALID_ENTERPRISE_PAYMENT_METHOD';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.enterprise_payment_verifications
    WHERE quote_reference = v_quote.quote_reference
  ) THEN
    RAISE EXCEPTION 'ENTERPRISE_PAYMENT_ALREADY_VERIFIED';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.enterprise_payment_submissions
    WHERE quote_id = p_quote_id AND status = 'pending'
  ) THEN
    RAISE EXCEPTION 'ENTERPRISE_PAYMENT_SUBMISSION_ALREADY_PENDING';
  END IF;

  IF p_payment_method = 'bank_transfer' THEN
    IF NULLIF(trim(COALESCE(p_payment_reference, '')), '') IS NULL
       OR length(trim(p_payment_reference)) NOT BETWEEN 4 AND 120
       OR p_paid_at IS NULL THEN
      RAISE EXCEPTION 'INVALID_ENTERPRISE_BANK_TRANSFER_DETAILS';
    END IF;
  ELSIF p_payment_method = 'paystack' THEN
    IF NULLIF(trim(COALESCE(p_paystack_reference, '')), '') IS NULL
       OR length(trim(p_paystack_reference)) NOT BETWEEN 4 AND 120 THEN
      RAISE EXCEPTION 'INVALID_ENTERPRISE_PAYSTACK_REFERENCE';
    END IF;
  ELSIF p_payment_method = 'payment_proof' THEN
    IF NULLIF(trim(COALESCE(p_proof_path, '')), '') IS NULL
       OR p_paid_at IS NULL
       OR left(p_proof_path, length(v_quote.company_id::text || '/' || p_actor_user_id::text || '/'))
          <> v_quote.company_id::text || '/' || p_actor_user_id::text || '/' THEN
      RAISE EXCEPTION 'INVALID_ENTERPRISE_PAYMENT_PROOF_PATH';
    END IF;
  END IF;

  INSERT INTO public.enterprise_payment_submissions (
    quote_id, company_id, submitted_by, payment_method, amount_naira,
    payment_reference, paid_at, proof_path, paystack_reference
  )
  VALUES (
    p_quote_id, v_quote.company_id, p_actor_user_id, p_payment_method,
    p_amount_naira, NULLIF(trim(COALESCE(p_payment_reference, '')), ''),
    p_paid_at, NULLIF(trim(COALESCE(p_proof_path, '')), ''),
    NULLIF(trim(COALESCE(p_paystack_reference, '')), '')
  )
  RETURNING id INTO v_submission_id;

  INSERT INTO public.audit_events (
    company_id, actor_user_id, action, entity_type, entity_id, metadata
  )
  VALUES (
    v_quote.company_id, p_actor_user_id, 'ENTERPRISE_PAYMENT_SUBMITTED',
    'enterprise_payment_submission', v_submission_id::text,
    jsonb_build_object(
      'quoteId', p_quote_id,
      'paymentMethod', p_payment_method,
      'amountNaira', p_amount_naira
    )
  );

  RETURN jsonb_build_object(
    'submissionId', v_submission_id,
    'quoteId', p_quote_id,
    'status', 'pending'
  );
END;
$$;

-- Creator rejects a pending claim with a mandatory reason; customer may resubmit.
CREATE OR REPLACE FUNCTION public.reject_enterprise_payment_submission(
  p_submission_id uuid,
  p_actor_user_id uuid,
  p_rejection_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_submission record;
BEGIN
  IF p_actor_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.creator_admins
    WHERE user_id = p_actor_user_id AND active = true
  ) THEN
    RAISE EXCEPTION 'CREATOR_ACCESS_DENIED';
  END IF;

  IF NULLIF(trim(COALESCE(p_rejection_reason, '')), '') IS NULL
     OR length(trim(p_rejection_reason)) > 1000 THEN
    RAISE EXCEPTION 'ENTERPRISE_PAYMENT_REJECTION_REASON_REQUIRED';
  END IF;

  SELECT * INTO v_submission
  FROM public.enterprise_payment_submissions
  WHERE id = p_submission_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ENTERPRISE_PAYMENT_SUBMISSION_NOT_FOUND';
  END IF;

  IF v_submission.status <> 'pending' THEN
    RAISE EXCEPTION 'ENTERPRISE_PAYMENT_SUBMISSION_NOT_PENDING';
  END IF;

  UPDATE public.enterprise_payment_submissions
  SET status = 'rejected',
      rejection_reason = trim(p_rejection_reason),
      reviewed_by = p_actor_user_id,
      reviewed_at = now(),
      updated_at = now()
  WHERE id = p_submission_id;

  INSERT INTO public.audit_events (
    company_id, actor_user_id, action, entity_type, entity_id, metadata
  )
  VALUES (
    v_submission.company_id, p_actor_user_id, 'ENTERPRISE_PAYMENT_SUBMISSION_REJECTED',
    'enterprise_payment_submission', p_submission_id::text,
    jsonb_build_object('reason', trim(p_rejection_reason))
  );

  RETURN jsonb_build_object(
    'submissionId', p_submission_id,
    'status', 'rejected'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.submit_enterprise_payment_submission(uuid, uuid, text, integer, text, timestamptz, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reject_enterprise_payment_submission(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_enterprise_payment_submission(uuid, uuid, text, integer, text, timestamptz, text, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.reject_enterprise_payment_submission(uuid, uuid, text)
  TO service_role;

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

  IF v_submission.quote_status <> 'accepted'
     OR v_submission.expires_at <= now()
     OR v_submission.amount_naira <> v_submission.quote_amount THEN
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

  v_paid_at := COALESCE(p_paid_at, v_submission.paid_at, now());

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

-- Activation derives company, amount and branch limit from the accepted stored quote.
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

  IF v_quote.status <> 'accepted' OR v_quote.expires_at <= now() THEN
    RAISE EXCEPTION 'ENTERPRISE_QUOTE_NOT_ACCEPTED_OR_EXPIRED';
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

REVOKE ALL ON FUNCTION public.verify_enterprise_payment_submission(uuid, uuid, text, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.activate_accepted_enterprise_quote(uuid, uuid)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.verify_enterprise_payment_submission(uuid, uuid, text, timestamptz, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.activate_accepted_enterprise_quote(uuid, uuid)
  TO service_role;

COMMENT ON FUNCTION public.verify_enterprise_payment_submission(uuid, uuid, text, timestamptz, text) IS
  'Creator-admin verification of a specific accepted-quote payment submission; creates immutable verification linked to that submission.';
COMMENT ON FUNCTION public.activate_accepted_enterprise_quote(uuid, uuid) IS
  'Activates Enterprise using the accepted quote terms and its linked verified payment submission.';
