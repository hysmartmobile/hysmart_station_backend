# Release v2.45.24 — Branch Manager accountability feed

## What changed
- Added an authenticated, company-leadership-only `GET /api/branch-submissions` endpoint.
- The endpoint scopes records to all active companies owned/managed by the signed-in Owner/Director, then returns active Branch Manager identities and manager-attributed audit events for those branches.
- Added an Owner/Director read-only Branch Manager submissions and accountability panel to Operational Recovery, with branch filtering, manager name/role, branch name, action and timestamp.
- Added audit events when branch managers submit payroll and when company leadership reviews payroll.
- Preserved the existing hierarchy: attendants submit to their assigned Branch Manager; Branch Managers remain responsible for branch-level submissions and reviews; Company Owners/Directors retain company-wide oversight and independent approvals.
- No database migration was added. The feed uses the existing `audit_events`, `stations`, and `station_members` tables.

## Important coverage note
The feed displays manager-attributed actions that already generate audit events, plus the new payroll submission/review events. It is not a guarantee that every historical data-entry record in every legacy module has an audit event. The UI states this limitation rather than presenting an empty audit feed as proof that no branch activity exists. A complete all-module submission ledger requires a separate verified audit-coverage pass for every write endpoint and table.

## Verification
- Backend and frontend syntax/contract checks are required before deployment.
- No live Supabase, production API, or authenticated browser validation was performed as part of this package build.
