import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const frontend = path.resolve(backend, '../station_pwa');
const readBackend = file => readFile(path.join(backend, file), 'utf8');
const readFrontend = file => readFile(path.join(frontend, file), 'utf8');

test('v2.30.0 migration is additive and protects new price-intelligence tables', async () => {
  const sql = await readBackend('supabase/migrations/0063_cash_flow_price_intelligence.sql');
  for (const table of ['station_price_intelligence_settings','price_intelligence_supplier_terms','price_intelligence_replacement_costs','price_intelligence_competitors','price_intelligence_competitor_prices','price_intelligence_commitments','price_intelligence_daily_snapshots','price_intelligence_alerts']) {
    assert.match(sql, new RegExp(`create table if not exists public\\.${table}`, 'i'));
    assert.match(sql, new RegExp(`'${table}'`));
  }
  assert.match(sql, /enable row level security/i);
  assert.match(sql, /revoke all on table[\s\S]*from anon, authenticated/i);
  assert.match(sql, /grant all on table[\s\S]*to service_role/i);
  assert.doesNotMatch(sql, /drop table|truncate table/i);
});

test('API enforces owner-wide and assigned-manager branch scopes', async () => {
  const route = await readBackend('src/routes/priceIntelligence.js');
  assert.match(route, /COMPANY_OWNER','COMPANY_ADMIN/);
  assert.match(route, /station_members/);
  assert.match(route, /member\.data\.role !== 'STATION_MANAGER'/);
  assert.match(route, /if\(!sc\.owner\)alertQuery=alertQuery\.in\('station_id',stationIds\)/);
  assert.match(route, /OWNER_REQUIRED/);
  assert.match(route, /LITRE_PRODUCT_REQUIRED/);
  assert.match(route, /alerts\/:id\/resolve/);
  assert.match(route, /resolution_reason:'reviewed'/);
});

test('price intelligence is mounted behind subscription access and exposed in owner/manager navigation', async () => {
  const app = await readBackend('src/app.js');
  const frontendApp = await readFrontend('src/App.jsx');
  const layout = await readFrontend('src/layouts/AppLayout.jsx');
  const overview = await readFrontend('src/pages/OverviewPage.jsx');
  assert.match(app, /app\.use\('\/api\/price-intelligence', subscriptionAccess\(supabase\), priceIntelligenceRoutes\(\)\)/);
  assert.match(frontendApp, /Route path="price-intelligence" element=\{<PriceIntelligencePage \/>\}/);
  assert.match(layout, /\['\/price-intelligence', 'Price intelligence'/);
  assert.match(overview, /Cash Flow & Price Intelligence/);
});

test('owner interface documents formulas, labels estimated WAPC and does not auto-push pump prices', async () => {
  const page = await readFrontend('src/pages/PriceIntelligencePage.jsx');
  const route = await readBackend('src/routes/priceIntelligence.js');
  assert.match(page, /Weighted average procurement cost/);
  assert.match(page, /Break-even pump price/);
  assert.match(page, /Inventory cover/);
  assert.match(page, /Replacement-cost exposure/);
  assert.match(page, /Price decision simulator/);
  assert.match(route, /approved_price_per_unit/);
  assert.doesNotMatch(route, /update\(\{\s*approved_price_per_unit/);
});

test('Price Intelligence excludes disputed and rejected delivery receipts from landed cost and supplier selection', async () => {
  const route = await readBackend('src/routes/priceIntelligence.js');
  assert.match(route, /from\('delivery_receipt_checks'\)\s*\.select\('delivery_id,status'\)/);
  assert.match(route, /receiptStatusByDelivery\.get\(d\.id\)/);
  assert.match(route, /receiptStatus === undefined \|\| \['matched', 'short', 'over'\]\.includes\(receiptStatus\)/);
  assert.match(route, /gaugeStatus !== undefined && gaugeStatus !== 'approved'/);
});
