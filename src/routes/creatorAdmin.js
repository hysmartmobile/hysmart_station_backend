import { Router } from 'express';
import { z } from 'zod';
import { isActiveCreatorAdmin } from '../services/creatorAccess.js';

const fail=(res,status,code,message)=>res.status(status).json({error:{code,message}});
const replySchema=z.object({message:z.string().trim().min(1).max(5000)});
const statusSchema=z.object({status:z.enum(['open','in_progress','waiting_on_customer','resolved','closed'])});
const uuid=z.string().uuid();
const safeCount=async (client, table, configure=()=>{})=>{let q=client.from(table).select('id',{count:'exact',head:true});q=configure(q)||q;const r=await q;if(r.error)throw r.error;return r.count||0;};
export default function creatorAdminRoutes(config){
 const r=Router();
 r.use(async(req,res,next)=>{try{if(!req.user?.id || !await isActiveCreatorAdmin(req.supabase,req.user.id))return fail(res,403,'CREATOR_ACCESS_DENIED','This account is not authorized for the HySmart creator console. Add this signed-in account to public.creator_admins in Supabase.');req.isHySmartCreator=true;next();}catch(e){next(e);}});
 r.get('/access',(req,res)=>res.json({data:{isCreatorAdmin:true,userId:req.user.id}}));
 const enterprisePaymentVerificationSchema=z.object({
  companyId:uuid,
  quoteReference:z.string().trim().min(4).max(120),
  amountNaira:z.number().int().positive(),
  paymentReference:z.string().trim().min(4).max(120),
  paymentMethod:z.enum(['bank_transfer','cash','card','other']),
  paidAt:z.string().datetime({offset:true}),
  evidenceNote:z.string().trim().max(1000).optional()
 }).strict();
 r.post('/subscriptions/enterprise/payments/verify',async(req,res,next)=>{
  const p=enterprisePaymentVerificationSchema.safeParse(req.body);
  if(!p.success)return fail(res,400,'VALIDATION_ERROR','Provide a valid company, quotation, amount, payment reference, payment method and payment date.');
  try{
   const result=await req.supabase.rpc('record_enterprise_payment_verification',{
    p_company_id:p.data.companyId,
    p_quote_reference:p.data.quoteReference,
    p_amount_naira:p.data.amountNaira,
    p_payment_reference:p.data.paymentReference,
    p_payment_method:p.data.paymentMethod,
    p_paid_at:p.data.paidAt,
    p_evidence_note:p.data.evidenceNote||null,
    p_actor_user_id:req.user.id
   });
   if(result.error){
    const message=String(result.error.message||'');
    if(message.includes('COMPANY_NOT_FOUND'))return fail(res,404,'COMPANY_NOT_FOUND','The selected company does not exist.');
    if(message.includes('CREATOR_ACCESS_DENIED'))return fail(res,403,'CREATOR_ACCESS_DENIED','Active creator administrator approval is required.');
    if(message.includes('INVALID_ENTERPRISE_PAYMENT'))return fail(res,400,'INVALID_ENTERPRISE_PAYMENT','The Enterprise payment details are invalid.');
    if(message.includes('ENTERPRISE_PAYMENT_VERIFICATION_ALREADY_EXISTS'))return fail(res,409,'ENTERPRISE_PAYMENT_VERIFICATION_ALREADY_EXISTS','This quotation or payment reference has already been recorded.');
    throw result.error;
   }
   if(!result.data||typeof result.data!=='object')throw new Error('ENTERPRISE_PAYMENT_VERIFICATION_EMPTY_RESULT');
   return res.status(201).json({data:result.data});
  }catch(e){next(e);}
 });
 const enterpriseActivationSchema=z.object({
  companyId:uuid,
  quoteReference:z.string().trim().min(4).max(120),
  amountNaira:z.number().int().positive(),
  branchLimit:z.number().int().min(6)
 }).strict();
 r.post('/subscriptions/enterprise/activate',async(req,res,next)=>{
  const p=enterpriseActivationSchema.safeParse(req.body);
  if(!p.success)return fail(res,400,'VALIDATION_ERROR','Provide a valid company ID, quotation reference, agreed monthly amount and branch limit of at least six.');
  try{
   const result=await req.supabase.rpc('activate_enterprise_subscription_from_quote',{
    p_company_id:p.data.companyId,
    p_quote_reference:p.data.quoteReference,
    p_amount_naira:p.data.amountNaira,
    p_branch_limit:p.data.branchLimit,
    p_actor_user_id:req.user.id
   });
   if(result.error){
    const message=String(result.error.message||'');
    if(message.includes('COMPANY_NOT_FOUND'))return fail(res,404,'COMPANY_NOT_FOUND','The selected company does not exist.');
    if(message.includes('CREATOR_ACCESS_DENIED'))return fail(res,403,'CREATOR_ACCESS_DENIED','Active creator administrator approval is required.');
    if(message.includes('INVALID_ENTERPRISE_TERMS'))return fail(res,400,'INVALID_ENTERPRISE_TERMS','The Enterprise quotation details are invalid.');
    if(message.includes('ENTERPRISE_PAYMENT_NOT_VERIFIED'))return fail(res,409,'ENTERPRISE_PAYMENT_NOT_VERIFIED','Verify the Enterprise payment before activating this subscription.');
    if(message.includes('ENTERPRISE_QUOTE_ALREADY_USED'))return fail(res,409,'ENTERPRISE_QUOTE_ALREADY_USED','This quotation reference has already been used with different activation terms.');
    throw result.error;
   }
   if(!result.data||typeof result.data!=='object')throw new Error('ENTERPRISE_ACTIVATION_EMPTY_RESULT');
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
   const allPaymentRows=[]; for(let offset=0;offset<100000;offset+=1000){const page=await db.from('company_payment_attempts').select('status,amount_naira,paid_at,created_at').order('created_at',{ascending:false}).range(offset,offset+999);if(page.error)throw page.error;allPaymentRows.push(...(page.data||[]));if((page.data||[]).length<1000)break;}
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
