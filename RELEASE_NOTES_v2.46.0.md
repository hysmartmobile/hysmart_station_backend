# HySmart Station v2.46.0 — Attendant nozzle sessions

## What changed

- Replaced the attendant's roster-only information dashboard with a guided pump → nozzle → opening meter → manager approval → closing meter → manager approval workflow.
- Pump and nozzle choices come from the station's configured active equipment; no pump or nozzle names are hardcoded.
- Added database-enforced exclusive nozzle claims. One attendant can hold one live nozzle session, and one physical nozzle can have only one live owner.
- Added separate session states: `opening_pending`, `active`, `closing_pending`, `completed`, and `opening_rejected`.
- Opening approval activates the session. Opening rejection releases the nozzle.
- Closing submission uses the existing official litre/kg meter-reading RPCs and approved price. The nozzle remains locked while review is pending or rejected; a rejected checkout can be corrected and resubmitted.
- An approved closing meter completes the session and releases the nozzle.
- Added all-time attendant summary totals for approved litres, kilograms, expected sales, net collections (after reversals), and outstanding sales balance.
- Prevents cashier shift closure while any nozzle session on that shift is awaiting opening approval, active, or awaiting closing approval.
- Preserves the existing sales ledger, collections, manager approval routes, and cashier reconciliation instead of creating a second sales ledger.

## Database migration

Apply `supabase/migrations/0109_attendant_nozzle_sessions.sql` after the existing migrations through `0108_approved_inventory_calculations.sql`.

Apply and validate in staging first. Do not deploy the frontend before the migration and backend release are deployed together. The migration is additive but changes the legacy opening-reading unique index to distinguish roster-based openings from attendant-session openings.

## Verification

- `node --check src/routes/operations.js`
- `node --test test/attendant-nozzle-session-contract.node.mjs`

A full frontend production build and live Supabase integration test must still be run in the target deployment environment before go-live. This package does not apply database migrations or contain environment credentials.
