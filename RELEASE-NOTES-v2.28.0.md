# HySmart Station v2.28.0 — Fuel accountability and price approval

## Added
- Mandatory post-delivery physical tank-gauge capture for new litre and kg deliveries.
- Atomic delivery + gauge-review submission.
- Owner/director-only, non-self approval for delivery gauge reconciliations.
- Pending/rejected delivery exclusion from official tank stock; corrected gauge resubmission after rejection; persistent discrepancy cases and owner/manager notifications.
- Branch-specific approved fuel prices, manager price-change requests, owner/director review, notifications, and server-side price enforcement on litre/kg meter readings.
- Daily branch report pending delivery approval details and exclusion from official stock calculations.
- Responsive UI for delivery gauge capture, approval queue, price request and approved-price display.

## Migration
Apply `supabase/migrations/0061_delivery_gauge_approval_control.sql` after `0060`.

## Compatibility
Historical deliveries without a gauge-review row remain included in stock calculations. Existing delivery receipt verification quantities remain respected. New delivery requests must include `measuredStockUnits`; older clients must be upgraded before using the new delivery endpoint.

## Verification limits
The package includes contract checks for the new source-level rules. A live database migration, staging integration tests, browser test, production credentials, Paystack live verification and deployment checks remain required before release certification.
