import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateEnterprisePrice, ENTERPRISE_PRICING } from '../src/services/enterprisePricing.js';

test('monthly Enterprise price is calculated per branch', () => {
  assert.equal(calculateEnterprisePrice('monthly', 6).amountNaira, 150_000);
  assert.equal(calculateEnterprisePrice('monthly', 20).amountNaira, 500_000);
});

test('five-year Enterprise licence is calculated per branch and includes managed services', () => {
  const quote = calculateEnterprisePrice('five_year', 8);
  assert.equal(quote.amountNaira, 12_000_000);
  assert.equal(quote.licenceTermMonths, 60);
  assert.equal(quote.additionalMaintenanceDuringTermNaira, 0);
});

test('perpetual licence maintenance is flat per company, not per branch', () => {
  const quote = calculateEnterprisePrice('perpetual', 12);
  assert.equal(quote.licenceAmountNaira, 75_000_000);
  assert.equal(quote.annualMaintenancePerCompanyNaira, 1_500_000);
  assert.equal(quote.maintenanceBillingUnit, 'company_per_year');
  assert.equal(quote.confidential, true);
});

test('more than 20 branches requires a negotiated quote', () => {
  for (const option of ['monthly', 'five_year', 'perpetual']) {
    assert.equal(calculateEnterprisePrice(option, 21).requiresNegotiatedQuote, true);
  }
});

test('invalid branch counts and unknown options are rejected', () => {
  assert.throws(() => calculateEnterprisePrice('monthly', 5), RangeError);
  assert.throws(() => calculateEnterprisePrice('monthly', 6.5), RangeError);
  assert.throws(() => calculateEnterprisePrice('unknown', 6), TypeError);
  assert.equal(ENTERPRISE_PRICING.standardMaxBranches, 20);
});
