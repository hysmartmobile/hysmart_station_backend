import { Router } from 'express';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { buildSubscriptionCountdown } from '../services/subscriptionCountdown.js';

const PLANS = {
  starter: { id: 'starter', name: 'Starter', amount: 3000000, amountNaira: 30000, branchLimit: 1 },
  multi: { id: 'multi', name: 'Multi-Branch', amount: 12000000, amountNaira: 120000, branchLimit: 5 },
  enterprise: { id: 'enterprise', name: 'Enterprise', amount: null, amountNaira: null, branchLimit: null, label: 'Custom quote' },
};
const naira = amount => `₦${Number(amount).toLocaleString('en-NG')}`;
async function ownerCompany(req) {
  const q = await req.supabase.from('company_members')
    .select('company_id,role,companies(id,name,trial_started_at,trial_ends_at)')
    .eq('user_id', req.user.id).eq('status', 'active')
    .in('role', ['COMPANY_OWNER', 'COMPANY_ADMIN', 'COMPANY_DIRECTOR']).limit(1).maybeSingle();
  if (q.error) throw q.error;
  return q.data;
}
async function groupLinkForCompany(db, companyId) {
  const link = await db.from('petroleum_group_companies').select('group_id,station_limit').eq('company_id',companyId).eq('status','active').maybeSingle();
  if (link.error) throw link.error;
  if (!link.data) return null;
  const [group, subscription] = await Promise.all([
    db.from('petroleum_groups').select('id,name,status').eq('id',link.data.group_id).maybeSingle(),
    db.from('petroleum_group_subscriptions').select('status,amount_naira,company_limit,station_limit,current_period_start,current_period_end').eq('group_id',link.data.group_id).maybeSingle(),
  ]);
  if (group.error) throw group.error;
  if (subscription.error) throw subscription.error;
  const active = group.data?.status === 'active' && subscription.data?.status === 'active'
    && !!subscription.data.current_period_end && new Date(subscription.data.current_period_end).getTime() > Date.now();
  return { group: group.data, subscription: subscription.data, companyStationLimit: link.data.station_limit, active };
}

export function billingWebhookRoutes(config, supabase) {
  const r = Router();
  r.post('/webhook', async (req, res, next) => {
    try {
      if (!config.paystackSecretKey || !req.rawBody) return res.status(503).json({ error: 'Billing webhook is not configured.' });
      const supplied = String(req.headers['x-paystack-signature'] || '');
      const expectedSignature = createHmac('sha512', config.paystackSecretKey).update(req.rawBody).digest('hex');
      const a = Buffer.from(supplied); const b = Buffer.from(expectedSignature);
      if (a.length !== b.length || !timingSafeEqual(a, b)) return res.status(401).json({ error: 'Invalid webhook signature.' });
      if (req.body?.event !== 'charge.success') return res.status(200).json({ received: true });
      const transaction = req.body?.data;
      const reference = transaction?.reference;
      if (!reference || transaction?.reference !== reference || transaction?.status !== 'success' || transaction?.currency !== 'NGN' || transaction?.id == null) return res.status(200).json({ received: true });
      const groupPayment = await supabase.from('group_enterprise_payment_submissions').select('id,quote_id,submitted_by,amount_naira,status,paystack_transaction_id').eq('paystack_reference',reference).maybeSingle();
      if (groupPayment.error) throw groupPayment.error;
      if (groupPayment.data) {
        const quote = await supabase.from('group_enterprise_quotes').select('id,request_id,amount_naira,status,expires_at').eq('id',groupPayment.data.quote_id).maybeSingle();
        if (quote.error) throw quote.error;
        const requestOwner = quote.data?.request_id
          ? await supabase.from('group_enterprise_requests').select('requested_by').eq('id',quote.data.request_id).maybeSingle()
          : { data: null, error: null };
        if (requestOwner.error) throw requestOwner.error;
        const paidAtValue = transaction.paid_at || transaction.paidAt;
        const paidAtMs = paidAtValue ? new Date(paidAtValue).getTime() : NaN;
        const expiresAtMs = quote.data?.expires_at ? new Date(quote.data.expires_at).getTime() : NaN;
        const matches = quote.data
          && transaction.currency === 'NGN'
          && Number(transaction.amount) === Number(quote.data.amount_naira) * 100
          && Number(groupPayment.data.amount_naira) === Number(quote.data.amount_naira)
          && transaction.metadata?.group_enterprise === true
          && transaction.metadata?.billing_payer_type === 'parent_group'
          && String(transaction.metadata?.group_quote_id) === String(quote.data.id)
          && String(transaction.metadata?.request_id) === String(quote.data.request_id)
          && String(transaction.metadata?.submitted_by) === String(groupPayment.data.submitted_by)
          && requestOwner.data?.requested_by === groupPayment.data.submitted_by;
        if (!matches) return res.status(400).json({error:'Group Enterprise Paystack metadata does not match the quotation and parent billing owner.'});

        // A repeated, signed Paystack event must remain idempotent even after
        // Platform Admin verification has changed the quote to paid.
        if (groupPayment.data.status === 'submitted' || groupPayment.data.status === 'verified') {
          if (!groupPayment.data.paystack_transaction_id || String(groupPayment.data.paystack_transaction_id) !== String(transaction.id))
            return res.status(409).json({error:'A different or unrecorded Paystack transaction is already associated with this payment reference.'});
          return res.status(200).json({received:true,groupEnterprise:true,alreadyProcessed:true,awaitingPlatformAdminVerification:groupPayment.data.status !== 'verified'});
        }
        if (groupPayment.data.status !== 'pending') return res.status(200).json({received:true,groupEnterprise:true,ignored:true});
        if (quote.data.status !== 'accepted' || !Number.isFinite(paidAtMs) || !Number.isFinite(expiresAtMs) || paidAtMs > expiresAtMs) {
          // Paystack may have charged the customer after the quote expired. Do
          // not leave that charge in pending or allow it to settle the invoice.
          // Preserve the provider transaction for Platform Admin reconciliation.
          const rejected = await supabase.from('group_enterprise_payment_submissions')
            .update({
              status:'rejected',
              paystack_transaction_id:String(transaction.id),
              paid_at:Number.isFinite(paidAtMs)?new Date(paidAtMs).toISOString():null,
              rejection_reason:'Paystack reported a successful charge outside the accepted quotation validity period. Manual refund/reconciliation is required.'
            })
            .eq('id',groupPayment.data.id).eq('status','pending')
            .select('id,status').maybeSingle();
          if (rejected.error) throw rejected.error;
          return res.status(200).json({received:true,groupEnterprise:true,processed:!!rejected.data,rejected:true,requiresRefundReview:true});
        }

        const saved = await supabase.from('group_enterprise_payment_submissions')
          .update({status:'submitted',paystack_transaction_id:String(transaction.id),paid_at:new Date(paidAtMs).toISOString()})
          .eq('id',groupPayment.data.id).eq('status','pending')
          .select('id,status').maybeSingle();
        if (saved.error) throw saved.error;
        return res.status(200).json({received:true,groupEnterprise:true,processed:!!saved.data,alreadyProcessed:!saved.data,awaitingPlatformAdminVerification:true});
      }
      const attemptQuery = await supabase.from('company_payment_attempts').select('company_id,plan,amount_naira,branch_limit,status').eq('paystack_reference', reference).maybeSingle();
      if (attemptQuery.error) throw attemptQuery.error;
      const attempt = attemptQuery.data;
      // Unknown references are acknowledged: they are not eligible to grant access.
      if (!attempt) return res.status(200).json({ received: true });
      const plan = PLANS[attempt.plan];
      if (!plan || transaction.amount !== plan.amount || attempt.amount_naira !== plan.amountNaira || attempt.branch_limit !== plan.branchLimit || transaction.metadata?.company_id !== attempt.company_id || transaction.metadata?.plan !== attempt.plan || Number(transaction.metadata?.branch_limit) !== plan.branchLimit) return res.status(400).json({ error: 'Payment metadata does not match the pending checkout.' });
      const applied = await supabase.rpc('activate_company_subscription_from_payment', { p_reference: reference, p_transaction_id: String(transaction.id), p_paid_at: transaction.paid_at || transaction.paidAt || new Date().toISOString(), p_actor_user_id: null, p_source: 'paystack_webhook' });
      if (applied.error) throw applied.error;
      return res.status(200).json({ received: true, processed: applied.data?.processed === true, alreadyProcessed: applied.data?.alreadyProcessed === true });
    } catch (error) { next(error); }
  });
  return r;
}

export default function billingRoutes(config) {
  const r = Router();

  // A company already linked to Group Enterprise is commercially managed by its
  // group subscription. Prevent conflicting single-company Enterprise checkouts.
  r.use('/enterprise', async (req,res,next) => {
    try {
      const membership = await ownerCompany(req);
      if (membership && await groupLinkForCompany(req.supabase,membership.company_id)) return res.status(409).json({error:{code:'GROUP_ENTERPRISE_MANAGED',message:'This company is managed by its Group Enterprise subscription. Use the Group Enterprise workspace for group-level commercial changes.'}});
      return next();
    } catch(e) { next(e); }
  });

  // Enterprise commercial workflow: company-owner endpoints are scoped to the
  // authenticated user's active company membership on every request.
  r.get('/enterprise', async (req, res, next) => {
    try {
      const membership = await ownerCompany(req);
      if (!membership) return res.status(403).json({ error: { code: 'OWNER_REQUIRED', message: 'Active Company Owner or Company Director access is required.' } });
      const companyId = membership.company_id;
      const subscription = await req.supabase.from('company_subscriptions')
        .select('perpetual_licence').eq('company_id', companyId).maybeSingle();
      if (subscription.error) throw subscription.error;
      if (subscription.data?.perpetual_licence) {
        const generated = await req.supabase.rpc('generate_enterprise_maintenance_invoice', { p_company_id: companyId });
        if (generated.error) throw generated.error;
      }
      const [requests, quotes, payments, maintenanceInvoices] = await Promise.all([
        req.supabase.from('enterprise_subscription_requests').select('id,branch_count,requirements,customer_note,status,admin_note,reviewed_at,created_at,updated_at').eq('company_id', companyId).order('created_at', { ascending: false }).limit(50),
        req.supabase.from('enterprise_commercial_quotes').select('id,request_id,quote_reference,amount_naira,branch_limit,scope,payment_instructions,accepted_payment_methods,billing_period_months,commercial_option,licence_term_months,managed_services_included,annual_maintenance_naira,confidential_quote,renewal_terms,onboarding_terms,support_terms,expires_at,status,response_note,created_at,sent_at,responded_at').eq('company_id', companyId).order('created_at', { ascending: false }).limit(50),
        req.supabase.from('enterprise_payment_submissions').select('id,quote_id,payment_method,amount_naira,payment_reference,paid_at,paystack_authorization_url,paystack_reference,status,rejection_reason,created_at,reviewed_at').eq('company_id', companyId).order('created_at', { ascending: false }).limit(50),
        req.supabase.from('enterprise_maintenance_invoices').select('id,invoice_reference,amount_naira,service_period_start,service_period_end,due_at,status,payment_reference,paid_at,review_note,created_at').eq('company_id', companyId).order('created_at', { ascending: false }).limit(20),
      ]);
      for (const result of [requests, quotes, payments, maintenanceInvoices]) if (result.error) throw result.error;
      res.json({ data: { requests: requests.data || [], quotes: quotes.data || [], payments: payments.data || [], maintenanceInvoices: maintenanceInvoices.data || [] } });
    } catch (e) { next(e); }
  });

  r.post('/enterprise/requests', async (req, res, next) => {
    const p = z.object({ branchCount: z.number().int().min(0).max(1000), requirements: z.string().trim().max(5000).optional(), customerNote: z.string().trim().max(2000).optional() }).strict().safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: { code: 'INVALID_ENTERPRISE_REQUEST', message: 'Provide a valid current branch count (0 to 1,000) and Enterprise requirements.' } });
    try {
      const membership = await ownerCompany(req);
      if (!membership) return res.status(403).json({ error: { code: 'OWNER_REQUIRED', message: 'Only the active Company Owner or Company Director can request Enterprise.' } });
      const result = await req.supabase.rpc('submit_enterprise_subscription_request', { p_company_id: membership.company_id, p_actor_user_id: req.user.id, p_branch_count: p.data.branchCount, p_requirements: p.data.requirements || null, p_customer_note: p.data.customerNote || null });
      if (result.error) throw result.error;
      res.status(201).json({ data: result.data });
    } catch (e) { next(e); }
  });

  r.post('/enterprise/requests/respond', async (req, res, next) => {
    const p = z.object({ requestId: z.string().uuid(), requirements: z.string().trim().max(5000).optional(), customerNote: z.string().trim().max(2000).optional() }).strict().safeParse(req.body);
    if (!p.success || (!p.data?.requirements && !p.data?.customerNote)) return res.status(400).json({ error: { code: 'ENTERPRISE_CUSTOMER_RESPONSE_REQUIRED', message: 'Provide the requested information before resubmitting.' } });
    try {
      const result = await req.supabase.rpc('respond_to_enterprise_subscription_request', { p_request_id: p.data.requestId, p_actor_user_id: req.user.id, p_requirements: p.data.requirements || null, p_customer_note: p.data.customerNote || null });
      if (result.error) throw result.error;
      res.json({ data: result.data });
    } catch (e) { next(e); }
  });

  r.post('/enterprise/maintenance/payments/submit', async (req, res, next) => {
    const p = z.object({ invoiceId: z.string().uuid(), paymentReference: z.string().trim().min(4).max(120), paidAt: z.string().datetime({ offset: true }) }).strict().safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: { code: 'INVALID_MAINTENANCE_PAYMENT', message: 'Enter the maintenance invoice and valid bank transfer reference and payment date.' } });
    try {
      const membership = await ownerCompany(req);
      if (!membership) return res.status(403).json({ error: { code: 'OWNER_REQUIRED', message: 'Company Owner or Director access is required.' } });
      const result = await req.supabase.rpc('submit_enterprise_maintenance_payment', {
        p_invoice_id: p.data.invoiceId, p_actor_user_id: req.user.id,
        p_payment_reference: p.data.paymentReference, p_paid_at: p.data.paidAt,
      });
      if (result.error) throw result.error;
      res.status(201).json({ data: result.data });
    } catch (e) { next(e); }
  });

  r.post('/enterprise/quotes/respond', async (req, res, next) => {
    const p = z.object({ quoteId: z.string().uuid(), response: z.enum(['accepted','declined','revision_requested']), note: z.string().trim().max(2000).optional() }).strict().safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: { code: 'INVALID_ENTERPRISE_QUOTE_RESPONSE', message: 'Provide a valid quotation response.' } });
    if (p.data.response !== 'accepted' && !p.data.note) return res.status(400).json({ error: { code: 'ENTERPRISE_RESPONSE_NOTE_REQUIRED', message: 'Please explain why you are declining or requesting a revision.' } });
    try {
      const result = await req.supabase.rpc('respond_to_enterprise_commercial_quote', { p_quote_id: p.data.quoteId, p_actor_user_id: req.user.id, p_response: p.data.response, p_response_note: p.data.note || null });
      if (result.error) throw result.error;
      res.json({ data: result.data });
    } catch (e) { next(e); }
  });

  r.post('/enterprise/evidence-upload', async (req, res, next) => {
    const p = z.object({ quoteId: z.string().uuid(), fileName: z.string().trim().min(1).max(180), contentType: z.enum(['image/jpeg','image/png','application/pdf']) }).strict().safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: { code: 'INVALID_EVIDENCE_FILE', message: 'Only JPG, PNG or PDF payment evidence is accepted.' } });
    try {
      const membership = await ownerCompany(req);
      if (!membership) return res.status(403).json({ error: { code: 'OWNER_REQUIRED', message: 'Company owner access is required.' } });
      const quote = await req.supabase.from('enterprise_commercial_quotes').select('id,company_id,status,expires_at,accepted_payment_methods').eq('id', p.data.quoteId).eq('company_id', membership.company_id).maybeSingle();
      if (quote.error) throw quote.error;
      if (!quote.data || quote.data.status !== 'accepted' || new Date(quote.data.expires_at).getTime() <= Date.now()) return res.status(409).json({ error: { code: 'QUOTE_NOT_PAYABLE', message: 'Only an accepted, unexpired quotation can receive payment evidence.' } });
      if (!(quote.data.accepted_payment_methods || ['paystack','bank_transfer','payment_proof']).includes('payment_proof')) return res.status(409).json({ error: { code: 'PAYMENT_METHOD_NOT_AGREED', message: 'This quotation does not accept uploaded payment evidence.' } });
      const ext = p.data.contentType === 'application/pdf' ? 'pdf' : p.data.contentType === 'image/png' ? 'png' : 'jpg';
      const path = `${membership.company_id}/${req.user.id}/${randomUUID()}.${ext}`;
      const signed = await req.supabase.storage.from('enterprise-payment-evidence').createSignedUploadUrl(path);
      if (signed.error) throw signed.error;
      res.status(201).json({ data: { path, token: signed.data.token, bucket: 'enterprise-payment-evidence', contentType: p.data.contentType, maxBytes: 5 * 1024 * 1024 } });
    } catch (e) { next(e); }
  });

  r.post('/enterprise/payments/submit', async (req, res, next) => {
    const p = z.object({ quoteId: z.string().uuid(), paymentMethod: z.enum(['bank_transfer','payment_proof']), amountNaira: z.number().int().positive(), paymentReference: z.string().trim().min(4).max(120).optional(), paidAt: z.string().datetime({ offset: true }), proofPath: z.string().trim().min(1).max(500).optional() }).strict().safeParse(req.body);
    if (!p.success || (p.data?.paymentMethod === 'bank_transfer' && !p.data.paymentReference?.trim()) || (p.data?.paymentMethod === 'payment_proof' && !p.data.proofPath)) return res.status(400).json({ error: { code: 'INVALID_ENTERPRISE_PAYMENT', message: 'Enter the exact quoted amount, payment date and required bank reference or uploaded proof.' } });
    try {
      const membership = await ownerCompany(req);
      if (!membership) return res.status(403).json({ error: { code: 'OWNER_REQUIRED', message: 'Company owner access is required.' } });
      const quoteCheck = await req.supabase.from('enterprise_commercial_quotes').select('accepted_payment_methods,status,expires_at').eq('id',p.data.quoteId).eq('company_id',membership.company_id).maybeSingle();
      if (quoteCheck.error) throw quoteCheck.error;
      if (!quoteCheck.data || quoteCheck.data.status !== 'accepted' || new Date(quoteCheck.data.expires_at).getTime() <= Date.now()) return res.status(409).json({ error: { code: 'QUOTE_NOT_PAYABLE', message: 'Only an accepted, unexpired quotation can receive a payment.' } });
      const quoteMethods = quoteCheck.data.accepted_payment_methods || ['paystack','bank_transfer','payment_proof'];
      if (!quoteMethods.includes(p.data.paymentMethod)) return res.status(409).json({ error: { code: 'PAYMENT_METHOD_NOT_AGREED', message: 'This payment method is not included in the accepted quotation.' } });
      if (p.data.proofPath) {
        const prefix = `${membership.company_id}/${req.user.id}/`;
        if (!p.data.proofPath.startsWith(prefix) || p.data.proofPath.includes('..')) return res.status(400).json({ error: { code: 'INVALID_EVIDENCE_PATH', message: 'The uploaded evidence does not belong to this company account.' } });
        const check = await req.supabase.storage.from('enterprise-payment-evidence').createSignedUrl(p.data.proofPath, 60);
        if (check.error) return res.status(400).json({ error: { code: 'EVIDENCE_UPLOAD_MISSING', message: 'The evidence upload could not be found. Upload the file again.' } });
      }
      const result = await req.supabase.rpc('submit_enterprise_payment_submission', { p_quote_id: p.data.quoteId, p_actor_user_id: req.user.id, p_payment_method: p.data.paymentMethod, p_amount_naira: p.data.amountNaira, p_payment_reference: p.data.paymentReference || null, p_paid_at: p.data.paidAt, p_proof_path: p.data.proofPath || null, p_paystack_reference: null });
      if (result.error) throw result.error;
      res.status(201).json({ data: result.data });
    } catch (e) { next(e); }
  });

  r.post('/enterprise/payments/paystack-return', async (req, res, next) => {
    const p = z.object({ reference: z.string().trim().min(8).max(200) }).strict().safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: { code: 'INVALID_ENTERPRISE_PAYSTACK_REFERENCE', message: 'A valid Paystack reference is required.' } });
    if (!config.paystackSecretKey) return res.status(503).json({ error: { code: 'PAYSTACK_NOT_CONFIGURED', message: 'Paystack verification is not configured.' } });
    try {
      const membership = await ownerCompany(req);
      if (!membership) return res.status(403).json({ error: { code: 'OWNER_REQUIRED', message: 'Company Owner or Director access is required.' } });
      const q = await req.supabase.from('enterprise_payment_submissions')
        .select('id,company_id,quote_id,submitted_by,payment_method,amount_naira,paystack_reference,status')
        .eq('company_id',membership.company_id).eq('paystack_reference',p.data.reference).maybeSingle();
      if (q.error) throw q.error;
      const submission = q.data;
      if (!submission || submission.payment_method !== 'paystack') return res.status(404).json({ error: { code: 'ENTERPRISE_PAYMENT_NOT_FOUND', message: 'This Enterprise Paystack payment could not be found for your company.' } });
      if (submission.status !== 'pending') return res.json({ data: { status: submission.status } });
      const response = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(submission.paystack_reference)}`, { headers: { Authorization: `Bearer ${config.paystackSecretKey}` } });
      const payload = await response.json().catch(() => null);
      if (!response.ok || payload?.status !== true) return res.status(502).json({ error: { code: 'PAYSTACK_RETURN_CHECK_FAILED', message: 'HySmart could not confirm the payment status with Paystack yet. Refresh the page shortly.' } });
      const tx = payload.data;
      const metadata = tx?.metadata;
      const matches = tx?.reference === submission.paystack_reference
        && tx?.amount === Number(submission.amount_naira) * 100
        && tx?.currency === 'NGN'
        && !!tx?.id
        && String(metadata?.company_id) === String(submission.company_id)
        && String(metadata?.quote_id) === String(submission.quote_id)
        && String(metadata?.user_id) === String(submission.submitted_by)
        && metadata?.payment_purpose === 'enterprise_subscription';
      if (!matches) return res.status(409).json({ error: { code: 'PAYSTACK_METADATA_MISMATCH', message: 'The transaction details do not match this Enterprise quotation. HySmart will not activate access from this return.' } });
      if (tx.status === 'success') {
        const saved = await req.supabase.from('enterprise_payment_submissions').update({ paystack_authorization_url: null }).eq('id',submission.id).eq('status','pending');
        if (saved.error) throw saved.error;
        return res.json({ data: { status: 'awaiting_creator_verification', message: 'Paystack confirms the transaction. HySmart still needs to complete its independent verification before activation.' } });
      }
      if (tx.status === 'failed' || tx.status === 'abandoned') {
        const cancelled = await req.supabase.rpc('cancel_enterprise_paystack_checkout',{p_submission_id:submission.id,p_actor_user_id:req.user.id,p_reason:`Paystack transaction status: ${tx.status}.`});
        if (cancelled.error) throw cancelled.error;
        return res.json({ data: { status: 'cancelled', message: 'Paystack did not complete the payment. You can retry using an accepted payment method.' } });
      }
      return res.json({ data: { status: 'pending', message: 'Paystack is still processing this transaction. Refresh this page shortly.' } });
    } catch (e) { next(e); }
  });

  r.post('/enterprise/payments/paystack-checkout', async (req, res, next) => {
    const p = z.object({ quoteId: z.string().uuid() }).strict().safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: { code: 'INVALID_ENTERPRISE_QUOTE', message: 'A valid quotation is required.' } });
    if (!config.paystackSecretKey) return res.status(503).json({ error: { code: 'PAYSTACK_NOT_CONFIGURED', message: 'Paystack is not configured.' } });
    try {
      const membership = await ownerCompany(req);
      if (!membership) return res.status(403).json({ error: { code: 'OWNER_REQUIRED', message: 'Company owner access is required.' } });
      const quote = await req.supabase.from('enterprise_commercial_quotes').select('id,company_id,quote_reference,amount_naira,status,expires_at,accepted_payment_methods').eq('id', p.data.quoteId).eq('company_id', membership.company_id).maybeSingle();
      if (quote.error) throw quote.error;
      const q = quote.data;
      if (!q || q.status !== 'accepted' || new Date(q.expires_at).getTime() <= Date.now()) return res.status(409).json({ error: { code: 'QUOTE_NOT_PAYABLE', message: 'Only an accepted, unexpired quotation can be paid.' } });
      if (!(q.accepted_payment_methods || ['paystack','bank_transfer','payment_proof']).includes('paystack')) return res.status(409).json({ error: { code: 'PAYMENT_METHOD_NOT_AGREED', message: 'Paystack is not an accepted payment method for this quotation.' } });
      const existing = await req.supabase.from('enterprise_payment_submissions').select('id,status,paystack_authorization_url').eq('quote_id',q.id).eq('status','pending').maybeSingle();
      if (existing.error) throw existing.error;
      if (existing.data) return res.status(409).json({ error: { code: 'ENTERPRISE_PAYMENT_ALREADY_PENDING', message: 'A payment is already awaiting review for this quotation. Refresh the Enterprise payment status or contact HySmart if checkout was interrupted.' } });
      if (!req.user.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(req.user.email)) return res.status(400).json({ error: { code: 'PAYSTACK_CUSTOMER_EMAIL_REQUIRED', message: 'Your account needs a valid email address before Paystack checkout can start. Update your account email and try again.' } });
      const reference = `hysmart_ent_${randomUUID().replaceAll('-', '')}`;
      const submitted = await req.supabase.rpc('submit_enterprise_payment_submission', { p_quote_id: q.id, p_actor_user_id: req.user.id, p_payment_method: 'paystack', p_amount_naira: q.amount_naira, p_payment_reference: null, p_paid_at: null, p_proof_path: null, p_paystack_reference: reference });
      if (submitted.error) throw submitted.error;
      let init;
      try {
        init = await fetch('https://api.paystack.co/transaction/initialize', { method: 'POST', headers: { Authorization: `Bearer ${config.paystackSecretKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: req.user.email, amount: Math.round(Number(q.amount_naira) * 100), currency: 'NGN', reference, callback_url: `${config.frontendOrigin}/billing?enterprise_reference=${encodeURIComponent(reference)}`, metadata: { company_id: membership.company_id, quote_id: q.id, user_id: req.user.id, payment_purpose: 'enterprise_subscription', quote_reference: q.quote_reference } }) });
      } catch (networkError) {
        await req.supabase.rpc('cancel_enterprise_paystack_checkout',{p_submission_id:submitted.data?.submissionId,p_actor_user_id:req.user.id,p_reason:'Paystack could not be reached during checkout initialization.'});
        console.warn('[billing] Paystack Enterprise initialization network failure', { message: networkError?.message || 'network error' });
        return res.status(502).json({ error: { code: 'PAYSTACK_UNREACHABLE', message: 'HySmart could not reach Paystack. No payment was taken. Please try again.' } });
      }
      const provider = await init.json().catch(() => ({}));
      if (!init.ok || provider.status !== true || !provider.data?.authorization_url) {
        await req.supabase.rpc('cancel_enterprise_paystack_checkout',{p_submission_id:submitted.data?.submissionId,p_actor_user_id:req.user.id,p_reason:`Paystack initialization failed: ${String(provider.message || 'provider rejected request').slice(0,180)}`});
        console.warn('[billing] Paystack Enterprise initialization rejected', { httpStatus: init.status, providerMessage: String(provider.message || '').slice(0, 240), providerCode: provider.data?.code || null });
        const credentialFailure = init.status === 401 || init.status === 403;
        return res.status(502).json({ error: { code: credentialFailure ? 'PAYSTACK_CREDENTIALS_REJECTED' : 'ENTERPRISE_CHECKOUT_FAILED', message: credentialFailure ? 'Paystack rejected the server API credentials. HySmart must check the configured Paystack secret key and account environment.' : `Paystack could not initialize this transaction${provider.message ? `: ${String(provider.message).slice(0, 180)}` : '.'} No payment was taken; you can retry or use another agreed method.` } });
      }
      const savedUrl = await req.supabase.from('enterprise_payment_submissions').update({paystack_authorization_url:provider.data.authorization_url,updated_at:new Date().toISOString()}).eq('id',submitted.data?.submissionId).eq('status','pending');
      if (savedUrl.error) {
        await req.supabase.rpc('cancel_enterprise_paystack_checkout',{p_submission_id:submitted.data?.submissionId,p_actor_user_id:req.user.id,p_reason:'HySmart could not save the secure Paystack checkout link.'});
        throw savedUrl.error;
      }
      res.status(201).json({ data: { authorizationUrl: provider.data.authorization_url, reference, submissionId: submitted.data?.submissionId } });
    } catch (e) { next(e); }
  });
  r.get('/status', async (req, res, next) => {
    try {
      const membership = await ownerCompany(req);
      if (!membership) return res.status(404).json({ error: { code: 'COMPANY_NOT_FOUND', message: 'Create or join a company workspace first.' } });
      const company = Array.isArray(membership.companies) ? membership.companies[0] : membership.companies;
      const [{ data: subscription, error: subError }, { count, error: countError }] = await Promise.all([
        req.supabase.from('company_subscriptions').select('plan,status,amount_naira,branch_limit,current_period_start,current_period_end,paystack_reference,updated_at,commercial_option,licence_term_months,perpetual_licence,managed_services_included,annual_maintenance_naira,annual_maintenance_due_at,annual_maintenance_status').eq('company_id', membership.company_id).maybeSingle(),
        req.supabase.from('stations').select('id', { count: 'exact', head: true }).eq('company_id', membership.company_id),
      ]);
      if (subError) throw subError; if (countError) throw countError;
      const groupLink = await groupLinkForCompany(req.supabase,membership.company_id);
      if (groupLink) {
        const gs = groupLink.subscription || {};
        const groupSubscription={plan:'group_enterprise',status:gs.status||'inactive',amount_naira:gs.amount_naira||null,branch_limit:groupLink.companyStationLimit,current_period_start:gs.current_period_start||null,current_period_end:gs.current_period_end||null};
        return res.json({data:{companyId:membership.company_id,companyName:company?.name||'',trialStartedAt:company?.trial_started_at||null,trialEndsAt:company?.trial_ends_at||null,trialActive:false,trialExpired:!groupLink.active,billingManagedByGroup:true,groupEnterprise:{groupId:groupLink.group?.id,groupName:groupLink.group?.name,status:gs.status||'inactive',currentPeriodEnd:gs.current_period_end||null,amountNaira:gs.amount_naira||null,companyLimit:gs.company_limit||0,totalStationLimit:gs.station_limit||0,companyStationLimit:groupLink.companyStationLimit},subscription:groupSubscription,subscriptionCountdown:buildSubscriptionCountdown(groupSubscription,null),paidActive:groupLink.active,branchCount:count||0,branchLimit:groupLink.active?groupLink.companyStationLimit:0,plans:[]}});
      }
      const trialEnd = company?.trial_ends_at || null;
      const trialActive = !!trialEnd && new Date(trialEnd).getTime() > Date.now();
      const perpetualActive = subscription?.plan === 'enterprise' && subscription?.status === 'active' && (subscription.perpetual_licence === true || subscription.commercial_option === 'perpetual');
      const paidActive = perpetualActive || (subscription?.status === 'active' && !!subscription.current_period_end && new Date(subscription.current_period_end).getTime() > Date.now());
      const subscriptionCountdown = buildSubscriptionCountdown(subscription || null, trialEnd);
      res.json({ data: { companyId: membership.company_id, companyName: company?.name || '', trialStartedAt: company?.trial_started_at || null, trialEndsAt: trialEnd, trialActive, trialExpired: !!trialEnd && !trialActive && !paidActive, subscription: subscription || null, subscriptionCountdown, paidActive, branchCount: count || 0, branchLimit: trialActive ? null : (paidActive ? subscription.branch_limit : 0), plans: Object.values(PLANS).map(p => ({ id: p.id, name: p.name, amountNaira: p.amountNaira, branchLimit: p.branchLimit, quoteRequired: p.id === 'enterprise', label: p.label || (p.amountNaira == null ? 'Custom quote' : naira(p.amountNaira)) })) } });
    } catch (e) { next(e); }
  });

  r.post('/checkout', async (req, res, next) => {
    const parsed = z.object({ plan: z.enum(['starter', 'multi']) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'INVALID_PLAN', message: 'Choose Starter or Multi-Branch.' } });
    if (!config.paystackSecretKey) return res.status(503).json({ error: { code: 'BILLING_NOT_CONFIGURED', message: 'Online payments are not configured yet. Contact HySmart support.' } });
    try {
      const membership = await ownerCompany(req);
      if (!membership) return res.status(403).json({ error: { code: 'OWNER_REQUIRED', message: 'Only the active company owner can subscribe.' } });
      if (await groupLinkForCompany(req.supabase,membership.company_id)) return res.status(409).json({error:{code:'GROUP_ENTERPRISE_MANAGED',message:'This company is already managed by Group Enterprise. Standalone Starter/Multi-Branch checkout is disabled while the company is linked to the group.'}});
      const plan = PLANS[parsed.data.plan];
      const branchCount = await req.supabase.from('stations').select('id', { count: 'exact', head: true }).eq('company_id', membership.company_id).eq('status', 'active');
      if (branchCount.error) throw branchCount.error;
      if ((branchCount.count || 0) > plan.branchLimit) return res.status(409).json({ error: { code: 'PLAN_BRANCH_LIMIT', message: `This plan supports ${plan.branchLimit} active branch${plan.branchLimit === 1 ? '' : 'es'}. Contact support to resolve your current branch count before switching.` } });
      const reference = `hysmart_${membership.company_id}_${randomUUID().replaceAll('-', '')}`;
      const insert = await req.supabase.from('company_payment_attempts').insert({ company_id: membership.company_id, plan: plan.id, status: 'pending', amount_naira: plan.amountNaira, branch_limit: plan.branchLimit, paystack_reference: reference });
      if (insert.error) throw insert.error;
      const init = await fetch('https://api.paystack.co/transaction/initialize', {
        method: 'POST', headers: { Authorization: `Bearer ${config.paystackSecretKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: req.user.email, amount: plan.amount, currency: 'NGN', reference, callback_url: `${config.frontendOrigin}/billing?reference=${encodeURIComponent(reference)}`, metadata: { company_id: membership.company_id, user_id: req.user.id, plan: plan.id, branch_limit: plan.branchLimit } }),
      });
      const provider = await init.json().catch(() => ({}));
      if (!init.ok || !provider.status || !provider.data?.authorization_url) {
        console.error('[billing] Paystack initialization failed', { status: init.status, message: provider.message });
        const failed = await req.supabase.from('company_payment_attempts').update({ status: 'failed' }).eq('paystack_reference', reference).eq('status', 'pending');
        if (failed.error) throw failed.error;
        return res.status(502).json({ error: { code: 'CHECKOUT_FAILED', message: 'Could not start checkout. Please try again.' } });
      }
      res.status(201).json({ data: { authorizationUrl: provider.data.authorization_url, reference, plan: plan.id, amountNaira: plan.amountNaira } });
    } catch (e) { next(e); }
  });

  r.post('/verify', async (req, res, next) => {
    const parsed = z.object({ reference: z.string().min(8).max(200) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'INVALID_REFERENCE', message: 'A valid payment reference is required.' } });
    if (!config.paystackSecretKey) return res.status(503).json({ error: { code: 'BILLING_NOT_CONFIGURED', message: 'Online payments are not configured yet.' } });
    try {
      const membership = await ownerCompany(req);
      if (!membership) return res.status(403).json({ error: { code: 'OWNER_REQUIRED', message: 'Company owner access is required.' } });
      const pending = await req.supabase.from('company_payment_attempts').select('plan,amount_naira,branch_limit,paystack_reference,status').eq('company_id', membership.company_id).eq('paystack_reference', parsed.data.reference).maybeSingle();
      if (pending.error) throw pending.error;
      if (!pending.data) return res.status(404).json({ error: { code: 'PAYMENT_NOT_FOUND', message: 'This payment reference was not found for your company.' } });
      if (pending.data.status === 'paid') return res.json({ data: { message: 'This payment has already been processed.', alreadyProcessed: true } });
      const verify = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(parsed.data.reference)}`, { headers: { Authorization: `Bearer ${config.paystackSecretKey}` } });
      const provider = await verify.json().catch(() => ({}));
      const expected = PLANS[pending.data.plan];
      const transaction = provider.data;
      if (!verify.ok || !provider.status || transaction?.status !== 'success' || transaction?.reference !== parsed.data.reference || transaction?.amount !== expected.amount || transaction?.currency !== 'NGN' || transaction?.id == null || pending.data.amount_naira !== expected.amountNaira || pending.data.branch_limit !== expected.branchLimit || transaction?.metadata?.company_id !== membership.company_id || transaction?.metadata?.user_id !== req.user.id || transaction?.metadata?.plan !== expected.id || Number(transaction?.metadata?.branch_limit) !== expected.branchLimit) {
        return res.status(402).json({ error: { code: 'PAYMENT_NOT_CONFIRMED', message: 'Payment has not been confirmed. If you were charged, contact support before retrying.' } });
      }
      const applied = await req.supabase.rpc('activate_company_subscription_from_payment', { p_reference: parsed.data.reference, p_transaction_id: String(transaction.id), p_paid_at: transaction.paid_at || transaction.paidAt || new Date().toISOString(), p_actor_user_id: req.user.id, p_source: 'browser_verify' });
      if (applied.error) throw applied.error;
      const current = await req.supabase.from('company_subscriptions').select('plan,status,amount_naira,branch_limit,current_period_start,current_period_end').eq('company_id', membership.company_id).single();
      if (current.error) throw current.error;
      res.json({ data: { subscription: current.data, alreadyProcessed: applied.data?.alreadyProcessed === true, message: applied.data?.alreadyProcessed ? 'This payment has already been processed.' : `${expected.name} is now active.` } });
    } catch (e) { next(e); }
  });
  return r;
}
