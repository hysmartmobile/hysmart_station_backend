# HySmart Station v2.45.10 — Durable cashier shift command idempotency

## Scope
This release adds a database-backed idempotency layer for cashier shift opening and closing. It is additive and keeps the existing shift table, shift rows, financial calculations, approvals, reconciliation and branch permission model.

## Implemented
- Added migration `0091_cash_shift_idempotent_commands.sql` with a private receipt table uniquely keyed by authenticated actor and idempotency UUID.
- Added service-role-only transactional RPCs for opening and closing shifts. They serialize identical requests, return the original committed response on exact replay, and reject reuse of a key with different operation details.
- The open RPC still relies on the existing unique one-open-shift-per-cashier/branch index; duplicate open shifts remain blocked.
- The close RPC delegates to the existing `close_station_cash_shift` function, preserving the established expected-cash and variance calculations.
- API routes retain their existing branch checks, active-member validation, role restrictions, assigned-cashier checks, meter-opening readiness and pending-approval blockers.
- Existing clients that omit `idempotencyKey` continue through the original insert / RPC path for backward compatibility.
- Updated ControlsPage to generate an intent key and persist it in tab-scoped session storage, scoped by user, branch and action. It reuses the same key after an uncertain response and clears it only after confirmed success or server-confirmed completion.
- Replayed operations do not create duplicate audit events.
- Frontend service worker and Vite asset-manifest versions updated to v2.45.10.

## Safety boundaries
- No offline shift opening or closing is enabled.
- No shift POST is automatically replayed after a timeout.
- No cash amount or shift status is inferred locally.
- A key reused with different operation details returns `IDEMPOTENCY_KEY_REUSED`.
- Existing role and branch boundaries remain enforced in the API before calling the service-role RPC.

## Verification completed
- New shift-idempotency contract tests: 6/6 passed.
- Backend route syntax check: passed.
- ControlsPage JSX parser check: passed.
- Frontend contract suite: 27/27 passed.
- Backend Node contract suite: 401/402 passed. The sole blocked test imports Express, which is not installed in this extracted workspace; it did not execute. The previous stale service-worker cache-version assertion was updated to v2.45.10 and now passes.
- Backend route JavaScript syntax check passed.
- Frontend JSX syntax is checked separately with the TypeScript JSX parser.

## Release gates not completed
- Apply migration 0091 to a staging Supabase database and verify grants/RPC signatures.
- Run full backend Vitest/integration suite after installing dependencies.
- Run frontend `npm ci`, `npm test`, and `npm run build`.
- Test simultaneous requests, dropped responses after DB commit, same-key replay, changed-payload key reuse, manager-vs-attendant permissions, and branch isolation on staging.
- No production deployment or production certification has occurred.

## Deployment order
1. Back up the staging database and apply migration 0091.
2. Deploy the backend route changes.
3. Deploy the frontend package.
4. Verify shift open/close and uncertain-response replay on staging before production.
