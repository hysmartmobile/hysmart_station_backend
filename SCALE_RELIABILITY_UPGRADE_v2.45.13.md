# HySmart Station v2.45.13 — Workspace Query and Overload Resilience

## Release objective
Reduce unnecessary database round trips and membership-row transfer on the authenticated workspace endpoint, while making safe frontend reads recover once from explicit instance-overload responses. This is an additive scale-hardening release; it is not a measured 1,000-user capacity certification.

## Backend changes
- Reworked `GET /api/me` to fetch all company-owned branches in one batched `stations` query instead of one query per company.
- Kept station-assignment retrieval separate and merged branch records with the previous precedence (explicit station membership metadata wins for duplicates).
- Replaced downloading every active `station_members.user_id` with a PostgreSQL aggregate RPC that returns the distinct active team-member count.
- Added migration `0092_workspace_query_scaling.sql` with two additive indexes supporting company membership and branch membership access patterns.
- Added `count_active_station_team_members(uuid, uuid[])`, a `SECURITY DEFINER` RPC with a fixed search path, a maximum input-array size, and an access check for every requested branch. Execution is revoked from `PUBLIC`, `anon`, and `authenticated`, and granted only to `service_role`.
- Existing response keys, entitlement calculation, role/branch visibility, shift/payment/meter logic and write paths are unchanged.

## Frontend changes
- Safe GET requests now retry once after `503 SERVICE_BUSY` or `503 SERVICE_DRAINING`, using `Retry-After` and a bounded delay (maximum 3 seconds).
- Existing transient-network retry remains one retry for GET only.
- POST/PATCH/PUT/DELETE requests are not retried. `429` responses are not retried. Caller-aborted requests are not retried.
- Updated frontend package version, service-worker cache version and Vite asset-manifest version to `2.45.13`.

## Deployment order
1. Back up the staging database and apply `0092_workspace_query_scaling.sql` to staging first. Verify the new indexes and RPC exist and that the `service_role` can execute the RPC while `authenticated` and `anon` cannot.
2. Deploy backend v2.45.13 after the migration succeeds. The backend calls the new RPC from `/api/me`; do not deploy this backend before the migration.
3. Deploy frontend v2.45.13 so safe reads understand controlled overload responses.
4. Test Owner, Director, Manager and Attendant workspace payloads, multi-company owners, multiple branch assignments, and attempts to count memberships for a branch the caller cannot access.
5. Run the existing `load-tests/read-only-smoke.js` against staging with distinct short-lived test-user tokens. Ramp gradually (100, 250, 500, then 1,000 VUs) and observe p95/p99 latency, database CPU/connections, API 5xx/429/503 rates and memory.

## Verification completed in this preparation
- Frontend contract tests: 36/36 passed.
- Backend Node contract tests: 411/411 passed when excluding one integration test that could not load because the workspace does not have the `express` dependency installed; the excluded test is `v295-enterprise-creator-api.node.mjs`.
- Backend syntax check: 45 JavaScript modules passed.
- `node --check` passed for the changed backend route, frontend API client, service worker and Vite config.
- Package and lockfile JSON parsed successfully and both package roots report `2.45.13`.

## Not completed / limitations
- Migration was not executed against PostgreSQL/Supabase in this environment.
- Full Vitest and Vite production build were not run because frontend dependencies are not installed in the workspace.
- One backend integration test could not start because `express` is absent; no assertion failure was observed in the other backend contract tests.
- No k6 load test, multi-instance deployment test, staging DB query-plan review or 1,000-user run was performed.
- The two indexes are grounded in the endpoint's observed filters and joins, but query plans and index build impact must still be checked on representative staging data before production rollout.

## Capacity statement
This release reduces workspace query amplification and makes controlled overload responses less disruptive. It does not prove that the complete application sustains 1,000 concurrent users. That claim requires staged load testing with representative user roles, real data volume, multiple API instances and database capacity.
