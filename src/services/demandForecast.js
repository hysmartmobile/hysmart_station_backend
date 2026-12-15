const DAY_MS = 24 * 60 * 60 * 1000;

// Conservative, explainable run-out estimate from approved meter movements only.
// This is a short-horizon operational forecast, not an automatic replenishment order.
export function forecastTankDepletion({ readings = [], currentStock, now = Date.now(), windowDays = 30, minimumActiveDays = 10 }) {
  const stock = Number(currentStock);
  if (!Number.isFinite(stock) || stock < 0 || !Number.isFinite(now) || windowDays < 14) {
    return { available: false, reason: 'invalid_stock_or_window' };
  }
  const start = now - windowDays * DAY_MS;
  const recentStart = now - 7 * DAY_MS;
  const daily = new Map();
  let validReadingCount = 0;
  for (const row of readings) {
    const quantity = Number(row.quantity);
    const timestamp = new Date(row.recordedAt).getTime();
    if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(timestamp) || timestamp < start || timestamp > now) continue;
    const day = new Date(timestamp).toISOString().slice(0, 10);
    daily.set(day, (daily.get(day) || 0) + quantity);
    validReadingCount += 1;
  }
  const activeDays = daily.size;
  const totalUnits = [...daily.values()].reduce((total, value) => total + value, 0);
  if (activeDays < minimumActiveDays || totalUnits <= 0) {
    return { available: false, reason: 'insufficient_history', activeDays, validReadingCount, totalUnits: Number(totalUnits.toFixed(2)) };
  }
  let recentUnits = 0;
  let priorUnits = 0;
  for (const [day, quantity] of daily.entries()) {
    const dayTime = new Date(`${day}T00:00:00.000Z`).getTime();
    if (dayTime >= recentStart) recentUnits += quantity;
    else priorUnits += quantity;
  }
  const averageDailyDemand = totalUnits / windowDays;
  const recentDailyDemand = recentUnits / 7;
  const priorDailyDemand = priorUnits / (windowDays - 7);
  const trendRatio = priorDailyDemand > 0 ? recentDailyDemand / priorDailyDemand : null;
  const estimatedDaysToDepletion = averageDailyDemand > 0 ? stock / averageDailyDemand : null;
  return {
    available: true,
    currentStock: Number(stock.toFixed(2)),
    totalUnits: Number(totalUnits.toFixed(2)),
    averageDailyDemand: Number(averageDailyDemand.toFixed(2)),
    recentDailyDemand: Number(recentDailyDemand.toFixed(2)),
    priorDailyDemand: Number(priorDailyDemand.toFixed(2)),
    trendRatio: trendRatio === null ? null : Number(trendRatio.toFixed(2)),
    estimatedDaysToDepletion: estimatedDaysToDepletion === null ? null : Number(estimatedDaysToDepletion.toFixed(1)),
    activeDays,
    validReadingCount,
    confidence: activeDays >= 20 && validReadingCount >= 25 ? 'high' : 'medium',
    model: 'approved_meter_30d_runout_v1',
  };
}
