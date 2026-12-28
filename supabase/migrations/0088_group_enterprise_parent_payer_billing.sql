-- v2.44.0: Group Enterprise parent-group payer policy.
-- Additive migration: preserves existing company subscriptions and group capacity rules.
ALTER TABLE public.petroleum_groups
  ADD COLUMN IF NOT EXISTS billing_model text NOT NULL DEFAULT 'parent_group',
  ADD COLUMN IF NOT EXISTS billing_owner_user_id uuid REFERENCES auth.users(id) ON DELETE RESTRICT;

UPDATE public.petroleum_groups
SET billing_owner_user_id = created_by
WHERE billing_owner_user_id IS NULL;

ALTER TABLE public.petroleum_groups
  ALTER COLUMN billing_owner_user_id SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'petroleum_groups_billing_model_parent_only'
      AND conrelid = 'public.petroleum_groups'::regclass
  ) THEN
    ALTER TABLE public.petroleum_groups
      ADD CONSTRAINT petroleum_groups_billing_model_parent_only
      CHECK (billing_model = 'parent_group');
  END IF;
END $$;

ALTER TABLE public.petroleum_group_subscriptions
  ADD COLUMN IF NOT EXISTS billing_payer_type text NOT NULL DEFAULT 'parent_group';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'petroleum_group_subscriptions_parent_payer_only'
      AND conrelid = 'public.petroleum_group_subscriptions'::regclass
  ) THEN
    ALTER TABLE public.petroleum_group_subscriptions
      ADD CONSTRAINT petroleum_group_subscriptions_parent_payer_only
      CHECK (billing_payer_type = 'parent_group');
  END IF;
END $$;

ALTER TABLE public.group_enterprise_quotes
  ADD COLUMN IF NOT EXISTS billing_payer_type text NOT NULL DEFAULT 'parent_group';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'group_enterprise_quotes_parent_payer_only'
      AND conrelid = 'public.group_enterprise_quotes'::regclass
  ) THEN
    ALTER TABLE public.group_enterprise_quotes
      ADD CONSTRAINT group_enterprise_quotes_parent_payer_only
      CHECK (billing_payer_type = 'parent_group');
  END IF;
END $$;

-- Keep the billing owner tied to the original group creator. A future ownership
-- transfer must be an explicit Platform Admin operation with an audit event.
CREATE OR REPLACE FUNCTION public.guard_petroleum_group_billing_owner()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.billing_model := 'parent_group';
    NEW.billing_owner_user_id := NEW.created_by;
    RETURN NEW;
  END IF;

  IF NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'GROUP_CREATOR_IMMUTABLE';
  END IF;

  IF NEW.billing_model <> 'parent_group' THEN
    RAISE EXCEPTION 'GROUP_PARENT_PAYER_REQUIRED';
  END IF;

  IF NEW.billing_owner_user_id IS DISTINCT FROM OLD.billing_owner_user_id THEN
    RAISE EXCEPTION 'GROUP_BILLING_OWNER_TRANSFER_REQUIRES_PLATFORM_ADMIN_WORKFLOW';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS petroleum_group_billing_owner_guard ON public.petroleum_groups;
CREATE TRIGGER petroleum_group_billing_owner_guard
BEFORE INSERT OR UPDATE OF created_by, billing_model, billing_owner_user_id
ON public.petroleum_groups
FOR EACH ROW EXECUTE FUNCTION public.guard_petroleum_group_billing_owner();

COMMENT ON COLUMN public.petroleum_groups.billing_model IS
  'Group Enterprise billing is parent-group payer only; subsidiaries are not billed separately by HySmart.';
COMMENT ON COLUMN public.petroleum_groups.billing_owner_user_id IS
  'Original group creator and accountable parent-group payer. Transfer requires a dedicated Platform Admin workflow.';
COMMENT ON COLUMN public.petroleum_group_subscriptions.billing_payer_type IS
  'Fixed to parent_group. One consolidated group subscription invoice covers all contracted subsidiaries/stations.';
COMMENT ON COLUMN public.group_enterprise_quotes.billing_payer_type IS
  'Fixed to parent_group. The parent group is the sole contracting payer for this quotation.';


-- One persisted consolidated invoice per accepted Group Enterprise quotation.
CREATE SEQUENCE IF NOT EXISTS public.group_enterprise_invoice_number_seq;
CREATE TABLE IF NOT EXISTS public.group_enterprise_invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_id uuid NOT NULL UNIQUE REFERENCES public.group_enterprise_quotes(id) ON DELETE RESTRICT,
  request_id uuid NOT NULL REFERENCES public.group_enterprise_requests(id) ON DELETE RESTRICT,
  invoice_number text NOT NULL UNIQUE,
  payer_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  payer_name text NOT NULL CHECK (length(trim(payer_name)) BETWEEN 2 AND 180),
  billing_payer_type text NOT NULL DEFAULT 'parent_group' CHECK (billing_payer_type = 'parent_group'),
  currency text NOT NULL DEFAULT 'NGN' CHECK (currency = 'NGN'),
  amount_naira integer NOT NULL CHECK (amount_naira > 0),
  company_limit integer NOT NULL CHECK (company_limit BETWEEN 2 AND 500),
  station_limit integer NOT NULL CHECK (station_limit BETWEEN 2 AND 5000),
  billing_period_months integer NOT NULL CHECK (billing_period_months BETWEEN 1 AND 24),
  description text NOT NULL,
  status text NOT NULL DEFAULT 'issued' CHECK (status IN ('issued','paid','void')),
  issued_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz NOT NULL,
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status <> 'paid') OR paid_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS group_enterprise_invoices_payer_idx
  ON public.group_enterprise_invoices(payer_user_id, issued_at DESC);
CREATE INDEX IF NOT EXISTS group_enterprise_invoices_status_idx
  ON public.group_enterprise_invoices(status, due_at);
ALTER TABLE public.group_enterprise_invoices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.group_enterprise_invoices FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.group_enterprise_invoices TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.group_enterprise_invoice_number_seq TO service_role;

CREATE OR REPLACE FUNCTION public.issue_group_enterprise_parent_invoice()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_request public.group_enterprise_requests%ROWTYPE;
  v_payer_user_id uuid;
  v_payer_name text;
  v_invoice_number text;
BEGIN
  IF NEW.status <> 'accepted' OR OLD.status = 'accepted' THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_request
  FROM public.group_enterprise_requests
  WHERE id = NEW.request_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'GROUP_INVOICE_REQUEST_NOT_FOUND'; END IF;

  IF v_request.renewal_group_id IS NOT NULL THEN
    SELECT coalesce(billing_owner_user_id, created_by), coalesce(nullif(trim(legal_name),''), name)
      INTO v_payer_user_id, v_payer_name
    FROM public.petroleum_groups
    WHERE id = v_request.renewal_group_id;
  ELSE
    v_payer_user_id := v_request.requested_by;
    v_payer_name := coalesce(nullif(trim(v_request.legal_name),''), v_request.group_name);
  END IF;

  IF v_payer_user_id IS NULL THEN RAISE EXCEPTION 'GROUP_PARENT_PAYER_REQUIRED'; END IF;
  v_invoice_number := 'HSGRP-' || to_char(now(),'YYYYMM') || '-' || lpad(nextval('public.group_enterprise_invoice_number_seq')::text,6,'0');

  INSERT INTO public.group_enterprise_invoices(
    quote_id, request_id, invoice_number, payer_user_id, payer_name,
    billing_payer_type, currency, amount_naira, company_limit, station_limit,
    billing_period_months, description, status, issued_at, due_at
  ) VALUES (
    NEW.id, NEW.request_id, v_invoice_number, v_payer_user_id, v_payer_name,
    'parent_group', 'NGN', NEW.amount_naira, NEW.company_limit, NEW.station_limit,
    NEW.billing_period_months,
    format('Group Enterprise consolidated subscription — %s companies, up to %s contracted stations, %s-month billing period. Billed to the parent group.', NEW.company_limit, NEW.station_limit, NEW.billing_period_months),
    'issued', now(), NEW.expires_at
  ) ON CONFLICT (quote_id) DO NOTHING;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS group_enterprise_parent_invoice_on_quote_accept ON public.group_enterprise_quotes;
CREATE TRIGGER group_enterprise_parent_invoice_on_quote_accept
AFTER UPDATE OF status ON public.group_enterprise_quotes
FOR EACH ROW EXECUTE FUNCTION public.issue_group_enterprise_parent_invoice();

-- Backfill accepted/paid/activated historical quotes without duplicating invoices.
INSERT INTO public.group_enterprise_invoices(
  quote_id, request_id, invoice_number, payer_user_id, payer_name,
  billing_payer_type, currency, amount_naira, company_limit, station_limit,
  billing_period_months, description, status, issued_at, due_at, paid_at
)
SELECT q.id, q.request_id,
  'HSGRP-' || to_char(coalesce(q.sent_at,q.created_at),'YYYYMM') || '-' || lpad(nextval('public.group_enterprise_invoice_number_seq')::text,6,'0'),
  CASE WHEN r.renewal_group_id IS NULL THEN r.requested_by
       ELSE coalesce(g.billing_owner_user_id,g.created_by) END,
  CASE WHEN r.renewal_group_id IS NULL THEN coalesce(nullif(trim(r.legal_name),''),r.group_name)
       ELSE coalesce(nullif(trim(g.legal_name),''),g.name) END,
  'parent_group','NGN',q.amount_naira,q.company_limit,q.station_limit,q.billing_period_months,
  format('Group Enterprise consolidated subscription — %s companies, up to %s contracted stations, %s-month billing period. Billed to the parent group.',q.company_limit,q.station_limit,q.billing_period_months),
  CASE WHEN q.status IN ('paid','activated') THEN 'paid' ELSE 'issued' END,
  coalesce(q.sent_at,q.created_at),q.expires_at,
  CASE WHEN q.status IN ('paid','activated') THEN coalesce(q.responded_at,q.sent_at,q.created_at) ELSE NULL END
FROM public.group_enterprise_quotes q
JOIN public.group_enterprise_requests r ON r.id=q.request_id
LEFT JOIN public.petroleum_groups g ON g.id=r.renewal_group_id
WHERE q.status IN ('accepted','paid','activated')
ON CONFLICT (quote_id) DO NOTHING;

COMMENT ON TABLE public.group_enterprise_invoices IS
  'One consolidated NGN invoice per accepted Group Enterprise quote, payable only by the parent group billing owner.';


-- Verified payment, quote settlement and invoice settlement are one database transaction.
CREATE OR REPLACE FUNCTION public.settle_group_enterprise_parent_invoice()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.status = 'verified' AND OLD.status IS DISTINCT FROM 'verified' THEN
    UPDATE public.group_enterprise_quotes
      SET status = 'paid'
      WHERE id = NEW.quote_id AND status = 'accepted';
    UPDATE public.group_enterprise_invoices
      SET status = 'paid', paid_at = coalesce(NEW.reviewed_at, now()), updated_at = now()
      WHERE quote_id = NEW.quote_id AND status = 'issued';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS group_enterprise_payment_verified_settles_invoice ON public.group_enterprise_payment_submissions;
CREATE TRIGGER group_enterprise_payment_verified_settles_invoice
AFTER UPDATE OF status ON public.group_enterprise_payment_submissions
FOR EACH ROW EXECUTE FUNCTION public.settle_group_enterprise_parent_invoice();
