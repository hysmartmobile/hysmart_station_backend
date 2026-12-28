# HySmart Station v2.45.12 — Scale and Runtime Reliability Foundations

## Scope
This is a conservative, additive reliability release based on v2.45.11. It does not change station operations, payment states, meter approval, shift logic, payroll, branch capacity, company roles, or tenant access rules.

## Backend changes
- Adds configurable per-process in-flight API request protection (`MAX_IN_FLIGHT_REQUESTS`, default 1000).
- When a process reaches the configured ceiling, new API requests receive HTTP 503 `SERVICE_BUSY` with `Retry-After`; requests are rejected cleanly rather than accumulating without bound.
- During graceful shutdown, the process enters drain mode; new API requests receive HTTP 503 `SERVICE_DRAINING` and readiness reports not-ready.
- Existing request IDs and safe error response conventions are preserved.
- Health readiness now includes runtime drain/capacity state before checking Supabase connectivity.

## Frontend changes
- Service worker and Vite asset manifest cache versions bumped to v2.45.12 so deployed clients fetch the new release assets.
- Existing bounded recovery-dashboard branch concurrency and jittered polling are retained.

## Important scale architecture requirements
The runtime ceiling is per Node process. It is not a global concurrency limit and does not itself make one process capable of handling thousands of simultaneous database operations. For production scale:
1. Run multiple stateless API instances behind a health-aware load balancer/reverse proxy.
2. Configure shared rate limiting at the gateway/edge. The current Express in-memory rate limiter is per process and is not globally coordinated.
3. Use Supabase connection/pool limits appropriate to the selected plan and avoid running API replicas beyond database capacity.
4. Monitor p95/p99 latency, 5xx/429/503 rates, event-loop delay, memory, CPU, database saturation, slow queries and queue depth.
5. Run the included read-only k6 test against staging with multiple real test-user tokens. Increase traffic in stages; do not run against production without an approved window.
6. Validate database indexes and query plans using real staging data. Do not add guessed indexes or alter operational RPCs without query-plan evidence.

## Load test
`backend/hysmart_station_backend/load-tests/read-only-smoke.js` exercises authenticated GET `/api/me` and `/api/stations`, plus `/api/controls` when authorised branch IDs are supplied. It performs no sales, payment, meter, shift, approval or other write operations.

Example:
```bash
BASE_URL=https://staging-api.example.com \
AUTH_TOKENS='token1,token2,token3' \
TARGET_VUS=1000 \
k6 run backend/hysmart_station_backend/load-tests/read-only-smoke.js
```
Supply at least one distinct short-lived staging access token per virtual user because the API rate limit is per user; if `STATION_IDS` is supplied, provide one authorised branch ID per token in the same order. Use a representative mix of Owner/Director, Manager and Attendant accounts. Never paste production tokens into shared logs or commit them.

## Verification status
- Runtime protection unit tests and static syntax checks are included in this release.
- A real 1,000-user load run, production build, full Vitest suites, staging database contention tests and multi-instance deployment test remain required before any 1,000-concurrent-user capacity claim.
- This release is a scale-hardening candidate, not proof of a particular throughput or uptime SLA.
