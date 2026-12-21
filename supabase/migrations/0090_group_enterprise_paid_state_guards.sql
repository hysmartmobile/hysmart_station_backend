-- v2.45.2: Prevent Group Enterprise quotations and parent invoices from being
-- marked paid unless a fully reviewed, eligible payment exists.
-- This is additive; it does not alter historical paid rows or commercial terms.
BEGIN;

CREATE OR REPLACE FUNCTION public.guard_group_enterprise_quote_paid_state()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_payment public.group_enterprise_payment_submissions%ROWTYPE;
BEGIN
  IF NEW.status = 'paid' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'paid') THEN
    SELECT * INTO v_payment
    FROM public.group_enterprise_payment_submissions
    WHERE quote_id = NEW.id
      AND status = 'verified'
      AND amount_naira = NEW.amount_naira
      AND paid_at IS NOT NULL
      AND paid_at <= NEW.expires_at
      AND payment_method = ANY(NEW.accepted_payment_methods)
      AND reviewed_by IS NOT NULL
      AND reviewed_at IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.creator_admins ca
        WHERE ca.user_id = reviewed_by AND ca.active = true
      )
      AND (payment_method <> 'paystack' OR paystack_transaction_id IS NOT NULL)
    ORDER BY reviewed_at DESC
    LIMIT 1;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'GROUP_QUOTE_CANNOT_BE_PAID_WITHOUT_VALID_VERIFIED_PAYMENT';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS group_enterprise_quote_paid_state_guard
  ON public.group_enterprise_quotes;
CREATE TRIGGER group_enterprise_quote_paid_state_guard
BEFORE INSERT OR UPDATE OF status ON public.group_enterprise_quotes
FOR EACH ROW
EXECUTE FUNCTION public.guard_group_enterprise_quote_paid_state();

CREATE OR REPLACE FUNCTION public.guard_group_enterprise_invoice_paid_state()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_quote public.group_enterprise_quotes%ROWTYPE;
  v_payment public.group_enterprise_payment_submissions%ROWTYPE;
BEGIN
  IF NEW.status = 'paid' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'paid') THEN
    SELECT * INTO v_quote
    FROM public.group_enterprise_quotes
    WHERE id = NEW.quote_id
    FOR SHARE;

    IF NOT FOUND
       OR v_quote.status NOT IN ('paid','activated')
       OR NEW.request_id IS DISTINCT FROM v_quote.request_id
       OR NEW.amount_naira IS DISTINCT FROM v_quote.amount_naira
       OR NEW.billing_payer_type <> 'parent_group'
       OR NEW.currency <> 'NGN'
       OR NEW.paid_at IS NULL THEN
      RAISE EXCEPTION 'GROUP_PARENT_INVOICE_CANNOT_BE_PAID_WITHOUT_SETTLED_QUOTE';
    END IF;

    SELECT * INTO v_payment
    FROM public.group_enterprise_payment_submissions
    WHERE quote_id = NEW.quote_id
      AND status = 'verified'
      AND amount_naira = v_quote.amount_naira
      AND paid_at IS NOT NULL
      AND paid_at <= v_quote.expires_at
      AND payment_method = ANY(v_quote.accepted_payment_methods)
      AND reviewed_by IS NOT NULL
      AND reviewed_at IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.creator_admins ca
        WHERE ca.user_id = reviewed_by AND ca.active = true
      )
      AND (payment_method <> 'paystack' OR paystack_transaction_id IS NOT NULL)
    ORDER BY reviewed_at DESC
    LIMIT 1;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'GROUP_PARENT_INVOICE_CANNOT_BE_PAID_WITHOUT_VALID_VERIFIED_PAYMENT';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS group_enterprise_invoice_paid_state_guard
  ON public.group_enterprise_invoices;
CREATE TRIGGER group_enterprise_invoice_paid_state_guard
BEFORE INSERT OR UPDATE OF status ON public.group_enterprise_invoices
FOR EACH ROW
EXECUTE FUNCTION public.guard_group_enterprise_invoice_paid_state();

COMMIT;
