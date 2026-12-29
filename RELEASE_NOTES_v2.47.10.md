# API v2.47.10 — Company tank accountability endpoint

- Added `GET /api/companies/tank-accountability`, restricted to active company leadership.
- Aggregates tank book stock across all company branches using the existing approved-stock RPC.
- Includes approved litre/kg meter sales today, recorded deliveries today, latest physical tank checks, latest ATG readings, pending delivery gauge reviews and latest delivery metadata.
- Reports physical gauge variance separately from book stock and marks stale/missing telemetry without changing inventory.
- No new migration is introduced. Existing `get_station_tank_stock_positions` and inventory tables are reused.
