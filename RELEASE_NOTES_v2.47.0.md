# HySmart Station v2.47.0 — Attendance-gated attendant sales accountability

## Backend changes

- Attendant nozzle claims now require an open attendance record. The attendance record is linked to the nozzle session.
- Attendant nozzle checkout is rejected until the linked attendance record has a clock-out timestamp.
- Legacy direct attendant meter-opening/closing and collection endpoints are blocked; attendants use the attendance-gated nozzle session and manager-approved sales submission flow.
- Active configured branch nozzles are returned to attendants for selection. Physical exclusivity remains enforced by the database session indexes and claim RPC.
- Attendants submit one payment split per approved completed nozzle session: cash, POS, bank transfer and other. HySmart snapshots meter-derived litres/kg and expected sales from the approved reading.
- A report remains pending until the exact assigned Branch Manager approves or rejects it. Approval atomically posts each payment channel into the existing litre/kg collection ledger.
- Variances require a manager explanation before approval; approval does not clear or hide the shortage/overage.
- Cash submissions require an authorized recipient. The system creates a separate immutable cash handover in the existing accountability ledger; the recipient must acknowledge or dispute it independently.
- Cashier shift closure is blocked while sales reports are pending/rejected or linked cash handovers remain unacknowledged/disputed.
- Added manager/attendant notifications and audit events for sales submission and review.

## Database migration

Apply `supabase/migrations/0110_attendance_sales_submission_and_cash_handover.sql` after `0109_attendant_nozzle_sessions.sql`. This migration is additive and does not rewrite historical meter readings or collections.

## Important deployment notes

1. Back up the Supabase database and apply migration 0110 in staging first.
2. Deploy the backend before deploying the frontend.
3. Verify manager and attendant access using separate test accounts.
4. Exercise both litre and LPG kg workflows, partial collections, shortage/overage approvals, cash recipient acknowledgement/dispute, rejected report resubmission, and cashier-shift closure guards.
5. Do not deploy to production until the migration and end-to-end checks pass against the target Supabase schema.
