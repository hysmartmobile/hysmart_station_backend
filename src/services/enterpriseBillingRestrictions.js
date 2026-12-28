const DAY_MS = 24 * 60 * 60 * 1000;
const OWNER_GRACE_DAYS = 7;
const MANAGER_ESCALATION_DAYS = 37; // seven-day notice/grace + the following 30 days
const OWNER_ROLES = ['COMPANY_OWNER', 'COMPANY_ADMIN', 'COMPANY_DIRECTOR'];

function validTime(value) {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
}

export function calculateEnterpriseRestrictionStage(subscription, now = Date.now()) {
  if (!subscription || subscription.plan !== 'enterprise' || !['active', 'past_due', 'expired'].includes(subscription.status)) {
    return { stage: 0, reason: null, dueAt: null, daysPastDue: 0 };
  }

  let dueAt = null;
  let reason = null;
  if (subscription.perpetual_licence === true || subscription.commercial_option === 'perpetual') {
    if (['paid', 'included', 'not_applicable'].includes(subscription.annual_maintenance_status)) {
      return { stage: 0, reason: null, dueAt: subscription.annual_maintenance_due_at || null, daysPastDue: 0 };
    }
    if (subscription.annual_maintenance_status === 'pending_verification') {
      return { stage: 0, reason: 'maintenance_payment_pending_verification', dueAt: subscription.annual_maintenance_due_at || null, daysPastDue: 0 };
    }
    dueAt = validTime(subscription.annual_maintenance_due_at);
    reason = 'annual_maintenance_overdue';
  } else {
    // Five-year licences include all managed services for the prepaid term.
    // Their expiry is not subject to a separate maintenance invoice.
    if (subscription.commercial_option === 'five_year' || Number(subscription.licence_term_months) === 60) {
      dueAt = validTime(subscription.current_period_end);
      reason = 'five_year_licence_expired';
    } else {
      dueAt = validTime(subscription.current_period_end);
      reason = 'monthly_enterprise_subscription_overdue';
    }
  }

  if (!dueAt || now <= dueAt) return { stage: 0, reason: null, dueAt: dueAt ? new Date(dueAt).toISOString() : null, daysPastDue: 0 };
  const daysPastDue = Math.floor((now - dueAt) / DAY_MS);
  const stage = daysPastDue <= OWNER_GRACE_DAYS ? 0 : daysPastDue < MANAGER_ESCALATION_DAYS ? 1 : 2;
  return { stage, reason: stage ? reason : null, dueAt: new Date(dueAt).toISOString(), daysPastDue };
}

export function enterpriseFeatureRestriction({ stage, role, method, path }) {
  if (!stage || stage < 1) return null;
  const verb = String(method || 'GET').toUpperCase();
  const pathname = String(path || '/');
  const owner = OWNER_ROLES.includes(role);
  const manager = role === 'STATION_MANAGER';

  if (owner && stage >= 1) {
    if (pathname === '/stations' && verb === 'POST') return 'branch_creation';
    if (pathname === '/invitations' && verb === 'POST') return 'staff_invitations';
    if (pathname === '/companies/settings/currency' && verb === 'PUT') return 'company_configuration';
    if (pathname === '/companies/dashboard-summary' || pathname === '/companies/owner-control-centre') return 'advanced_analytics';
    if (pathname.startsWith('/price-intelligence')) return 'advanced_intelligence';
  }

  if (manager && stage >= 2) {
    if (pathname.startsWith('/price-intelligence')) return 'advanced_intelligence';
    if (pathname === '/advanced-operations/anomalies/scan' && verb === 'POST') return 'advanced_management';
    if (/^\/advanced-operations\/anomalies\/[^/]+\/status$/.test(pathname) && verb === 'PATCH') return 'advanced_management';
    if (/^\/advanced-operations\/integrations(?:\/[^/]+(?:\/test)?)?$/.test(pathname) && ['POST', 'PATCH'].includes(verb)) return 'advanced_management';
  }
  return null;
}

export function restrictionSummary(stage, details = {}) {
  if (!stage) return { stage: 0, active: false, ...details };
  return {
    stage,
    active: true,
    ownerRestricted: stage >= 1,
    managerRestricted: stage >= 2,
    noticeDays: OWNER_GRACE_DAYS,
    escalationDays: MANAGER_ESCALATION_DAYS,
    ...details,
  };
}

export async function getCompanyEnterpriseRestriction(supabase, companyId, now = Date.now()) {
  if (!companyId) return restrictionSummary(0);
  const result = await supabase.from('company_subscriptions')
    .select('plan,status,current_period_end,commercial_option,licence_term_months,perpetual_licence,annual_maintenance_status,annual_maintenance_due_at')
    .eq('company_id', companyId).maybeSingle();
  if (result.error) throw result.error;
  const state = calculateEnterpriseRestrictionStage(result.data, now);
  return restrictionSummary(state.stage, {
    reason: state.reason,
    dueAt: state.dueAt,
    daysPastDue: state.daysPastDue,
    commercialOption: result.data?.commercial_option || null,
  });
}

export async function resolveUserCompanyRole(supabase, userId) {
  const company = await supabase.from('company_members').select('company_id,role')
    .eq('user_id', userId).eq('status', 'active').in('role', OWNER_ROLES).limit(1).maybeSingle();
  if (company.error) throw company.error;
  if (company.data) return { companyId: company.data.company_id, role: company.data.role };

  const stationMembership = await supabase.from('station_members').select('station_id,role')
    .eq('user_id', userId).eq('status', 'active').limit(1).maybeSingle();
  if (stationMembership.error) throw stationMembership.error;
  if (!stationMembership.data) return null;
  const station = await supabase.from('stations').select('company_id')
    .eq('id', stationMembership.data.station_id).maybeSingle();
  if (station.error) throw station.error;
  return station.data ? { companyId: station.data.company_id, role: stationMembership.data.role } : null;
}
