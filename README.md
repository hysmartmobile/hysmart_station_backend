# HySmart Station API

## Local setup

1. Use Node.js 22 or a supported current LTS release.
2. Run `npm ci`.
3. Copy `.env.example` to `.env` and set the Supabase URL, service-role key, and development Paystack key. Keep `.env` private and out of source control.
4. Run `npm run check` and `npm test`.
5. Run `npm start` to start the API. The default local port is `3001`.

## Production release requirements

- Set `NODE_ENV=production`, the production Supabase URL/service-role key, a live Paystack secret key, and every approved HTTPS frontend origin.
- Apply and verify the complete migration sequence included in this bundle through `0117_delivery_gauge_as_of_submission.sql` on a staging project first. Do not skip migrations or apply them to production without an approved backup and migration plan. Do not apply them to production without an approved backup and migration plan.
- Configure and test the private payment-evidence storage bucket, notification delivery provider, scheduled workers, ATG device credentials, and database policies required by the enabled features.
- Run the complete API and frontend test suites and end-to-end staging checks before production traffic.
- Verify `/api/health/ready`, authentication, role boundaries, shift opening/closing, meter approval, collection reconciliation, offline queue recovery, billing and payment verification against staging.

A passing JavaScript syntax check is not a production certification. This source archive does not prove that the production database has all migrations applied, that live credentials are valid, or that deployed frontend/backend origins are correctly configured.

## v2.28.0 fuel accountability upgrade

- Apply `supabase/migrations/0061_delivery_gauge_approval_control.sql` after migration `0060`.
- The new delivery form requires a physical post-delivery tank-gauge reading. The backend calculates the expected balance from the approved stock ledger and creates a pending reconciliation in the same database transaction.
- Pending and rejected new deliveries are excluded from official tank book stock. Only an active company owner/director can approve a delivery gauge; the submitter cannot approve their own submission. A variance or rejection requires an explanatory note. Rejected records can be resubmitted with a corrected gauge and remain excluded until approval.
- Branch-specific fuel prices are seeded from the latest approved nozzle reading or the product default. New stations/products are seeded automatically. Managers submit price changes; company owners/directors approve them. Litre and kg meter submissions must match the current server-approved branch price; client-supplied price values cannot override it.
- Daily branch reporting excludes pending/rejected delivery records from official stock and returns pending approval details.

## Required deployment sequence

1. Take a verified Supabase backup and apply migrations through `0063` to a staging project first.
2. Confirm all migrations succeed and inspect the `station_fuel_prices` seed rows for every active station/product.
3. Configure backend `.env` from `.env.example`; keep `SUPABASE_SERVICE_ROLE_KEY` and `PAYSTACK_SECRET_KEY` server-side only.
4. Install dependencies separately in each project with `npm ci`; do not copy `node_modules` between Windows and Linux/macOS.
5. Run backend `npm run check`, `npm test`, frontend `npm test`, and frontend `npm run build` in the target OS environment.
6. Complete authenticated staging tests for delivery submission, variance alerts, owner approval/rejection, corrected resubmission, price request/approval, stale-price rejection, meter approval, collections, shift close, and daily reports.
7. Promote the migration and both deployments only after staging verification and a rollback plan.

A source ZIP cannot prove that your live Supabase project has applied the migration, that Paystack credentials and callback URLs are correct, or that the production deployment has passed end-to-end tests.


## v2.29.0 intelligence learning feedback

Apply `supabase/migrations/0062_persistent_intelligence_learning_feedback.sql` after migration 0061. This adds a branch-specific ML model-run registry and append-only investigation feedback. Confirmed discrepancies, data-entry errors and control breaches are excluded from future Isolation Forest training. The feedback endpoint is restricted to active company owners/directors and the assigned branch manager; the feedback and audit event are committed atomically.

## v2.30.0 Cash Flow & Price Intelligence

Apply `supabase/migrations/0063_cash_flow_price_intelligence.sql` after migration 0062. The migration is additive and creates branch cost settings, supplier lead times, replacement-cost history, competitor observations, procurement commitments, daily snapshots and persistent in-app alerts. Existing fuel delivery, stock, sales, approved price, accounting and role tables are not replaced.

The module is available at `/api/price-intelligence`. Company owners/directors can view their company portfolio and configure financial inputs. Assigned station managers can view and submit competitor observations for their own branch only. Attendants do not receive consolidated price-intelligence access. Existing manager price-change requests and owner approvals remain the sole method of changing an approved selling price.

Configure the daily scheduler to run `npm run price-intelligence:daily` once per day. The worker uses the backend Supabase service-role key; never expose it to the frontend. For Nigeria, a 00:00 UTC schedule runs at 01:00 WAT. The dashboard's manual daily-run action is available for controlled testing and backfill.

Phase 1 uses an explicitly estimated latest approved/legacy delivery landed cost because the existing data model does not allocate remaining tank stock by procurement batch. The owner must enter the total landed cost per unit (invoice plus transport and applicable levies) in the existing delivery form. Kilogram products are excluded from litre-based decisions. Review the v2.30.0 release notes for the full limitations and production verification gates.


## v2.30.5 Enterprise commercial workflow

See `../UPGRADE_GUIDE_v2.30.5.md` and `RELEASE-NOTES-v2.30.5.md`. Apply migration `0068_enterprise_commercial_flow_hardening.sql` after `0067`. Enterprise remains quote-based and monthly; multi-company group management is deferred.


## v2.30.6 strict branch capacity
See `../BRANCH-CAPACITY-ENFORCEMENT-v2.30.6.md`; apply migration `0069_strict_enterprise_branch_capacity.sql` after 0068.

## v2.30.7 single-company identity and trial cap
See `../SINGLE-COMPANY-IDENTITY-AND-TRIAL-CAP-v2.30.7.md`; apply migration `0070_single_company_identity_and_trial_branch_cap.sql` after 0069. The seven-day trial allows one station only, each user account can bootstrap one company workspace, and normalized company names are unique.
