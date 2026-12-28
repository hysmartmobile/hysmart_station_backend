-- HySmart Station: Enterprise payment workflow integrity hardening.
-- Safe additive migration. Existing verified records and historical audit data are preserved.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.enterprise_payment_submissions
    WHERE status = 'pending'
    GROUP BY quote_id
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'ENTERPRISE_DUPLICATE_PENDING_PAYMENTS: reconcile duplicate pending submissions before applying migration 0058';
  END IF;
END;
$$;

-- Prevent concurrent duplicate payment claims for the same quotation.
CREATE UNIQUE INDEX IF NOT EXISTS enterprise_payment_one_pending_per_quote_uidx
  ON public.enterprise_payment_submissions(quote_id)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS enterprise_quotes_customer_status_expiry_idx
  ON public.enterprise_commercial_quotes(company_id, status, expires_at DESC);

-- Once a payment submission is reviewed, its record is immutable. Rejected
-- submissions remain visible for audit; customers create a new submission.
CREATE OR REPLACE FUNCTION public.guard_enterprise_payment_submission_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'ENTERPRISE_PAYMENT_SUBMISSION_IMMUTABLE: payment submissions cannot be deleted';
  END IF;

  IF OLD.status <> 'pending' THEN
    RAISE EXCEPTION 'ENTERPRISE_PAYMENT_SUBMISSION_IMMUTABLE: reviewed payment submissions cannot be changed';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.quote_id IS DISTINCT FROM OLD.quote_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.submitted_by IS DISTINCT FROM OLD.submitted_by
     OR NEW.payment_method IS DISTINCT FROM OLD.payment_method
     OR NEW.amount_naira IS DISTINCT FROM OLD.amount_naira
     OR NEW.payment_reference IS DISTINCT FROM OLD.payment_reference
     OR NEW.paid_at IS DISTINCT FROM OLD.paid_at
     OR NEW.proof_path IS DISTINCT FROM OLD.proof_path
     OR NEW.paystack_reference IS DISTINCT FROM OLD.paystack_reference THEN
    RAISE EXCEPTION 'ENTERPRISE_PAYMENT_SUBMISSION_TERMS_IMMUTABLE: submitted payment details cannot be changed';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS enterprise_payment_submission_integrity
  ON public.enterprise_payment_submissions;
CREATE TRIGGER enterprise_payment_submission_integrity
  BEFORE UPDATE OR DELETE ON public.enterprise_payment_submissions
  FOR EACH ROW EXECUTE FUNCTION public.guard_enterprise_payment_submission_mutation();

REVOKE ALL ON FUNCTION public.guard_enterprise_payment_submission_mutation()
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON INDEX public.enterprise_payment_one_pending_per_quote_uidx IS
  'Prevents concurrent pending payment claims against the same accepted Enterprise quotation.';
COMMENT ON FUNCTION public.guard_enterprise_payment_submission_mutation() IS
  'Locks submitted payment terms and preserves reviewed payment submissions as immutable audit records.';
