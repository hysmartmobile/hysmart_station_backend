import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateEnterpriseRestrictionStage, enterpriseFeatureRestriction } from '../src/services/enterpriseBillingRestrictions.js';

const base = {
  plan: 'enterprise', status: 'active', commercial_option: 'monthly',
  current_period_end: '2026-12-01T00:00:00.000Z',
};
const due = new Date(base.current_period_end).getTime();

test('Enterprise monthly billing has a seven-day grace period', () => {
  assert.equal(calculateEnterpriseRestrictionStage(base, due + 7 * 86400000).stage, 0);
  assert.equal(calculateEnterpriseRestrictionStage(base, due + 8 * 86400000).stage, 1);
});

test('Manager restrictions escalate only after the first overdue month', () => {
  assert.equal(calculateEnterpriseRestrictionStage(base, due + 36 * 86400000).stage, 1);
  assert.equal(calculateEnterpriseRestrictionStage(base, due + 37 * 86400000).stage, 2);
});

test('Five-year term is measured from its prepaid period end', () => {
  const fiveYear = { ...base, commercial_option: 'five_year', licence_term_months: 60 };
  assert.equal(calculateEnterpriseRestrictionStage(fiveYear, due + 8 * 86400000).reason, 'five_year_licence_expired');
});

test('Perpetual maintenance payment pending verification does not trigger restrictions', () => {
  const perpetual = { ...base, commercial_option: 'perpetual', perpetual_licence: true, annual_maintenance_status: 'pending_verification', annual_maintenance_due_at: '2026-12-01T00:00:00.000Z' };
  assert.equal(calculateEnterpriseRestrictionStage(perpetual, due + 90 * 86400000).stage, 0);
});

test('Perpetual maintenance overdue follows the same staged grace policy', () => {
  const perpetual = { ...base, commercial_option: 'perpetual', perpetual_licence: true, annual_maintenance_status: 'past_due', annual_maintenance_due_at: base.current_period_end };
  assert.equal(calculateEnterpriseRestrictionStage(perpetual, due + 8 * 86400000).stage, 1);
  assert.equal(calculateEnterpriseRestrictionStage(perpetual, due + 37 * 86400000).stage, 2);
});

test('Owner stage one restricts only selected non-core actions', () => {
  const blocked = (method, path) => enterpriseFeatureRestriction({ stage: 1, role: 'COMPANY_OWNER', method, path });
  assert.equal(blocked('POST', '/stations'), 'branch_creation');
  assert.equal(blocked('POST', '/invitations'), 'staff_invitations');
  assert.equal(blocked('PUT', '/companies/settings/currency'), 'company_configuration');
  assert.equal(blocked('GET', '/price-intelligence'), 'advanced_intelligence');
  assert.equal(blocked('POST', '/operations/sales'), null);
  assert.equal(blocked('POST', '/operations/meter-readings'), null);
  assert.equal(blocked('GET', '/reports'), null);
});

test('Manager is not restricted in stage one, but selected advanced management is restricted in stage two', () => {
  assert.equal(enterpriseFeatureRestriction({ stage: 1, role: 'STATION_MANAGER', method: 'GET', path: '/price-intelligence' }), null);
  assert.equal(enterpriseFeatureRestriction({ stage: 2, role: 'STATION_MANAGER', method: 'GET', path: '/price-intelligence' }), 'advanced_intelligence');
  assert.equal(enterpriseFeatureRestriction({ stage: 2, role: 'STATION_MANAGER', method: 'POST', path: '/advanced-operations/anomalies/scan' }), 'advanced_management');
  assert.equal(enterpriseFeatureRestriction({ stage: 2, role: 'STATION_MANAGER', method: 'PATCH', path: '/advanced-operations/anomalies/123/status' }), 'advanced_management');
  assert.equal(enterpriseFeatureRestriction({ stage: 2, role: 'STATION_MANAGER', method: 'POST', path: '/advanced-operations/pos/checkout' }), null);
});
