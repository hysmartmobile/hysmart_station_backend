# Release v2.45.23 — Owner/Director workspace alignment

## Corrections
- Financial Reports no longer presents branch expense entry to an authenticated Company Owner/Director. The page remains a company reporting and expense-review workspace; routine expense entry belongs to the assigned Branch Manager and is enforced by the existing backend route.
- Money Handovers now resolves all active company memberships for a leader instead of arbitrarily selecting one company membership. This aligns its branch scope with the `/stations` workspace endpoint and prevents a valid leader from losing branch visibility when more than one active company membership exists.
- Existing role-specific handover entry remains available only as an explicit action for the person personally issuing funds. Recipient acknowledgement and owner/director dispute resolution remain unchanged.

## Validation
- Backend syntax check passed for all 45 JavaScript modules.
- 12 targeted backend accountability, messaging and owner-permission contract tests passed before the v2.45.23 scope test was added; the new scope test is included in the full Node contract run.
- 55 frontend Node contract tests passed before the v2.45.23 expense-role test was added; the new role-separation test is included in the full Node contract run.
- Updated ReportsPage JSX was parsed with the installed TypeScript JSX parser.
- Full Vite build, Vitest suites and live Supabase/browser integration remain unverified because dependencies and a live authenticated environment are unavailable in this run.
