# HySmart Station v2.45.26 — Inventory RPC reliability repair

- Added targeted migration `0097_inventory_rpc_repair.sql` to re-establish the tank stock-position and company-wide inventory RPCs.
- Company-wide inventory now reads every active leadership company membership instead of selecting an arbitrary first company.
- Added structured diagnostics for company-wide and branch stock-position RPC failures, including request ID, company/branch identifiers and PostgreSQL error details.
- Failed inventory requests remain errors; missing figures are never converted into zero balances.
- No inventory records are reset, deleted or rewritten.

## Deployment
Apply only migration 0097 once using the normal migration process, then deploy the matching backend and frontend. Do not reset the database or replay previous migrations. If migration 0097 fails due to a missing prerequisite object, stop and inspect that specific error.
