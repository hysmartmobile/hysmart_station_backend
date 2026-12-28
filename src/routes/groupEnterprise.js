import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { isActiveCreatorAdmin } from '../services/creatorAccess.js';

const uuid = z.string().uuid();
const fail = (res, status, code, message) => res.status(status).json({ error: { code, message } });

async function companyLeadership(db, userId, companyId = null) {
  let q = db.from('company_members').select('company_id,role').eq('user_id', userId).eq('status', 'active')
    .in('role', ['COMPANY_OWNER','COMPANY_DIRECTOR']).limit(10);
  if (companyId) q = q.eq('company_id', companyId);
  const result = await q;
  if (result.error) throw result.error;
  return result.data || [];
}
async function groupMembership(db, userId, groupId) {
  const result = await db.from('petroleum_group_members').select('group_id,user_id,role,status,company_scope_ids')
    .eq('group_id', groupId).eq('user_id', userId).eq('status','active').maybeSingle();
  if (result.error) throw result.error;
  return result.data;
}
const isLeader = m => m && ['GROUP_OWNER','GROUP_DIRECTOR'].includes(m.role);

// Group Enterprise has one contracting payer: the parent-group creator.
// For renewals, the payer is resolved from the existing group's immutable
// billing_owner_user_id (with created_by as a legacy-safe fallback).
async function resolveGroupBillingPayer(db, requestId) {
  const request = await db.from('group_enterprise_requests')
    .select('id,requested_by,renewal_group_id').eq('id', requestId).single();
  if (request.error) throw request.error;
  if (!request.data.renewal_group_id) return request.data.requested_by;
  const group = await db.from('petroleum_groups')
    .select('billing_model,billing_owner_user_id,created_by')
    .eq('id', request.data.renewal_group_id).single();
  if (group.error) throw group.error;
  if (group.data.billing_model && group.data.billing_model !== 'parent_group') {
    const error = new Error('GROUP_PARENT_PAYER_REQUIRED');
    error.code = 'GROUP_PARENT_PAYER_REQUIRED';
    throw error;
  }
  return group.data.billing_owner_user_id || group.data.created_by;
}
const canSeeCompany = (m, companyId) => isLeader(m) || (m?.company_scope_ids || []).includes(companyId);
const groupRpcError = (res,error) => {
  const message=String(error?.message||'');
  const known=[
    ['GROUP_PLATFORM_ADMIN_REQUIRED',403,'PLATFORM_ADMIN_REQUIRED','HySmart Platform Admin access is required.'],
    ['COMPANY_OWNER_CONSENT_REQUIRED',403,'COMPANY_OWNER_REQUIRED','Only an active Company Owner/Director can approve this company link.'],
    ['GROUP_QUOTE_NOT_FOUND',404,'GROUP_QUOTE_NOT_FOUND','Group Enterprise quotation not found.'],
    ['GROUP_NOT_FOUND',404,'GROUP_NOT_FOUND','Group Enterprise workspace not found.'],
    ['GROUP_QUOTE_NOT_ACCEPTED_OR_EXPIRED',409,'GROUP_QUOTE_NOT_ACTIONABLE','The quotation is not accepted or has expired before payment submission.'],
    ['GROUP_PAYMENT_NOT_VERIFIED',409,'GROUP_PAYMENT_NOT_VERIFIED','A matching payment must be independently verified before activation.'],
    ['GROUP_NOT_ACTIVE',409,'GROUP_NOT_ACTIVE','The Group Enterprise workspace must be active before this action.'],
    ['GROUP_SUBSCRIPTION_NOT_FOUND',409,'GROUP_SUBSCRIPTION_NOT_FOUND','The Group Enterprise subscription record is missing.'],
    ['GROUP_COMPANY_LIMIT_REACHED',409,'GROUP_COMPANY_LIMIT_REACHED','The negotiated group company capacity has been reached.'],
    ['GROUP_STATION_LIMIT_REACHED',409,'GROUP_STATION_LIMIT_REACHED','The negotiated group station capacity has been reached.'],
    ['COMPANY_HAS_TOO_MANY_STATIONS',409,'COMPANY_HAS_TOO_MANY_STATIONS',"The company active station count exceeds the proposed allocation."],
    ['GROUP_LINK_REQUEST_NOT_PENDING',409,'GROUP_LINK_REQUEST_NOT_PENDING','This company link request is no longer pending.'],
    ['GROUP_CLOSED_PERMANENTLY',409,'GROUP_CLOSED_PERMANENTLY','A closed Group Enterprise workspace cannot be reopened.'],
    ['GROUP_LEADER_REQUIRED',403,'GROUP_LEADER_REQUIRED','Only Group Owner/Director can accept deployment.'],
    ['GROUP_ACCESS_DENIED',403,'GROUP_ACCESS_DENIED','You are not an active member of this group.'],
    ['CUSTOMER_ACCEPTANCE_NOTE_REQUIRED',400,'CUSTOMER_ACCEPTANCE_NOTE_REQUIRED','Provide a deployment acceptance note.'],
    ['GROUP_DEPLOYMENT_NOT_FOUND',404,'GROUP_DEPLOYMENT_NOT_FOUND','Deployment record not found.'],
    ['DEPLOYMENT_MILESTONES_INCOMPLETE',409,'DEPLOYMENT_MILESTONES_INCOMPLETE','Complete all implementation milestones before customer acceptance.'],
    ['INVALID_GROUP_STATUS_CHANGE',400,'INVALID_GROUP_STATUS_CHANGE','The requested group status change is invalid.'],
  ];
  const match=known.find(([needle])=>message.includes(needle));
  if(!match)return false;
  fail(res,match[1],match[2],match[3]);
  return true;
};

export default function groupEnterpriseRoutes(config, { fetchImpl = fetch } = {}) {
  const r = Router();

  r.get('/me', async (req,res,next) => {
    try {
      const q = await req.supabase.from('petroleum_group_members')
        .select('group_id,role,status,company_scope_ids,petroleum_groups(id,name,legal_name,status,created_at,billing_model)')
        .eq('user_id',req.user.id).eq('status','active');
      if(q.error) throw q.error;

      const memberships = q.data || [];
      const groupIds = [...new Set(memberships.map(m => m.group_id).filter(Boolean))];

      let subscriptions = [];
      if (groupIds.length) {
        const subscriptionResult = await req.supabase
          .from('petroleum_group_subscriptions')
          .select('group_id,status,amount_naira,company_limit,station_limit,current_period_start,current_period_end,billing_payer_type')
          .in('group_id', groupIds);

        if (subscriptionResult.error) throw subscriptionResult.error;
        subscriptions = subscriptionResult.data || [];
      }

      const subscriptionsByGroup = new Map(
        subscriptions.map(subscription => [subscription.group_id, subscription])
      );

      const groups = memberships.map(member => ({
        ...member,
        petroleum_group_subscriptions:
          subscriptionsByGroup.get(member.group_id) || null
      }));

      return res.json({data:{groups}});
    } catch(e){next(e);}
  });

  r.get('/requests', async(req,res,next)=>{
    try {
      const q=await req.supabase.from('group_enterprise_requests').select('id,group_name,legal_name,requested_company_count,requested_station_count,requirements,customer_note,status,admin_note,created_at,updated_at').eq('requested_by',req.user.id).order('created_at',{ascending:false}).limit(50);
      if(q.error)throw q.error;
      const ids=(q.data||[]).map(x=>x.id);
      let quotes=[]; let payments=[]; let invoices=[];
      if(ids.length){
        const qr=await req.supabase.from('group_enterprise_quotes').select('id,request_id,quote_reference,amount_naira,company_limit,station_limit,scope,payment_instructions,accepted_payment_methods,billing_period_months,onboarding_terms,support_terms,renewal_terms,expires_at,status,response_note,billing_payer_type,created_at,sent_at').in('request_id',ids).order('created_at',{ascending:false});
        if(qr.error)throw qr.error;quotes=qr.data||[];
        const qids=quotes.map(x=>x.id);
        if(qids.length){const [pr,ir]=await Promise.all([req.supabase.from('group_enterprise_payment_submissions').select('id,quote_id,payment_method,amount_naira,payment_reference,paystack_reference,paid_at,status,rejection_reason,created_at,reviewed_at').in('quote_id',qids).order('created_at',{ascending:false}),req.supabase.from('group_enterprise_invoices').select('id,quote_id,request_id,invoice_number,payer_name,billing_payer_type,currency,amount_naira,company_limit,station_limit,billing_period_months,description,status,issued_at,due_at,paid_at').in('quote_id',qids).order('issued_at',{ascending:false})]);if(pr.error)throw pr.error;if(ir.error)throw ir.error;payments=pr.data||[];invoices=ir.data||[];}
      }
      return res.json({data:{requests:q.data||[],quotes,payments,invoices}});
    }catch(e){next(e);}
  });

  r.post('/requests',async(req,res,next)=>{
    const p=z.object({groupName:z.string().trim().min(2).max(180),legalName:z.string().trim().max(180).optional(),requestedCompanyCount:z.number().int().min(2).max(500),requestedStationCount:z.number().int().min(2).max(5000),requirements:z.string().trim().max(5000).optional(),customerNote:z.string().trim().max(2000).optional()}).strict().safeParse(req.body);
    if(!p.success)return fail(res,400,'INVALID_GROUP_REQUEST','Provide a group name, at least two companies and at least two stations, plus valid requirements.');
    try{
      const memberships=await companyLeadership(req.supabase,req.user.id);
      if(!memberships.length)return fail(res,403,'COMPANY_LEADER_REQUIRED','Only an active Company Owner or Company Director can request Group Enterprise.');
      if(memberships.length>1)return fail(res,409,'SOURCE_COMPANY_AMBIGUOUS','This account has more than one company leadership membership. Contact HySmart Platform Admin to submit the request against the correct company.');
      const sourceCompanyId=memberships[0].company_id;
      const existingGroupLink=await req.supabase.from('petroleum_group_companies').select('id').eq('company_id',sourceCompanyId).maybeSingle();if(existingGroupLink.error)throw existingGroupLink.error;if(existingGroupLink.data)return fail(res,409,'SOURCE_COMPANY_ALREADY_GROUP_LINKED','This company is already linked to a petroleum group. Use that group workspace for administration and renewal.');
      const inserted=await req.supabase.from('group_enterprise_requests').insert({requested_by:req.user.id,source_company_id:sourceCompanyId,group_name:p.data.groupName,legal_name:p.data.legalName||null,requested_company_count:p.data.requestedCompanyCount,requested_station_count:p.data.requestedStationCount,requirements:p.data.requirements||null,customer_note:p.data.customerNote||null}).select('id,status,created_at').single();
      if(inserted.error)throw inserted.error;
      return res.status(201).json({data:inserted.data});
    }catch(e){next(e);}
  });

  r.post('/:groupId/renewal-requests',async(req,res,next)=>{
    if(!uuid.safeParse(req.params.groupId).success)return fail(res,400,'INVALID_GROUP_ID','Invalid group ID.');
    const p=z.object({customerNote:z.string().trim().max(2000).optional()}).strict().safeParse(req.body||{});if(!p.success)return fail(res,400,'INVALID_RENEWAL_REQUEST','Provide a valid renewal note.');
    try{
      const member=await groupMembership(req.supabase,req.user.id,req.params.groupId);if(!isLeader(member))return fail(res,403,'GROUP_LEADER_REQUIRED','Only Group Owner/Director can request a Group Enterprise renewal.');
      const groupState=await req.supabase.from('petroleum_groups').select('status,billing_model,billing_owner_user_id,created_by').eq('id',req.params.groupId).single();if(groupState.error)throw groupState.error;if(groupState.data.status==='closed')return fail(res,409,'GROUP_CLOSED_PERMANENTLY','A closed Group Enterprise workspace cannot be renewed.');if((groupState.data.billing_owner_user_id||groupState.data.created_by)!==req.user.id)return fail(res,403,'GROUP_BILLING_OWNER_REQUIRED','Only the parent group billing owner can submit renewal requests and manage the group contract.');
      const subscription=await req.supabase.from('petroleum_group_subscriptions').select('id,company_limit,station_limit,accepted_quote_id,current_period_end').eq('group_id',req.params.groupId).maybeSingle();if(subscription.error)throw subscription.error;if(!subscription.data)return fail(res,404,'GROUP_SUBSCRIPTION_NOT_FOUND','Group subscription was not found.');
      const acceptedQuote=subscription.data.accepted_quote_id?await req.supabase.from('group_enterprise_quotes').select('request_id').eq('id',subscription.data.accepted_quote_id).maybeSingle():{data:null,error:null};if(acceptedQuote.error)throw acceptedQuote.error;
      if(!acceptedQuote.data)return fail(res,409,'GROUP_ORIGINAL_REQUEST_NOT_FOUND','The group subscription does not have a linked commercial request. Contact HySmart Platform Admin.');
      const original=await req.supabase.from('group_enterprise_requests').select('source_company_id').eq('id',acceptedQuote.data.request_id).single();if(original.error)throw original.error;
      const group=await req.supabase.from('petroleum_groups').select('name,legal_name').eq('id',req.params.groupId).single();if(group.error)throw group.error;
      const request=await req.supabase.from('group_enterprise_requests').insert({requested_by:req.user.id,source_company_id:original.data.source_company_id,group_name:group.data.name,legal_name:group.data.legal_name,requested_company_count:subscription.data.company_limit,requested_station_count:subscription.data.station_limit,requirements:'Group Enterprise subscription renewal request. Maintain or renegotiate the existing group company and station capacity.',customer_note:p.data.customerNote||null,status:'submitted',renewal_group_id:req.params.groupId}).select('id,status,created_at').single();if(request.error)throw request.error;
      await req.supabase.from('petroleum_group_audit_events').insert({group_id:req.params.groupId,actor_user_id:req.user.id,action:'GROUP_ENTERPRISE_RENEWAL_REQUESTED',entity_type:'renewal_request',entity_id:request.data.id,metadata:{currentPeriodEnd:subscription.data.current_period_end}});
      return res.status(201).json({data:request.data});
    }catch(e){next(e);}
  });

  r.get('/admin/requests',async(req,res,next)=>{
    try{
      if(!await isActiveCreatorAdmin(req.supabase,req.user.id))return fail(res,403,'PLATFORM_ADMIN_REQUIRED','HySmart Platform Admin access is required.');
      const [requests,quotes,payments,groups,invoices]=await Promise.all([
        req.supabase.from('group_enterprise_requests').select('*').order('created_at',{ascending:false}).limit(500),
        req.supabase.from('group_enterprise_quotes').select('*').order('created_at',{ascending:false}).limit(500),
        req.supabase.from('group_enterprise_payment_submissions').select('*').order('created_at',{ascending:false}).limit(500),
        req.supabase.from('petroleum_groups').select('id,name,legal_name,status,created_at,petroleum_group_subscriptions(status,amount_naira,company_limit,station_limit,current_period_end)').order('created_at',{ascending:false}).limit(500),
        req.supabase.from('group_enterprise_invoices').select('*').order('issued_at',{ascending:false}).limit(500),
      ]);
      for(const x of [requests,quotes,payments,groups,invoices])if(x.error)throw x.error;
      return res.json({data:{requests:requests.data||[],quotes:quotes.data||[],payments:payments.data||[],groups:groups.data||[],invoices:invoices.data||[]}});
    }catch(e){next(e);}
  });

  r.post('/admin/requests/review',async(req,res,next)=>{
    const p=z.object({requestId:uuid,status:z.enum(['needs_information','approved_for_quote','rejected']),adminNote:z.string().trim().min(1).max(2000)}).strict().safeParse(req.body);
    if(!p.success)return fail(res,400,'INVALID_GROUP_REVIEW','Provide a request, decision and written rationale.');
    try{
      if(!await isActiveCreatorAdmin(req.supabase,req.user.id))return fail(res,403,'PLATFORM_ADMIN_REQUIRED','HySmart Platform Admin access is required.');
      const q=await req.supabase.from('group_enterprise_requests').update({status:p.data.status,admin_note:p.data.adminNote,reviewed_by:req.user.id,reviewed_at:new Date().toISOString(),updated_at:new Date().toISOString()}).eq('id',p.data.requestId).in('status',['submitted','needs_information']).select('id,status,admin_note').maybeSingle();
      if(q.error)throw q.error;if(!q.data)return fail(res,409,'GROUP_REQUEST_NOT_REVIEWABLE','The request is no longer awaiting review.');
      return res.json({data:q.data});
    }catch(e){next(e);}
  });

  r.post('/admin/quotes',async(req,res,next)=>{
    const p=z.object({requestId:uuid,quoteReference:z.string().trim().min(4).max(50),amountNaira:z.number().int().positive(),companyLimit:z.number().int().min(2).max(500),stationLimit:z.number().int().min(2).max(5000),allocations:z.record(z.string().uuid(),z.number().int().min(1).max(5000)).optional(),scope:z.string().trim().min(10).max(5000),paymentInstructions:z.string().trim().max(2000).optional(),acceptedPaymentMethods:z.array(z.enum(['paystack','bank_transfer','payment_proof'])).min(1),billingPeriodMonths:z.number().int().min(1).max(24).default(1),onboardingTerms:z.string().trim().max(3000).optional(),supportTerms:z.string().trim().max(3000).optional(),renewalTerms:z.string().trim().max(3000).optional(),expiresAt:z.string().datetime({offset:true})}).strict().safeParse(req.body);
    if(!p.success)return fail(res,400,'INVALID_GROUP_QUOTE','Check the quote amount, exact company/station limits, allocations, payment methods and expiry.');
    try{
      if(!await isActiveCreatorAdmin(req.supabase,req.user.id))return fail(res,403,'PLATFORM_ADMIN_REQUIRED','HySmart Platform Admin access is required.');
      const request=await req.supabase.from('group_enterprise_requests').select('id,status,requested_company_count,requested_station_count').eq('id',p.data.requestId).maybeSingle();
      if(request.error)throw request.error;if(!request.data||!['approved_for_quote','quoted'].includes(request.data.status))return fail(res,409,'GROUP_REQUEST_NOT_APPROVED','Approve the group request before issuing a quotation.');
      if(p.data.companyLimit<request.data.requested_company_count||p.data.stationLimit<request.data.requested_station_count)return fail(res,400,'QUOTE_BELOW_REQUESTED_CAPACITY','The quote capacity cannot be below the customer request unless the customer revises the request first.');
      const alloc=p.data.allocations||{};const allocated=Object.values(alloc).reduce((a,b)=>a+b,0);
      if(Object.keys(alloc).length && (Object.keys(alloc).length!==p.data.companyLimit||allocated>p.data.stationLimit))return fail(res,400,'INVALID_COMPANY_ALLOCATIONS','If per-company allocations are supplied, include exactly one allocation per contracted company and keep their total within the group station limit.');
      const inserted=await req.supabase.from('group_enterprise_quotes').insert({request_id:p.data.requestId,quote_reference:p.data.quoteReference,amount_naira:p.data.amountNaira,company_limit:p.data.companyLimit,station_limit:p.data.stationLimit,allocations:alloc,scope:p.data.scope,payment_instructions:p.data.paymentInstructions||null,accepted_payment_methods:p.data.acceptedPaymentMethods,billing_period_months:p.data.billingPeriodMonths,onboarding_terms:p.data.onboardingTerms||null,support_terms:p.data.supportTerms||null,renewal_terms:p.data.renewalTerms||null,expires_at:p.data.expiresAt,status:'sent',created_by:req.user.id,sent_at:new Date().toISOString()}).select('*').single();
      if(inserted.error)throw inserted.error;
      await req.supabase.from('group_enterprise_requests').update({status:'quoted',updated_at:new Date().toISOString()}).eq('id',p.data.requestId);
      return res.status(201).json({data:inserted.data});
    }catch(e){next(e);}
  });

  r.post('/requests/respond',async(req,res,next)=>{
    const p=z.object({requestId:uuid,requirements:z.string().trim().max(5000).optional(),customerNote:z.string().trim().max(2000).optional()}).strict().safeParse(req.body);
    if(!p.success||(!p.data.requirements&&!p.data.customerNote))return fail(res,400,'GROUP_CUSTOMER_RESPONSE_REQUIRED','Provide the requested group information before resubmitting.');
    try{
      const q=await req.supabase.from('group_enterprise_requests').update({requirements:p.data.requirements||undefined,customer_note:p.data.customerNote||undefined,status:'submitted',updated_at:new Date().toISOString()}).eq('id',p.data.requestId).eq('requested_by',req.user.id).eq('status','needs_information').select('id,status,updated_at').maybeSingle();
      if(q.error)throw q.error;if(!q.data)return fail(res,409,'GROUP_REQUEST_NOT_AWAITING_INFORMATION','This request is not awaiting customer information.');
      return res.json({data:q.data});
    }catch(e){next(e);}
  });

  r.post('/quotes/respond',async(req,res,next)=>{
    const p=z.object({quoteId:uuid,response:z.enum(['accepted','declined','revision_requested']),note:z.string().trim().max(2000).optional()}).strict().safeParse(req.body);
    if(!p.success||(!p.data.note&&p.data.response!=='accepted'))return fail(res,400,'INVALID_GROUP_QUOTE_RESPONSE','Provide a valid response and explain a decline or revision request.');
    try{
      const q=await req.supabase.from('group_enterprise_quotes').select('id,request_id,status,expires_at').eq('id',p.data.quoteId).maybeSingle();
      if(q.error)throw q.error;if(!q.data)return fail(res,404,'GROUP_QUOTE_NOT_FOUND','Quotation not found.');
      const payerUserId=await resolveGroupBillingPayer(req.supabase,q.data.request_id);
      if(payerUserId!==req.user.id)return fail(res,403,'GROUP_QUOTE_ACCESS_DENIED','Only the parent Group Enterprise billing owner can accept, decline or request changes to the group quotation.');
      if(q.data.status!=='sent'||new Date(q.data.expires_at).getTime()<=Date.now())return fail(res,409,'GROUP_QUOTE_NOT_ACTIONABLE','This quote is not available for acceptance.');
      const updated=await req.supabase.from('group_enterprise_quotes').update({status:p.data.response,response_note:p.data.note||null,responded_by:req.user.id,responded_at:new Date().toISOString()}).eq('id',p.data.quoteId).eq('status','sent').select('id,status,response_note').maybeSingle();
      if(updated.error)throw updated.error;if(!updated.data)return fail(res,409,'GROUP_QUOTE_ALREADY_RESPONDED','The quote has already received a response.');
      return res.json({data:updated.data});
    }catch(e){next(e);}
  });

  r.post('/payments/evidence-upload',async(req,res,next)=>{
    const p=z.object({quoteId:uuid,fileName:z.string().trim().min(1).max(180),contentType:z.enum(['image/jpeg','image/png','application/pdf'])}).strict().safeParse(req.body);
    if(!p.success)return fail(res,400,'INVALID_EVIDENCE_FILE','Only JPG, PNG or PDF evidence is accepted.');
    try{
      const quote=await req.supabase.from('group_enterprise_quotes').select('id,request_id,status,expires_at,accepted_payment_methods').eq('id',p.data.quoteId).maybeSingle();
      if(quote.error)throw quote.error;if(!quote.data||quote.data.status!=='accepted'||new Date(quote.data.expires_at).getTime()<=Date.now())return fail(res,409,'GROUP_QUOTE_NOT_PAYABLE','Only an accepted, unexpired group quote can receive payment.');
      const payerUserId=await resolveGroupBillingPayer(req.supabase,quote.data.request_id);
      if(payerUserId!==req.user.id)return fail(res,403,'GROUP_PAYMENT_ACCESS_DENIED','Only the parent Group Enterprise billing owner can submit payment to HySmart. Subsidiaries are not billed separately.');
      if(!quote.data.accepted_payment_methods.includes('payment_proof'))return fail(res,409,'PAYMENT_METHOD_NOT_AGREED','This quotation does not accept uploaded payment evidence.');
      const ext=p.data.contentType==='application/pdf'?'pdf':p.data.contentType==='image/png'?'png':'jpg';const path=`group-enterprise/${p.data.quoteId}/${req.user.id}/${randomUUID()}.${ext}`;
      const signed=await req.supabase.storage.from('enterprise-payment-evidence').createSignedUploadUrl(path);if(signed.error)throw signed.error;
      return res.status(201).json({data:{path,token:signed.data.token,bucket:'enterprise-payment-evidence',contentType:p.data.contentType,maxBytes:5*1024*1024}});
    }catch(e){next(e);}
  });

  r.post('/payments/paystack/initialize',async(req,res,next)=>{
    const p=z.object({quoteId:uuid,email:z.string().email().max(320)}).strict().safeParse(req.body);
    if(!p.success)return fail(res,400,'INVALID_PAYSTACK_REQUEST','Provide a valid quotation and billing email.');
    try{
      if(!config.paystackSecretKey)return fail(res,503,'PAYSTACK_NOT_CONFIGURED','Paystack is not configured for this deployment.');
      const quote=await req.supabase.from('group_enterprise_quotes').select('id,request_id,amount_naira,status,expires_at,accepted_payment_methods').eq('id',p.data.quoteId).maybeSingle();
      if(quote.error)throw quote.error;if(!quote.data||quote.data.status!=='accepted'||new Date(quote.data.expires_at).getTime()<=Date.now())return fail(res,409,'GROUP_QUOTE_NOT_PAYABLE','Only an accepted, unexpired quotation can be paid.');
      if(!quote.data.accepted_payment_methods.includes('paystack'))return fail(res,409,'PAYMENT_METHOD_NOT_AGREED','Paystack is not an accepted payment method for this quotation.');
      const payerUserId=await resolveGroupBillingPayer(req.supabase,quote.data.request_id);
      if(payerUserId!==req.user.id)return fail(res,403,'GROUP_PAYMENT_ACCESS_DENIED','Only the parent Group Enterprise billing owner can pay this quotation. Subsidiaries are not billed separately.')
      const openPayment=await req.supabase.from('group_enterprise_payment_submissions').select('id').eq('quote_id',quote.data.id).in('status',['pending','submitted','verified']).maybeSingle();if(openPayment.error)throw openPayment.error;if(openPayment.data)return fail(res,409,'GROUP_PAYMENT_ALREADY_PENDING','A payment is already pending or verified for this quotation.');
      const reference=`HSGRP_${randomUUID().replaceAll('-','')}`;
      const saved=await req.supabase.from('group_enterprise_payment_submissions').insert({quote_id:quote.data.id,submitted_by:req.user.id,payment_method:'paystack',amount_naira:quote.data.amount_naira,paystack_reference:reference,status:'pending'}).select('id').single();if(saved.error)throw saved.error;
      let response;let payload={};
      try {
        response=await fetchImpl('https://api.paystack.co/transaction/initialize',{method:'POST',headers:{Authorization:`Bearer ${config.paystackSecretKey}`,'Content-Type':'application/json'},body:JSON.stringify({email:p.data.email,amount:quote.data.amount_naira*100,currency:'NGN',reference,callback_url:`${config.frontendOrigin}/group-enterprise`,metadata:{group_quote_id:quote.data.id,group_enterprise:true,billing_payer_type:'parent_group',request_id:quote.data.request_id,submitted_by:req.user.id}})});
        payload=await response.json().catch(()=>({}));
      } catch(providerError) {
        await req.supabase.from('group_enterprise_payment_submissions').update({status:'rejected',rejection_reason:'Paystack checkout could not be initialized. No payment was taken.'}).eq('id',saved.data.id).eq('status','pending');
        throw providerError;
      }
      if(!response.ok||payload.status!==true||!payload.data?.authorization_url){await req.supabase.from('group_enterprise_payment_submissions').update({status:'rejected',rejection_reason:String(payload.message||'Paystack initialization failed. No payment was taken.').slice(0,1000)}).eq('id',saved.data.id).eq('status','pending');return fail(res,502,'PAYSTACK_INITIALIZATION_FAILED',payload.message||'Unable to initialize Paystack payment. No payment was taken.');}
      return res.status(201).json({data:{submissionId:saved.data.id,reference,authorizationUrl:payload.data.authorization_url,accessCode:payload.data.access_code}});
    }catch(e){next(e);}
  });

  r.post('/payments/paystack/verify',async(req,res,next)=>{
    const p=z.object({reference:z.string().trim().min(8).max(120)}).strict().safeParse(req.body);if(!p.success)return fail(res,400,'INVALID_PAYSTACK_REFERENCE','Provide the Paystack payment reference.');
    try{
      if(!config.paystackSecretKey)return fail(res,503,'PAYSTACK_NOT_CONFIGURED','Paystack is not configured for this deployment.');
      const local=await req.supabase.from('group_enterprise_payment_submissions').select('id,quote_id,submitted_by,amount_naira,status,paystack_transaction_id').eq('paystack_reference',p.data.reference).maybeSingle();if(local.error)throw local.error;
      if(!local.data||local.data.submitted_by!==req.user.id)return fail(res,404,'GROUP_PAYMENT_NOT_FOUND','No payment with this reference belongs to your account.');
      if(local.data.status==='verified')return res.json({data:{submission:{id:local.data.id,status:'verified'},verifiedByPaystack:true,awaitingPlatformAdminReview:false,alreadyProcessed:true}});
      if(!['pending','submitted'].includes(local.data.status))return fail(res,409,'GROUP_PAYMENT_NOT_VERIFIABLE','This payment is no longer awaiting provider verification.');
      const response=await fetchImpl(`https://api.paystack.co/transaction/verify/${encodeURIComponent(p.data.reference)}`,{headers:{Authorization:`Bearer ${config.paystackSecretKey}`} });const payload=await response.json().catch(()=>({}));
      if(!response.ok||payload.status!==true||payload.data?.status!=='success')return fail(res,409,'PAYSTACK_PAYMENT_NOT_SUCCESSFUL',payload.message||'Paystack has not confirmed a successful payment.');
      const tx=payload.data;
      if(tx.id==null)return fail(res,409,'PAYSTACK_TRANSACTION_ID_MISSING','Paystack did not return a transaction ID. Contact support before retrying.');
      if(local.data.status==='submitted'&&(!local.data.paystack_transaction_id||String(local.data.paystack_transaction_id)!==String(tx.id)))return fail(res,409,'PAYSTACK_TRANSACTION_MISMATCH','The provider transaction does not match the transaction already recorded for this payment.');
      const quote=await req.supabase.from('group_enterprise_quotes').select('id,request_id,amount_naira,status,expires_at').eq('id',local.data.quote_id).single();if(quote.error)throw quote.error;
      const payerUserId=await resolveGroupBillingPayer(req.supabase,quote.data.request_id);
      if(payerUserId!==req.user.id)return fail(res,403,'GROUP_PAYMENT_ACCESS_DENIED','Only the parent Group Enterprise billing owner can verify this payment.');
      const providerPaidAt=tx.paid_at||tx.paidAt;
      const providerPaidAtMs=providerPaidAt?new Date(providerPaidAt).getTime():NaN;
      const quoteExpiresAtMs=new Date(quote.data.expires_at).getTime();
      if(tx.reference!==p.data.reference||tx.currency!=='NGN'||Number(tx.amount)!==quote.data.amount_naira*100||local.data.amount_naira!==quote.data.amount_naira||String(tx.metadata?.group_quote_id)!==String(quote.data.id)||String(tx.metadata?.request_id)!==String(quote.data.request_id)||String(tx.metadata?.submitted_by)!==String(req.user.id)||tx.metadata?.group_enterprise!==true||tx.metadata?.billing_payer_type!=='parent_group')return fail(res,409,'PAYSTACK_METADATA_MISMATCH','The verified transaction does not match the accepted Group Enterprise quotation.');
      if(quote.data.status!=='accepted'||!Number.isFinite(providerPaidAtMs)||!Number.isFinite(quoteExpiresAtMs)||providerPaidAtMs>quoteExpiresAtMs){
        const rejected=await req.supabase.from('group_enterprise_payment_submissions').update({status:'rejected',paystack_transaction_id:String(tx.id),paid_at:Number.isFinite(providerPaidAtMs)?new Date(providerPaidAtMs).toISOString():null,rejection_reason:'Paystack reported a successful charge outside the accepted quotation validity period. Manual refund/reconciliation is required.'}).eq('id',local.data.id).eq('status','pending').select('id,status').maybeSingle();
        if(rejected.error)throw rejected.error;
        return fail(res,409,'PAYSTACK_PAYMENT_AFTER_QUOTE_EXPIRY','Paystack confirmed the charge, but the quotation was no longer valid at the payment time. The transaction has been flagged for Platform Admin refund/reconciliation.');
      }
      const updated=await req.supabase.from('group_enterprise_payment_submissions').update({status:'submitted',paystack_transaction_id:String(tx.id),paid_at:new Date(providerPaidAtMs).toISOString()}).eq('id',local.data.id).eq('status','pending').select('id,status').maybeSingle();if(updated.error)throw updated.error;
      return res.json({data:{submission:updated.data||{id:local.data.id,status:'submitted'},verifiedByPaystack:true,awaitingPlatformAdminReview:true}});
    }catch(e){next(e);}
  });

  r.post('/payments/submit',async(req,res,next)=>{
    const p=z.object({quoteId:uuid,paymentMethod:z.enum(['bank_transfer','payment_proof']),amountNaira:z.number().int().positive(),paymentReference:z.string().trim().min(4).max(120).optional(),paidAt:z.string().datetime({offset:true}),proofPath:z.string().trim().min(1).max(500).optional()}).strict().safeParse(req.body);
    if(!p.success)return fail(res,400,'INVALID_GROUP_PAYMENT','Provide payment method, amount, date and bank reference or proof path.');
    if(p.data.paymentMethod==='bank_transfer'&&!p.data.paymentReference)return fail(res,400,'BANK_REFERENCE_REQUIRED','Provide the bank transfer reference.');
    if(p.data.paymentMethod==='payment_proof'&&!p.data.proofPath)return fail(res,400,'PAYMENT_PROOF_REQUIRED','Upload payment evidence before submitting.');
    try{
      const quote=await req.supabase.from('group_enterprise_quotes').select('id,request_id,amount_naira,status,expires_at,accepted_payment_methods').eq('id',p.data.quoteId).maybeSingle();
      if(quote.error)throw quote.error;if(!quote.data||quote.data.status!=='accepted'||new Date(quote.data.expires_at).getTime()<=Date.now())return fail(res,409,'GROUP_QUOTE_NOT_PAYABLE','Only an accepted, unexpired quotation can receive payment.');
      const payerUserId=await resolveGroupBillingPayer(req.supabase,quote.data.request_id);
      if(payerUserId!==req.user.id)return fail(res,403,'GROUP_PAYMENT_ACCESS_DENIED','Only the parent Group Enterprise billing owner can submit payment. Subsidiaries are not billed separately.')
      if(!quote.data.accepted_payment_methods.includes(p.data.paymentMethod))return fail(res,409,'PAYMENT_METHOD_NOT_AGREED','The selected payment method is not in the accepted quotation.');
      if(p.data.amountNaira!==quote.data.amount_naira)return fail(res,400,'GROUP_PAYMENT_AMOUNT_MISMATCH','The submitted amount must match the accepted quotation exactly.');
      if(p.data.proofPath){const prefix=`group-enterprise/${p.data.quoteId}/${req.user.id}/`;if(!p.data.proofPath.startsWith(prefix)||p.data.proofPath.includes('..'))return fail(res,400,'INVALID_EVIDENCE_PATH','The uploaded evidence does not belong to this quote and account.');const proof=await req.supabase.storage.from('enterprise-payment-evidence').createSignedUrl(p.data.proofPath,60);if(proof.error)return fail(res,400,'EVIDENCE_UPLOAD_MISSING','The uploaded evidence could not be found. Upload the file again.');}
      const openPayment=await req.supabase.from('group_enterprise_payment_submissions').select('id').eq('quote_id',p.data.quoteId).in('status',['pending','submitted','verified']).maybeSingle();if(openPayment.error)throw openPayment.error;if(openPayment.data)return fail(res,409,'GROUP_PAYMENT_ALREADY_PENDING','A payment is already pending or verified for this quotation.');
      const ins=await req.supabase.from('group_enterprise_payment_submissions').insert({quote_id:p.data.quoteId,submitted_by:req.user.id,payment_method:p.data.paymentMethod,amount_naira:p.data.amountNaira,payment_reference:p.data.paymentReference||null,paid_at:p.data.paidAt,proof_path:p.data.proofPath||null,status:'submitted'}).select('id,status,created_at').single();
      if(ins.error)throw ins.error;return res.status(201).json({data:ins.data});
    }catch(e){next(e);}
  });

  r.post('/admin/groups/status',async(req,res,next)=>{
    const p=z.object({groupId:uuid,status:z.enum(['active','suspended','closed']),note:z.string().trim().min(3).max(1000)}).strict().safeParse(req.body);if(!p.success)return fail(res,400,'INVALID_GROUP_STATUS_CHANGE','Provide a group, status and reason.');
    try{
      if(!await isActiveCreatorAdmin(req.supabase,req.user.id))return fail(res,403,'PLATFORM_ADMIN_REQUIRED','HySmart Platform Admin access is required.');
      const result=await req.supabase.rpc('set_petroleum_group_admin_status',{p_group_id:p.data.groupId,p_actor_user_id:req.user.id,p_status:p.data.status,p_note:p.data.note});
      if(result.error)throw result.error;
      return res.json({data:result.data});
    }catch(e){if(groupRpcError(res,e))return;next(e);}
  });

  r.get('/admin/payments/:paymentId/evidence',async(req,res,next)=>{
    if(!uuid.safeParse(req.params.paymentId).success)return fail(res,400,'INVALID_PAYMENT_ID','Invalid payment submission ID.');
    try{
      if(!await isActiveCreatorAdmin(req.supabase,req.user.id))return fail(res,403,'PLATFORM_ADMIN_REQUIRED','HySmart Platform Admin access is required.');
      const q=await req.supabase.from('group_enterprise_payment_submissions').select('id,proof_path,payment_method').eq('id',req.params.paymentId).maybeSingle();if(q.error)throw q.error;
      if(!q.data||q.data.payment_method!=='payment_proof'||!q.data.proof_path)return fail(res,404,'PAYMENT_EVIDENCE_NOT_FOUND','This payment has no uploaded evidence.');
      const signed=await req.supabase.storage.from('enterprise-payment-evidence').createSignedUrl(q.data.proof_path,180);if(signed.error)throw signed.error;
      return res.json({data:{url:signed.data.signedUrl,expiresIn:180}});
    }catch(e){next(e);}
  });

  r.post('/admin/payments/review',async(req,res,next)=>{
    const p=z.object({paymentId:uuid,decision:z.enum(['verified','rejected']),reason:z.string().trim().max(2000).optional()}).strict().safeParse(req.body);
    if(!p.success||(p.data.decision==='rejected'&&!p.data.reason))return fail(res,400,'INVALID_GROUP_PAYMENT_REVIEW','Provide a payment decision and a reason when rejecting.');
    try{
      if(!await isActiveCreatorAdmin(req.supabase,req.user.id))return fail(res,403,'PLATFORM_ADMIN_REQUIRED','HySmart Platform Admin access is required.');
      const existing=await req.supabase.from('group_enterprise_payment_submissions')
        .select('id,quote_id,payment_method,paystack_transaction_id,status')
        .eq('id',p.data.paymentId).maybeSingle();
      if(existing.error)throw existing.error;
      if(!existing.data||existing.data.status!=='submitted')
        return fail(res,409,'GROUP_PAYMENT_NOT_REVIEWABLE','Only submitted payments that have completed the required payment checks can be reviewed.');
      if(existing.data.payment_method==='paystack'&&!existing.data.paystack_transaction_id)
        return fail(res,409,'PAYSTACK_VERIFICATION_REQUIRED','Paystack must confirm this transaction before Platform Admin review.');
      const q=await req.supabase.from('group_enterprise_payment_submissions')
        .update({status:p.data.decision,rejection_reason:p.data.decision==='rejected'?p.data.reason:null,reviewed_by:req.user.id,reviewed_at:new Date().toISOString()})
        .eq('id',p.data.paymentId).eq('status','submitted')
        .select('id,quote_id,status').maybeSingle();
      if(q.error)throw q.error;
      if(!q.data)return fail(res,409,'GROUP_PAYMENT_NOT_REVIEWABLE','This payment has already been reviewed.');
      // The database trigger settles the accepted quote and its consolidated parent invoice atomically when this payment becomes verified.
      return res.json({data:q.data});
    }catch(e){next(e);}
  });

  r.post('/admin/activate',async(req,res,next)=>{
    const p=z.object({quoteId:uuid}).strict().safeParse(req.body);if(!p.success)return fail(res,400,'INVALID_GROUP_ACTIVATION','Provide a valid quotation ID.');
    try{
      if(!await isActiveCreatorAdmin(req.supabase,req.user.id))return fail(res,403,'PLATFORM_ADMIN_REQUIRED','HySmart Platform Admin access is required.');
      const result=await req.supabase.rpc('activate_group_enterprise_quote',{p_quote_id:p.data.quoteId,p_actor_user_id:req.user.id,p_period_start:new Date().toISOString()});
      if(result.error)throw result.error;return res.status(result.data?.alreadyProcessed?200:201).json({data:result.data});
    }catch(e){if(groupRpcError(res,e))return;next(e);}
  });

  r.post('/members/invite',async(req,res,next)=>{
    const p=z.object({groupId:uuid,email:z.string().email().max(320),role:z.enum(['GROUP_DIRECTOR','GROUP_EXECUTIVE','GROUP_FINANCE']),companyScopeIds:z.array(uuid).max(100).default([])}).strict().safeParse(req.body);
    if(!p.success)return fail(res,400,'INVALID_GROUP_INVITATION','Provide a valid email, group role and optional company scope.');
    try{
      const member=await groupMembership(req.supabase,req.user.id,p.data.groupId);if(!isLeader(member))return fail(res,403,'GROUP_LEADER_REQUIRED','Only Group Owner/Director can invite group executives.');
      const groupAccess=await req.supabase.from('petroleum_groups').select('status').eq('id',p.data.groupId).single();if(groupAccess.error)throw groupAccess.error;const groupPlan=await req.supabase.from('petroleum_group_subscriptions').select('status,current_period_end').eq('group_id',p.data.groupId).maybeSingle();if(groupPlan.error)throw groupPlan.error;if(groupAccess.data.status!=='active'||groupPlan.data?.status!=='active'||!groupPlan.data.current_period_end||new Date(groupPlan.data.current_period_end).getTime()<=Date.now())return fail(res,409,'GROUP_SUBSCRIPTION_INACTIVE','An active Group Enterprise subscription is required to invite group members.');
      if(p.data.role==='GROUP_DIRECTOR'&&member.role!=='GROUP_OWNER')return fail(res,403,'GROUP_DIRECTOR_INVITE_DENIED','Only the Group Owner can appoint another Group Director.');
      const linked=await req.supabase.from('petroleum_group_companies').select('company_id').eq('group_id',p.data.groupId).eq('status','active');if(linked.error)throw linked.error;
      const linkedIds=new Set((linked.data||[]).map(x=>x.company_id));
      if(p.data.companyScopeIds.some(id=>!linkedIds.has(id)))return fail(res,400,'INVALID_GROUP_COMPANY_SCOPE','Every assigned company must already be linked to this group.');
      if(['GROUP_EXECUTIVE','GROUP_FINANCE'].includes(p.data.role)&&p.data.companyScopeIds.length===0)return fail(res,400,'GROUP_SCOPE_REQUIRED','Group Executive and Group Finance roles must have at least one explicit company scope.');
      const users=await req.supabase.auth.admin.listUsers({page:1,perPage:1000});if(users.error)throw users.error;
      let target=(users.data?.users||[]).find(u=>String(u.email||'').toLowerCase()===p.data.email.toLowerCase());
      if(!target){const invited=await req.supabase.auth.admin.inviteUserByEmail(p.data.email,{data:{hysmart_group_invite:p.data.groupId}});if(invited.error)throw invited.error;target=invited.data.user;}
      if(!target?.id)return fail(res,502,'GROUP_INVITATION_FAILED','The invitation account could not be created or located.');
      const existing=await req.supabase.from('petroleum_group_members').select('user_id,status').eq('group_id',p.data.groupId).eq('user_id',target.id).maybeSingle();if(existing.error)throw existing.error;
      if(existing.data?.status==='active')return fail(res,409,'GROUP_MEMBER_ALREADY_ACTIVE','This user is already an active member of the group.');
      const invitation=await req.supabase.from('petroleum_group_member_invitations').upsert({group_id:p.data.groupId,invited_email:p.data.email.toLowerCase(),invited_user_id:target.id,role:p.data.role,company_scope_ids:p.data.companyScopeIds,invited_by:req.user.id,status:'pending',created_at:new Date().toISOString(),responded_at:null},{onConflict:'group_id,invited_email'}).select('id,group_id,invited_email,role,company_scope_ids,status').single();if(invitation.error)throw invitation.error;
      await req.supabase.from('petroleum_group_members').upsert({group_id:p.data.groupId,user_id:target.id,role:p.data.role,status:'invited',company_scope_ids:p.data.companyScopeIds,invited_by:req.user.id},{onConflict:'group_id,user_id'});
      await req.supabase.from('petroleum_group_audit_events').insert({group_id:p.data.groupId,actor_user_id:req.user.id,action:'GROUP_MEMBER_INVITED',entity_type:'group_member_invitation',entity_id:invitation.data.id,metadata:{email:p.data.email,role:p.data.role,companyScopeIds:p.data.companyScopeIds}});
      return res.status(201).json({data:invitation.data});
    }catch(e){next(e);}
  });

  r.get('/invitations',async(req,res,next)=>{
    try{const q=await req.supabase.from('petroleum_group_member_invitations').select('id,group_id,invited_email,role,company_scope_ids,status,created_at,petroleum_groups(name)').eq('invited_user_id',req.user.id).eq('status','pending').order('created_at',{ascending:false});if(q.error)throw q.error;return res.json({data:{invitations:q.data||[]}});}catch(e){next(e);}
  });

  r.post('/invitations/respond',async(req,res,next)=>{
    const p=z.object({invitationId:uuid,decision:z.enum(['accepted','declined'])}).strict().safeParse(req.body);if(!p.success)return fail(res,400,'INVALID_GROUP_INVITATION_RESPONSE','Provide a valid invitation decision.');
    try{
      const q=await req.supabase.from('petroleum_group_member_invitations').select('*').eq('id',p.data.invitationId).eq('invited_user_id',req.user.id).eq('status','pending').maybeSingle();if(q.error)throw q.error;if(!q.data)return fail(res,404,'GROUP_INVITATION_NOT_FOUND','No pending invitation was found for this account.');
      const email=String(req.user.email||'').toLowerCase();if(email!==String(q.data.invited_email).toLowerCase())return fail(res,403,'GROUP_INVITATION_EMAIL_MISMATCH','Sign in with the invited email address to respond.');
      const now=new Date().toISOString();
      if(p.data.decision==='accepted'){
        const group=await req.supabase.from('petroleum_groups').select('status').eq('id',q.data.group_id).single();if(group.error)throw group.error;if(group.data.status!=='active')return fail(res,409,'GROUP_NOT_ACTIVE','The Group Enterprise workspace is not active.');
        const member=await req.supabase.from('petroleum_group_members').upsert({group_id:q.data.group_id,user_id:req.user.id,role:q.data.role,status:'active',company_scope_ids:q.data.company_scope_ids,invited_by:q.data.invited_by,updated_at:now},{onConflict:'group_id,user_id'}).select('group_id,role,status,company_scope_ids').single();if(member.error)throw member.error;
      }else{await req.supabase.from('petroleum_group_members').update({status:'removed',updated_at:now}).eq('group_id',q.data.group_id).eq('user_id',req.user.id);}
      const updated=await req.supabase.from('petroleum_group_member_invitations').update({status:p.data.decision,responded_at:now}).eq('id',q.data.id).select('id,status').single();if(updated.error)throw updated.error;
      await req.supabase.from('petroleum_group_audit_events').insert({group_id:q.data.group_id,actor_user_id:req.user.id,action:p.data.decision==='accepted'?'GROUP_MEMBER_ACCEPTED':'GROUP_MEMBER_DECLINED',entity_type:'group_member_invitation',entity_id:q.data.id,metadata:{role:q.data.role,companyScopeIds:q.data.company_scope_ids}});
      return res.json({data:updated.data});
    }catch(e){next(e);}
  });

  // Minimal, group-scoped company discovery. Only active group leaders can search;
  // results contain names/IDs only and never expose operational or financial data.
  r.get('/companies/search',async(req,res,next)=>{
    const p=z.object({groupId:uuid,q:z.string().trim().min(3).max(100)}).safeParse(req.query);
    if(!p.success)return fail(res,400,'INVALID_COMPANY_SEARCH','Provide a valid group and at least three characters of the company name.');
    try{
      const member=await groupMembership(req.supabase,req.user.id,p.data.groupId);
      if(!isLeader(member))return fail(res,403,'GROUP_LEADER_REQUIRED','Only Group Owner/Director can search for companies to invite.');
      const subscription=await req.supabase.from('petroleum_group_subscriptions').select('status,current_period_end').eq('group_id',p.data.groupId).maybeSingle();
      if(subscription.error)throw subscription.error;
      if(!subscription.data||subscription.data.status!=='active'||new Date(subscription.data.current_period_end).getTime()<=Date.now())return fail(res,409,'GROUP_SUBSCRIPTION_INACTIVE','An active Group Enterprise subscription is required.');
      const safeTerm=p.data.q.replace(/[%,_\\]/g,' ').replace(/\s+/g,' ').trim();
      if(safeTerm.length<3)return fail(res,400,'INVALID_COMPANY_SEARCH','Search text must contain at least three usable characters.');
      const companies=await req.supabase.from('companies').select('id,name').ilike('name',`%${safeTerm}%`).order('name').limit(30);
      if(companies.error)throw companies.error;
      const candidateIds=(companies.data||[]).map(c=>c.id);
      if(!candidateIds.length)return res.json({data:{companies:[]}});
      const linked=await req.supabase.from('petroleum_group_companies').select('company_id').in('company_id',candidateIds);
      if(linked.error)throw linked.error;
      const linkedIds=new Set((linked.data||[]).map(x=>x.company_id));
      const eligible=(companies.data||[]).filter(c=>!linkedIds.has(c.id)).slice(0,15).map(c=>({id:c.id,name:c.name}));
      return res.json({data:{companies:eligible}});
    }catch(e){next(e);}
  });

  r.post('/companies/link-request',async(req,res,next)=>{
    const p=z.object({groupId:uuid,companyId:uuid,stationLimit:z.number().int().min(1).max(5000)}).strict().safeParse(req.body);if(!p.success)return fail(res,400,'INVALID_GROUP_LINK_REQUEST','Provide group, company and station allocation.');
    try{
      const member=await groupMembership(req.supabase,req.user.id,p.data.groupId);if(!isLeader(member))return fail(res,403,'GROUP_LEADER_REQUIRED','Only Group Owner/Director can request company links.');
      const [sub,company,existing]=await Promise.all([
        req.supabase.from('petroleum_group_subscriptions').select('status,company_limit,station_limit,current_period_end').eq('group_id',p.data.groupId).maybeSingle(),
        req.supabase.from('companies').select('id,name').eq('id',p.data.companyId).maybeSingle(),
        req.supabase.from('petroleum_group_companies').select('id').eq('company_id',p.data.companyId).maybeSingle(),
      ]);for(const x of [sub,company,existing])if(x.error)throw x.error;
      if(!sub.data||sub.data.status!=='active'||new Date(sub.data.current_period_end).getTime()<=Date.now())return fail(res,409,'GROUP_SUBSCRIPTION_INACTIVE','An active Group Enterprise subscription is required.');
      if(!company.data)return fail(res,404,'COMPANY_NOT_FOUND','Company not found.');if(existing.data)return fail(res,409,'COMPANY_ALREADY_LINKED','This company is already linked to a group.');
      // The requesting group leader may be a company leader too, but company consent must come from an existing active owner/director account.
      const owner=await req.supabase.from('company_members').select('user_id').eq('company_id',p.data.companyId).eq('status','active').in('role',['COMPANY_OWNER','COMPANY_DIRECTOR']).limit(1).maybeSingle();
      if(owner.error)throw owner.error;if(!owner.data)return fail(res,409,'COMPANY_OWNER_NOT_FOUND','The target company has no active Owner/Director to approve the link.');
      if(p.data.stationLimit>sub.data.station_limit)return fail(res,400,'ALLOCATION_EXCEEDS_GROUP_CAPACITY','The company allocation cannot exceed total group station capacity.');
      const ins=await req.supabase.from('petroleum_group_company_link_requests').upsert({group_id:p.data.groupId,company_id:p.data.companyId,requested_by:req.user.id,company_owner_user_id:owner.data.user_id,station_limit:p.data.stationLimit,status:'pending',response_note:null,responded_at:null},{onConflict:'group_id,company_id'}).select('id,status').single();
      if(ins.error)throw ins.error;
      const leaders=await req.supabase.from('company_members').select('user_id').eq('company_id',p.data.companyId).eq('status','active').in('role',['COMPANY_OWNER','COMPANY_DIRECTOR']);
      if(leaders.error)throw leaders.error;
      const groupName=await req.supabase.from('petroleum_groups').select('name').eq('id',p.data.groupId).single();if(groupName.error)throw groupName.error;
      if((leaders.data||[]).length)await req.supabase.from('notification_inbox').upsert((leaders.data||[]).map(x=>({user_id:x.user_id,company_id:p.data.companyId,fingerprint:`group-link:${ins.data.id}`,title:'Petroleum group link approval required',message:`${groupName.data.name} has requested to link this company with an allocation of ${p.data.stationLimit} station(s). Review the request in Group Enterprise before any company data is shared.`,severity:'info',notification_type:'company',action_path:'/group-enterprise'})),{onConflict:'user_id,fingerprint',ignoreDuplicates:true});
      return res.status(201).json({data:ins.data});
    }catch(e){next(e);}
  });

  r.get('/company-link-requests',async(req,res,next)=>{
    try{const leadership=await companyLeadership(req.supabase,req.user.id);const ids=leadership.map(x=>x.company_id);if(!ids.length)return res.json({data:{requests:[]}});const q=await req.supabase.from('petroleum_group_company_link_requests').select('id,group_id,company_id,requested_by,station_limit,status,response_note,created_at,petroleum_groups(name),companies(name)').in('company_id',ids).eq('status','pending').order('created_at',{ascending:false});if(q.error)throw q.error;return res.json({data:{requests:q.data||[]}});}catch(e){next(e);}
  });

  r.post('/company-link-requests/respond',async(req,res,next)=>{
    const p=z.object({requestId:uuid,decision:z.enum(['approved','rejected']),note:z.string().trim().max(1000).optional()}).strict().safeParse(req.body);if(!p.success)return fail(res,400,'INVALID_LINK_RESPONSE','Provide a link decision.');
    try{
      const q=await req.supabase.from('petroleum_group_company_link_requests').select('*').eq('id',p.data.requestId).eq('status','pending').maybeSingle();if(q.error)throw q.error;if(!q.data)return fail(res,404,'LINK_REQUEST_NOT_FOUND','No pending link request was found for this company.');
      const leadership=await companyLeadership(req.supabase,req.user.id,q.data.company_id);if(!leadership.length)return fail(res,403,'COMPANY_OWNER_REQUIRED','Only the existing Company Owner/Director can consent to this link.');
      if(p.data.decision==='rejected'){const u=await req.supabase.from('petroleum_group_company_link_requests').update({status:'rejected',response_note:p.data.note||null,responded_at:new Date().toISOString()}).eq('id',q.data.id).select('id,status').single();if(u.error)throw u.error;const audit=await req.supabase.from('petroleum_group_audit_events').insert({group_id:q.data.group_id,actor_user_id:req.user.id,action:'COMPANY_LINK_REJECTED',entity_type:'company',entity_id:q.data.company_id,metadata:{linkRequestId:q.data.id,note:p.data.note||null}});if(audit.error)throw audit.error;return res.json({data:u.data});}
      const approved=await req.supabase.rpc('approve_petroleum_group_company_link_request',{p_request_id:q.data.id,p_actor_user_id:req.user.id,p_response_note:p.data.note||null});
      if(approved.error)throw approved.error;
      return res.status(201).json({data:approved.data});
    }catch(e){if(groupRpcError(res,e))return;next(e);}
  });

  r.get('/:groupId/reports',async(req,res,next)=>{
    if(!uuid.safeParse(req.params.groupId).success)return fail(res,400,'INVALID_GROUP_ID','Invalid group ID.');
    const p=z.object({period:z.enum(['daily','weekly','monthly']).default('daily'),date:z.string().regex(/^\d{4}-\d{2}-\d{2}$/)}).safeParse(req.query);
    if(!p.success)return fail(res,400,'INVALID_GROUP_REPORT_RANGE','Provide a valid daily, weekly or monthly period and date.');
    try{
      const member=await groupMembership(req.supabase,req.user.id,req.params.groupId);if(!member)return fail(res,403,'GROUP_ACCESS_DENIED','You are not an active member of this group.');
      const groupState=await req.supabase.from('petroleum_groups').select('status').eq('id',req.params.groupId).single();if(groupState.error)throw groupState.error;if(groupState.data.status==='closed')return fail(res,410,'GROUP_CLOSED','This Group Enterprise workspace is closed.');
      const selected=new Date(`${p.data.date}T00:00:00.000Z`);if(!Number.isFinite(selected.getTime())||selected.toISOString().slice(0,10)!==p.data.date)return fail(res,400,'INVALID_GROUP_REPORT_DATE','Choose a valid report date.');
      let from=new Date(selected);let to=new Date(selected);
      if(p.data.period==='weekly'){const day=(selected.getUTCDay()+6)%7;from.setUTCDate(selected.getUTCDate()-day);to.setUTCDate(from.getUTCDate()+6);}
      if(p.data.period==='monthly'){from=new Date(Date.UTC(selected.getUTCFullYear(),selected.getUTCMonth(),1));to=new Date(Date.UTC(selected.getUTCFullYear(),selected.getUTCMonth()+1,0));}
      const result=await req.supabase.rpc('get_petroleum_group_operational_report',{p_group_id:req.params.groupId,p_user_id:req.user.id,p_from_date:from.toISOString().slice(0,10),p_to_date:to.toISOString().slice(0,10)});
      if(result.error)throw result.error;
      const audit=await req.supabase.from('petroleum_group_audit_events').insert({group_id:req.params.groupId,actor_user_id:req.user.id,action:'GROUP_REPORT_VIEWED',entity_type:'group_report',entity_id:req.params.groupId,metadata:{period:p.data.period,fromDate:from.toISOString().slice(0,10),toDate:to.toISOString().slice(0,10),visibleCompanies:(result.data?.companies||[]).map(c=>c.companyId)}});if(audit.error)throw audit.error;
      return res.json({data:{...result.data,period:p.data.period}});
    }catch(e){next(e);}
  });

  // Group-level exception visibility is read-only; remediation remains in the source company workflow.
  r.get('/:groupId/alert-policy',async(req,res,next)=>{
    if(!uuid.safeParse(req.params.groupId).success)return fail(res,400,'INVALID_GROUP_ID','Invalid group ID.');
    try{
      const member=await groupMembership(req.supabase,req.user.id,req.params.groupId);if(!member)return fail(res,403,'GROUP_ACCESS_DENIED','You are not an active member of this group.');
      const q=await req.supabase.from('petroleum_group_alert_policies').select('group_id,enabled,minimum_severity,notify_in_app,escalation_delays_minutes,updated_at').eq('group_id',req.params.groupId).maybeSingle();if(q.error)throw q.error;
      return res.json({data:{policy:q.data||{group_id:req.params.groupId,enabled:true,minimum_severity:'warning',notify_in_app:true,escalation_delays_minutes:[60,240,1440],updated_at:null},canManage:isLeader(member)}});
    }catch(e){next(e);}
  });

  r.put('/:groupId/alert-policy',async(req,res,next)=>{
    if(!uuid.safeParse(req.params.groupId).success)return fail(res,400,'INVALID_GROUP_ID','Invalid group ID.');
    const p=z.object({enabled:z.boolean(),minimumSeverity:z.enum(['info','warning','critical']),notifyInApp:z.boolean(),escalationDelaysMinutes:z.array(z.number().int().min(5).max(10080)).length(3).refine(v=>v[0]<=v[1]&&v[1]<=v[2])}).strict().safeParse(req.body);
    if(!p.success)return fail(res,400,'INVALID_GROUP_ALERT_POLICY','Provide a valid alert policy and three escalation delays between 5 minutes and 7 days.');
    try{
      const member=await groupMembership(req.supabase,req.user.id,req.params.groupId);if(!isLeader(member))return fail(res,403,'GROUP_LEADER_REQUIRED','Only Group Owner/Director can change Group Enterprise alert policies.');
      const group=await req.supabase.from('petroleum_groups').select('status').eq('id',req.params.groupId).single();if(group.error)throw group.error;if(group.data.status!=='active')return fail(res,409,'GROUP_NOT_ACTIVE','Alert policies can only be configured for an active Group Enterprise workspace.');
      const saved=await req.supabase.from('petroleum_group_alert_policies').upsert({group_id:req.params.groupId,enabled:p.data.enabled,minimum_severity:p.data.minimumSeverity,notify_in_app:p.data.notifyInApp,escalation_delays_minutes:p.data.escalationDelaysMinutes,updated_by:req.user.id,updated_at:new Date().toISOString()},{onConflict:'group_id'}).select('group_id,enabled,minimum_severity,notify_in_app,escalation_delays_minutes,updated_at').single();if(saved.error)throw saved.error;
      const audit=await req.supabase.from('petroleum_group_audit_events').insert({group_id:req.params.groupId,actor_user_id:req.user.id,action:'GROUP_ALERT_POLICY_UPDATED',entity_type:'group_alert_policy',entity_id:req.params.groupId,metadata:{enabled:saved.data.enabled,minimumSeverity:saved.data.minimum_severity,notifyInApp:saved.data.notify_in_app,escalationDelaysMinutes:saved.data.escalation_delays_minutes}});if(audit.error)throw audit.error;
      return res.json({data:{policy:saved.data,canManage:true}});
    }catch(e){next(e);}
  });

  r.get('/:groupId/alerts',async(req,res,next)=>{
    if(!uuid.safeParse(req.params.groupId).success)return fail(res,400,'INVALID_GROUP_ID','Invalid group ID.');
    const p=z.object({from:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),to:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),severity:z.enum(['all','info','warning','critical']).default('all'),status:z.enum(['all','open','acknowledged','resolved','dismissed']).default('open')}).strict().safeParse(req.query);
    if(!p.success)return fail(res,400,'INVALID_GROUP_ALERT_FILTER','Choose a valid date range, severity and status.');
    try{
      const member=await groupMembership(req.supabase,req.user.id,req.params.groupId);
      if(!member)return fail(res,403,'GROUP_ACCESS_DENIED','You are not an active member of this group.');
      const group=await req.supabase.from('petroleum_groups').select('status').eq('id',req.params.groupId).single();
      if(group.error)throw group.error;if(group.data.status==='closed')return fail(res,410,'GROUP_CLOSED','This Group Enterprise workspace is closed.');
      const from=new Date(`${p.data.from}T00:00:00.000Z`),to=new Date(`${p.data.to}T00:00:00.000Z`);
      if(!Number.isFinite(from.getTime())||!Number.isFinite(to.getTime())||from.toISOString().slice(0,10)!==p.data.from||to.toISOString().slice(0,10)!==p.data.to||to<from||(to-from)>366*86400000)return fail(res,400,'INVALID_GROUP_ALERT_RANGE','The alert range must be valid and no longer than 367 calendar days.');
      const links=await req.supabase.from('petroleum_group_companies').select('company_id').eq('group_id',req.params.groupId).eq('status','active');if(links.error)throw links.error;
      const companyIds=(links.data||[]).map(x=>x.company_id).filter(id=>canSeeCompany(member,id));
      if(!companyIds.length)return res.json({data:{from:p.data.from,to:p.data.to,alerts:[],summary:{total:0,critical:0,warning:0,info:0,open:0},readOnly:true}});
      let q=req.supabase.from('operational_anomaly_cases').select('id,company_id,station_id,fingerprint,anomaly_type,severity,title,description,source_table,source_id,status,occurrence_count,first_seen_at,last_seen_at,escalation_level,next_escalation_at,assigned_to,resolution_note,resolved_at,created_at,updated_at,stations(name)').in('company_id',companyIds).gte('last_seen_at',`${p.data.from}T00:00:00.000Z`).lt('last_seen_at',`${new Date(to.getTime()+86400000).toISOString().slice(0,10)}T00:00:00.000Z`).order('last_seen_at',{ascending:false}).limit(500);
      if(p.data.severity!=='all')q=q.eq('severity',p.data.severity);
      if(p.data.status!=='all')q=q.eq('status',p.data.status);
      const result=await q;if(result.error)throw result.error;
      const names=await req.supabase.from('companies').select('id,name').in('id',companyIds);if(names.error)throw names.error;
      const companyNames=new Map((names.data||[]).map(x=>[x.id,x.name]));
      const anomalyIds=(result.data||[]).map(x=>x.id);let groupSchedules=[];
      if(anomalyIds.length){const schedules=await req.supabase.from('petroleum_group_anomaly_escalations').select('anomaly_case_id,escalation_level,next_escalation_at,last_escalated_at').eq('group_id',req.params.groupId).in('anomaly_case_id',anomalyIds);if(schedules.error)throw schedules.error;groupSchedules=schedules.data||[];}
      const scheduleByCase=new Map(groupSchedules.map(x=>[x.anomaly_case_id,x]));
      const alerts=(result.data||[]).map(x=>{const schedule=scheduleByCase.get(x.id);return {...x,company_name:companyNames.get(x.company_id)||'Company',station_name:x.stations?.name||'Station',group_escalation_level:schedule?.escalation_level??0,group_next_escalation_at:schedule?.next_escalation_at||null,group_last_escalated_at:schedule?.last_escalated_at||null};});
      const summary={total:alerts.length,critical:alerts.filter(x=>x.severity==='critical').length,warning:alerts.filter(x=>x.severity==='warning').length,info:alerts.filter(x=>x.severity==='info').length,open:alerts.filter(x=>x.status==='open').length};
      const audit=await req.supabase.from('petroleum_group_audit_events').insert({group_id:req.params.groupId,actor_user_id:req.user.id,action:'GROUP_ALERTS_VIEWED',entity_type:'group_alert_feed',entity_id:req.params.groupId,metadata:{from:p.data.from,to:p.data.to,severity:p.data.severity,status:p.data.status,visibleCompanies:companyIds,returned:alerts.length}});if(audit.error)throw audit.error;
      return res.json({data:{from:p.data.from,to:p.data.to,alerts,summary,readOnly:true,limit:500}});
    }catch(e){next(e);}
  });


  // Group equipment performance is read-only and derives only from approved meter readings.
  r.get('/:groupId/equipment-performance',async(req,res,next)=>{
    if(!uuid.safeParse(req.params.groupId).success)return fail(res,400,'INVALID_GROUP_ID','Invalid group ID.');
    const p=z.object({from:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),to:z.string().regex(/^\d{4}-\d{2}-\d{2}$/)}).strict().safeParse(req.query);
    if(!p.success)return fail(res,400,'INVALID_EQUIPMENT_REPORT_RANGE','Provide valid from and to dates.');
    try{
      const member=await groupMembership(req.supabase,req.user.id,req.params.groupId);
      if(!member)return fail(res,403,'GROUP_ACCESS_DENIED','You are not an active member of this group.');
      const from=new Date(`${p.data.from}T00:00:00.000Z`),to=new Date(`${p.data.to}T00:00:00.000Z`);
      if(!Number.isFinite(from.getTime())||!Number.isFinite(to.getTime())||from.toISOString().slice(0,10)!==p.data.from||to.toISOString().slice(0,10)!==p.data.to||to<from||(to-from)>366*86400000)return fail(res,400,'INVALID_EQUIPMENT_REPORT_RANGE','The equipment performance range must be valid and no longer than 367 calendar days.');
      const group=await req.supabase.from('petroleum_groups').select('status').eq('id',req.params.groupId).single();
      if(group.error)throw group.error;if(group.data.status==='closed')return fail(res,410,'GROUP_CLOSED','This Group Enterprise workspace is closed.');
      const result=await req.supabase.rpc('get_petroleum_group_equipment_performance',{p_group_id:req.params.groupId,p_user_id:req.user.id,p_from_date:p.data.from,p_to_date:p.data.to});
      if(result.error)throw result.error;
      const audit=await req.supabase.from('petroleum_group_audit_events').insert({group_id:req.params.groupId,actor_user_id:req.user.id,action:'GROUP_EQUIPMENT_PERFORMANCE_VIEWED',entity_type:'group_equipment_performance',entity_id:req.params.groupId,metadata:{from:p.data.from,to:p.data.to,stationRows:result.data?.stations?.length||0,equipmentRows:result.data?.equipment?.length||0}});
      if(audit.error)throw audit.error;
      return res.json({data:result.data});
    }catch(e){if(groupRpcError(res,e))return;next(e);}
  });

  r.get('/:groupId/overview',async(req,res,next)=>{
    if(!uuid.safeParse(req.params.groupId).success)return fail(res,400,'INVALID_GROUP_ID','Invalid group ID.');
    try{
      const member=await groupMembership(req.supabase,req.user.id,req.params.groupId);if(!member)return fail(res,403,'GROUP_ACCESS_DENIED','You are not an active member of this group.');
      const links=await req.supabase.from('petroleum_group_companies').select('id,company_id,station_limit,companies(id,name,currency)').eq('group_id',req.params.groupId).eq('status','active');if(links.error)throw links.error;
      const visible=(links.data||[]).filter(x=>canSeeCompany(member,x.company_id));
      const rows=await Promise.all(visible.map(async link=>{
        const [stations,sub]=await Promise.all([
          req.supabase.from('stations').select('id,name,status,created_at').eq('company_id',link.company_id).order('created_at',{ascending:true}),
          req.supabase.from('company_subscriptions').select('plan,status,current_period_end').eq('company_id',link.company_id).maybeSingle(),
        ]);if(stations.error)throw stations.error;if(sub.error)throw sub.error;
        return {companyId:link.company_id,companyName:link.companies?.name||'Company',currency:link.companies?.currency||'NGN',allocatedStations:link.station_limit,activeStations:(stations.data||[]).filter(s=>s.status==='active').length,stations:stations.data||[],subscription:sub.data||null};
      }));
      const group=await req.supabase.from('petroleum_groups').select('id,name,legal_name,status,created_at,billing_model').eq('id',req.params.groupId).single();if(group.error)throw group.error;
      const subscription=await req.supabase.from('petroleum_group_subscriptions').select('status,amount_naira,company_limit,station_limit,current_period_start,current_period_end,billing_payer_type').eq('group_id',req.params.groupId).maybeSingle();if(subscription.error)throw subscription.error;
      const audit=await req.supabase.from('petroleum_group_audit_events').insert({group_id:req.params.groupId,actor_user_id:req.user.id,action:'GROUP_OVERVIEW_VIEWED',entity_type:'group_overview',entity_id:req.params.groupId,metadata:{visibleCompanies:visible.map(x=>x.company_id)}});if(audit.error)throw audit.error;
      return res.json({data:{group:group.data,subscription:subscription.data,companies:rows,summary:{visibleCompanies:rows.length,activeStations:rows.reduce((n,x)=>n+x.activeStations,0),allocatedStations:rows.reduce((n,x)=>n+x.allocatedStations,0),companyLimit:subscription.data?.company_limit||0,stationLimit:subscription.data?.station_limit||0},reportingMode:'operational-counts-only; company financials remain in each company currency and are not consolidated or converted'}});
    }catch(e){next(e);}
  });


  // Deployment management is a separate post-activation delivery workflow.
  r.get('/admin/deployments',async(req,res,next)=>{
    try{
      if(!await isActiveCreatorAdmin(req.supabase,req.user.id))return fail(res,403,'PLATFORM_ADMIN_REQUIRED','HySmart Platform Admin access is required.');
      const q=await req.supabase.from('petroleum_group_deployments').select('*,petroleum_groups(id,name,legal_name,status),petroleum_group_deployment_milestones(*)').order('updated_at',{ascending:false});
      if(q.error)throw q.error;
      return res.json({data:{deployments:q.data||[]}});
    }catch(e){next(e);}
  });

  r.post('/admin/deployments',async(req,res,next)=>{
    const p=z.object({groupId:uuid,contractingEntity:z.string().trim().max(180).optional(),contractReference:z.string().trim().max(100).optional(),implementationOwner:z.string().trim().max(180).optional(),targetGoLiveDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),scopeNotes:z.string().trim().max(5000).optional()}).strict().safeParse(req.body);
    if(!p.success)return fail(res,400,'INVALID_GROUP_DEPLOYMENT','Provide a valid group and deployment details.');
    try{
      if(!await isActiveCreatorAdmin(req.supabase,req.user.id))return fail(res,403,'PLATFORM_ADMIN_REQUIRED','HySmart Platform Admin access is required.');
      const q=await req.supabase.rpc('create_petroleum_group_deployment',{p_group_id:p.data.groupId,p_actor_user_id:req.user.id,p_contracting_entity:p.data.contractingEntity||null,p_contract_reference:p.data.contractReference||null,p_implementation_owner:p.data.implementationOwner||null,p_target_go_live_date:p.data.targetGoLiveDate||null,p_scope_notes:p.data.scopeNotes||null});
      if(q.error)throw q.error;
      await req.supabase.from('petroleum_group_audit_events').insert({group_id:p.data.groupId,actor_user_id:req.user.id,action:'GROUP_DEPLOYMENT_CREATED_OR_UPDATED',entity_type:'deployment',entity_id:q.data.deploymentId,metadata:{targetGoLiveDate:p.data.targetGoLiveDate||null}});
      return res.status(201).json({data:q.data});
    }catch(e){if(groupRpcError(res,e))return;next(e);}
  });

  r.post('/admin/deployments/milestones',async(req,res,next)=>{
    const p=z.object({milestoneId:uuid,status:z.enum(['not_started','in_progress','blocked','completed']),notes:z.string().trim().max(3000).optional(),evidenceReference:z.string().trim().max(500).optional(),dueDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional()}).strict().safeParse(req.body);
    if(!p.success)return fail(res,400,'INVALID_DEPLOYMENT_MILESTONE','Provide a valid milestone update.');
    try{
      if(!await isActiveCreatorAdmin(req.supabase,req.user.id))return fail(res,403,'PLATFORM_ADMIN_REQUIRED','HySmart Platform Admin access is required.');
      const current=await req.supabase.from('petroleum_group_deployment_milestones').select('id,deployment_id,petroleum_group_deployments(group_id)').eq('id',p.data.milestoneId).maybeSingle();
      if(current.error)throw current.error;if(!current.data)return fail(res,404,'DEPLOYMENT_MILESTONE_NOT_FOUND','Deployment milestone not found.');
      const patch={status:p.data.status,notes:p.data.notes??null,evidence_reference:p.data.evidenceReference??null,due_date:p.data.dueDate??null,updated_at:new Date().toISOString(),completed_by:p.data.status==='completed'?req.user.id:null,completed_at:p.data.status==='completed'?new Date().toISOString():null};
      const updated=await req.supabase.from('petroleum_group_deployment_milestones').update(patch).eq('id',p.data.milestoneId).select('*').single();if(updated.error)throw updated.error;
      const allMilestones=await req.supabase.from('petroleum_group_deployment_milestones').select('milestone_code,status').eq('deployment_id',current.data.deployment_id);if(allMilestones.error)throw allMilestones.error;
      const items=allMilestones.data||[];const blocked=items.some(x=>x.status==='blocked');const implementation=items.filter(x=>x.milestone_code!=='customer_acceptance');const testing=items.find(x=>x.milestone_code==='end_to_end_testing');const scope=items.find(x=>x.milestone_code==='contract_scope');const nextStatus=blocked?'on_hold':implementation.every(x=>x.status==='completed')?'customer_acceptance':testing&&['in_progress','completed'].includes(testing.status)?'validation':scope?.status==='completed'?'onboarding':'planning';
      const deploymentUpdate=await req.supabase.from('petroleum_group_deployments').update({deployment_status:nextStatus,updated_at:new Date().toISOString()}).eq('id',current.data.deployment_id);if(deploymentUpdate.error)throw deploymentUpdate.error;
      await req.supabase.from('petroleum_group_audit_events').insert({group_id:current.data.petroleum_group_deployments.group_id,actor_user_id:req.user.id,action:'GROUP_DEPLOYMENT_MILESTONE_UPDATED',entity_type:'deployment_milestone',entity_id:p.data.milestoneId,metadata:{status:p.data.status}});
      return res.json({data:updated.data});
    }catch(e){next(e);}
  });

  r.get('/:groupId/deployment',async(req,res,next)=>{
    if(!uuid.safeParse(req.params.groupId).success)return fail(res,400,'INVALID_GROUP_ID','Invalid group ID.');
    try{
      const member=await groupMembership(req.supabase,req.user.id,req.params.groupId);if(!member)return fail(res,403,'GROUP_ACCESS_DENIED','You are not an active member of this group.');
      const q=await req.supabase.from('petroleum_group_deployments').select('id,group_id,contracting_entity,contract_reference,target_go_live_date,implementation_owner,deployment_status,scope_notes,customer_acceptance_note,customer_accepted_at,created_at,updated_at,petroleum_group_deployment_milestones(id,milestone_code,title,description,status,owner_role,due_date,evidence_reference,notes,completed_at,sort_order)').eq('group_id',req.params.groupId).maybeSingle();
      if(q.error)throw q.error;
      if(!q.data)return res.json({data:{deployment:null}});
      const audit=await req.supabase.from('petroleum_group_audit_events').insert({group_id:req.params.groupId,actor_user_id:req.user.id,action:'GROUP_DEPLOYMENT_VIEWED',entity_type:'deployment',entity_id:q.data.id,metadata:{}});if(audit.error)throw audit.error;
      return res.json({data:{deployment:{...q.data,milestones:(q.data.petroleum_group_deployment_milestones||[]).sort((a,b)=>a.sort_order-b.sort_order)}}});
    }catch(e){next(e);}
  });

  r.post('/:groupId/deployment/acceptance',async(req,res,next)=>{
    if(!uuid.safeParse(req.params.groupId).success)return fail(res,400,'INVALID_GROUP_ID','Invalid group ID.');
    const p=z.object({note:z.string().trim().min(10).max(2000)}).strict().safeParse(req.body);
    if(!p.success)return fail(res,400,'CUSTOMER_ACCEPTANCE_NOTE_REQUIRED','Provide a deployment acceptance note.');
    try{
      const member=await groupMembership(req.supabase,req.user.id,req.params.groupId);if(!isLeader(member))return fail(res,403,'GROUP_LEADER_REQUIRED','Only Group Owner/Director can accept deployment.');
      const accepted=await req.supabase.rpc('accept_petroleum_group_deployment',{p_group_id:req.params.groupId,p_actor_user_id:req.user.id,p_acceptance_note:p.data.note});
      if(accepted.error)throw accepted.error;
      return res.json({data:accepted.data});
    }catch(e){if(groupRpcError(res,e))return;next(e);}
  });


  r.get('/:groupId/control-tower',async(req,res,next)=>{
    if(!uuid.safeParse(req.params.groupId).success)return fail(res,400,'INVALID_GROUP_ID','Invalid group ID.');
    const p=z.object({period:z.enum(['daily','weekly','monthly']).default('daily'),date:z.string().regex(/^\d{4}-\d{2}-\d{2}$/)}).safeParse(req.query);
    if(!p.success)return fail(res,400,'INVALID_GROUP_REPORT_RANGE','Provide a valid control-tower period and date.');
    try{
      const member=await groupMembership(req.supabase,req.user.id,req.params.groupId);if(!member)return fail(res,403,'GROUP_ACCESS_DENIED','You are not an active member of this group.');
      const state=await req.supabase.from('petroleum_groups').select('status').eq('id',req.params.groupId).single();if(state.error)throw state.error;if(state.data.status==='closed')return fail(res,410,'GROUP_CLOSED','This Group Enterprise workspace is closed.');
      const selected=new Date(`${p.data.date}T00:00:00.000Z`);if(!Number.isFinite(selected.getTime())||selected.toISOString().slice(0,10)!==p.data.date)return fail(res,400,'INVALID_GROUP_REPORT_DATE','Choose a valid report date.');
      let from=new Date(selected);let to=new Date(selected);if(p.data.period==='weekly'){const day=(selected.getUTCDay()+6)%7;from.setUTCDate(selected.getUTCDate()-day);to.setUTCDate(from.getUTCDate()+6);}if(p.data.period==='monthly'){from=new Date(Date.UTC(selected.getUTCFullYear(),selected.getUTCMonth(),1));to=new Date(Date.UTC(selected.getUTCFullYear(),selected.getUTCMonth()+1,0));}
      const result=await req.supabase.rpc('get_petroleum_group_control_tower',{p_group_id:req.params.groupId,p_user_id:req.user.id,p_from_date:from.toISOString().slice(0,10),p_to_date:to.toISOString().slice(0,10)});if(result.error)throw result.error;
      const audit=await req.supabase.from('petroleum_group_audit_events').insert({group_id:req.params.groupId,actor_user_id:req.user.id,action:'GROUP_CONTROL_TOWER_VIEWED',entity_type:'group_control_tower',entity_id:req.params.groupId,metadata:{period:p.data.period,fromDate:from.toISOString().slice(0,10),toDate:to.toISOString().slice(0,10),visibleCompanies:(result.data?.companies||[]).map(c=>c.companyId)}});if(audit.error)throw audit.error;
      return res.json({data:{...result.data,period:p.data.period}});
    }catch(e){next(e);}
  });

  return r;
}
