import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSubscriptionCountdown } from '../src/services/subscriptionCountdown.js';

const now = Date.parse('2026-12-15T00:00:00.000Z');
const iso = days => new Date(now + days * 24 * 60 * 60 * 1000).toISOString();

test('monthly Enterprise countdown uses the persisted billing period end', () => {
  const result = buildSubscriptionCountdown({ plan: 'enterprise', status: 'active', commercial_option: 'monthly', current_period_start: iso(-10), current_period_end: iso(20), licence_term_months: 1 }, null, now);
  assert.equal(result.kind, 'monthly_enterprise');
  assert.equal(result.daysRemaining, 20);
  assert.equal(result.state, 'active');
  assert.equal(result.licence.perpetual, false);
});

test('five-year licence countdown uses the prepaid period end', () => {
  const result = buildSubscriptionCountdown({ plan: 'enterprise', status: 'active', commercial_option: 'five_year', licence_term_months: 60, current_period_start: iso(-100), current_period_end: iso(1825) }, null, now);
  assert.equal(result.kind, 'five_year_licence');
  assert.equal(result.daysRemaining, 1825);
  assert.equal(result.licence.termMonths, 60);
});

test('perpetual licence never receives a software expiry countdown', () => {
  const result = buildSubscriptionCountdown({ plan: 'enterprise', status: 'active', commercial_option: 'perpetual', perpetual_licence: true, licence_term_months: 0, annual_maintenance_due_at: iso(30), annual_maintenance_status: 'not_due', annual_maintenance_naira: 1500000 }, null, now);
  assert.equal(result.kind, 'perpetual_maintenance');
  assert.equal(result.state, 'no_expiry');
  assert.equal(result.dueAt, null);
  assert.equal(result.licence.expiresAt, null);
  assert.equal(result.maintenance.daysRemaining, 30);
  assert.equal(result.maintenance.amountNaira, 1500000);
});

test('perpetual maintenance pending verification is shown distinctly', () => {
  const result = buildSubscriptionCountdown({ plan: 'enterprise', commercial_option: 'perpetual', perpetual_licence: true, annual_maintenance_due_at: iso(-12), annual_maintenance_status: 'pending_verification' }, null, now);
  assert.equal(result.licence.state, 'no_expiry');
  assert.equal(result.maintenance.state, 'pending_verification');
  assert.equal(result.maintenance.daysOverdue, 12);
});

test('trial countdown is shown when there is no subscription row', () => {
  const result = buildSubscriptionCountdown(null, iso(6), now);
  assert.equal(result.kind, 'trial');
  assert.equal(result.daysRemaining, 6);
});

test('missing dates are reported as unavailable rather than inventing a countdown', () => {
  const result = buildSubscriptionCountdown({ plan: 'starter', status: 'active' }, null, now);
  assert.equal(result.state, 'date_unavailable');
  assert.equal(result.daysRemaining, null);
});

test('expired subscriptions expose days overdue without changing billing state', () => {
  const result = buildSubscriptionCountdown({ plan: 'multi', status: 'past_due', current_period_end: iso(-9) }, null, now);
  assert.equal(result.state, 'due');
  assert.equal(result.daysOverdue, 9);
  assert.equal(result.daysRemaining, 0);
});
