# API v2.47.11 — Owner/Director gauge approval access fix

- Corrected the delivery-gauge review route to use the leadership-capable access check instead of the branch-operational write guard.
- The route still explicitly requires an active company owner/director and rejects other roles.
- Existing self-approval prevention, mandatory review explanation, status validation, RPC audit and company-scoped station authorization remain in force.
- Tank accountability returns pending delivery-gauge reviews independently of active tank rows and includes branch/tank labels plus configured tank opening stock.
- No database migration required for these code changes.
