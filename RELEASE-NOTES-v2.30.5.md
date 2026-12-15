# HySmart Station v2.30.5 — Enterprise commercial workflow hardening

## Scope

This release continues from v2.30.4 and focuses only on the existing single-company Enterprise request, quotation, negotiation, payment and activation journey. Multi-company petroleum group management is deliberately deferred. Starter and Multi-Branch pricing and checkout are unchanged.

## Changes

- Company Director is now included in the customer-side Enterprise database authorization checks alongside Company Owner. `COMPANY_ADMIN` remains only as a legacy compatibility value; no Company Admin role, invitation option or dashboard is introduced.
- Enterprise quotations now record the accepted payment methods, monthly billing period, renewal terms, onboarding/deployment terms and support terms.
- Creator Admin selects which payment methods are actually offered. Bank transfer cannot be offered without complete receiving-account instructions.
- Customer payment buttons now match the accepted methods on the quotation. API and database trigger both enforce that agreement.
- Paystack submission is recorded before provider initialization to avoid orphan checkout sessions blocking retry. Failed initialization cancels the pending submission with an audit event.
- Paystack authorization URL is persisted for interrupted checkout recovery. On return, the backend checks the provider transaction and matching company, quote, user, amount, currency and purpose. A successful return only marks the payment as awaiting Creator Admin verification; it does not activate Enterprise.
- Corrected payment immutability trigger to permit only the verified Creator Admin transition to attach Paystack transaction ID and provider paid timestamp. Customer-submitted commercial payment details remain immutable.

## Database

New migration: `0068_enterprise_commercial_flow_hardening.sql`. Apply after all existing migrations through `0067`. Back up the database and apply to staging first.

## Important limitations

This is source-level implementation and contract testing only. The migration has not been run against the live Supabase database, and live Paystack, private Storage, browser end-to-end and production deployment checks remain required. This package is not production-certified.
