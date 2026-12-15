import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { trainReconciliationIsolationForest, scoreReconciliationAnomaly, reconciliationFeatures } from '../src/services/isolationForest.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = file => readFile(path.join(root, file), 'utf8');
const sample = (id, expected, collected, variance = 0) => ({ id, expected_sales: expected, collected_total: collected, cash_collected: collected * .4, pos_collected: collected * .4, bank_transfer_collected: collected * .2, other_collected: 0, sales_variance: variance, cash_variance: variance * .2 });

test('ML registry persists branch-scoped training fingerprints and diagnostics', async () => {
  const sql = await read('supabase/migrations/0062_persistent_intelligence_learning_feedback.sql');
  const route = await read('src/routes/alerts.js');
  assert.match(sql, /create table if not exists public\.operational_ml_model_runs/i);
  assert.match(sql, /unique \(station_id, model_key\)/i);
  assert.match(sql, /create table if not exists public\.operational_ml_feedback/i);
  assert.match(sql, /enable row level security/i);
  assert.match(sql, /revoke all on public\.operational_ml_feedback from anon, authenticated/i);
  assert.match(route, /createHash\('sha256'\)/);
  assert.match(route, /savedState\.trees/);
  assert.match(route, /reusableModel/);
  assert.match(route, /modelRunId/);
  assert.match(route, /alertFalsePositiveRate/);
  assert.match(route, /upsert\([\s\S]*operational_ml_model_runs|operational_ml_model_runs[\s\S]*upsert/i);
});

test('management feedback is role-scoped, branch-bound, validated and audited atomically', async () => {
  const sql = await read('supabase/migrations/0062_persistent_intelligence_learning_feedback.sql');
  const route = await read('src/routes/alerts.js');
  const ui = await readFile(path.resolve(root, '../station_pwa/src/pages/AlertsPage.jsx'), 'utf8');
  assert.match(route, /r\.post\('\/intelligence\/feedback'/);
  assert.match(route, /COMPANY_OWNER', 'COMPANY_ADMIN/);
  assert.match(route, /stationMember\?\.role === 'STATION_MANAGER'/);
  assert.match(route, /eq\('id', reconciliationId\)\.eq\('station_id', stationId\)/);
  assert.match(route, /record_operational_ml_feedback/);
  assert.match(sql, /insert into public\.audit_events[\s\S]*ML_INVESTIGATION_FEEDBACK_RECORDED/);
  assert.match(sql, /revoke all on function public\.record_operational_ml_feedback[\s\S]*grant execute[\s\S]*service_role/i);
  assert.match(ui, /Management investigation feedback/);
  assert.match(ui, /Confirmed discrepancy/);
  assert.match(ui, /Insufficient evidence/);
});

test('confirmed bad examples are excluded from future learning and the model remains advisory', async () => {
  const route = await read('src/routes/alerts.js');
  const ui = await readFile(path.resolve(root, '../station_pwa/src/pages/AlertsPage.jsx'), 'utf8');
  assert.match(route, /outcome === 'normal_operation'/);
  assert.match(route, /outcome !== 'normal_operation'/);
  assert.match(route, /does not change or approve the underlying operational record/);
  assert.match(ui, /does not alter stock, sales or approvals/);
  const history = Array.from({ length: 40 }, (_, i) => ({ ...sample(`r${i}`, 100000 + i * 10, 100000 + i * 10), features: reconciliationFeatures(sample(`r${i}`, 100000 + i * 10, 100000 + i * 10)) }));
  const model = trainReconciliationIsolationForest(history, { minimumSamples: 30, treeCount: 24, sampleSize: 32, seed: 'branch-a' });
  assert.equal(model.trained, true);
  const normal = scoreReconciliationAnomaly(model, sample('current', 100100, 100100));
  assert.equal(normal.trained, true);
  assert.equal(normal.detected, false);
});

test('stock run-out forecasts use approved tank-mapped meter demand and avoid low-history predictions', async () => {
  const { forecastTankDepletion } = await import('../src/services/demandForecast.js');
  const now = Date.now();
  const readings = Array.from({ length: 25 }, (_, i) => ({ quantity: 8, recordedAt: new Date(now - i * 24 * 60 * 60 * 1000).toISOString() }));
  const forecast = forecastTankDepletion({ readings, currentStock: 20, now, windowDays: 30, minimumActiveDays: 10 });
  assert.equal(forecast.available, true);
  assert.equal(forecast.confidence, 'high');
  assert.equal(forecast.estimatedDaysToDepletion, 3);
  const sparse = forecastTankDepletion({ readings: readings.slice(0, 4), currentStock: 20, now, windowDays: 30, minimumActiveDays: 10 });
  assert.equal(sparse.available, false);
  assert.equal(sparse.reason, 'insufficient_history');
  const route = await read('src/routes/alerts.js');
  assert.match(route, /get_station_tank_stock_positions/);
  assert.match(route, /status', 'approved'/);
  assert.match(route, /stock_depletion_forecast/);
  assert.match(route, /does not place orders automatically/);
});
