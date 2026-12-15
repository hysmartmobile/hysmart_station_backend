# HySmart Station API v2.30.1

Corrective release based on the audited v2.30.0 integrated source.

- Consistent company director role support across backend authorization and `/me` workspace identity.
- Attendant operations response now excludes owner inventory, delivery cost, gauge-review, stock adjustment, price approval and stock-position datasets; asset fields are minimized and nozzle lists are restricted to the attendant's own open-shift roster.
- Manager Price Intelligence route is exposed in navigation and remains branch-scoped by the API.
- Migration 0064 hardens litre/kg stock adjustment reviewer authorization, aligns gauge and fuel-price approval RPCs for directors, and attaches the kilogram tank-capacity trigger.
- Dashboard displays user identity, role, company and role-appropriate branch/nozzle assignment.

See `CORRECTION-REPORT-v2.30.1.md` and `UPGRADE_GUIDE_v2.30.1.md` in the project root.
