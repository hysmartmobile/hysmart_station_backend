import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL(path, import.meta.url), 'utf8');

test('Platform Admin can review only submitted Group Enterprise payments', async () => {
  const route = await read('../src/routes/groupEnterprise.js');
  assert.match(route, /existing\.data\.status!=='submitted'/);
  assert.match(route, /payment_method==='paystack'&&!existing\.data\.paystack_transaction_id/);
  assert.match(route, /\.eq\('id',p\.data\.paymentId\)\.eq\('status','submitted'\)/);
  assert.doesNotMatch(route, /\.in\('status',\['submitted','pending'\]\)/);
});

test('Database payment guard blocks pending-to-verified and requires Paystack provider evidence', async () => {
  const migration = await read('../supabase/migrations/0089_group_enterprise_payment_lifecycle_hardening.sql');
  assert.match(migration, /OLD\.status = 'pending' AND NEW\.status IN \('submitted','rejected'\)/);
  assert.match(migration, /OLD\.status = 'submitted' AND NEW\.status IN \('verified','rejected'\)/);
  assert.match(migration, /GROUP_PAYSTACK_PROVIDER_VERIFICATION_REQUIRED/);
  assert.match(migration, /NEW\.paystack_transaction_id IS NULL OR NEW\.paid_at IS NULL/);
  assert.match(migration, /group_enterprise_paystack_transaction_id_uidx/);
  assert.match(migration, /ACTIVE_PLATFORM_ADMIN_REVIEW_REQUIRED/);
  assert.match(migration, /GROUP_PAYMENT_FIELDS_REQUIRE_A_VALID_STATUS_TRANSITION/);
});

test('Invoice settlement and activation require a valid reviewed payment', async () => {
  const migration = await read('../supabase/migrations/0089_group_enterprise_payment_lifecycle_hardening.sql');
  assert.match(migration, /OLD\.status = 'submitted' AND NEW\.status = 'verified'/);
  assert.match(migration, /GROUP_PAYMENT_SETTLEMENT_VALIDATION_FAILED/);
  assert.match(migration, /GROUP_PARENT_INVOICE_NOT_SETTLEABLE/);
  assert.match(migration, /v_payment\.paid_at > v_quote\.expires_at/);
  assert.match(migration, /v_payment\.payment_method = 'paystack' AND v_payment\.paystack_transaction_id IS NULL/);
  assert.match(migration, /v_payment\.reviewed_by IS NULL/);
});

test('Paystack webhook and browser verification validate parent payer and actual provider paid time', async () => {
  const webhook = await read('../src/routes/billing.js');
  const route = await read('../src/routes/groupEnterprise.js');
  assert.match(webhook, /transaction\.metadata\?\.billing_payer_type === 'parent_group'/);
  assert.match(webhook, /paidAtMs > expiresAtMs/);
  assert.match(webhook, /requiresRefundReview:true/);
  assert.match(route, /PAYSTACK_PAYMENT_AFTER_QUOTE_EXPIRY/);
  assert.match(webhook, /groupPayment\.data\.paystack_transaction_id\) !== String\(transaction\.id\)/);
  assert.match(route, /providerPaidAtMs>quoteExpiresAtMs/);
  assert.match(route, /PAYSTACK_TRANSACTION_MISMATCH/);
  assert.match(route, /local\.data\.status==='verified'/);
  assert.match(route, /tx\.metadata\?\.billing_payer_type!=='parent_group'/);
});


test('Platform Admin UI explains pending Paystack status and exposes reconciliation notes', async () => {
  const adminUi = await readFile(new URL('../../station_pwa/src/pages/GroupEnterpriseAdminPage.jsx', import.meta.url), 'utf8');
  assert.match(adminUi, /Awaiting provider confirmation/);
  assert.match(adminUi, /Paystack transaction:/);
  assert.match(adminUi, /p\.rejection_reason/);
});
