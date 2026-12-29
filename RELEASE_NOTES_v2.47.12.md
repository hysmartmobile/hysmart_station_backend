# HySmart Station API v2.47.12 — role and approval hardening

- Company Owner/Director accounts are blocked from posting shop POS checkouts; assigned managers and attendants remain the operational POS users.
- Supplier receipt verification is restricted to the assigned Branch Manager; company leadership retains read-only oversight.
- Advanced operations workspace returns distinct owner, manager and attendant permission flags for accurate UI gating.
- Payroll, operating-expense, collection-reversal, fuel-price and post-delivery gauge decisions require a written review reason of at least five characters. Existing self-approval and company-scope checks remain in force.

No database migration was added or applied.
- Company inventory schema-not-ready errors now return a safe, actionable migration diagnostic instead of a generic internal-server message.
