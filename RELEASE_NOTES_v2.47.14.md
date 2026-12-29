# HySmart Station Backend v2.47.14 — Supabase network resilience

## Changes
- Added bounded request timeouts to the server-side Supabase transport.
- Safe GET/HEAD reads can retry once after transient transport or gateway failures.
- POST/PATCH/PUT/DELETE mutations are never retried by this transport to avoid duplicate writes.
- Preserves caller cancellation signals.
- No database schema, role, financial, inventory or approval logic was changed.

## Validation
Run `npm ci`, `npm run check`, and `npm test` in this backend folder. Complete authenticated staging checks before deployment.
