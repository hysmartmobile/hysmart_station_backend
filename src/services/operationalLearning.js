// Explainable rolling-baseline learning for operational exceptions.
// This is statistical anomaly detection, not a trained neural network or a fraud verdict.
const median = (values) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

export function detectRollingDeviation({ history, current, minimumSamples = 7, absoluteFloor = 1000, multiplier = 3 }) {
  const samples = (history || []).map(Number).filter(Number.isFinite);
  if (!Number.isFinite(Number(current)) || samples.length < minimumSamples) {
    return { detected: false, trained: false, sampleCount: samples.length, reason: 'insufficient_history' };
  }
  const baseline = median(samples);
  const deviations = samples.map(value => Math.abs(value - baseline));
  const mad = median(deviations);
  const robustSpread = mad * 1.4826;
  const threshold = Math.max(absoluteFloor, robustSpread * multiplier);
  const delta = Number(current) - baseline;
  const detected = Math.abs(delta) > threshold;
  return {
    detected,
    trained: true,
    sampleCount: samples.length,
    baseline: Number(baseline.toFixed(2)),
    current: Number(Number(current).toFixed(2)),
    deviation: Number(delta.toFixed(2)),
    threshold: Number(threshold.toFixed(2)),
    robustZScore: robustSpread > 0 ? Number((delta / robustSpread).toFixed(2)) : null,
    model: 'rolling_median_mad_v1',
    reason: detected ? 'outside_learned_range' : 'within_learned_range',
  };
}

export function explainBalanceDeviation(result, currency = 'company currency') {
  const direction = result.deviation < 0 ? 'more negative' : 'more positive';
  return `This variance is ${Math.abs(result.deviation).toLocaleString()} ${currency} ${direction} than the branch's recent median (${Math.abs(result.baseline).toLocaleString()}). The model compared ${result.sampleCount} earlier reconciliations and uses a robust median/MAD baseline. This is an unusual pattern to investigate, not proof of loss or misconduct.`;
}
