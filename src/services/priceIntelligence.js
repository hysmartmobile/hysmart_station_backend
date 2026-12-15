const n = value => Number.isFinite(Number(value)) ? Number(value) : 0;
export const roundToHalfNaira = value => Math.round(n(value) * 2) / 2;

// Use approved meter-reading history rather than station.created_at as a proxy
// for operating history. A station can exist for months before it starts trading.
export function calculateSalesHistoryDays(readings, now = Date.now()) {
  if (!Array.isArray(readings) || readings.length === 0) return 0;
  const timestamps = readings
    .map(row => Date.parse(row?.recorded_at))
    .filter(Number.isFinite);
  if (!timestamps.length) return 0;
  return Math.max(0, Math.floor((now - Math.min(...timestamps)) / 86400000));
}
export function calculateProductDecision(input) {
  const missing = [];
  const stock = input.stockUnits;
  const latestCost = input.latestLandedCost;
  const currentPrice = input.currentPrice;
  const replacementCost = input.replacementCost;
  const sales30 = n(input.sales30Days);
  const sales7 = n(input.sales7Days);
  const overhead = input.overheadPerLitreOverride != null ? n(input.overheadPerLitreOverride) : input.monthlyOverhead != null && sales30 > 0 ? n(input.monthlyOverhead) / sales30 : null;
  if (stock == null || !Number.isFinite(Number(stock))) missing.push('approved inventory stock');
  else if (Number(stock) < 0) missing.push('non-negative approved book stock; investigate stock-ledger variance');
  if (latestCost == null || !Number.isFinite(Number(latestCost))) missing.push('verified landed procurement cost');
  if (currentPrice == null || !Number.isFinite(Number(currentPrice))) missing.push('approved current pump price');
  if (input.targetMargin == null || !Number.isFinite(Number(input.targetMargin))) missing.push('target margin');
  if (overhead == null) missing.push(input.monthlyOverhead == null && input.overheadPerLitreOverride == null ? 'monthly station overhead or overhead-per-litre override' : 'trailing 30-day sales volume');
  if (input.unit !== 'litre') missing.push('litre-based product (kilogram products are not included in this Phase 1 model)');
  if (input.salesHistoryDays != null && Number(input.salesHistoryDays) < 30) missing.push('at least 30 days of station operating history');
  const cost = latestCost == null ? null : n(latestCost);
  const target = n(input.targetMargin);
  const validMargin = target >= 0 && target < 0.5;
  if (input.targetMargin != null && !validMargin) missing.push('valid target margin below 50%');
  const wapc = cost;
  const breakEven = missing.length ? null : (wapc + overhead) / (1 - target);
  const roundedBreakEven = breakEven == null ? null : roundToHalfNaira(breakEven);
  const delta = roundedBreakEven == null || !n(roundedBreakEven) ? null : (n(currentPrice) - roundedBreakEven) / roundedBreakEven * 100;
  const cover = sales7 > 0 && stock != null && n(stock) >= 0 ? n(stock) / (sales7 / 7) : null;
  const lead = Math.max(0, n(input.leadTimeDays ?? 3));
  const trend = input.replacementTrend;
  let recommendation = 'REVIEW';
  let recommendationReason = 'Required data or a reliable replacement-cost trend is unavailable.';
  if (cover != null) {
    if (cover < lead + 2) { recommendation = 'RESTOCK'; recommendationReason = `Inventory cover (${cover.toFixed(1)} days) is below supplier lead time plus two safety days (${lead + 2} days).`; }
    else if (cover <= lead + 7) { recommendation = 'HOLD'; recommendationReason = `Inventory cover (${cover.toFixed(1)} days) is within the planned procurement window.`; }
    else if (trend === 'flat' || trend === 'falling') { recommendation = 'STOP'; recommendationReason = `Inventory cover (${cover.toFixed(1)} days) exceeds lead time plus seven days and replacement cost is ${trend}.`; }
    else if (trend === 'rising') { recommendation = 'HOLD'; recommendationReason = 'Inventory cover is high, but replacement cost is rising; review commitments before ordering.'; }
  }
  if (input.openCommitmentUnits > 0 && input.tankCapacityHeadroom != null && input.openCommitmentUnits > n(input.tankCapacityHeadroom)) { recommendation = 'REVIEW'; recommendationReason = 'Recorded procurement commitments exceed the currently calculated tank capacity headroom. Confirm receiving capacity and delivery schedule before acting.'; }
  if (input.openCommitmentUnits > 0 && input.tankCapacityHeadroom == null) { recommendation = 'REVIEW'; recommendationReason = 'Procurement commitments exist, but tank capacity headroom could not be verified. Review receiving capacity before acting.'; }
  else if (input.openCommitmentUnits > 0 && ['RESTOCK','STOP'].includes(recommendation)) { recommendation = 'REVIEW'; recommendationReason = `There are ${n(input.openCommitmentUnits).toLocaleString()} units already committed or in transit. Review the delivery schedule and available tank capacity before changing procurement.`; }
  const costGapPerLitre = wapc == null || replacementCost == null ? null : wapc - n(replacementCost);
  const exposure = stock == null || n(stock) < 0 || wapc == null || replacementCost == null ? null : n(stock) * Math.max(0, wapc - n(replacementCost));
  return {
    productId: input.productId, productName: input.productName, unit: input.unit || 'litre', stockUnits: stock == null ? null : n(stock),
    wapc: wapc == null ? null : wapc, wapcQuality: wapc == null ? 'insufficient' : 'estimated', wapcMethod: wapc == null ? null : (input.landedCostMethod || 'latest approved/legacy delivery landed cost; batch depletion costing is not available'),
    overheadPerLitre: overhead, breakEvenPrice: breakEven, displayedBreakEvenPrice: roundedBreakEven, currentPrice: currentPrice == null ? null : n(currentPrice), deltaPercent: delta,
    breakEvenStatus: delta == null ? 'INSUFFICIENT_DATA' : delta < -2 ? 'BELOW_BREAK_EVEN' : delta < 0 ? 'MARGIN_PRESSURE' : 'ABOVE_BREAK_EVEN',
    sales7Days: sales7, sales30Days: sales30, inventoryCoverDays: cover, noSalesRecorded: sales7 <= 0,
    leadTimeDays: lead, recommendation, recommendationReason, replacementCost: replacementCost == null ? null : n(replacementCost), costGapPerLitre, exposure,
    dataQuality: missing.length ? 'INSUFFICIENT_DATA' : 'ESTIMATED', missingFields: missing,
    competitorPrices: input.competitorPrices || [], openCommitmentUnits: n(input.openCommitmentUnits),
  };
}
export function calculatePortfolio(rows) {
  const exposureRows = rows.filter(r => r.exposure != null);
  return {
    exposure: exposureRows.length === rows.length && rows.length ? exposureRows.reduce((s, r) => s + r.exposure, 0) : null,
    exposureComplete: rows.length > 0 && exposureRows.length === rows.length,
    belowBreakEven: rows.filter(r => r.breakEvenStatus === 'BELOW_BREAK_EVEN').length,
    belowBreakEvenStations: new Set(rows.filter(r => r.breakEvenStatus === 'BELOW_BREAK_EVEN').map(r => r.stationId)).size,
    totalStations: new Set(rows.map(r => r.stationId)).size,
    totalStationProducts: rows.length,
    restock: rows.filter(r => r.recommendation === 'RESTOCK').length,
    hold: rows.filter(r => r.recommendation === 'HOLD').length,
    stop: rows.filter(r => r.recommendation === 'STOP').length,
    review: rows.filter(r => r.recommendation === 'REVIEW').length,
  };
}
