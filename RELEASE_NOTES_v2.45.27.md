# HySmart Station v2.45.27 — Missing inventory schema repair

The supplied backend logs establish that the connected Supabase schema cache cannot find `public.station_fuel_prices`, `public.fuel_price_change_requests`, and `public.get_company_inventory_overview(uuid)`. This is not a frontend zero-value issue: the required database objects are absent from the schema exposed to PostgREST (or its schema cache).

This release adds one targeted, idempotent migration: `0098_missing_fuel_price_schema_and_inventory_rpc.sql`. It creates the two missing price tables, indexes and RLS enablement; seeds only missing branch/product price rows while preserving existing approved prices; creates the company inventory RPC; and asks PostgREST to reload its schema cache. It does not drop tables, reset data, or replay older migrations.

Apply migration 0098 once through the project's normal migration process, then deploy backend and frontend v2.45.27. Confirm the migration's prerequisite objects exist first: `companies`, `stations`, `fuel_products`, `pump_nozzles`, `nozzle_meter_readings`, `kg_nozzle_meter_readings`, `tank_delivery_gauge_reviews`, and `calculate_station_tank_book_stock_units(uuid)`. If the migration reports a missing prerequisite, stop and share the exact SQL error; do not replay the entire migration history.

`npm run dev` prints the version from the package in the directory where it is run. If it still prints 2.45.25 after extracting this release, the terminal is running an older project folder or old package metadata. Stop the old process, `cd` into the v2.45.27 `hysmart_station_backend` folder, then run `npm run dev`.
