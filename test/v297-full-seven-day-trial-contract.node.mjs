import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => readFile(path.join(root, file), 'utf8');

test('company trial begins at workspace creation and lasts seven full days', async () => {
  const sql = await read('supabase/migrations/0057_full_seven_day_trial_access.sql');
  assert.match(sql, /v_created_at timestamptz := now\(\)/i);
  assert.match(sql, /v_trial_ends_at := v_created_at \+ interval '7 days'/i);
  assert.doesNotMatch(sql, /select created_at into v_created_at from auth\.users/i);
  assert.match(sql, /update public\.companies[\s\S]*?created_at \+ interval '7 days' > now\(\)/i);
});

test('active trial permits owner branch creation without a paid subscription or branch cap', async () => {
  const sql = await read('supabase/migrations/0057_full_seven_day_trial_access.sql');
  assert.match(sql, /v_trial_active := v_trial_ends_at is not null and v_trial_ends_at > now\(\)/i);
  assert.match(sql, /if not v_trial_active then/i);
  assert.match(sql, /activate a paid plan to create branches/i);
  assert.match(sql, /v_count >= v_sub\.branch_limit/i);
  assert.match(sql, /end if;[\s\S]*?insert into public\.stations/i);
  assert.match(sql, /only an active company owner or director can create branches/i);
});

test('frontend allows branch setup while trial is active and keeps expiry paywall', async () => {
  const page = await read('../station_pwa/src/pages/StationsPage.jsx').catch(async () => {
    return readFile(path.resolve(root, '../station_pwa/src/pages/StationsPage.jsx'), 'utf8');
  });
  assert.match(page, /if \(!s\.paidActive && !s\.trialActive\)/);
  assert.match(page, /Your full 7-day trial|Your 7-day trial is active/i);
});

test('billing status reports trial expiry correctly and does not advertise a paid branch limit during trial', async () => {
  const billing = await read('src/routes/billing.js');
  assert.match(billing, /trialExpired: !!trialEnd && !trialActive && !paidActive/);
  assert.match(billing, /branchLimit: trialActive \? null : \(paidActive \? subscription\.branch_limit : 0\)/);
});
