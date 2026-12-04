// Unsupervised Isolation Forest for branch reconciliation pattern screening.
// It is deliberately advisory: it ranks unusual records, never determines fraud or edits money.
const EPS = 1e-9;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

function hashSeed(value) {
  let h = 2166136261;
  for (const ch of String(value)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function rng(seed) {
  let state = seed >>> 0;
  return () => { state = (Math.imul(1664525, state) + 1013904223) >>> 0; return state / 4294967296; };
}
function cFactor(n) {
  if (n <= 1) return 0;
  if (n === 2) return 1;
  const harmonic = Math.log(n - 1) + 0.5772156649 + 1 / (2 * (n - 1)) - 1 / (12 * (n - 1) ** 2);
  return 2 * harmonic - (2 * (n - 1) / n);
}
function buildTree(rows, depth, maxDepth, random) {
  if (depth >= maxDepth || rows.length <= 1) return { size: rows.length };
  const dimensions = rows[0].length;
  const candidates = Array.from({ length: dimensions }, (_, i) => i).filter(i => {
    let min = Infinity, max = -Infinity;
    for (const row of rows) { min = Math.min(min, row[i]); max = Math.max(max, row[i]); }
    return max - min > EPS;
  });
  if (!candidates.length) return { size: rows.length };
  const feature = candidates[Math.floor(random() * candidates.length)];
  let min = Infinity, max = -Infinity;
  for (const row of rows) { min = Math.min(min, row[feature]); max = Math.max(max, row[feature]); }
  const split = min + random() * (max - min);
  const left = [], right = [];
  for (const row of rows) (row[feature] < split ? left : right).push(row);
  if (!left.length || !right.length) return { size: rows.length };
  return { feature, split, left: buildTree(left, depth + 1, maxDepth, random), right: buildTree(right, depth + 1, maxDepth, random) };
}
function pathLength(row, node, depth = 0) {
  if (!node || node.size !== undefined) return depth + cFactor(node?.size || 0);
  return pathLength(row, row[node.feature] < node.split ? node.left : node.right, depth + 1);
}
function score(row, trees, sampleSize) {
  const average = trees.reduce((total, tree) => total + pathLength(row, tree), 0) / trees.length;
  const normalizer = cFactor(sampleSize);
  return normalizer > 0 ? 2 ** (-average / normalizer) : 0;
}

// Feature extraction uses only saved, completed reconciliation fields from the DB.
// Ratios make the model less sensitive to branch size while log sales preserves scale context.
export function reconciliationFeatures(row) {
  const expected = Math.max(0, Number(row.expected_sales || 0));
  const collected = Math.max(0, Number(row.collected_total || 0));
  const denominator = Math.max(expected, 1);
  const safe = value => Number.isFinite(Number(value)) ? Number(value) : 0;
  return [
    Math.log1p(expected),
    safe(row.sales_variance) / denominator,
    safe(row.cash_variance) / denominator,
    Math.max(safe(row.cash_collected), safe(row.pos_collected), safe(row.bank_transfer_collected), safe(row.other_collected)) / Math.max(collected, 1),
    collected / denominator,
  ].map(value => clamp(value, -100, 100));
}

export function trainReconciliationIsolationForest(history, options = {}) {
  const minimumSamples = options.minimumSamples ?? 30;
  const rows = (history || []).filter(row => row && Array.isArray(row.features) && row.features.length === 5 && row.features.every(Number.isFinite));
  if (rows.length < minimumSamples) return { trained: false, sampleCount: rows.length, reason: 'insufficient_history', model: 'isolation_forest_reconciliation_v1' };
  const sampleSize = Math.min(options.sampleSize ?? 128, rows.length);
  const treeCount = options.treeCount ?? 64;
  const random = rng(hashSeed(options.seed ?? rows.map(row => row.id || row.date || row.features.join(',')).join('|')));
  const maxDepth = Math.ceil(Math.log2(sampleSize));
  const trees = [];
  for (let i = 0; i < treeCount; i++) {
    const pool = rows.slice();
    const sample = [];
    for (let j = 0; j < sampleSize; j++) sample.push(pool.splice(Math.floor(random() * pool.length), 1)[0].features);
    trees.push(buildTree(sample, 0, maxDepth, random));
  }
  const trainingScores = rows.map(row => score(row.features, trees, sampleSize)).sort((a, b) => a - b);
  const percentileIndex = Math.min(trainingScores.length - 1, Math.floor(trainingScores.length * 0.975));
  // Standard Isolation Forest decision boundary; the empirical percentile is retained
  // for diagnostics, but we use the conservative 0.60 boundary to avoid branch-size bias.
  const empirical97_5 = trainingScores[percentileIndex];
  const threshold = 0.60;
  const medians = rows[0].features.map((_, feature) => {
    const values = rows.map(row => row.features[feature]).sort((a, b) => a - b);
    const mid = Math.floor(values.length / 2);
    return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
  });
  const robustScales = medians.map((center, feature) => {
    const deviations = rows.map(row => Math.abs(row.features[feature] - center)).sort((a, b) => a - b);
    const mid = Math.floor(deviations.length / 2);
    const mad = deviations.length % 2 ? deviations[mid] : (deviations[mid - 1] + deviations[mid]) / 2;
    return Math.max(mad * 1.4826, 1e-6);
  });
  return { trained: true, sampleCount: rows.length, sampleSize, treeCount, trees, medians, robustScales, threshold: Number(threshold.toFixed(4)), empirical97_5: Number(empirical97_5.toFixed(4)), model: 'isolation_forest_reconciliation_v1' };
}

export function scoreReconciliationAnomaly(model, row) {
  if (!model?.trained) return { detected: false, trained: false, sampleCount: model?.sampleCount || 0, reason: model?.reason || 'model_not_trained' };
  const features = reconciliationFeatures(row);
  const anomalyScore = score(features, model.trees, model.sampleSize);
  const robustZScore = Math.max(...features.map((value, index) => Math.abs(value - model.medians[index]) / model.robustScales[index]));
  // A very large, branch-relative single-feature deviation is a second conservative
  // trigger. It prevents a clear financial-ratio outlier being diluted by unrelated features.
  const robustOutlier = robustZScore >= 6;
  const detected = anomalyScore > model.threshold || robustOutlier;
  return {
    detected, trained: true, sampleCount: model.sampleCount,
    anomalyScore: Number(anomalyScore.toFixed(4)), threshold: model.threshold,
    robustZScore: Number(robustZScore.toFixed(2)), robustOutlier,
    model: model.model, reason: detected ? (robustOutlier ? 'extreme_branch_relative_feature_deviation' : 'multivariate_pattern_outlier') : 'within_learned_pattern',
  };
}
