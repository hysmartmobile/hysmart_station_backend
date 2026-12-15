import { Router } from 'express';
import { z } from 'zod';
import { isActiveCreatorAdmin } from '../services/creatorAccess.js';

const fail=(res,status,code,message)=>res.status(status).json({error:{code,message}});
const replySchema=z.object({message:z.string().trim().min(1).max(5000)});
const statusSchema=z.object({status:z.enum(['open','in_progress','waiting_on_customer','resolved','closed'])});
const uuid=z.string().uuid();
const safeCount=async (client, table, configure=()=>{})=>{let q=client.from(table).select('id',{count:'exact',head:true});q=configure(q)||q;const r=await q;if(r.error)throw r.error;return r.count||0;};
const notifyUser=async(db,{userId,companyId,fingerprint,title,message,actionPath='/billing'})=>{try{await db.from('notification_inbox').upsert({user_id:userId,company_id:companyId,fingerprint,title,message,severity:'info',notification_type:'billing',action_path:actionPath},{onConflict:'user_id,fingerprint',ignoreDuplicates:true});}catch{}};
export default function creatorAdminRoutes(config, { fetchImpl = fetch } = {}){
 const r=Router();
 r.use(async(req,res,next)=>{try{if(!req.user?.id || !await isActiveCreatorAdmin(req.supabase,req.user.id))return fail(res,403,'CREATOR_ACCESS_DENIED','This account is not authorized for the HySmart creator console. Add this signed-in account to public.creator_admins in Supabase.');req.isHySmartCreator=true;next();}catch(e){next(e);}});
 r.get('/access',(req,res)=>res.json({data:{isCreatorAdmin:true,userId:req.user.id}}));
 r.get('/subscriptions/enterprise',async(req,res,next)=>{try{
  const db=req.supabase;
  const [requests,quotes,payments,companies,activations,maintenanceInvoices]=await Promise.all([
   db.from('enterprise_subscription_requests').select('id,company_id,requested_by,status,branch_count,requirements,customer_note,admin_note,reviewed_by,reviewed_at,created_at,updated_at').order('created_at',{ascending:false}).limit(500),
   db.from('enterprise_commercial_quotes').select('id,request_id,company_id,quote_reference,amount_naira,branch_limit,scope,payment_instructions,accepted_payment_methods,billing_period_months,commercial_option,licence_term_months,managed_services_included,annual_maintenance_naira,confidential_quote,renewal_terms,onboarding_terms,support_terms,expires_at,status,created_by,sent_at,responded_by,responded_at,response_note,created_at').order('created_at',{ascending:false}).limit(500),
   db.from('enterprise_payment_submissions').select('id,quote_id,company_id,submitted_by,payment_method,amount_naira,payment_reference,paid_at,proof_path,paystack_reference,paystack_transaction_id,status,rejection_reason,reviewed_by,reviewed_at,created_at').order('created_at',{ascending:false}).limit(500),
   db.from('companies').select('id,name').limit(5000),
   db.from('enterprise_subscription_quotes').select('company_id,quote_reference,amount_naira,branch_limit,current_period_start,current_period_end,activated_at,commercial_option,licence_term_months,managed_services_included,annual_maintenance_naira,confidential_quote').order('activated_at',{ascending:false}).limit(1000),
   db.from('enterprise_maintenance_invoices').select('id,company_id,invoice_reference,amount_naira,service_period_start,service_period_end,due_at,status,payment_method,payment_reference,paid_at,submitted_by,verified_by,verified_at,review_note,created_at').order('created_at',{ascending:false}).limit(500)
  ]);
  for(const x of [requests,quotes,payments,companies,activations,maintenanceInvoices])if(x.error)throw x.error;
  const names=new Map((companies.data||[]).map(c=>[c.id,c.name]));
  res.json({data:{requests:(requests.data||[]).map(x=>({...x,company_name:names.get(x.company_id)||'Unknown company'})),quotes:(quotes.data||[]).map(x=>({...x,company_name:names.get(x.company_id)||'Unknown company'})),payments:(payments.data||[]).map(x=>({...x,company_name:names.get(x.company_id)||'Unknown company'})),activations:activations.data||[],maintenanceInvoices:(maintenanceInvoices.data||[]).map(x=>({...x,company_name:names.get(x.company_id)||'Unknown company'}))}});
 }catch(e){next(e);}});
 r.get('/subscriptions/enterprise/payments/:id/evidence',async(req,res,next)=>{if(!uuid.safeParse(req.params.id).success)return fail(res,400,'INVALID_SUBMISSION_ID','Invalid payment submission ID.');try{
  const q=await req.supabase.from('enterprise_payment_submissions').select('id,proof_path,payment_method').eq('id',req.params.id).maybeSingle();
  if(q.error)throw q.error;if(!q.data)return fail(res,404,'ENTERPRISE_PAYMENT_SUBMISSION_NOT_FOUND','Payment submission not found.');
  if(q.data.payment_method!=='payment_proof'||!q.data.proof_path)return fail(res,404,'PAYMENT_EVIDENCE_NOT_FOUND','This payment has no uploaded evidence.');
  const signed=await req.supabase.storage.from('enterprise-payment-evidence').createSignedUrl(q.data.proof_path,180);
  if(signed.error)throw signed.error;
  res.json({data:{url:signed.data.signedUrl,expiresIn:180}});
 }catch(e){next(e);}});
 const enterpriseReviewSchema=z.object({
  requestId:uuid,
  status:z.enum(['needs_information','approved_for_quote','rejected']),
  adminNote:z.string().trim().min(1).max(2000)
 }).strict();
 r.post('/subscriptions/enterprise/requests/review',async(req,res,next)=>{
  const p=enterpriseReviewSchema.safeParse(req.body);
  if(!p.success)return fail(res,400,'VALIDATION_ERROR','Provide a valid request ID, decision and written rationale for the customer.');
  try{
   const result=await req.supabase.rpc('review_enterprise_subscription_request',{
    p_request_id:p.data.requestId,p_actor_user_id:req.user.id,
    p_status:p.data.status,p_admin_note:p.data.adminNote||null
   });
   if(result.error){
    const m=String(result.error.message||'');
    if(m.includes('ENTERPRISE_REQUEST_NOT_FOUND'))return fail(res,404,'ENTERPRISE_REQUEST_NOT_FOUND','Enterprise request not found.');
    if(m.includes('ENTERPRISE_REQUEST_NOT_REVIEWABLE'))return fail(res,409,'ENTERPRISE_REQUEST_NOT_REVIEWABLE','This request is no longer available for review.');
    if(m.includes('ENTERPRISE_REVIEW_NOTE_REQUIRED'))return fail(res,400,'ENTERPRISE_REVIEW_NOTE_REQUIRED','A written rationale is required for every request decision.');
    throw result.error;
   }
   const reviewed=await req.supabase.from('enterprise_subscription_requests').select('company_id,requested_by,status').eq('id',p.data.requestId).maybeSingle();
   if(!reviewed.error&&reviewed.data)await notifyUser(req.supabase,{userId:reviewed.data.requested_by,companyId:reviewed.data.company_id,fingerprint:`enterprise-request:${p.data.requestId}:${reviewed.data.status}`,title:'Enterprise request reviewed',message:`Your Enterprise request status is now ${reviewed.data.status.replaceAll('_',' ')}. Open Billing to review the update.`});
   return res.json({data:result.data});
  }catch(e){next(e);}
 });

 const enterpriseQuoteSchema=z.object({
  requestId:uuid,
  commercialOption:z.enum(['monthly','five_year','perpetual']).default('monthly'),
  quoteReference:z.string().trim().min(4).max(120),
  amountNaira:z.number().int().positive(),
  branchLimit:z.number().int().min(6).max(1000),
  scope:z.string().trim().min(1).max(5000),
  paymentInstructions:z.string().trim().max(3000).default('Not applicable — Paystack only.'),
  acceptedPaymentMethods:z.array(z.enum(['paystack','bank_transfer','payment_proof'])).min(1).max(3),
  renewalTerms:z.string().trim().min(1).max(1000),
  onboardingTerms:z.string().trim().min(1).max(2000),
  supportTerms:z.string().trim().min(1).max(2000),
  expiresAt:z.string().datetime({offset:true})
 }).strict();
 r.post('/subscriptions/enterprise/quotes',async(req,res,next)=>{
  const p=enterpriseQuoteSchema.safeParse(req.body);
  if(!p.success)return fail(res,400,'VALIDATION_ERROR','Enterprise quotations must specify an exact negotiated capacity of at least 6 branches, a commercial option, valid payment terms and expiry.');
  if(p.data.acceptedPaymentMethods.includes('bank_transfer')&&(p.data.paymentInstructions.length<10||/^(nil|nill|none|n\/a|na|tbd|to be confirmed)$/i.test(p.data.paymentInstructions.trim())))return fail(res,400,'PAYMENT_INSTRUCTIONS_REQUIRED','Provide complete bank name, account name, account number and transfer instructions. Do not use NILL, N/A or placeholders; alternatively remove bank transfer from accepted methods.');
  try{
   const result=await req.supabase.rpc('create_enterprise_commercial_quote_v3',{
    p_request_id:p.data.requestId,p_actor_user_id:req.user.id,
    p_quote_reference:p.data.quoteReference,p_amount_naira:p.data.amountNaira,
    p_branch_limit:p.data.branchLimit,p_scope:p.data.scope,
    p_payment_instructions:p.data.paymentInstructions || 'Not applicable — Paystack only.',p_expires_at:p.data.expiresAt,
    p_accepted_payment_methods:p.data.acceptedPaymentMethods,p_commercial_option:p.data.commercialOption,
    p_renewal_terms:p.data.renewalTerms,p_onboarding_terms:p.data.onboardingTerms,p_support_terms:p.data.supportTerms
   });
   if(result.error){
    const m=String(result.error.message||'');
    if(m.includes('ENTERPRISE_REQUEST_NOT_FOUND'))return fail(res,404,'ENTERPRISE_REQUEST_NOT_FOUND','Enterprise request not found.');
    if(m.includes('ENTERPRISE_REQUEST_NOT_APPROVED_FOR_QUOTE'))return fail(res,409,'ENTERPRISE_REQUEST_NOT_APPROVED_FOR_QUOTE','The request must be approved before a quote can be sent.');
    if(m.includes('ENTERPRISE_MONTHLY_PRICE_MISMATCH'))return fail(res,400,'ENTERPRISE_MONTHLY_PRICE_MISMATCH','For 6–20 branches, monthly Enterprise pricing is ₦25,000 per branch.');
    if(m.includes('ENTERPRISE_FIVE_YEAR_PRICE_MISMATCH'))return fail(res,400,'ENTERPRISE_FIVE_YEAR_PRICE_MISMATCH','For 6–20 branches, the five-year Enterprise licence is ₦1,500,000 per branch, including managed services for five years.');
    if(m.includes('INVALID_ENTERPRISE_COMMERCIAL_OPTION'))return fail(res,400,'INVALID_ENTERPRISE_COMMERCIAL_OPTION','Choose a valid Enterprise licensing option.');
    if(m.includes('INVALID_ENTERPRISE_QUOTE_TERMS'))return fail(res,400,'INVALID_ENTERPRISE_QUOTE_TERMS','Check the selected payment methods and complete all quotation terms.');
    if(m.includes('ENTERPRISE_BANK_INSTRUCTIONS_REQUIRED'))return fail(res,400,'PAYMENT_INSTRUCTIONS_REQUIRED','Complete bank payment instructions are required when bank transfer is offered.');
    if(m.includes('INVALID_ENTERPRISE_QUOTE'))return fail(res,400,'INVALID_ENTERPRISE_QUOTE','The quotation details or expiry are invalid.');
    if(m.includes('enterprise_one_active_quote_per_request_uidx'))return fail(res,409,'ENTERPRISE_ACTIVE_QUOTE_EXISTS','This request already has a sent or accepted quotation. Revise or close the existing quotation before issuing another.');
    if(m.includes('unique'))return fail(res,409,'ENTERPRISE_QUOTE_REFERENCE_EXISTS','That quotation reference is already in use.');
    throw result.error;
   }
   const sent=await req.supabase.from('enterprise_commercial_quotes').select('company_id,request_id').eq('id',result.data?.quoteId).maybeSingle();
   if(!sent.error&&sent.data){const owner=await req.supabase.from('enterprise_subscription_requests').select('requested_by').eq('id',sent.data.request_id).maybeSingle();if(!owner.error&&owner.data)await notifyUser(req.supabase,{userId:owner.data.requested_by,companyId:sent.data.company_id,fingerprint:`enterprise-quote:${result.data.quoteId}:sent`,title:'Enterprise quotation available',message:'HySmart has sent your Enterprise quotation. Open Billing to review the terms and respond.'});}
   return res.status(201).json({data:result.data});
  }catch(e){next(e);}
 });

 const enterpriseSubmissionIdSchema=z.object({submissionId:uuid}).strict();
 r.post('/subscriptions/enterprise/payments/verify',async(req,res,next)=>{
  const p=enterpriseSubmissionIdSchema.extend({
   paidAt:z.string().datetime({offset:true}).optional(),
   evidenceNote:z.string().trim().max(1000).optional()
  }).strict().safeParse(req.body);
  if(!p.success)return fail(res,400,'VALIDATION_ERROR','Provide a valid payment submission ID and optional verification notes.');
  try{
   const db=req.supabase;
   const submission=await db.from('enterprise_payment_submissions')
    .select('id,company_id,quote_id,submitted_by,payment_method,amount_naira,paystack_reference,status')
    .eq('id',p.data.submissionId).maybeSingle();
   if(submission.error)throw submission.error;
   if(!submission.data)return fail(res,404,'ENTERPRISE_PAYMENT_SUBMISSION_NOT_FOUND','Payment submission not found.');
   if(submission.data.status!=='pending')return fail(res,409,'ENTERPRISE_PAYMENT_SUBMISSION_NOT_PENDING','This payment submission is no longer pending.');
   if(submission.data.payment_method!=='paystack'&&!p.data.evidenceNote?.trim())return fail(res,400,'ENTERPRISE_VERIFICATION_NOTE_REQUIRED','Record the independent bank reconciliation or evidence review before verifying this payment.');
   if(submission.data.payment_method==='payment_proof'){
    const proof=await db.from('enterprise_payment_submissions').select('proof_path').eq('id',p.data.submissionId).maybeSingle();
    if(proof.error)throw proof.error;
    if(!proof.data?.proof_path)return fail(res,409,'PAYMENT_EVIDENCE_NOT_FOUND','The uploaded payment evidence is missing.');
    const signed=await db.storage.from('enterprise-payment-evidence').createSignedUrl(proof.data.proof_path,60);
    if(signed.error)return fail(res,409,'PAYMENT_EVIDENCE_NOT_FOUND','The uploaded payment evidence could not be retrieved.');
   }

   let transactionId=null;
   let paidAt=p.data.paidAt||null;
   if(submission.data.payment_method==='paystack'){
    if(!config.paystackSecretKey)return fail(res,503,'PAYSTACK_NOT_CONFIGURED','Paystack verification is not configured.');
    if(!submission.data.paystack_reference)return fail(res,400,'INVALID_ENTERPRISE_PAYSTACK_REFERENCE','The submission has no Paystack reference.');
    const response=await fetchImpl(`https://api.paystack.co/transaction/verify/${encodeURIComponent(submission.data.paystack_reference)}`,{
     headers:{Authorization:`Bearer ${config.paystackSecretKey}`}
    });
    const payload=await response.json().catch(()=>null);
    const tx=payload?.data;
    if(!response.ok||payload?.status!==true||tx?.status!=='success'
       ||tx?.reference!==submission.data.paystack_reference
       ||tx?.amount!==Number(submission.data.amount_naira)*100
       ||tx?.currency!=='NGN'
       ||!tx?.id){
      return fail(res,409,'PAYSTACK_PAYMENT_NOT_VERIFIED','Paystack has not independently confirmed the exact amount and reference for this payment.');
    }

    const metadata=tx.metadata;
    if(!metadata
       ||String(metadata.company_id)!==String(submission.data.company_id)
       ||String(metadata.quote_id)!==String(submission.data.quote_id)
       ||String(metadata.user_id)!==String(submission.data.submitted_by)
       ||metadata.payment_purpose!=='enterprise_subscription'){
      return fail(res,409,'PAYSTACK_METADATA_MISMATCH','The Paystack transaction metadata does not match this Enterprise payment submission.');
    }

    transactionId=String(tx.id);
    paidAt=tx.paid_at||tx.transaction_date||paidAt;
   }else if(!['bank_transfer','payment_proof'].includes(submission.data.payment_method)){
    return fail(res,400,'INVALID_ENTERPRISE_PAYMENT_METHOD','Unsupported Enterprise payment method.');
   }

   const result=await db.rpc('verify_enterprise_payment_submission',{
    p_submission_id:p.data.submissionId,p_actor_user_id:req.user.id,
    p_paystack_transaction_id:transactionId,p_paid_at:paidAt,
    p_evidence_note:p.data.evidenceNote||null
   });
   if(result.error){
    const m=String(result.error.message||'');
    if(m.includes('ENTERPRISE_PAYMENT_SUBMISSION_NOT_FOUND'))return fail(res,404,'ENTERPRISE_PAYMENT_SUBMISSION_NOT_FOUND','Payment submission not found.');
    if(m.includes('ENTERPRISE_PAYMENT_SUBMISSION_NOT_PENDING'))return fail(res,409,'ENTERPRISE_PAYMENT_SUBMISSION_NOT_PENDING','This payment submission is no longer pending.');
    if(m.includes('INVALID_ENTERPRISE_PAYSTACK_VERIFICATION'))return fail(res,409,'PAYSTACK_PAYMENT_NOT_VERIFIED','Paystack transaction verification is incomplete.');
    if(m.includes('ENTERPRISE_PAYMENT_VERIFICATION_ALREADY_EXISTS'))return fail(res,409,'ENTERPRISE_PAYMENT_VERIFICATION_ALREADY_EXISTS','This quotation already has a verified payment.');
    throw result.error;
   }
   const verified=await db.from('enterprise_payment_submissions').select('company_id,submitted_by').eq('id',p.data.submissionId).maybeSingle();
   if(!verified.error&&verified.data)await notifyUser(db,{userId:verified.data.submitted_by,companyId:verified.data.company_id,fingerprint:`enterprise-payment:${p.data.submissionId}:verified`,title:'Enterprise payment verified',message:'Your Enterprise payment has been verified. The subscription will be activated after the final entitlement check.'});
   return res.status(201).json({data:result.data});
  }catch(e){next(e);}
 });

 const maintenanceInvoiceSchema=z.object({invoiceId:uuid}).strict();
 r.post('/subscriptions/enterprise/maintenance/verify',async(req,res,next)=>{
  const p=maintenanceInvoiceSchema.extend({reviewNote:z.string().trim().max(1000).optional()}).safeParse(req.body);
  if(!p.success)return fail(res,400,'VALIDATION_ERROR','Provide a valid maintenance invoice ID and optional reconciliation note.');
  try{const result=await req.supabase.rpc('verify_enterprise_maintenance_payment',{p_invoice_id:p.data.invoiceId,p_actor_user_id:req.user.id,p_review_note:p.data.reviewNote||null});if(result.error)throw result.error;const invoice=await req.supabase.from('enterprise_maintenance_invoices').select('company_id,submitted_by,invoice_reference').eq('id',p.data.invoiceId).maybeSingle();if(!invoice.error&&invoice.data?.submitted_by)await notifyUser(req.supabase,{userId:invoice.data.submitted_by,companyId:invoice.data.company_id,fingerprint:`enterprise-maintenance:${p.data.invoiceId}:paid`,title:'Annual maintenance payment verified',message:`Your annual maintenance payment for invoice ${invoice.data.invoice_reference} has been verified.`});res.json({data:result.data});}catch(e){next(e);}
 });
 r.post('/subscriptions/enterprise/maintenance/reject',async(req,res,next)=>{
  const p=maintenanceInvoiceSchema.extend({reason:z.string().trim().min(1).max(1000)}).safeParse(req.body);
  if(!p.success)return fail(res,400,'VALIDATION_ERROR','A clear maintenance payment rejection reason is required.');
  try{const result=await req.supabase.rpc('reject_enterprise_maintenance_payment',{p_invoice_id:p.data.invoiceId,p_actor_user_id:req.user.id,p_reason:p.data.reason});if(result.error)throw result.error;const invoice=await req.supabase.from('enterprise_maintenance_invoices').select('company_id,submitted_by,invoice_reference').eq('id',p.data.invoiceId).maybeSingle();if(!invoice.error&&invoice.data?.submitted_by)await notifyUser(req.supabase,{userId:invoice.data.submitted_by,companyId:invoice.data.company_id,fingerprint:`enterprise-maintenance:${p.data.invoiceId}:rejected`,title:'Annual maintenance payment needs attention',message:`Your payment for invoice ${invoice.data.invoice_reference} was not accepted: ${p.data.reason}. Review the details and submit a corrected bank transfer reference.`});res.json({data:result.data});}catch(e){next(e);}
 });

 const enterprisePaymentRejectionSchema=enterpriseSubmissionIdSchema.extend({
  reason:z.string().trim().min(1).max(1000)
 }).strict();
 r.post('/subscriptions/enterprise/payments/reject',async(req,res,next)=>{
  const p=enterprisePaymentRejectionSchema.safeParse(req.body);
  if(!p.success)return fail(res,400,'VALIDATION_ERROR','Provide a payment submission ID and a rejection reason.');
  try{
   const result=await req.supabase.rpc('reject_enterprise_payment_submission',{
    p_submission_id:p.data.submissionId,p_actor_user_id:req.user.id,
    p_rejection_reason:p.data.reason
   });
   if(result.error){
    const m=String(result.error.message||'');
    if(m.includes('ENTERPRISE_PAYMENT_SUBMISSION_NOT_FOUND'))return fail(res,404,'ENTERPRISE_PAYMENT_SUBMISSION_NOT_FOUND','Payment submission not found.');
    if(m.includes('ENTERPRISE_PAYMENT_SUBMISSION_NOT_PENDING'))return fail(res,409,'ENTERPRISE_PAYMENT_SUBMISSION_NOT_PENDING','Only pending payment submissions can be rejected.');
    if(m.includes('ENTERPRISE_PAYMENT_REJECTION_REASON_REQUIRED'))return fail(res,400,'ENTERPRISE_PAYMENT_REJECTION_REASON_REQUIRED','A rejection reason is required.');
    throw result.error;
   }
   const rejected=await req.supabase.from('enterprise_payment_submissions').select('company_id,submitted_by').eq('id',p.data.submissionId).maybeSingle();
   if(!rejected.error&&rejected.data)await notifyUser(req.supabase,{userId:rejected.data.submitted_by,companyId:rejected.data.company_id,fingerprint:`enterprise-payment:${p.data.submissionId}:rejected`,title:'Enterprise payment needs attention',message:`Your payment submission was not accepted: ${p.data.reason}. You may correct the issue and submit again.`});
   return res.json({data:result.data});
  }catch(e){next(e);}
 });

 const enterpriseActivationSchema=z.object({quoteId:uuid}).strict();
 r.post('/subscriptions/enterprise/activate',async(req,res,next)=>{
  const p=enterpriseActivationSchema.safeParse(req.body);
  if(!p.success)return fail(res,400,'VALIDATION_ERROR','Provide the accepted Enterprise quotation ID.');
  try{
   const result=await req.supabase.rpc('activate_accepted_enterprise_quote',{
    p_quote_id:p.data.quoteId,p_actor_user_id:req.user.id
   });
   if(result.error){
    const m=String(result.error.message||'');
    if(m.includes('ENTERPRISE_QUOTE_NOT_FOUND'))return fail(res,404,'ENTERPRISE_QUOTE_NOT_FOUND','Enterprise quotation not found.');
    if(m.includes('ENTERPRISE_PAYMENT_NOT_VERIFIED'))return fail(res,409,'ENTERPRISE_PAYMENT_NOT_VERIFIED','Verify the Enterprise payment before activating this subscription.');
    if(m.includes('ENTERPRISE_QUOTE_NOT_ACCEPTED'))return fail(res,409,'ENTERPRISE_QUOTE_NOT_ACCEPTED','The customer must accept the quotation before activation.');
    throw result.error;
   }
   if(!result.data||typeof result.data!=='object')throw new Error('ENTERPRISE_ACTIVATION_EMPTY_RESULT');
   const quote=await req.supabase.from('enterprise_commercial_quotes').select('company_id,request_id,quote_reference').eq('id',p.data.quoteId).maybeSingle();
   if(!quote.error&&quote.data){const request=await req.supabase.from('enterprise_subscription_requests').select('requested_by').eq('id',quote.data.request_id).maybeSingle();if(!request.error&&request.data)await notifyUser(req.supabase,{userId:request.data.requested_by,companyId:quote.data.company_id,fingerprint:`enterprise-activated:${p.data.quoteId}`,title:'Enterprise subscription activated',message:`Your Enterprise subscription is now active under quotation ${quote.data.quote_reference}. Open Billing to view your subscription terms.`});}
   return res.status(result.data.alreadyProcessed?200:201).json({data:result.data});
  }catch(e){next(e);}
 });
 r.get('/dashboard',async(req,res,next)=>{try{
   const db=req.supabase;
   const [companies,subs,attempts,tickets,activeSubs,openTickets]=await Promise.all([
    safeCount(db,'companies'),db.from('company_subscriptions').select('id,company_id,plan,status,amount_naira,branch_limit,current_period_start,current_period_end,created_at,updated_at').order('updated_at',{ascending:false}).limit(5000),
    db.from('company_payment_attempts').select('id,company_id,plan,status,amount_naira,branch_limit,paystack_reference,paid_at,created_at').order('created_at',{ascending:false}).limit(5000),
    db.from('support_tickets').select('id,company_id,created_by,subject,category,priority,status,assigned_representative_id,created_at,updated_at,last_message_at,resolved_at,satisfaction_rating,satisfaction_comment').order('last_message_at',{ascending:false}).limit(500),
    safeCount(db,'company_subscriptions',q=>q.eq('status','active')),
    safeCount(db,'support_tickets',q=>q.not('status','in','(resolved,closed)'))
   ]);
   for(const x of [subs,attempts,tickets])if(x.error)throw x.error;
   const companyQ=await db.from('companies').select('id,name,currency,created_at,trial_ends_at,created_by').order('created_at',{ascending:false}).limit(5000);if(companyQ.error)throw companyQ.error;
   const companyMap=new Map((companyQ.data||[]).map(c=>[c.id,c]));
   const paymentRows=attempts.data||[];
   const allPaymentRows=[]; for(let offset=0;offset<10000;offset+=1000){const page=await db.from('company_payment_attempts').select('status,amount_naira,paid_at,created_at').order('created_at',{ascending:false}).range(offset,offset+999);if(page.error)throw page.error;allPaymentRows.push(...(page.data||[]));if((page.data||[]).length<1000)break;}
   const paid=allPaymentRows.filter(x=>x.status==='paid');
   const totalRevenue=paid.reduce((sum,x)=>sum+Number(x.amount_naira||0),0);
   const now=Date.now(); const last30=paid.filter(x=>new Date(x.paid_at||x.created_at).getTime()>=now-30*86400000).reduce((sum,x)=>sum+Number(x.amount_naira||0),0);
   const recentPayments=paymentRows.slice(0,100).map(x=>({...x,company_name:companyMap.get(x.company_id)?.name||'Unknown company'}));
   const recentTickets=(tickets.data||[]).map(t=>({...t,company_name:companyMap.get(t.company_id)?.name||'Unknown company',company_currency:companyMap.get(t.company_id)?.currency||'NGN'}));
   const monthly=Array.from({length:6},(_,i)=>{const d=new Date();d.setDate(1);d.setHours(0,0,0,0);d.setMonth(d.getMonth()-(5-i));const key=`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;const total=paid.filter(x=>{const dt=new Date(x.paid_at||x.created_at);return `${dt.getFullYear()}-${String(dt.getMonth()+1).padStart(2,'0')}`===key;}).reduce((sum,x)=>sum+Number(x.amount_naira||0),0);return {month:key,totalNaira:total};});
   const statusKeys=['open','in_progress','waiting_on_customer','resolved','closed']; const statusCounts=await Promise.all(statusKeys.map(status=>safeCount(db,'support_tickets',q=>q.eq('status',status)))); const byStatus=Object.fromEntries(statusKeys.map((key,i)=>[key,statusCounts[i]])); const paymentCounts=Object.fromEntries(['paid','pending','failed','abandoned'].map(status=>[status,allPaymentRows.filter(row=>row.status===status).length]));
   const ratings=(tickets.data||[]).map(t=>t.satisfaction_rating).filter(n=>Number.isInteger(n)&&n>=1&&n<=5);
   res.json({data:{metrics:{companies,activeSubscriptions:activeSubs,paidPayments:paid.length,totalRevenueNaira:totalRevenue,last30DaysRevenueNaira:last30,openTickets,averageSatisfaction:ratings.length?Math.round((ratings.reduce((a,b)=>a+b,0)/ratings.length)*10)/10:null,ratedTickets:ratings.length},subscriptions:(subs.data||[]).map(x=>({...x,company_name:companyMap.get(x.company_id)?.name||'Unknown company'})),payments:recentPayments,paymentCounts,tickets:recentTickets,companies:(companyQ.data||[]).map(({id,name,currency,created_at,trial_ends_at})=>({id,name,currency,created_at,trial_ends_at})),revenueByMonth:monthly,ticketCounts:byStatus}});
  }catch(e){next(e);}});
 r.get('/tickets/:id',async(req,res,next)=>{if(!uuid.safeParse(req.params.id).success)return fail(res,400,'INVALID_TICKET_ID','Invalid ticket id.');try{const db=req.supabase;const t=await db.from('support_tickets').select('*').eq('id',req.params.id).maybeSingle();if(t.error)throw t.error;if(!t.data)return fail(res,404,'TICKET_NOT_FOUND','Ticket not found.');const [m,c]=await Promise.all([db.from('support_ticket_messages').select('id,author_user_id,author_type,message,created_at').eq('ticket_id',t.data.id).order('created_at'),db.from('companies').select('id,name,currency').eq('id',t.data.company_id).maybeSingle()]);if(m.error)throw m.error;if(c.error)throw c.error;let customer=null;try{const u=await db.auth.admin.getUserById(t.data.created_by);if(!u.error&&u.data?.user)customer={id:u.data.user.id,email:u.data.user.email||'',createdAt:u.data.user.created_at||null};}catch{}res.json({data:{ticket:{...t.data,company_name:c.data?.name||'Unknown company',company_currency:c.data?.currency||'NGN'},messages:m.data||[],customer}});}catch(e){next(e);}});
 r.post('/tickets/:id/reply',async(req,res,next)=>{if(!uuid.safeParse(req.params.id).success)return fail(res,400,'INVALID_TICKET_ID','Invalid ticket id.');const p=replySchema.safeParse(req.body);if(!p.success)return fail(res,400,'VALIDATION_ERROR','Enter a reply of up to 5,000 characters.');try{const db=req.supabase;const q=await db.from('support_tickets').select('id,company_id,created_by,subject,status').eq('id',req.params.id).maybeSingle();if(q.error)throw q.error;if(!q.data)return fail(res,404,'TICKET_NOT_FOUND','Ticket not found.');const m=await db.from('support_ticket_messages').insert({ticket_id:q.data.id,author_user_id:req.user.id,author_type:'representative',message:p.data.message}).select('id,author_user_id,author_type,message,created_at').single();if(m.error)throw m.error;const patch={last_message_at:m.data.created_at,updated_at:m.data.created_at};if(['resolved','closed'].includes(q.data.status)){patch.status='in_progress';patch.resolved_at=null;}const up=await db.from('support_tickets').update(patch).eq('id',q.data.id);if(up.error)throw up.error;const fingerprint=`creator-support:${q.data.id}:${m.data.id}:${q.data.created_by}`;const n=await db.from('notification_inbox').upsert({user_id:q.data.created_by,company_id:q.data.company_id,fingerprint,title:`HySmart support replied: ${q.data.subject}`,message:'A HySmart service representative has replied to your support ticket. Open Support to view the response.',severity:'info',notification_type:'support_ticket',action_path:'/support'},{onConflict:'user_id,fingerprint',ignoreDuplicates:true});if(n.error)throw n.error;await db.from('audit_events').insert({company_id:q.data.company_id,actor_user_id:req.user.id,action:'CREATOR_SUPPORT_REPLIED',entity_type:'support_ticket',entity_id:q.data.id,metadata:{messageId:m.data.id}});res.status(201).json({data:{message:m.data,status:patch.status||q.data.status,notificationQueued:true}});}catch(e){next(e);}});
 r.patch('/tickets/:id/status',async(req,res,next)=>{if(!uuid.safeParse(req.params.id).success)return fail(res,400,'INVALID_TICKET_ID','Invalid ticket id.');const p=statusSchema.safeParse(req.body);if(!p.success)return fail(res,400,'VALIDATION_ERROR','Choose a valid ticket status.');try{const db=req.supabase;const old=await db.from('support_tickets').select('id,company_id,created_by,subject,status').eq('id',req.params.id).maybeSingle();if(old.error)throw old.error;if(!old.data)return fail(res,404,'TICKET_NOT_FOUND','Ticket not found.');const now=new Date().toISOString();const saved=await db.from('support_tickets').update({status:p.data.status,updated_at:now,resolved_at:['resolved','closed'].includes(p.data.status)?now:null}).eq('id',req.params.id).select('id,status,resolved_at').single();if(saved.error)throw saved.error;const fp=`creator-status:${old.data.id}:${p.data.status}:${now}`;const n=await db.from('notification_inbox').upsert({user_id:old.data.created_by,company_id:old.data.company_id,fingerprint:fp,title:`Support ticket ${p.data.status.replaceAll('_',' ')}: ${old.data.subject}`,message:`Your support ticket status is now ${p.data.status.replaceAll('_',' ')}. Open Support to review the ticket.`,severity:p.data.status==='resolved'?'success':'info',notification_type:'support_ticket',action_path:'/support'},{onConflict:'user_id,fingerprint',ignoreDuplicates:true});if(n.error)throw n.error;await db.from('audit_events').insert({company_id:old.data.company_id,actor_user_id:req.user.id,action:'CREATOR_SUPPORT_STATUS_CHANGED',entity_type:'support_ticket',entity_id:old.data.id,metadata:{status:p.data.status}});res.json({data:{ticket:saved.data,notificationQueued:true}});}catch(e){next(e);}});
 r.post('/tickets/:id/notify',async(req,res,next)=>{if(!uuid.safeParse(req.params.id).success)return fail(res,400,'INVALID_TICKET_ID','Invalid ticket id.');const p=z.object({title:z.string().trim().min(3).max(120),message:z.string().trim().min(5).max(1000)}).safeParse(req.body);if(!p.success)return fail(res,400,'VALIDATION_ERROR','Enter a short title and message.');try{const db=req.supabase;const t=await db.from('support_tickets').select('id,company_id,created_by').eq('id',req.params.id).maybeSingle();if(t.error)throw t.error;if(!t.data)return fail(res,404,'TICKET_NOT_FOUND','Ticket not found.');const fp=`creator-manual:${t.data.id}:${Date.now()}`;const n=await db.from('notification_inbox').insert({user_id:t.data.created_by,company_id:t.data.company_id,fingerprint:fp,title:p.data.title,message:p.data.message,severity:'info',notification_type:'support_ticket',action_path:'/support'});if(n.error)throw n.error;await db.from('audit_events').insert({company_id:t.data.company_id,actor_user_id:req.user.id,action:'CREATOR_CUSTOMER_NOTIFIED',entity_type:'support_ticket',entity_id:t.data.id,metadata:{title:p.data.title}});res.status(201).json({data:{sent:true}});}catch(e){next(e);}});
 return r;
}
