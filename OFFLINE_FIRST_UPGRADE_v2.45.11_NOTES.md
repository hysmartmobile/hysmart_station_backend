# HySmart Station v2.45.11 — Operational Recovery Dashboard

## Purpose
Add a read-only operational recovery view for Company Owners/Directors and assigned Branch Managers without changing existing shift, sales, meter-approval, reconciliation, or financial workflows.

## What changed
- Added `/recovery` to the frontend route and navigation.
- Owners/Directors see branches already returned by the existing `/stations` endpoint; Managers see only branches already assigned to them by that endpoint.
- For each visible branch, the page reads the existing role-checked `GET /controls?stationId=...` endpoint and displays server-confirmed cashier shift records.
- Shows open shifts, recently closed shifts, non-zero recorded cash variances, and recent shift outcomes.
- Refreshes every 30 seconds and when the app regains focus/visibility; prevents overlapping refresh requests.
- Adds responsive styling and invalidates the service-worker static cache version.

## Preservation and security
- No backend route, database migration, table, RPC, RLS policy, or business rule was changed.
- No new mutation controls were added. The page cannot open/close shifts, approve readings, reconcile cash, reverse sales, or alter financial records.
- Branch access is inherited from `/stations` and the existing `/controls` authorization checks. The route is exposed to Company Owners/Directors and assigned Managers, not Attendants.
- Does not claim device-local pending submissions or unknown network outcomes are globally visible. These remain distinct from server-confirmed records.
- Existing `station_cash_shifts` record limit remains in force (up to 100 per branch response).

## Verification
- Frontend Node contract tests: 32/32 passed.
- v2.45.10 cash-shift idempotency contract tests: 6/6 passed.
- TypeScript JSX parser checks passed for RecoveryDashboardPage.jsx, App.jsx, and AppLayout.jsx.
- `node --check` passed for service worker and Vite config.
- All four package JSON/lock files parsed successfully.
- ZIP integrity checks passed after packaging.

## Not verified
- Full Vitest suite and Vite production build were not run because the frontend dependency installation is not present in this working copy.
- No live Supabase, role-account, Android, browser, or staging end-to-end test was run.
- Therefore this package is an integration candidate, not production-certified.

## Deployment
No database migration is required. Deploy the frontend v2.45.11 bundle alongside the existing v2.45.10 backend. Verify with separate Owner/Director, Manager, and Attendant accounts that branch visibility follows existing membership assignments and that the page remains read-only. Confirm the current open/closed shifts against Controls before rollout.
