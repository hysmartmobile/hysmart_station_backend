import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const sql = readFileSync(
  new URL('supabase/migrations/0054_secure_enterprise_subscription_activation.sql', root),
  'utf8'
);
const creator = readFileSync(
  new URL('src/routes/creatorAdmin.js', root),
  'utf8'
);
const billing = readFileSync(
  new URL('src/routes/billing.js', root),
  'utf8'
);

test('Enterprise quotation records enforce valid, unique and immutable activation history', () => {
  assert.match(sql, /create table if not exists public\.enterprise_subscription_quotes/i);
  assert.match(sql, /company_id uuid not null references public\.companies\(id\) on delete restrict/i);
  assert.match(sql, /amount_naira integer not null check \(amount_naira > 0\)/i);
  assert.match(sql, /branch_limit integer not null check \(branch_limit >= 6\)/i);
  assert.match(sql, /lower\(trim\(quote_reference\)\)/i);
  assert.match(sql, /enable row level security/i);
  assert.match(sql, /revoke all on table public\.enterprise_subscription_quotes[\s\S]*?from public, anon, authenticated, service_role/i);
  assert.match(sql, /create trigger enterprise_quotes_no_update\s+before update/i);
  assert.match(sql, /create trigger enterprise_quotes_no_delete\s+before delete/i);
  assert.match(sql, /ENTERPRISE_QUOTE_IMMUTABLE/i);
});

test('Enterprise activation requires an active creator administrator and serializes company changes', () => {
  assert.match(sql, /create or replace function public\.activate_enterprise_subscription_from_quote/i);
  assert.match(sql, /security definer/i);
  assert.match(sql, /set search_path = public, pg_temp/i);
  assert.match(sql, /from public\.companies\s+where id = p_company_id\s+for update/i);
  assert.match(sql, /from public\.creator_admins\s+where user_id = p_actor_user_id\s+and active = true\s+for share/i);
  assert.match(sql, /INVALID_ENTERPRISE_TERMS/i);
  assert.match(sql, /CREATOR_ACCESS_DENIED/i);
  assert.match(sql, /COMPANY_NOT_FOUND/i);
});

test('Enterprise quotation activation is idempotent and records subscription and audit changes', () => {
  assert.match(sql, /on conflict do nothing/i);
  assert.match(sql, /alreadyProcessed/i);
  assert.match(sql, /ENTERPRISE_QUOTE_ALREADY_USED/i);
  assert.match(sql, /insert into public\.company_subscriptions/i);
  assert.match(sql, /'enterprise',\s*'active'/i);
  assert.match(sql, /on conflict \(company_id\) do update/i);
  assert.match(sql, /insert into public\.audit_events/i);
  assert.match(sql, /ENTERPRISE_SUBSCRIPTION_ACTIVATED/i);
  assert.match(sql, /grant execute on function public\.activate_enterprise_subscription_from_quote\(uuid,text,integer,integer,uuid\)\s+to service_role/i);
  assert.match(sql, /revoke all on function public\.activate_enterprise_subscription_from_quote\(uuid,text,integer,integer,uuid\)\s+from public, anon, authenticated/i);
});

test('Paystack activation remains restricted to Starter and Multi with company-first locking', () => {
  assert.match(sql, /v_attempt\.plan not in \('starter', 'multi'\)/i);
  assert.match(sql, /UNSUPPORTED_PAYMENT_PLAN/i);
  assert.match(sql, /from public\.companies\s+where id = v_company_id\s+for update/i);
  assert.match(sql, /from public\.company_payment_attempts\s+where paystack_reference = p_reference\s+for update/i);
  assert.match(sql, /PAYMENT_ATTEMPT_CHANGED/i);
  assert.match(sql, /PAYMENT_ATTEMPT_NOT_PENDING/i);
  assert.match(sql, /SUBSCRIPTION_ACTIVATED/i);
});

test('Creator API protects and validates quote-based Enterprise activation', () => {
  assert.match(creator, /isActiveCreatorAdmin\(req\.supabase,req\.user\.id\)/);
  assert.match(creator, /r\.post\('\/subscriptions\/enterprise\/activate'/);
  assert.match(creator, /const enterpriseActivationSchema=z\.object\(\{quoteId:uuid\}\)\.strict\(\)/);
  assert.match(creator, /p_quote_id:p\.data\.quoteId/);
  assert.match(creator, /activate_accepted_enterprise_quote/);
  assert.match(creator, /\.strict\(\)/);
  assert.doesNotMatch(creator, /activate_enterprise_subscription_from_quote/);
  assert.match(creator, /p_actor_user_id:req\.user\.id/);
});

test('Public Paystack checkout continues to accept Starter and Multi only', () => {
  assert.match(billing, /plan:\s*z\.enum\(\['starter',\s*'multi'\]\)/);
  assert.doesNotMatch(billing, /plan:\s*z\.enum\(\[[^\]]*enterprise/i);
});


const paymentSql = readFileSync(
  new URL('supabase/migrations/0055_enterprise_payment_verification.sql', root),
  'utf8'
);

test('Enterprise payment verification records are unique, restricted and immutable', () => {
  assert.match(paymentSql, /create table if not exists public\.enterprise_payment_verifications/i);
  assert.match(paymentSql, /company_id uuid not null references public\.companies\(id\) on delete restrict/i);
  assert.match(paymentSql, /payment_method in \('bank_transfer', 'cash', 'card', 'other'\)/i);
  assert.match(paymentSql, /lower\(trim\(quote_reference\)\)/i);
  assert.match(paymentSql, /lower\(trim\(payment_reference\)\)/i);
  assert.match(paymentSql, /enable row level security/i);
  assert.match(paymentSql, /revoke all on table public\.enterprise_payment_verifications\s+from public, anon, authenticated, service_role/i);
  assert.match(paymentSql, /create trigger enterprise_payment_verifications_no_update\s+before update/i);
  assert.match(paymentSql, /create trigger enterprise_payment_verifications_no_delete\s+before delete/i);
  assert.match(paymentSql, /ENTERPRISE_PAYMENT_VERIFICATION_IMMUTABLE/i);
});

test('Payment verification RPC requires an active creator admin and writes an audit event', () => {
  assert.match(paymentSql, /create or replace function public\.record_enterprise_payment_verification/i);
  assert.match(paymentSql, /security definer/i);
  assert.match(paymentSql, /set search_path = public, pg_temp/i);
  assert.match(paymentSql, /from public\.companies\s+where id = p_company_id\s+for update/i);
  assert.match(paymentSql, /from public\.creator_admins\s+where user_id = p_actor_user_id\s+and active = true\s+for share/i);
  assert.match(paymentSql, /INVALID_ENTERPRISE_PAYMENT/i);
  assert.match(paymentSql, /CREATOR_ACCESS_DENIED/i);
  assert.match(paymentSql, /ENTERPRISE_PAYMENT_VERIFIED/i);
  assert.match(paymentSql, /grant execute on function public\.record_enterprise_payment_verification/i);
  assert.match(paymentSql, /to service_role/i);
});

test('Enterprise activation requires the exact verified payment and stores its identity', () => {
  assert.match(paymentSql, /payment_verification_id uuid\s+references public\.enterprise_payment_verifications\(id\) on delete restrict/i);
  assert.match(paymentSql, /enterprise_subscription_quotes_payment_verification_uidx/i);
  assert.match(paymentSql, /ENTERPRISE_PAYMENT_NOT_VERIFIED/i);
  assert.match(paymentSql, /lower\(trim\(quote_reference\)\) = lower\(trim\(p_quote_reference\)\)[\s\S]*?amount_naira = p_amount_naira/i);
  assert.match(paymentSql, /v_quote\.payment_verification_id = v_payment\.id/i);
  assert.match(paymentSql, /payment_verification_id[\s\S]*?v_payment\.id/i);
  assert.match(paymentSql, /'paymentVerificationId',\s*v_payment\.id/i);
  assert.match(paymentSql, /ENTERPRISE_SUBSCRIPTION_ACTIVATED/i);
  assert.match(paymentSql, /grant execute on function public\.activate_enterprise_subscription_from_quote/i);
});

test('Creator API exposes protected payment verification and blocks activation without verification', () => {
  assert.match(creator, /r\.post\('\/subscriptions\/enterprise\/payments\/verify'/);
  assert.match(creator, /const enterpriseSubmissionIdSchema=z\.object\(\{submissionId:uuid\}\)\.strict\(\)/);
  assert.match(creator, /evidenceNote:z\.string\(\)\.trim\(\)\.max\(1000\)\.optional\(\)/);
  assert.match(creator, /verify_enterprise_payment_submission/);
  assert.match(creator, /p_submission_id:p\.data\.submissionId/);
  assert.match(creator, /p_actor_user_id:req\.user\.id/);
  assert.match(creator, /ENTERPRISE_PAYMENT_VERIFICATION_ALREADY_EXISTS/);
  assert.match(creator, /ENTERPRISE_PAYMENT_NOT_VERIFIED/);
  assert.match(creator, /Verify the Enterprise payment before activating this subscription/);
});
