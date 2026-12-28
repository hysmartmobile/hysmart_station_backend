import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const billing = await readFile(new URL('../src/routes/billing.js', import.meta.url), 'utf8');
const creator = await readFile(new URL('../src/routes/creatorAdmin.js', import.meta.url), 'utf8');
const customerUi = await readFile(new URL('../../station_pwa/src/pages/BillingPage.jsx', import.meta.url), 'utf8');
const adminUi = await readFile(new URL('../../station_pwa/src/pages/EnterpriseAdminPanel.jsx', import.meta.url), 'utf8');
const integrity = await readFile(new URL('../supabase/migrations/0058_enterprise_workflow_integrity.sql', import.meta.url), 'utf8');
const fairness = await readFile(new URL('../supabase/migrations/0059_enterprise_quote_fairness.sql', import.meta.url), 'utf8');
const readFileSyncMigration = await readFile(new URL('../supabase/migrations/0060_enterprise_prelaunch_request_and_negotiation.sql', import.meta.url), 'utf8');

test('customer Enterprise flow supports request submission and response to clarification', () => {
  assert.match(billing, /post\('\/enterprise\/requests'/);
  assert.match(billing, /respond_to_enterprise_subscription_request/);
  assert.match(customerUi, /\/billing\/enterprise\/requests/);
  assert.match(customerUi, /Submit requested information/);
});

test('customer can accept, decline or request quote revisions', () => {
  assert.match(billing, /respond_to_enterprise_commercial_quote/);
  for (const action of ['accepted', 'declined', 'revision_requested']) assert.ok(billing.includes(action));
  assert.match(customerUi, /Accept quotation/);
  assert.match(customerUi, /Discuss \/ negotiate price or terms/);
});

test('Enterprise payment supports Paystack, bank transfer and secure proof upload', () => {
  assert.match(billing, /enterprise\/payments\/paystack-checkout/);
  assert.match(billing, /enterprise-payment-evidence/);
  assert.match(billing, /submit_enterprise_payment_submission/);
  assert.match(customerUi, /Pay securely with Paystack/);
  assert.match(customerUi, /Submit bank transfer details/);
  assert.match(customerUi, /Upload and submit payment proof/);
});

test('Creator review console supports request decisions, quote issuance and payment decisions', () => {
  assert.match(creator, /subscriptions\/enterprise\/requests\/review/);
  assert.match(creator, /subscriptions\/enterprise\/quotes/);
  assert.match(creator, /subscriptions\/enterprise\/payments\/verify/);
  assert.match(creator, /subscriptions\/enterprise\/payments\/reject/);
  assert.match(creator, /activate_accepted_enterprise_quote/);
  assert.match(adminUi, /Approve for quotation/);
  assert.match(adminUi, /Reject with reason/);
  assert.match(adminUi, /Verify payment/);
  assert.match(adminUi, /Activate Enterprise/);
});

test('payment submissions are single-pending, financially immutable and never deleted', () => {
  assert.match(integrity, /enterprise_payment_one_pending_per_quote_uidx/);
  assert.match(integrity, /ENTERPRISE_PAYMENT_SUBMISSION_IMMUTABLE/);
  assert.match(integrity, /BEFORE UPDATE OR DELETE/);
});

test('Enterprise decisions require rationale and protect customers who paid before quote expiry', () => {
  assert.match(fairness, /ENTERPRISE_REVIEW_NOTE_REQUIRED/);
  assert.match(fairness, /v_paid_at > v_submission\.expires_at/);
  assert.match(fairness, /s\.paid_at <= v_quote\.expires_at/);
  assert.match(fairness, /enterprise_one_active_quote_per_request_uidx/);
  assert.match(fairness, /status = 'expired'/);
});


test('pre-launch companies with zero branches can request an Enterprise quotation', () => {
  assert.match(billing, /branchCount: z\.number\(\)\.int\(\)\.min\(0\)/);
  assert.match(customerUi, /Current number of branches \(enter 0 if you are setting up\)/);
  assert.match(customerUi, /Talk to HySmart & get an Enterprise quote/);
  assert.match(readFileSyncMigration, /branch_count >= 0/);
});

test('customer receives a clear discuss-negotiate-accept-pay-activate journey', () => {
  assert.match(customerUi, /discuss, agree, pay, activate/);
  assert.match(customerUi, /Primary contact:/);
  assert.match(customerUi, /Contact phone\/WhatsApp:/);
  assert.match(customerUi, /Indicative monthly budget:/);
  assert.match(customerUi, /Discuss \/ negotiate price or terms/);
});

test('Creator Admin sees customer quote revisions and prior negotiation notes', () => {
  assert.match(adminUi, /Quotation discussion and negotiation/);
  assert.match(adminUi, /Customer negotiation \/ response:/);
  assert.match(adminUi, /send a revised quotation/);
});
