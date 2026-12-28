const DAY_MS = 24 * 60 * 60 * 1000;

function validDate(value) {
  if (!value) return null;
  const timestamp = new Date(value).getTime();
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function dateCountdown(dueAt, now) {
  const due = dueAt ? new Date(dueAt).getTime() : NaN;
  if (!Number.isFinite(due)) {
    return { dueAt: null, daysRemaining: null, daysOverdue: null, state: 'date_unavailable' };
  }
  const delta = due - now;
  if (delta > 0) {
    return {
      dueAt: new Date(due).toISOString(),
      daysRemaining: Math.ceil(delta / DAY_MS),
      daysOverdue: 0,
      state: 'active',
    };
  }
  return {
    dueAt: new Date(due).toISOString(),
    daysRemaining: 0,
    daysOverdue: Math.floor(Math.max(0, -delta) / DAY_MS),
    state: 'due',
  };
}

/**
 * Builds a read-only dashboard countdown from the authoritative subscription row.
 * It never changes subscription status, grants access, or performs billing actions.
 */
export function buildSubscriptionCountdown(subscription, trialEndsAt = null, now = Date.now()) {
  const trialEnd = validDate(trialEndsAt);
  if ((!subscription || !subscription.plan) && trialEnd) {
    return {
      kind: 'trial',
      label: 'Free trial',
      ...dateCountdown(trialEnd, now),
      licence: { perpetual: false, expiresAt: trialEnd },
      maintenance: null,
    };
  }

  if (!subscription || !subscription.plan) {
    return {
      kind: 'none',
      label: 'Subscription',
      dueAt: null,
      daysRemaining: null,
      daysOverdue: null,
      state: 'not_subscribed',
      licence: null,
      maintenance: null,
    };
  }

  const isPerpetual = subscription.perpetual_licence === true || subscription.commercial_option === 'perpetual';
  const isFiveYear = subscription.commercial_option === 'five_year' || Number(subscription.licence_term_months) === 60;
  const planLabel = subscription.plan === 'enterprise'
    ? (isPerpetual ? 'Perpetual Enterprise licence' : isFiveYear ? 'Five-year Enterprise licence' : 'Monthly Enterprise subscription')
    : subscription.plan === 'multi' ? 'Multi-Branch subscription'
      : subscription.plan === 'starter' ? 'Starter subscription'
        : subscription.plan === 'group_enterprise' ? 'Group Enterprise subscription' : 'Subscription';

  if (isPerpetual) {
    const maintenance = dateCountdown(subscription.annual_maintenance_due_at, now);
    const maintenanceStatus = subscription.annual_maintenance_status || 'not_recorded';
    const pendingVerification = maintenanceStatus === 'pending_verification';
    return {
      kind: 'perpetual_maintenance',
      label: planLabel,
      state: 'no_expiry',
      dueAt: null,
      daysRemaining: null,
      daysOverdue: null,
      licence: { perpetual: true, expiresAt: null, state: 'no_expiry' },
      maintenance: {
        label: 'Annual maintenance renewal',
        ...maintenance,
        paymentStatus: maintenanceStatus,
        state: pendingVerification ? 'pending_verification' : maintenance.state,
        amountNaira: subscription.annual_maintenance_naira ?? null,
      },
    };
  }

  const period = dateCountdown(subscription.current_period_end, now);
  const kind = subscription.plan === 'group_enterprise' ? 'group_subscription'
    : isFiveYear ? 'five_year_licence'
      : subscription.plan === 'enterprise' ? 'monthly_enterprise'
        : 'subscription';
  return {
    kind,
    label: planLabel,
    ...period,
    periodStartAt: validDate(subscription.current_period_start),
    licence: { perpetual: false, expiresAt: period.dueAt, termMonths: subscription.licence_term_months ?? null },
    maintenance: null,
  };
}
