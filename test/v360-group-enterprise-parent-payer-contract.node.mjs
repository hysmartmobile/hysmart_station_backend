import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const route = await readFile(path.join(root, 'src/routes/groupEnterprise.js'), 'utf8');
const migration = await readFile(path.join(root, 'supabase/migrations/0088_group_enterprise_parent_payer_billing.sql'), 'utf8');
const customerPage = await readFile(path.resolve(root, '../station_pwa/src/pages/GroupEnterprisePage.jsx'), 'utf8');
const adminPage = await readFile(path.resolve(root, '../station_pwa/src/pages/GroupEnterpriseAdminPage.jsx'), 'utf8');

test('Group Enterprise billing model is fixed to parent_group in database', () => {
  assert.match(migration, /billing_model text NOT NULL DEFAULT 'parent_group'/);
  assert.match(migration, /billing_owner_user_id uuid REFERENCES auth\.users\(id\)/);
  assert.match(migration, /CHECK \(billing_model = 'parent_group'\)/);
  assert.match(migration, /CHECK \(billing_payer_type = 'parent_group'\)/);
  assert.match(migration, /NEW\.billing_owner_user_id := NEW\.created_by/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS public\.group_enterprise_invoices/);
  assert.match(migration, /UNIQUE REFERENCES public\.group_enterprise_quotes/);
  assert.match(migration, /CREATE TRIGGER group_enterprise_parent_invoice_on_quote_accept/);
  assert.match(migration, /CREATE TRIGGER group_enterprise_payment_verified_settles_invoice/);
});

test('only the parent billing owner can accept quotes and initiate renewals', () => {
  assert.match(route, /resolveGroupBillingPayer/);
  assert.match(route, /Only the parent Group Enterprise billing owner can accept, decline or request changes/);
  assert.match(route, /Only the parent group billing owner can submit renewal requests/);
});

test('payment evidence, bank transfer and Paystack enforce the parent payer', () => {
  assert.match(route, /Only the parent Group Enterprise billing owner can submit payment/);
  assert.match(route, /billing_payer_type:'parent_group'/);
  assert.match(route, /tx\.metadata\?\.billing_payer_type!=='parent_group'/);
  assert.match(route, /group_enterprise_invoices/);
  assert.match(route, /invoices:invoices\.data\|\|\[\]/);
});

test('customer and Platform Admin interfaces disclose consolidated parent billing', () => {
  assert.match(customerPage, /Group billing: Parent Group Pays/);
  assert.match(customerPage, /Invoice payer: Parent Group/);
  assert.match(customerPage, /Consolidated invoice:/);
  assert.match(adminPage, /Mandatory payer: Parent Group/);
  assert.match(adminPage, /Consolidated Group Enterprise invoices/);
});


test('Paystack verification resolves and enforces the parent billing owner before accepting provider metadata', () => {
  const verifyRoute = route.slice(route.indexOf("r.post('/payments/paystack/verify'"), route.indexOf("r.post('/payments/submit'"));
  assert.match(verifyRoute, /resolveGroupBillingPayer\(req\.supabase,quote\.data\.request_id\)/);
  assert.match(verifyRoute, /if\(payerUserId!==req\.user\.id\)/);
  assert.doesNotMatch(verifyRoute, /payerUserId!==req\.user\.id[\s\S]{0,500}const payerUserId/);
});
