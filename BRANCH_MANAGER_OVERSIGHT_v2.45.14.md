# HySmart Station v2.45.14 — Branch Manager Oversight

## Added
- Preserved and integrated the subscription/licence countdown visibility fix: billing is fetched only after `/me` confirms a recognised active company leadership role; failures are visible, non-leaders are told why billing is hidden, and missing billing records no longer suppress the countdown card.
- Company Owner / Company Director dashboard section listing branches, locations, active branch managers, available contact details and active attendant assignments.
- Branch attendance summaries for a selected date range, including total records, open attendance, pending reviews, approved/rejected records and records submitted by managers.
- Paginated branch attendance drill-down with staff full name where supplied in account metadata, role, clock-in/out, duration, attendance status, review status and reviewer.
- Direct private in-app message action for an individual branch manager using the existing messaging route and recipient-scope validation.
- Message acknowledgement requests are now persisted to the existing `notification_inbox.requires_acknowledgement` column.
- Additive database migration `0093_company_manager_oversight.sql` adds a company-authorized aggregate function and an attendance lookup index.

## Security and data integrity
- Both directory and attendance endpoints require an active Company Owner, Company Admin or Company Director membership.
- Attendance detail verifies the selected branch belongs to the authenticated leader's company.
- Manager recipients are selected from active membership assignments and the existing messaging API revalidates recipient scope on send.
- Names are taken from auth user metadata. Missing names are reported as unavailable rather than fabricated; email and phone are separate contact fields.
- Former/unassigned staff attendance remains visible in history and is not silently deleted.
- No attendance status is inferred as absent from missing clock-in records.
- Existing branch-manager and attendant permissions are unchanged.

## Deployment
1. Back up the database and apply `hysmart_station_backend/supabase/migrations/0093_company_manager_oversight.sql` through the normal migration process.
2. Deploy the matching backend and frontend v2.45.14 together.
3. Verify Company Owner and Company Director access in staging; verify managers and attendants receive HTTP 403 for company oversight endpoints.
4. Test attendance date filters, pagination, missing profile names, former staff records, manager-specific messages and acknowledgement receipts.

## Verification limits
- This source archive does not include installed dependencies or a connected staging database. Runtime build, live SQL execution, and end-to-end delivery/acknowledgement tests must be completed in the target environment.
