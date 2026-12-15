// Protect operational APIs when a company's trial has expired and no paid plan is active.
// Billing, /me and company bootstrap routes are mounted before this middleware so owners can upgrade.
export function subscriptionAccess(supabase) {
  return async (req, res, next) => {
    try {
      let companyId = null;
      const companyMembership = await supabase.from('company_members')
        .select('company_id').eq('user_id', req.user.id).eq('status', 'active').limit(1).maybeSingle();
      if (companyMembership.error) throw companyMembership.error;
      companyId = companyMembership.data?.company_id || null;

      if (!companyId) {
        const stationMembership = await supabase.from('station_members')
          .select('station_id').eq('user_id', req.user.id).eq('status', 'active').limit(1).maybeSingle();
        if (stationMembership.error) throw stationMembership.error;
        if (stationMembership.data?.station_id) {
          const station = await supabase.from('stations').select('company_id')
            .eq('id', stationMembership.data.station_id).maybeSingle();
          if (station.error) throw station.error;
          companyId = station.data?.company_id || null;
        }
      }
      // New users need to reach company setup; company creation is deliberately not gated here.
      if (!companyId) return next();

      const groupLink = await supabase.from('petroleum_group_companies').select('group_id').eq('company_id', companyId).eq('status','active').maybeSingle();
      if (groupLink.error) throw groupLink.error;
      if (groupLink.data?.group_id) {
        const [group, groupSubscription] = await Promise.all([
          supabase.from('petroleum_groups').select('status').eq('id',groupLink.data.group_id).maybeSingle(),
          supabase.from('petroleum_group_subscriptions').select('status,current_period_end').eq('group_id',groupLink.data.group_id).maybeSingle(),
        ]);
        if (group.error) throw group.error;
        if (groupSubscription.error) throw groupSubscription.error;
        const groupActive = group.data?.status === 'active' && groupSubscription.data?.status === 'active'
          && !!groupSubscription.data.current_period_end && new Date(groupSubscription.data.current_period_end).getTime() > Date.now();
        if (groupActive) return next();
        return res.status(402).json({ error: { code: 'GROUP_SUBSCRIPTION_INACTIVE', message: 'This company is managed by a Group Enterprise workspace whose subscription is inactive. Contact the Group Owner/Director or HySmart Platform Admin.', requestId: req.requestId } });
      }

      const [company, subscription] = await Promise.all([
        supabase.from('companies').select('trial_ends_at').eq('id', companyId).maybeSingle(),
        supabase.from('company_subscriptions').select('plan,status,current_period_end,commercial_option,licence_term_months,perpetual_licence,annual_maintenance_status,annual_maintenance_due_at').eq('company_id', companyId).maybeSingle(),
      ]);
      if (company.error) throw company.error;
      if (subscription.error) throw subscription.error;
      const trialActive = !!company.data?.trial_ends_at && new Date(company.data.trial_ends_at).getTime() > Date.now();
      const perpetualActive = subscription.data?.status === 'active' && subscription.data?.perpetual_licence === true;
      const paidActive = perpetualActive || (subscription.data?.status === 'active' && !!subscription.data.current_period_end && new Date(subscription.data.current_period_end).getTime() > Date.now());
      // Enterprise billing uses staged feature restrictions after expiry; never shut down
      // essential station operations solely because a monthly / five-year / annual
      // Enterprise invoice is overdue. Billing recovery remains available.
      const enterpriseManaged = subscription.data?.plan === 'enterprise'
        && ['active', 'past_due', 'expired'].includes(subscription.data?.status)
        && !!subscription.data?.commercial_option;
      if (perpetualActive && subscription.data?.annual_maintenance_status && ['due','past_due','pending_verification'].includes(subscription.data.annual_maintenance_status)) {
        res.setHeader('X-HySmart-Maintenance-Status', subscription.data.annual_maintenance_status);
        if (subscription.data.annual_maintenance_due_at) res.setHeader('X-HySmart-Maintenance-Due-At', subscription.data.annual_maintenance_due_at);
      }
      if (trialActive || paidActive || enterpriseManaged) return next();
      return res.status(402).json({ error: { code: 'TRIAL_EXPIRED', message: 'Your 7-day trial has ended. Upgrade to a paid plan to continue using station operations.', requestId: req.requestId } });
    } catch (error) { next(error); }
  };
}
