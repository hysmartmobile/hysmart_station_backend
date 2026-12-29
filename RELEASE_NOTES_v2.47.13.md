# HySmart Station API v2.47.13

## Company tank intelligence
- Company tank accountability aggregates approved litre and kg meter sales for today, Monday-to-date and month-to-date by tank.
- Returns expected sales value for each period, current approved book stock, approved receipt quantities and indicative weighted-average remaining-stock acquisition cost.
- Pending delivery reviews include delivery quantity, supplier/reference, unit acquisition cost and estimated monetary value of the measured variance.
- Pending or rejected delivery gauge submissions remain excluded from official book stock and acquisition-cost valuation. Approved receipt-check actual quantities are used where the receipt check has a matched/short/over result.
- Physical check variance is calculated from the book-stock snapshot stored at the time of measurement, preventing later sales from distorting the comparison.
- Variances are evidence flags, not automated findings of theft or misconduct.

- Migration `0117_delivery_gauge_as_of_submission.sql` adds an as-of stock calculation for post-delivery gauge submissions. The expected gauge position includes approved sales and stock movements through submission time, excludes pending/rejected deliveries and rejects future delivery timestamps.
- A tank cannot receive another new delivery submission while an earlier delivery-gauge review for that tank remains pending or rejected; the earlier submission must be decided or corrected first.
- Shortage and overage variances receive the same initial warning severity; the signed variance indicates direction without assigning fault.
