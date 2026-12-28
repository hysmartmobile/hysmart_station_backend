# HySmart Station v2.45.16 — Owner/Director role rendering fix

- Resolve the authenticated `/api/me` workspace profile immediately, before waiting for the billing status request.
- Prevent the Overview page from rendering the Attendant/Branch Manager fallback while the workspace role is still being identified.
- Clear prior workspace state on account/session changes so a previous user's role is not briefly displayed.
- Keep backend active company-membership filtering as the authority for Owner/Admin/Director roles.
- Add regression contract coverage for role-resolution ordering and unresolved-profile rendering.

Validation: all 44 frontend Node contract tests passed. Full Vite production build and live Supabase role verification remain to be run in the deployment environment.
