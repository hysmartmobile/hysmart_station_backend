# Backend v2.45.21

- `/me/role` includes `trial_started_at` and `trial_ends_at` in the joined company record so the frontend can keep an authoritative trial countdown visible during a temporary billing-status endpoint failure.
- No billing entitlement or database state is changed by this fallback.
- Existing backend payroll authorization and independent review/payment protections are retained.
- Backend syntax check passed for 45 JavaScript modules. Live Supabase integration remains unverified.
