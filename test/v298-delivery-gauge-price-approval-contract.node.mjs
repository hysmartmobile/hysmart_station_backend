import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const frontend = process.env.HYSMART_FRONTEND_DIR || path.resolve(root, '../station_pwa');
const read = file => readFile(path.join(root, file), 'utf8');
const readUi = file => readFile(path.join(frontend, file), 'utf8');

test('delivery workflow requires a post-delivery physical gauge and creates a pending owner review atomically', async () => {
  const sql = await read('supabase/migrations/0061_delivery_gauge_approval_control.sql');
  const api = await read('src/routes/operations.js');
  assert.match(sql, /create table if not exists public\.tank_delivery_gauge_reviews/i);
  assert.match(sql, /delivery_id uuid not null unique/i);
  assert.match(sql, /variance_units numeric[\s\S]*generated always as \(measured_stock_units - expected_stock_units\)/i);
  assert.match(sql, /create or replace function public\.record_delivery_with_gauge/i);
  assert.match(sql, /create or replace function public\.review_tank_delivery_gauge/i);
  assert.match(sql, /alert_tank_delivery_gauge_variance/i);
  assert.match(sql, /operational_anomaly_cases/i);
  assert.match(sql, /notification_inbox/i);
  assert.match(sql, /delivery-gauge-review:/i);
  assert.match(sql, /resubmit_tank_delivery_gauge/i);
  assert.match(api, /measuredStockUnits:z\.preprocess/);
  assert.match(api, /record_delivery_with_gauge/);
  assert.match(api, /COMPANY_OWNER_APPROVAL_REQUIRED/);
  assert.match(api, /SELF_APPROVAL_NOT_ALLOWED/);
  assert.match(api, /gauge-reviews\/:id\/resubmit/);
});

test('pending or rejected deliveries are excluded from official tank book stock until approval', async () => {
  const sql = await read('supabase/migrations/0061_delivery_gauge_approval_control.sql');
  assert.match(sql, /g\.id is null or g\.status='approved'/i);
  assert.match(sql, /calculate_station_tank_book_stock_units/);
  assert.match(sql, /get_station_tank_stock_positions/);
});

test('meter sales use the approved branch price and reject stale or manipulated client prices', async () => {
  const api = await read('src/routes/operations.js');
  const sql = await read('supabase/migrations/0061_delivery_gauge_approval_control.sql');
  assert.match(api, /from\('station_fuel_prices'\)/);
  assert.match(api, /APPROVED_PRICE_CHANGED/);
  assert.match(api, /p_price_per_litre:Number\(approvedPrice\.approved_price_per_unit\)/);
  assert.match(api, /p_price_per_kg:Number\(approvedPrice\.approved_price_per_unit\)/);
  assert.match(api, /review_station_fuel_price_change/);
  assert.match(sql, /notify_fuel_price_change/i);
});

test('frontend exposes the mandatory gauge submission and owner review, plus approved price request flow', async () => {
  const inventory = await readUi('src/pages/InventoryPage.jsx');
  const sales = await readUi('src/pages/SalesPage.jsx');
  assert.match(inventory, /New physical tank gauge after delivery/);
  assert.match(inventory, /Post-delivery tank-gauge approvals/);
  assert.match(inventory, /Approve/);
  assert.match(inventory, /Submit corrected gauge/);
  assert.match(inventory, /Request a selling-price change/);
  assert.match(sales, /Owner-approved selling price per litre/);
  assert.match(sales, /Owner-approved selling price per kg/);
});

test('Enterprise payment controls reject placeholder bank instructions and expose actionable Paystack failures', async () => {
  const creator = await read('src/routes/creatorAdmin.js');
  const billing = await read('src/routes/billing.js');
  const page = await readUi('src/pages/BillingPage.jsx');
  assert.match(creator, /PAYMENT_INSTRUCTIONS_REQUIRED/);
  assert.match(creator, /Do not use NILL, N\/A or placeholders/);
  assert.match(billing, /PAYSTACK_CREDENTIALS_REJECTED/);
  assert.match(billing, /PAYSTACK_UNREACHABLE/);
  assert.match(billing, /providerMessage/);
  assert.match(page, /new Date\(\)\.toISOString\(\)/);
  assert.match(page, /disabled=\{!!busy \|\| !quote\.payment_instructions/);
  assert.match(page, /Upload and submit payment proof/);
});
