import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL(path, import.meta.url), 'utf8');

test('quotation cannot be inserted or changed to paid without a valid reviewed payment', async () => {
  const sql = await read('../supabase/migrations/0090_group_enterprise_paid_state_guards.sql');
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.guard_group_enterprise_quote_paid_state/);
  assert.match(sql, /NEW\.status = 'paid' AND \(TG_OP = 'INSERT' OR OLD\.status IS DISTINCT FROM 'paid'\)/);
  assert.match(sql, /status = 'verified'/);
  assert.match(sql, /amount_naira = NEW\.amount_naira/);
  assert.match(sql, /paid_at <= NEW\.expires_at/);
  assert.match(sql, /reviewed_by IS NOT NULL/);
  assert.match(sql, /ca\.active = true/);
  assert.match(sql, /paystack_transaction_id IS NOT NULL/);
  assert.match(sql, /GROUP_QUOTE_CANNOT_BE_PAID_WITHOUT_VALID_VERIFIED_PAYMENT/);
  assert.match(sql, /BEFORE INSERT OR UPDATE OF status ON public\.group_enterprise_quotes/);
});

test('parent invoice cannot be paid without a settled matching quote and reviewed payment', async () => {
  const sql = await read('../supabase/migrations/0090_group_enterprise_paid_state_guards.sql');
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.guard_group_enterprise_invoice_paid_state/);
  assert.match(sql, /v_quote\.status NOT IN \('paid','activated'\)/);
  assert.match(sql, /NEW\.request_id IS DISTINCT FROM v_quote\.request_id/);
  assert.match(sql, /NEW\.amount_naira IS DISTINCT FROM v_quote\.amount_naira/);
  assert.match(sql, /NEW\.billing_payer_type <> 'parent_group'/);
  assert.match(sql, /NEW\.currency <> 'NGN'/);
  assert.match(sql, /NEW\.paid_at IS NULL/);
  assert.match(sql, /GROUP_PARENT_INVOICE_CANNOT_BE_PAID_WITHOUT_VALID_VERIFIED_PAYMENT/);
  assert.match(sql, /BEFORE INSERT OR UPDATE OF status ON public\.group_enterprise_invoices/);
});

test('legitimate settlement remains ordered: verified payment, paid quote, then paid invoice', async () => {
  const lifecycle = await read('../supabase/migrations/0089_group_enterprise_payment_lifecycle_hardening.sql');
  const guards = await read('../supabase/migrations/0090_group_enterprise_paid_state_guards.sql');
  const settle = lifecycle.slice(lifecycle.indexOf('CREATE OR REPLACE FUNCTION public.settle_group_enterprise_parent_invoice()'));
  assert.ok(settle.indexOf("OLD.status = 'submitted' AND NEW.status = 'verified'") >= 0);
  assert.ok(settle.indexOf('UPDATE public.group_enterprise_quotes') < settle.indexOf('UPDATE public.group_enterprise_invoices'));
  assert.match(guards, /v_quote\.status NOT IN \('paid','activated'\)/);
});
