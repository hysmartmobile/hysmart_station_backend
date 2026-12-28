# HySmart Station v2.29.0 — Intelligence learning feedback

## Additions

- Added a persistent, branch-scoped ML model-run registry with deterministic training fingerprints, feature-schema metadata, sample counts, thresholds and diagnostics.
- Added a conservative 30-day stock run-out forecast using approved meter readings mapped to the receiving tank and official book stock; it requires at least ten active sales days and never places replenishment orders.
- Added append-only management investigation feedback for reconciliation anomalies: normal operation, confirmed discrepancy, data-entry error, control breach, or insufficient evidence.
- Restricted feedback submission to active company owners/directors and the manager assigned to the affected branch.
- Verified the referenced reconciliation belongs to the submitted branch before accepting feedback.
- Recorded investigation outcomes in the audit trail.
- Excluded reconciliations classified as confirmed discrepancy, data-entry error, control breach or insufficient evidence from future Isolation Forest training; normal-operation feedback remains eligible.
- Recorded investigation outcome counts and reviewed-alert false-positive counts/rates in model diagnostics. This prevents known bad examples from silently becoming normal baselines.
- Added management feedback controls to the operational alerts page. Feedback never edits sales, stock, reconciliations, prices or approvals.

## Existing controls retained

- The Isolation Forest remains advisory and branch-specific; it does not determine fraud or autonomously approve or change operational records.
- Existing delivery gauge approval, fuel-price approval, billing, role separation, inventory, nozzle, attendance and shift workflows are preserved in the source tree.

## Database change

Apply `supabase/migrations/0062_persistent_intelligence_learning_feedback.sql` after migration 0061. Apply and test it in a separate staging database before production.

## Verification limitations

This source release has not been validated against the customer's live Supabase database, live Paystack account, production hosting, or real browser sessions. A full dependency install, frontend production build, complete test suite, SQL migration execution and end-to-end tests are required before go-live approval.
