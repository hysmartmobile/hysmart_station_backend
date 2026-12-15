import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const root = new URL('../', import.meta.url);
const read = path => readFile(new URL(path, root), 'utf8');
const [migration, billing, creator, access, worker, billingUi, adminUi] = await Promise.all([
  read('supabase/migrations/0087_enterprise_licensing_terms.sql'),
  read('src/routes/billing.js'), read('src/routes/creatorAdmin.js'),
  read('src/middleware/subscriptionAccess.js'), read('src/workers/enterprise-maintenance-invoices.js'),
  read('../station_pwa/src/pages/BillingPage.jsx'), read('../station_pwa/src/pages/EnterpriseAdminPanel.jsx'),
]);
test('Enterprise quote records monthly, five-year and perpetual terms separately from legacy monthly period field', () => {
  for (const option of ['monthly', 'five_year', 'perpetual']) assert.ok(migration.includes(`'${option}'`));
  assert.match(migration, /licence_term_months=60/);
  assert.match(migration, /annual_maintenance_naira=1500000/);
  assert.match(migration, /managed_services_included=false/);
  assert.match(creator, /create_enterprise_commercial_quote_v3/);
});
test('Enterprise activation requires accepted quote and independently verified payment before applying term duration', () => {
  assert.match(migration, /ENTERPRISE_PAYMENT_NOT_VERIFIED/);
  assert.match(migration, /make_interval\(months=>v_commercial\.licence_term_months\)/);
  assert.match(migration, /perpetual_licence/);
  assert.match(migration, /enterprise_subscription_quotes/);
  assert.match(creator, /activate_accepted_enterprise_quote/);
});
test('Perpetual maintenance is a flat company-wide annual invoice with seven-day notice and verification', () => {
  assert.match(migration, /enterprise_maintenance_invoices/);
  assert.match(migration, /1500000/);
  assert.match(migration, /interval '7 days'/);
  assert.match(migration, /submit_enterprise_maintenance_payment/);
  assert.match(migration, /verify_enterprise_maintenance_payment/);
  assert.match(migration, /reject_enterprise_maintenance_payment/);
  assert.match(billing, /enterprise\/maintenance\/payments\/submit/);
  assert.match(creator, /subscriptions\/enterprise\/maintenance\/verify/);
  assert.match(worker, /generate_enterprise_maintenance_invoice/);
});
test('Perpetual licence remains active without an artificial expiry date', () => {
  assert.match(access, /perpetual_licence/);
  assert.match(billingUi, /perpetual licence/);
  assert.match(billingUi, /annual maintenance/);
});
test('Creator and customer screens expose licensing terms and maintenance review', () => {
  assert.match(adminUi, /commercialOption/);
  assert.match(adminUi, /five_year/);
  assert.match(adminUi, /Perpetual licence annual maintenance/);
  assert.match(billingUi, /Five years \(60 months\)/);
  assert.match(billingUi, /Submit maintenance payment/);
});
test('Group Enterprise and existing Starter/Multi prices remain unchanged in the upgrade', () => {
  assert.match(billing, /starter: \{ id: 'starter'.*amountNaira: 30000/s);
  assert.match(billing, /multi: \{ id: 'multi'.*amountNaira: 120000/s);
  assert.doesNotMatch(migration, /DROP TABLE public\.petroleum_groups/);
  assert.doesNotMatch(migration, /DROP TABLE public\.petroleum_group_subscriptions/);
});
