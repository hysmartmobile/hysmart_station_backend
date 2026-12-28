-- HySmart Station v2.30.5: Enterprise commercial clarity and Director access.
-- Additive only: preserves existing Starter/Multi-Branch checkout and historical Enterprise records.

ALTER TABLE public.enterprise_commercial_quotes
  ADD COLUMN IF NOT EXISTS accepted_payment_methods text[] NOT NULL DEFAULT ARRAY['paystack','bank_transfer','payment_proof']::text[],
  ADD COLUMN IF NOT EXISTS billing_period_months integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS renewal_terms text NOT NULL DEFAULT 'Manual renewal; renewal is due before the current subscription period ends.',
  ADD COLUMN IF NOT EXISTS onboarding_terms text NOT NULL DEFAULT 'Onboarding scope to be agreed in this quotation.',
  ADD COLUMN IF NOT EXISTS support_terms text NOT NULL DEFAULT 'Support scope and response arrangements as stated in this quotation.';

ALTER TABLE public.enterprise_payment_submissions
  ADD COLUMN IF NOT EXISTS paystack_authorization_url text;

ALTER TABLE public.enterprise_payment_submissions
  DROP CONSTRAINT IF EXISTS enterprise_payment_submissions_status_check;
ALTER TABLE public.enterprise_payment_submissions
  ADD CONSTRAINT enterprise_payment_submissions_status_check
  CHECK (status IN ('pending','rejected','verified','cancelled'));

ALTER TABLE public.enterprise_commercial_quotes
  DROP CONSTRAINT IF EXISTS enterprise_quote_payment_methods_check;
ALTER TABLE public.enterprise_commercial_quotes
  ADD CONSTRAINT enterprise_quote_payment_methods_check CHECK (
    cardinality(accepted_payment_methods) BETWEEN 1 AND 3
    AND accepted_payment_methods <@ ARRAY['paystack','bank_transfer','payment_proof']::text[]
  );

-- Upgrade all customer-side commercial RPCs to recognize the existing Director role.
-- COMPANY_ADMIN remains accepted solely for compatibility with existing memberships;
-- no new Company Admin role or invitation option is introduced.
DO $$
DECLARE r record; v_definition text; v_updated text;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS signature
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname IN (
      'submit_enterprise_subscription_request',
      'respond_to_enterprise_subscription_request',
      'respond_to_enterprise_commercial_quote',
      'submit_enterprise_payment_submission'
    )
  LOOP
    v_definition := pg_get_functiondef(r.signature);
    v_updated := replace(v_definition,
      $q$role IN ('COMPANY_OWNER', 'COMPANY_ADMIN')$q$,
      $q$role IN ('COMPANY_OWNER', 'COMPANY_ADMIN', 'COMPANY_DIRECTOR')$q$);
    IF v_updated = v_definition THEN
      RAISE EXCEPTION 'ENTERPRISE_DIRECTOR_ROLE_PATCH_NOT_APPLIED: %', r.signature;
    END IF;
    EXECUTE v_updated;
  END LOOP;
END $$;

-- Versioned quote creation keeps the legacy function intact while storing the full
-- commercial terms atomically in the same database transaction.
CREATE OR REPLACE FUNCTION public.create_enterprise_commercial_quote_v2(
  p_request_id uuid,
  p_actor_user_id uuid,
  p_quote_reference text,
  p_amount_naira integer,
  p_branch_limit integer,
  p_scope text,
  p_payment_instructions text,
  p_expires_at timestamptz,
  p_accepted_payment_methods text[],
  p_billing_period_months integer,
  p_renewal_terms text,
  p_onboarding_terms text,
  p_support_terms text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_result jsonb; v_quote_id uuid;
BEGIN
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
  v_result := public.create_enterprise_commercial_quote(
    p_request_id,p_actor_user_id,p_quote_reference,p_amount_naira,p_branch_limit,
    p_scope,p_payment_instructions,p_expires_at
  );
  v_quote_id := (v_result->>'quoteId')::uuid;
  UPDATE public.enterprise_commercial_quotes SET
    accepted_payment_methods=p_accepted_payment_methods,
    billing_period_months=p_billing_period_months,
    renewal_terms=trim(p_renewal_terms),
    onboarding_terms=trim(p_onboarding_terms),
    support_terms=trim(p_support_terms)
  WHERE id=v_quote_id;
  RETURN v_result || jsonb_build_object('paymentMethods',p_accepted_payment_methods,'billingPeriodMonths',p_billing_period_months);
END $$;
REVOKE ALL ON FUNCTION public.create_enterprise_commercial_quote_v2(uuid,uuid,text,integer,integer,text,text,timestamptz,text[],integer,text,text,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.create_enterprise_commercial_quote_v2(uuid,uuid,text,integer,integer,text,text,timestamptz,text[],integer,text,text,text)
  TO service_role;

-- Enforce the methods agreed in the quotation at the database boundary.
CREATE OR REPLACE FUNCTION public.guard_enterprise_payment_method()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_methods text[]; v_status text;
BEGIN
  SELECT accepted_payment_methods,status INTO v_methods,v_status
  FROM public.enterprise_commercial_quotes WHERE id=NEW.quote_id AND company_id=NEW.company_id;
  IF NOT FOUND OR v_status<>'accepted' OR NOT (NEW.payment_method=ANY(v_methods)) THEN
    RAISE EXCEPTION 'ENTERPRISE_PAYMENT_METHOD_NOT_AGREED';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS enterprise_payment_method_agreement ON public.enterprise_payment_submissions;
CREATE TRIGGER enterprise_payment_method_agreement
  BEFORE INSERT ON public.enterprise_payment_submissions
  FOR EACH ROW EXECUTE FUNCTION public.guard_enterprise_payment_method();
REVOKE ALL ON FUNCTION public.guard_enterprise_payment_method() FROM PUBLIC,anon,authenticated,service_role;



-- Permit the one legitimate post-submission mutation: the independent Creator
-- verification may attach Paystack's paid timestamp and transaction ID while
-- atomically moving the claim from pending to verified. All customer-supplied
-- payment terms remain immutable.
CREATE OR REPLACE FUNCTION public.guard_enterprise_payment_submission_mutation()
RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
DECLARE v_creator_verification boolean := false;
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION 'ENTERPRISE_PAYMENT_SUBMISSION_IMMUTABLE: payment submissions cannot be deleted';
  END IF;
  IF OLD.status<>'pending' THEN
    RAISE EXCEPTION 'ENTERPRISE_PAYMENT_SUBMISSION_IMMUTABLE: reviewed payment submissions cannot be changed';
  END IF;
  v_creator_verification := NEW.status='verified'
    AND NEW.reviewed_by IS NOT NULL
    AND EXISTS (SELECT 1 FROM public.creator_admins WHERE user_id=NEW.reviewed_by AND active=true);
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.quote_id IS DISTINCT FROM OLD.quote_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.submitted_by IS DISTINCT FROM OLD.submitted_by
     OR NEW.payment_method IS DISTINCT FROM OLD.payment_method
     OR NEW.amount_naira IS DISTINCT FROM OLD.amount_naira
     OR NEW.payment_reference IS DISTINCT FROM OLD.payment_reference
     OR NEW.proof_path IS DISTINCT FROM OLD.proof_path
     OR NEW.paystack_reference IS DISTINCT FROM OLD.paystack_reference
     OR (NEW.paid_at IS DISTINCT FROM OLD.paid_at AND NOT v_creator_verification)
     OR (NEW.paystack_transaction_id IS DISTINCT FROM OLD.paystack_transaction_id AND NOT v_creator_verification) THEN
    RAISE EXCEPTION 'ENTERPRISE_PAYMENT_SUBMISSION_TERMS_IMMUTABLE: submitted payment details cannot be changed';
  END IF;
  RETURN NEW;
END $$;

-- A failed Paystack initialization must release the one-pending-payment lock without
-- pretending that a payment was rejected by HySmart or verified.
CREATE OR REPLACE FUNCTION public.cancel_enterprise_paystack_checkout(
  p_submission_id uuid,p_actor_user_id uuid,p_reason text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v record;
BEGIN
  SELECT * INTO v FROM public.enterprise_payment_submissions WHERE id=p_submission_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ENTERPRISE_PAYMENT_SUBMISSION_NOT_FOUND'; END IF;
  IF p_actor_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.company_members WHERE company_id=v.company_id AND user_id=p_actor_user_id
      AND status='active' AND role IN ('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR')
  ) THEN RAISE EXCEPTION 'ENTERPRISE_COMPANY_ACCESS_DENIED'; END IF;
  IF v.payment_method<>'paystack' OR v.status<>'pending' THEN RAISE EXCEPTION 'ENTERPRISE_CHECKOUT_NOT_CANCELLABLE'; END IF;
  UPDATE public.enterprise_payment_submissions SET status='cancelled',
    rejection_reason=left(COALESCE(NULLIF(trim(p_reason),''),'Paystack checkout could not be initialized.'),1000),
    updated_at=now() WHERE id=p_submission_id;
  INSERT INTO public.audit_events(company_id,actor_user_id,action,entity_type,entity_id,metadata)
  VALUES(v.company_id,p_actor_user_id,'ENTERPRISE_PAYSTACK_CHECKOUT_CANCELLED','enterprise_payment_submission',p_submission_id::text,
    jsonb_build_object('reason',left(COALESCE(p_reason,''),300),'reference',v.paystack_reference));
  RETURN jsonb_build_object('submissionId',p_submission_id,'status','cancelled');
END $$;
REVOKE ALL ON FUNCTION public.cancel_enterprise_paystack_checkout(uuid,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_enterprise_paystack_checkout(uuid,uuid,text) TO service_role;

COMMENT ON COLUMN public.enterprise_commercial_quotes.accepted_payment_methods IS 'Payment methods explicitly offered and accepted for this quotation.';
COMMENT ON COLUMN public.enterprise_commercial_quotes.billing_period_months IS 'Current Enterprise commercial workflow is monthly only (1).';
COMMENT ON FUNCTION public.cancel_enterprise_paystack_checkout(uuid,uuid,text) IS 'Cancels only a pending Paystack initialization claim after provider initialization failure; does not represent a payment rejection.';
