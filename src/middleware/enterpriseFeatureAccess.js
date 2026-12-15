import {
  enterpriseFeatureRestriction,
  getCompanyEnterpriseRestriction,
  resolveUserCompanyRole,
} from '../services/enterpriseBillingRestrictions.js';

// Feature-level Enterprise billing enforcement. This deliberately does not
// gate core station operations, historical records, sales, meters or audit APIs.
export function enterpriseFeatureAccess(supabase) {
  return async (req, res, next) => {
    try {
      const membership = await resolveUserCompanyRole(supabase, req.user.id);
      if (!membership) return next();

      const groupLink = await supabase.from('petroleum_group_companies')
        .select('group_id').eq('company_id', membership.companyId).eq('status', 'active').maybeSingle();
      if (groupLink.error) throw groupLink.error;
      // Group Enterprise billing is separate and must never inherit standalone Enterprise locks.
      if (groupLink.data?.group_id) return next();

      const restriction = await getCompanyEnterpriseRestriction(supabase, membership.companyId);
      const feature = enterpriseFeatureRestriction({
        stage: restriction.stage,
        role: membership.role,
        method: req.method,
        path: req.path,
      });
      if (!feature) return next();

      res.setHeader('X-HySmart-Enterprise-Restriction-Stage', String(restriction.stage));
      res.setHeader('X-HySmart-Enterprise-Restriction-Feature', feature);
      return res.status(402).json({ error: {
        code: 'ENTERPRISE_BILLING_RESTRICTION',
        feature,
        stage: restriction.stage,
        dueAt: restriction.dueAt,
        daysPastDue: restriction.daysPastDue,
        message: restriction.stage >= 2
          ? 'Some advanced management features are temporarily restricted because the Enterprise payment is overdue. Essential station operations remain available. Submit payment and contact HySmart for verification.'
          : 'Selected company-management and advanced intelligence features are temporarily restricted because the Enterprise payment is overdue. Essential station operations remain available. Submit payment and contact HySmart for verification.',
        requestId: req.requestId,
      } });
    } catch (error) { next(error); }
  };
}
