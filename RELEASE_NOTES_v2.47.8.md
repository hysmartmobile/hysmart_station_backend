# HySmart Station v2.47.8 — Operational accountability and payroll hardening

## Attendant operations and sales accountability

- Introduces guided attendant nozzle sessions with database-enforced physical nozzle exclusivity.
- Requires attendance before an attendant can claim a nozzle and links the session to the attendance record.
- Requires clock-out before nozzle checkout can be submitted for closing review.
- Attendants submit meter-backed sales splits for cash, POS, bank transfer and other payment channels.
- The exact assigned Branch Manager reviews attendant submissions and approves or rejects them with reasons.
- Approved sales are posted to the existing collection ledger; variances remain visible and require explanations.
- Cash handovers are separately recorded and require recipient acknowledgement or dispute resolution.
- Prevents shift closure and new attendance where unresolved operational submissions or handovers remain.
- Provides a narrowly scoped, reason-backed manager exception for eligible outstanding attendance reviews.

## Role and branch assignment controls

- Prevents one active account from holding conflicting company and station roles.
- Prevents an active Branch Manager from being assigned to multiple branches.
- Preserves historical membership records and exposes legacy conflicts for deliberate reconciliation rather than silently deleting or reassigning users.

## Payroll and staff identity

- Adds itemized IOU deductions and supporting references to branch payroll.
- Calculates net salary after ordinary deductions and IOU deductions.
- Enforces non-negative net pay and immutable payroll submission details.
- Preserves payroll review and payment evidence requirements.
- Provides authorized company leaders and assigned Branch Managers with staff identity information through a protected server-side lookup.
- Restricts the staff identity RPC to the service role; the API passes the user ID established by verified Supabase authentication.

## Database migrations

Apply migrations in order after the existing migration history:

- 0109_attendant_nozzle_sessions.sql
- 0110_attendance_sales_submission_and_cash_handover.sql
- 0111_attendant_outstanding_shift_protection.sql
- 0112_single_email_single_role_registration.sql
- 0113_single_branch_manager_assignment.sql
- 0114_payroll_staff_identity_and_iou.sql
- 0115_payroll_staff_service_role_identity_fix.sql

## Additional leadership review boundary

- Migration `0116_separate_company_oversight_from_manager_sales_review.sql` keeps attendant sales approval exclusively with the exact assigned Branch Manager. Company Owner/Director accounts retain company-wide visibility and review of branch submissions without bypassing manager-level attendant sales review.

## Release and deployment precautions

- Back up the database and apply migrations in staging first.
- Confirm that the target database has the expected existing schema and migration history.
- Deploy compatible backend and frontend releases together, with the backend available before the frontend.
- Test separate Company Owner/Director, Branch Manager and Attendant accounts.
- Exercise petrol/diesel litre and LPG kilogram workflows, attendance, nozzle opening and closing, sales submission, manager review, cash handover, rejected submissions, and shift closure.
- Test role-conflict and multi-branch manager protections against both new assignments and any existing historical conflicts.
- Test payroll submission, IOU deductions, approval/rejection, payment evidence and staff identity access.
- Do not treat passing automated tests as a substitute for staging integration tests against the target Supabase database.
- This release does not itself apply database migrations or deploy application services.
