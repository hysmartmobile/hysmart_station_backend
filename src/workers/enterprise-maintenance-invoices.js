import 'dotenv/config';
import { getConfig } from '../config/env.js';
import { createSupabase } from '../services/supabase.js';

const config = getConfig();
const supabase = createSupabase(config);

async function run() {
  if (!supabase) throw new Error('Supabase service configuration is required.');
  const now = new Date();
  const horizon = new Date(now.getTime() + 7 * 86400000).toISOString();
  const due = await supabase.from('company_subscriptions')
    .select('company_id,annual_maintenance_due_at,annual_maintenance_status')
    .eq('plan', 'enterprise').eq('perpetual_licence', true)
    .not('annual_maintenance_due_at', 'is', null)
    .lte('annual_maintenance_due_at', horizon);
  if (due.error) throw due.error;

  const monthlyDue = await supabase.from('company_subscriptions')
    .select('company_id,current_period_end,amount_naira,branch_limit')
    .eq('plan', 'enterprise').eq('commercial_option', 'monthly').eq('status', 'active')
    .not('current_period_end', 'is', null).lte('current_period_end', horizon);
  if (monthlyDue.error) throw monthlyDue.error;
  for (const subscription of monthlyDue.data || []) {
    const owners = await supabase.from('company_members').select('user_id')
      .eq('company_id', subscription.company_id).eq('status', 'active')
      .in('role', ['COMPANY_OWNER', 'COMPANY_DIRECTOR']);
    if (owners.error) throw owners.error;
    const daysLeft = Math.max(0, Math.ceil((new Date(subscription.current_period_end).getTime() - now.getTime()) / 86400000));
    const rows = (owners.data || []).map(owner => ({
      user_id: owner.user_id, company_id: subscription.company_id,
      fingerprint: `enterprise-monthly-renewal:${subscription.company_id}:${subscription.current_period_end}:${owner.user_id}`,
      title: 'Enterprise subscription renewal due',
      message: `Your Enterprise subscription for ${subscription.branch_limit} contracted branches renews on ${new Date(subscription.current_period_end).toLocaleDateString()}. The monthly amount is ₦${Number(subscription.amount_naira).toLocaleString('en-NG')}. ${daysLeft ? `${daysLeft} day(s) remain.` : 'The renewal date has arrived.'} Please arrange renewal to avoid interruption.`,
      severity: daysLeft <= 0 ? 'warning' : 'info', notification_type: 'billing', action_path: '/billing',
    }));
    if (rows.length) {
      const saved = await supabase.from('notification_inbox').upsert(rows, { onConflict: 'user_id,fingerprint', ignoreDuplicates: true });
      if (saved.error) throw saved.error;
    }
  }

  let generated = 0;
  for (const subscription of due.data || []) {
    const result = await supabase.rpc('generate_enterprise_maintenance_invoice', { p_company_id: subscription.company_id });
    if (result.error) throw result.error;
    if (result.data?.created) generated += 1;
    const invoice = await supabase.from('enterprise_maintenance_invoices')
      .select('id,invoice_reference,amount_naira,due_at,status')
      .eq('company_id', subscription.company_id)
      .in('status', ['due', 'submitted', 'rejected'])
      .order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (invoice.error) throw invoice.error;
    if (!invoice.data) continue;
    const owners = await supabase.from('company_members').select('user_id')
      .eq('company_id', subscription.company_id).eq('status', 'active')
      .in('role', ['COMPANY_OWNER', 'COMPANY_DIRECTOR']);
    if (owners.error) throw owners.error;
    const daysLeft = Math.max(0, Math.ceil((new Date(invoice.data.due_at).getTime() - now.getTime()) / 86400000));
    const rows = (owners.data || []).map(owner => ({
      user_id: owner.user_id,
      company_id: subscription.company_id,
      fingerprint: `enterprise-maintenance:${invoice.data.id}:${owner.user_id}`,
      title: 'Annual Enterprise maintenance due',
      message: `Your perpetual Enterprise licence maintenance invoice ${invoice.data.invoice_reference} for ₦${Number(invoice.data.amount_naira).toLocaleString('en-NG')} is due ${new Date(invoice.data.due_at).toLocaleDateString()}. ${daysLeft ? `${daysLeft} day(s) remain.` : 'The due date has arrived.'} Submit the bank transfer reference in Billing for independent verification.`,
      severity: daysLeft <= 0 ? 'warning' : 'info',
      notification_type: 'billing',
      action_path: '/billing',
    }));
    if (rows.length) {
      const saved = await supabase.from('notification_inbox').upsert(rows, { onConflict: 'user_id,fingerprint', ignoreDuplicates: true });
      if (saved.error) throw saved.error;
    }
  }
  process.stdout.write(`Enterprise maintenance invoice worker completed. Checked ${due.data?.length || 0} perpetual licences and ${monthlyDue.data?.length || 0} monthly renewals; created ${generated} invoice(s).\n`);
}

run().catch(error => { process.stderr.write(`[enterprise-maintenance-invoices] ${error.message}\n`); process.exitCode = 1; });
