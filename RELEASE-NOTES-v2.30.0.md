# HySmart Station v2.30.0 — Cash Flow & Price Intelligence

## Added
- Company owner/director Cash Flow & Price Intelligence dashboard API with branch-scoped station-manager access.
- Additive database structures for per-station overhead/margin settings, supplier lead times, owner-entered replacement costs, competitor stations and observations, procurement commitments, daily calculation snapshots and persistent in-app alerts.
- Backend calculation service for estimated landed-cost basis, break-even pump price, inventory cover, replacement-cost exposure, and RESTOCK/HOLD/STOP/REVIEW decisions.
- Explicit data-gap handling: incomplete cost, stock, price, overhead, sales history or unit inputs withhold the affected calculation.
- Daily snapshot worker: `npm run price-intelligence:daily`.
- Read-only pump-price scenario simulator. It never changes the approved station price.
- Audit events for settings, replacement costs, competitor observations, supplier lead times and procurement commitments.

## Controls and limitations
- Existing operational, stock, sales, billing and approval tables are not replaced.
- Only approved book stock and approved litre meter readings feed this Phase 1 model. Pending/rejected delivery gauge records are excluded from procurement-cost selection; existing stock RPC remains the source for stock balance.
- Kilogram products are intentionally excluded from litre calculations.
- Batch-depletion WAPC is not available in the existing schema. The module uses the latest approved/legacy delivery landed cost as an explicitly estimated fallback, or verified opening-stock cost if there is no delivery cost history.
- Replacement-cost exposure is an estimated inventory replacement-value sensitivity, not realised loss, accounting profit or cash balance.
- Procurement commitments must be recorded in the new commitment register; there is no automatic supplier purchase-order or tanker tracking integration in this release.
- STOP decisions require a known flat/falling replacement-cost trend and are downgraded to REVIEW when commitments or receiving-capacity uncertainty exist.
- Managers can see only their assigned branch. Company-wide settings and replacement costs remain owner/director-only. Existing manager price requests and owner approval remain unchanged.
- Field-representative accounts are not introduced because the existing role model has only company owner/admin and station manager/attendant roles. Assigned station managers can submit competitor observations.

## Migration
Apply `supabase/migrations/0063_cash_flow_price_intelligence.sql` after `0062_persistent_intelligence_learning_feedback.sql` in staging first.

## Daily schedule
Configure the backend hosting scheduler to run `npm run price-intelligence:daily` once per day. For Nigeria's UTC+1 time zone, 00:00 UTC runs at 01:00 WAT. Keep `SUPABASE_SERVICE_ROLE_KEY` in the backend scheduler environment only.

## Validation
- `node scripts/check-syntax.mjs`: 38 backend JavaScript modules passed during package preparation.
- `node --test test/price-intelligence.node.mjs`: 9 calculation tests passed.
- Modified frontend JSX files passed TypeScript transpile parsing.
- Full frontend build, full Vitest suite, SQL execution against PostgreSQL, live Supabase authorization checks and browser end-to-end tests were not performed in this environment. This source release is not live-production certified until those gates pass.

## Audit correction — approved operating-history gate

The Price Intelligence 30-day operating-history check now uses the earliest approved nozzle meter reading available in the 60-day lookback window instead of relying on the station creation timestamp. This prevents a long-existing branch with a short actual sales history from receiving a break-even calculation prematurely. New unit tests cover this condition.
