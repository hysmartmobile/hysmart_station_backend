# HySmart Station Backend v2.30.0 addendum

- Added `GET /api/companies/owner-control-centre`.
- The endpoint requires active COMPANY_OWNER / COMPANY_ADMIN membership and restricts every pending-approval query to stations belonging to that company.
- Aggregates pending delivery-gauge, fuel-price, litre/kg meter and litre/kg stock-adjustment reviews for the owner dashboard.
- Does not perform approval writes. Existing transactional review endpoints remain the only way to approve or reject requests.
- Added a contract test for owner authorization, branch scoping and dashboard integration.
