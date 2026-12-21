import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL(path, import.meta.url), 'utf8');

test('Group Enterprise Paystack webhook authenticates signed events and validates quote ownership metadata and provider paid time', async () => {
  const billing = await read('../src/routes/billing.js');
  assert.match(billing, /createHmac\('sha512', config\.paystackSecretKey\)/);
  assert.match(billing, /timingSafeEqual\(a, b\)/);
  for (const guard of [
    "transaction.metadata?.billing_payer_type === 'parent_group'",
    'paidAtMs > expiresAtMs',
    'requiresRefundReview:true',
    'Manual refund/reconciliation is required.',
    "transaction.currency === 'NGN'",
    'Number(transaction.amount) === Number(quote.data.amount_naira) * 100',
    'transaction.metadata?.group_enterprise === true',
    'transaction.metadata?.group_quote_id',
    'transaction.metadata?.request_id',
    'transaction.metadata?.submitted_by',
    'requestOwner.data?.requested_by === groupPayment.data.submitted_by',
  ]) assert.ok(billing.includes(guard), `Missing Paystack webhook validation: ${guard}`);
});

test('Paystack webhook is idempotent and never activates Group Enterprise automatically', async () => {
  const billing = await read('../src/routes/billing.js');
  assert.match(billing, /groupPayment\.data\.status === 'submitted' \|\| groupPayment\.data\.status === 'verified'/);
  assert.match(billing, /\.eq\('id',groupPayment\.data\.id\)\.eq\('status','pending'\)/);
  assert.match(billing, /\.select\('id,status'\)\.maybeSingle\(\)/);
  assert.match(billing, /awaitingPlatformAdminVerification:true/);
  assert.doesNotMatch(billing, /activate_group_enterprise_quote/);
  const adminRoute = await read('../src/routes/groupEnterprise.js');
  assert.match(adminRoute, /activate_group_enterprise_quote/);
  assert.match(adminRoute, /status:p\.data\.decision/);
});

test('Browser-return Paystack verification applies the same accepted quote and provider paid-time gate', async () => {
  const route = await read('../src/routes/groupEnterprise.js');
  assert.match(route, /quote\.data\.status!=='accepted'/);
  assert.match(route, /providerPaidAtMs>quoteExpiresAtMs/);
  assert.match(route, /String\(tx\.metadata\?\.request_id\)!==String\(quote\.data\.request_id\)/);
  assert.match(route, /String\(tx\.metadata\?\.submitted_by\)!==String\(req\.user\.id\)/);
});
