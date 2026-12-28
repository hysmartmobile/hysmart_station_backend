-- v2.45.1: Enforce Group Enterprise payment lifecycle at the database boundary.
-- Additive and compatible with existing bank-transfer and payment-proof submissions.
BEGIN;

-- A provider transaction may settle only one Group Enterprise payment record.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.group_enterprise_payment_submissions
    WHERE paystack_transaction_id IS NOT NULL
    GROUP BY paystack_transaction_id
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'DUPLICATE_GROUP_PAYSTACK_TRANSACTION_IDS_REQUIRE_RECONCILIATION';
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS group_enterprise_paystack_transaction_id_uidx
  ON public.group_enterprise_payment_submissions(paystack_transaction_id)
  WHERE paystack_transaction_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.guard_group_enterprise_payment_lifecycle()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_quote public.group_enterprise_quotes%ROWTYPE;
  v_status_changed boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.quote_id IS DISTINCT FROM OLD.quote_id
       OR NEW.submitted_by IS DISTINCT FROM OLD.submitted_by
       OR NEW.payment_method IS DISTINCT FROM OLD.payment_method
       OR NEW.amount_naira IS DISTINCT FROM OLD.amount_naira
       OR NEW.payment_reference IS DISTINCT FROM OLD.payment_reference
       OR NEW.paystack_reference IS DISTINCT FROM OLD.paystack_reference
       OR NEW.proof_path IS DISTINCT FROM OLD.proof_path THEN
      RAISE EXCEPTION 'GROUP_PAYMENT_IDENTITY_IMMUTABLE';
    END IF;

    IF OLD.status IN ('submitted','verified','rejected')
       AND (NEW.paystack_transaction_id IS DISTINCT FROM OLD.paystack_transaction_id
            OR NEW.paid_at IS DISTINCT FROM OLD.paid_at) THEN
      RAISE EXCEPTION 'GROUP_PAYMENT_PROVIDER_EVIDENCE_IMMUTABLE';
    END IF;

    v_status_changed := NEW.status IS DISTINCT FROM OLD.status;
    IF NOT v_status_changed THEN
      IF NEW IS DISTINCT FROM OLD THEN
        RAISE EXCEPTION 'GROUP_PAYMENT_FIELDS_REQUIRE_A_VALID_STATUS_TRANSITION';
      END IF;
      RETURN NEW;
    END IF;

    IF NOT (
      (OLD.status = 'pending' AND NEW.status IN ('submitted','rejected'))
      OR (OLD.status = 'submitted' AND NEW.status IN ('verified','rejected'))
    ) THEN
      RAISE EXCEPTION 'INVALID_GROUP_PAYMENT_STATUS_TRANSITION';
    END IF;
  ELSE
    IF NEW.status NOT IN ('pending','submitted') THEN
      RAISE EXCEPTION 'GROUP_PAYMENT_MUST_NOT_BE_INSERTED_AS_FINAL';
    END IF;
    IF NEW.status = 'pending' AND NEW.payment_method <> 'paystack' THEN
      RAISE EXCEPTION 'ONLY_PAYSTACK_CHECKOUT_MAY_START_PENDING';
    END IF;
  END IF;

  IF NEW.status IN ('pending','submitted','verified') THEN
    SELECT * INTO v_quote
    FROM public.group_enterprise_quotes
    WHERE id = NEW.quote_id
    FOR SHARE;

    IF NOT FOUND OR v_quote.status <> 'accepted' THEN
      RAISE EXCEPTION 'GROUP_QUOTE_NOT_ACCEPTED_FOR_PAYMENT';
    END IF;
    IF NEW.amount_naira <> v_quote.amount_naira THEN
      RAISE EXCEPTION 'GROUP_PAYMENT_AMOUNT_MISMATCH';
    END IF;
    IF NOT (NEW.payment_method = ANY(v_quote.accepted_payment_methods)) THEN
      RAISE EXCEPTION 'GROUP_PAYMENT_METHOD_NOT_ACCEPTED';
    END IF;
    IF NEW.status = 'pending' AND now() > v_quote.expires_at THEN
      RAISE EXCEPTION 'GROUP_QUOTE_EXPIRED';
    END IF;
    IF NEW.status IN ('submitted','verified') THEN
      IF NEW.paid_at IS NULL OR NEW.paid_at > v_quote.expires_at THEN
        RAISE EXCEPTION 'GROUP_PAYMENT_NOT_PAID_WITHIN_QUOTE_VALIDITY';
      END IF;
      IF NEW.paid_at > now() + interval '5 minutes' THEN
        RAISE EXCEPTION 'GROUP_PAYMENT_PAID_AT_IN_FUTURE';
      END IF;
    END IF;
  END IF;

  IF NEW.payment_method = 'paystack' THEN
    IF NEW.paystack_reference IS NULL OR length(trim(NEW.paystack_reference)) < 8 THEN
      RAISE EXCEPTION 'GROUP_PAYSTACK_REFERENCE_REQUIRED';
    END IF;
    IF NEW.status IN ('submitted','verified') AND
       (NEW.paystack_transaction_id IS NULL OR NEW.paid_at IS NULL) THEN
      RAISE EXCEPTION 'GROUP_PAYSTACK_PROVIDER_VERIFICATION_REQUIRED';
    END IF;
  ELSIF NEW.paystack_transaction_id IS NOT NULL THEN
    RAISE EXCEPTION 'NON_PAYSTACK_PAYMENT_CANNOT_HAVE_PAYSTACK_TRANSACTION';
  END IF;

  IF NEW.status = 'verified' THEN
    IF TG_OP <> 'UPDATE' THEN
      RAISE EXCEPTION 'GROUP_PAYMENT_MUST_BE_SUBMITTED_BEFORE_ADMIN_REVIEW';
    END IF;
    IF OLD.status <> 'submitted' THEN
      RAISE EXCEPTION 'GROUP_PAYMENT_MUST_BE_SUBMITTED_BEFORE_ADMIN_REVIEW';
    END IF;
    IF NEW.reviewed_by IS NULL OR NEW.reviewed_at IS NULL
       OR NOT EXISTS (
         SELECT 1 FROM public.creator_admins
         WHERE user_id = NEW.reviewed_by AND active = true
       ) THEN
      RAISE EXCEPTION 'ACTIVE_PLATFORM_ADMIN_REVIEW_REQUIRED';
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.status = 'submitted' AND NEW.status = 'rejected' THEN
      IF NEW.reviewed_by IS NULL OR NEW.reviewed_at IS NULL
         OR NOT EXISTS (
           SELECT 1 FROM public.creator_admins
           WHERE user_id = NEW.reviewed_by AND active = true
         ) THEN
        RAISE EXCEPTION 'ACTIVE_PLATFORM_ADMIN_REVIEW_REQUIRED';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS group_enterprise_payment_lifecycle_guard
  ON public.group_enterprise_payment_submissions;
CREATE TRIGGER group_enterprise_payment_lifecycle_guard
BEFORE INSERT OR UPDATE ON public.group_enterprise_payment_submissions
FOR EACH ROW
EXECUTE FUNCTION public.guard_group_enterprise_payment_lifecycle();

-- Settlement is permitted only for an explicitly reviewed submitted payment.
-- The quote and consolidated parent invoice are updated in the same transaction.
CREATE OR REPLACE FUNCTION public.settle_group_enterprise_parent_invoice()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_quote public.group_enterprise_quotes%ROWTYPE;
  v_invoice_status text;
BEGIN
  IF OLD.status = 'submitted' AND NEW.status = 'verified' THEN
    SELECT * INTO v_quote
    FROM public.group_enterprise_quotes
    WHERE id = NEW.quote_id
    FOR UPDATE;

    IF NOT FOUND
       OR v_quote.status <> 'accepted'
       OR NEW.amount_naira <> v_quote.amount_naira
       OR NEW.paid_at IS NULL
       OR NEW.paid_at > v_quote.expires_at THEN
      RAISE EXCEPTION 'GROUP_PAYMENT_SETTLEMENT_VALIDATION_FAILED';
    END IF;

    UPDATE public.group_enterprise_quotes
      SET status = 'paid'
      WHERE id = NEW.quote_id AND status = 'accepted';

    UPDATE public.group_enterprise_invoices
      SET status = 'paid',
          paid_at = coalesce(NEW.reviewed_at, now()),
          updated_at = now()
      WHERE quote_id = NEW.quote_id AND status = 'issued';

    IF NOT FOUND THEN
      SELECT status INTO v_invoice_status
      FROM public.group_enterprise_invoices
      WHERE quote_id = NEW.quote_id;

      IF v_invoice_status IS DISTINCT FROM 'paid' THEN
        RAISE EXCEPTION 'GROUP_PARENT_INVOICE_NOT_SETTLEABLE';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS group_enterprise_payment_verified_settles_invoice
  ON public.group_enterprise_payment_submissions;
CREATE TRIGGER group_enterprise_payment_verified_settles_invoice
AFTER UPDATE OF status ON public.group_enterprise_payment_submissions
FOR EACH ROW
EXECUTE FUNCTION public.settle_group_enterprise_parent_invoice();


-- Activation and renewal independently re-check the exact verified payment.
-- This protects the workflow even if historical rows predate the lifecycle guard.
CREATE OR REPLACE FUNCTION public.activate_group_enterprise_quote(
  p_quote_id uuid, p_actor_user_id uuid, p_period_start timestamptz DEFAULT now()
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_quote public.group_enterprise_quotes%ROWTYPE; v_request public.group_enterprise_requests%ROWTYPE;
        v_payment public.group_enterprise_payment_submissions%ROWTYPE; v_group_id uuid; v_period_start timestamptz;
        v_period_end timestamptz; v_group public.petroleum_groups%ROWTYPE; v_subscription public.petroleum_group_subscriptions%ROWTYPE;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.creator_admins WHERE user_id=p_actor_user_id AND active=true) THEN
    RAISE EXCEPTION 'GROUP_PLATFORM_ADMIN_REQUIRED';
  END IF;
  SELECT * INTO v_quote FROM public.group_enterprise_quotes WHERE id=p_quote_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'GROUP_QUOTE_NOT_FOUND'; END IF;
  IF v_quote.activated_group_id IS NOT NULL THEN
    RETURN jsonb_build_object('alreadyProcessed',true,'groupId',v_quote.activated_group_id);
  END IF;
  IF v_quote.status NOT IN ('accepted','paid') THEN RAISE EXCEPTION 'GROUP_QUOTE_NOT_ACCEPTED_OR_EXPIRED'; END IF;
  SELECT * INTO v_request FROM public.group_enterprise_requests WHERE id=v_quote.request_id FOR UPDATE;
  SELECT * INTO v_payment
  FROM public.group_enterprise_payment_submissions
  WHERE quote_id=p_quote_id AND status='verified'
  ORDER BY reviewed_at DESC
  LIMIT 1
  FOR UPDATE;
  IF NOT FOUND
     OR v_payment.amount_naira <> v_quote.amount_naira
     OR v_payment.paid_at IS NULL
     OR v_payment.paid_at > v_quote.expires_at
     OR NOT (v_payment.payment_method = ANY(v_quote.accepted_payment_methods))
     OR v_payment.reviewed_by IS NULL
     OR v_payment.reviewed_at IS NULL
     OR (v_payment.payment_method = 'paystack' AND v_payment.paystack_transaction_id IS NULL) THEN
    RAISE EXCEPTION 'GROUP_PAYMENT_NOT_VERIFIED';
  END IF;
  IF v_quote.company_limit < 2 OR v_quote.station_limit < 2 THEN RAISE EXCEPTION 'INVALID_GROUP_CAPACITY'; END IF;
  v_period_start := p_period_start;
  IF v_request.renewal_group_id IS NOT NULL THEN
    v_group_id := v_request.renewal_group_id;
    SELECT * INTO v_group FROM public.petroleum_groups WHERE id=v_group_id FOR UPDATE;
    IF NOT FOUND OR v_group.status<>'active' THEN RAISE EXCEPTION 'GROUP_NOT_ACTIVE'; END IF;
    SELECT * INTO v_subscription FROM public.petroleum_group_subscriptions WHERE group_id=v_group_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'GROUP_SUBSCRIPTION_NOT_FOUND'; END IF;
    IF v_subscription.current_period_end IS NOT NULL AND v_subscription.current_period_end>v_period_start THEN
      v_period_start := v_subscription.current_period_end;
    END IF;
    v_period_end := v_period_start + make_interval(months => v_quote.billing_period_months);
    UPDATE public.petroleum_group_subscriptions SET status='active',amount_naira=v_quote.amount_naira,
      company_limit=v_quote.company_limit,station_limit=v_quote.station_limit,current_period_start=v_period_start,
      current_period_end=v_period_end,accepted_quote_id=p_quote_id,activated_by=p_actor_user_id,activated_at=now(),updated_at=now()
      WHERE group_id=v_group_id;
    UPDATE public.group_enterprise_quotes SET status='activated',activated_group_id=v_group_id WHERE id=p_quote_id;
    UPDATE public.group_enterprise_requests SET status='closed',updated_at=now() WHERE id=v_request.id;
    INSERT INTO public.petroleum_group_audit_events(group_id,actor_user_id,action,entity_type,entity_id,metadata)
      VALUES(v_group_id,p_actor_user_id,'GROUP_ENTERPRISE_RENEWED','subscription',v_subscription.id::text,
        jsonb_build_object('quoteId',p_quote_id,'companyLimit',v_quote.company_limit,'stationLimit',v_quote.station_limit,'amountNaira',v_quote.amount_naira,'periodEnd',v_period_end));
    RETURN jsonb_build_object('alreadyProcessed',false,'renewed',true,'groupId',v_group_id,'status','active','companyLimit',v_quote.company_limit,'stationLimit',v_quote.station_limit,'periodEnd',v_period_end);
  END IF;

  v_period_end := v_period_start + make_interval(months => v_quote.billing_period_months);
  INSERT INTO public.petroleum_groups(name,legal_name,status,created_by)
    VALUES(v_request.group_name,v_request.legal_name,'active',v_request.requested_by) RETURNING id INTO v_group_id;
  INSERT INTO public.petroleum_group_members(group_id,user_id,role,status)
    VALUES(v_group_id,v_request.requested_by,'GROUP_OWNER','active');
  INSERT INTO public.petroleum_group_subscriptions(group_id,status,amount_naira,company_limit,station_limit,current_period_start,current_period_end,accepted_quote_id,activated_by,activated_at)
    VALUES(v_group_id,'active',v_quote.amount_naira,v_quote.company_limit,v_quote.station_limit,v_period_start,v_period_end,p_quote_id,p_actor_user_id,now());
  UPDATE public.group_enterprise_quotes SET status='activated',activated_group_id=v_group_id WHERE id=p_quote_id;
  UPDATE public.group_enterprise_requests SET status='closed',updated_at=now() WHERE id=v_request.id;
  INSERT INTO public.petroleum_group_audit_events(group_id,actor_user_id,action,entity_type,entity_id,metadata)
    VALUES(v_group_id,p_actor_user_id,'GROUP_ENTERPRISE_ACTIVATED','group',v_group_id::text,
      jsonb_build_object('quoteId',p_quote_id,'companyLimit',v_quote.company_limit,'stationLimit',v_quote.station_limit,'amountNaira',v_quote.amount_naira));
  RETURN jsonb_build_object('alreadyProcessed',false,'renewed',false,'groupId',v_group_id,'status','active','companyLimit',v_quote.company_limit,'stationLimit',v_quote.station_limit,'periodEnd',v_period_end);
END $$;

COMMIT;
