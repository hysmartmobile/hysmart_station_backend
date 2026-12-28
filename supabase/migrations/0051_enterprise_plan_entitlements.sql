-- HySmart Station: quote-based Enterprise subscriptions for companies with 6+ branches.
-- Starter and Multi-Branch pricing/limits remain unchanged. Enterprise is activated
-- by an agreed quotation and a controlled subscription update, not public checkout.

alter table public.company_subscriptions
  drop constraint if exists company_subscriptions_plan_check,
  drop constraint if exists company_subscriptions_amount_naira_check,
  drop constraint if exists company_subscriptions_branch_limit_check,
  drop constraint if exists company_subscriptions_check;

alter table public.company_subscriptions
  add constraint company_subscriptions_plan_check
    check (plan in ('starter', 'multi', 'enterprise')),
  add constraint company_subscriptions_amount_naira_check
    check (amount_naira > 0),
  add constraint company_subscriptions_branch_limit_check
    check (branch_limit >= 1),
  add constraint company_subscriptions_plan_entitlement_check
    check (
      (plan = 'starter' and amount_naira = 30000 and branch_limit = 1)
      or (plan = 'multi' and amount_naira = 120000 and branch_limit = 5)
      or (plan = 'enterprise' and amount_naira > 0 and branch_limit >= 6)
    );

comment on column public.company_subscriptions.branch_limit is
  'Maximum active branches. Enterprise limits are set per signed quotation and must be at least six.';
comment on column public.company_subscriptions.amount_naira is
  'Agreed monthly subscription amount in NGN. Enterprise amount is quote-based.';
