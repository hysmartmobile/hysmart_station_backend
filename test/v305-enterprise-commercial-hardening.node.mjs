import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const root = new URL('../', import.meta.url);
const read = p => readFile(new URL(p, root), 'utf8');
const [migration,billing,creator,customerUi,adminUi,upgradeMigration] = await Promise.all([
  read('supabase/migrations/0068_enterprise_commercial_flow_hardening.sql'),
  read('src/routes/billing.js'), read('src/routes/creatorAdmin.js'),
  read('../station_pwa/src/pages/BillingPage.jsx'), read('../station_pwa/src/pages/EnterpriseAdminPanel.jsx'), read('supabase/migrations/0087_enterprise_licensing_terms.sql')
]);
test('Company Director is authorized for all customer Enterprise RPCs without creating a new company role',()=>{
  assert.match(migration,/COMPANY_OWNER', 'COMPANY_ADMIN', 'COMPANY_DIRECTOR/);
  assert.match(migration,/submit_enterprise_subscription_request/);
  assert.match(migration,/respond_to_enterprise_subscription_request/);
  assert.match(migration,/respond_to_enterprise_commercial_quote/);
  assert.match(migration,/submit_enterprise_payment_submission/);
  assert.match(billing,/COMPANY_OWNER', 'COMPANY_ADMIN', 'COMPANY_DIRECTOR/);
});
test('quotation stores explicit payment methods and customer-facing commercial terms',()=>{
  for(const field of ['accepted_payment_methods','billing_period_months','renewal_terms','onboarding_terms','support_terms']) assert.ok(migration.includes(field));
  assert.match(creator,/create_enterprise_commercial_quote_v3/);
  for(const field of ['commercial_option','licence_term_months','managed_services_included','annual_maintenance_naira','confidential_quote']) assert.ok(upgradeMigration.includes(field));
  assert.match(adminUi,/Accepted payment methods/);
  assert.match(customerUi,/Accepted payment methods/);
  assert.match(customerUi,/Deployment and onboarding/);
  assert.match(customerUi,/five-year prepaid licence/);
  assert.match(adminUi,/Perpetual licence annual maintenance/);
});
test('payment method must be part of accepted quotation at API and database boundaries',()=>{
  assert.match(billing,/PAYMENT_METHOD_NOT_AGREED/);
  assert.match(migration,/guard_enterprise_payment_method/);
  assert.match(migration,/NEW\.payment_method=ANY\(v_methods\)/);
});
test('Paystack initialization is recorded before provider call and failed initialization releases pending lock',()=>{
  assert.ok(billing.indexOf("rpc('submit_enterprise_payment_submission'") < billing.indexOf("fetch('https://api.paystack.co/transaction/initialize'"));
  assert.match(billing,/cancel_enterprise_paystack_checkout/);
  assert.match(migration,/status='cancelled'/);
  assert.match(billing,/paystack_authorization_url/);
});
test('Paystack callback checks provider transaction but never activates Enterprise',()=>{
  assert.match(billing,/enterprise\/payments\/paystack-return/);
  assert.match(billing,/awaiting_creator_verification/);
  assert.match(customerUi,/enterprise\/payments\/paystack-return/);
  assert.doesNotMatch(billing,/activate_accepted_enterprise_quote/);
});
test('verified Paystack transaction may attach provider transaction id and paid timestamp while preserving submitted terms',()=>{
  assert.match(migration,/v_creator_verification := NEW\.status='verified'/);
  assert.match(migration,/NEW\.paystack_transaction_id IS DISTINCT FROM OLD\.paystack_transaction_id AND NOT v_creator_verification/);
});
