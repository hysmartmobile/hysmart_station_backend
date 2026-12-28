# Upgrade notes — v2.45.25

1. Deploy the backend and frontend together from this release.
2. No SQL migration is required. Do not reset the database or replay existing migrations.
3. Confirm the backend's existing Supabase service-role configuration can write to `audit_events` and read the existing `stations`, `company_members`, `station_members` and Auth profile metadata.
4. Use three dedicated staging accounts: one active Attendant assigned to a test branch, its active Branch Manager, and an active Company Owner/Director of the same company.
5. Attendant: clock in, submit attendance and an operational reading. Confirm the assigned Branch Manager sees the attendant's identity and pending record in the branch queue.
6. Branch Manager: review the attendant record, submit a branch daily close and create a manager-owned submission (for example payroll or an approved operational record). Confirm the audit event contains the manager actor ID, `actor_role`, `branch_name` and `submission_category`.
7. Owner/Director: open the Company Overview and confirm the branch submission appears with the correct branch name, manager name, category, timestamp and record reference. Confirm it refreshes on focus and within 60 seconds.
8. Confirm the Owner/Director cannot create routine attendant shift entries, the Branch Manager cannot access another branch's manager queue, and the Attendant cannot access company-wide submissions.
9. Confirm independent approval and self-approval protections remain active for payroll, meter approvals and reversals.
10. Review the staging audit rows before production. A missing audit write must be treated as a release blocker, not hidden by a dashboard placeholder.

The automated contract tests use role fixtures and source contracts; they do not authenticate against real Supabase accounts. The three-account staging acceptance is still required because no connected staging project or test credentials were available during this package build.
