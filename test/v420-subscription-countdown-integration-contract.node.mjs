import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../../', import.meta.url);
const read = path => readFile(new URL(path, root), 'utf8');

test('billing status derives countdown from stored subscription and trial dates', async () => {
  const source = await read('hysmart_station_backend/src/routes/billing.js');
  assert.match(source, /buildSubscriptionCountdown\(subscription\s*\|\|\s*null,\s*trialEnd\)/);
  assert.match(source, /subscriptionCountdown,\s*paidActive/);
  assert.match(source, /const perpetualActive\s*=\s*subscription\?\.plan === 'enterprise'.*perpetual/);
});

test('owner overview alone renders the subscription countdown card', async () => {
  const source = await read('station_pwa/src/pages/OverviewPage.jsx');
  assert.match(source, /owner\s*&&\s*billing\?\.subscriptionCountdown/);
  assert.match(source, /SubscriptionCountdownCard/);
});

test('perpetual UI separates permanent software licence from annual maintenance', async () => {
  const source = await read('station_pwa/src/components/SubscriptionCountdownCard.jsx');
  assert.match(source, /Perpetual software licence/);
  assert.match(source, /NO LICENCE EXPIRY/);
  assert.match(source, /Annual maintenance renewal/);
  assert.match(source, /pending_verification/);
});

test('v2.42.0 countdown remains read-only; v2.44.0 migration is isolated to Group Enterprise payer billing', async () => {
  const service = await read('hysmart_station_backend/src/services/subscriptionCountdown.js');
  assert.doesNotMatch(service, /\.insert\(|\.update\(|\.upsert\(|\.delete\(/);
  const migrations = await (await import('node:fs/promises')).readdir(new URL('hysmart_station_backend/supabase/migrations/', root));
  assert.equal(migrations.some(name => name.startsWith('0088_group_enterprise_parent_payer_billing')), true);
  const payerMigration = await read('hysmart_station_backend/supabase/migrations/0088_group_enterprise_parent_payer_billing.sql');
  assert.match(payerMigration, /petroleum_groups/);
  assert.doesNotMatch(payerMigration, /subscription_countdown|trial_end|enterprise_licence_expiry/i);
});
