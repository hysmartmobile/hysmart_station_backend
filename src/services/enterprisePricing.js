/**
 * HySmart Station Enterprise commercial price schedule.
 * Pure calculations only: this module does not issue quotations, accept payments,
 * activate subscriptions, or alter existing customer entitlements.
 */
export const ENTERPRISE_PRICING = Object.freeze({
  monthlyPerBranchNaira: 25_000,
  fiveYearPerBranchNaira: 1_500_000,
  perpetualLicenceNaira: 75_000_000,
  perpetualAnnualMaintenancePerCompanyNaira: 1_500_000,
  standardMinBranches: 6,
  standardMaxBranches: 20,
});

const validBranchCount = value => Number.isSafeInteger(value) && value >= ENTERPRISE_PRICING.standardMinBranches;

export function calculateEnterprisePrice(option, branchCount) {
  if (!validBranchCount(branchCount)) {
    throw new RangeError('Enterprise branch count must be an integer of at least six.');
  }
  if (branchCount > ENTERPRISE_PRICING.standardMaxBranches) {
    return Object.freeze({ option, requiresNegotiatedQuote: true, branchCount, currency: 'NGN' });
  }

  switch (option) {
    case 'monthly':
      return Object.freeze({
        option, requiresNegotiatedQuote: false, branchCount, currency: 'NGN',
        amountNaira: branchCount * ENTERPRISE_PRICING.monthlyPerBranchNaira,
        billingPeriodMonths: 1,
        includesManagedServices: true,
      });
    case 'five_year':
      return Object.freeze({
        option, requiresNegotiatedQuote: false, branchCount, currency: 'NGN',
        amountNaira: branchCount * ENTERPRISE_PRICING.fiveYearPerBranchNaira,
        licenceTermMonths: 60,
        includesManagedServices: true,
        additionalMaintenanceDuringTermNaira: 0,
      });
    case 'perpetual':
      return Object.freeze({
        option, requiresNegotiatedQuote: true, branchCount, currency: 'NGN',
        licenceAmountNaira: ENTERPRISE_PRICING.perpetualLicenceNaira,
        annualMaintenancePerCompanyNaira: ENTERPRISE_PRICING.perpetualAnnualMaintenancePerCompanyNaira,
        maintenanceBillingUnit: 'company_per_year',
        confidential: true,
      });
    default:
      throw new TypeError('Unknown Enterprise pricing option.');
  }
}
