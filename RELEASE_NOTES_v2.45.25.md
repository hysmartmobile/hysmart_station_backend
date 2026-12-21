# HySmart Station v2.45.25 — Branch Manager Accountability Hardening

## Purpose

Complete the application-side accountability chain without replacing the existing operational workflows:

`Attendant → assigned Branch Manager → Company Owner/Director`

## Backend changes

- Standardized audit metadata for manager-capable write routes in fuel operations, controls, advanced operations and governance. Events carry the acting role, branch name and submission category while retaining the authenticated actor user ID and entity reference.
- Added audit events for money handovers, recipient acknowledgements/disputes and Owner/Director dispute resolutions.
- Added audit events for attendance clock-in, clock-out/submission, correction/resubmission and review.
- Added audit events for payroll submission, independent approval/rejection and payment recording.
- Added audit events for ATG device registration, credential rotation and status changes.
- Added audit events for branch team invitations and member removal.
- Hardened the company-wide branch-submission feed to include historical manager memberships where the membership row remains available, while keeping the current manager roster limited to active managers.
- Every feed item is scoped to an Owner/Director's active company memberships and includes branch, manager identity, actor role, action, category, record reference and timestamp.

## Frontend changes

- Owner/Director workspace displays the manager submission category alongside branch, manager name, action and record reference.
- Submission feed refreshes on window focus and every 60 seconds, with manual refresh retained.
- Existing Attendant and Branch Manager pages and their branch-scoped review queues remain in place.

## Database and deployment

- No SQL migrations are included.
- Do not reset the production database or replay existing migrations for this release.
- Deploy backend and frontend from the same v2.45.25 package.
- The backend audit writes use the existing `audit_events` table and existing membership tables.

## Validation

- Backend syntax check: passed (46 modules).
- Backend Node contract suite: 431 passed.
- Frontend Node contract suite: 60 passed.
- The `v295-enterprise-creator-api` test was not included in the executed backend suite because the package's Express dependency is not installed in this inspection environment.
- A full Vite production build and live Supabase/browser test were not run because dependencies and a connected staging environment were not available.

## Live acceptance still required

The code-level role contracts and three-role journey fixture pass, but they are not a substitute for signing in with three real Supabase test accounts. Before production release, validate one real Attendant, one real Branch Manager and one real Company Owner/Director account against staging, including a branch submission, manager review, owner feed visibility and rejection of cross-branch/unauthorized access. Do not use production credentials in this test.
