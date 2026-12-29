import { Router } from 'express';
import { z } from 'zod';

const stationSchema = z.object({ stationId: z.string().uuid() });
const reviewSchema = z.object({ stationId: z.string().uuid(), approve: z.boolean(), note: z.string().max(1000).optional() });
const correctionSchema = z.object({
  stationId: z.string().uuid(),
  clockInAt: z.string().datetime({ offset: true }),
  clockOutAt: z.string().datetime({ offset: true }),
  note: z.string().trim().min(3).max(1000),
});

async function access(req, stationId) {
  const { data: station, error } = await req.supabase.from('stations').select('id,company_id,name,address').eq('id', stationId).maybeSingle();
  if (error) throw error;
  if (!station) return { error: 'NOT_FOUND' };
  const [{ data: companyMember, error: ce }, { data: stationMember, error: se }] = await Promise.all([
    req.supabase.from('company_members').select('role,status').eq('company_id', station.company_id).eq('user_id', req.user.id).maybeSingle(),
    req.supabase.from('station_members').select('role,status').eq('station_id',stationId).eq('user_id',req.user.id).maybeSingle(),
  ]);
  if (ce) throw ce;
  if (se) throw se;
  const owner = ['COMPANY_OWNER', 'COMPANY_ADMIN', 'COMPANY_DIRECTOR'].includes(companyMember?.role) && companyMember?.status === 'active';
  const manager = stationMember?.role === 'STATION_MANAGER' && stationMember?.status === 'active';
  const attendant = stationMember?.role === 'ATTENDANT' && stationMember?.status === 'active';
  return { station, owner, manager, attendant };
}

function fail(res, status, code, message) {
  return res.status(status).json({ error: { code, message } });
}

export default function attendanceRoutes() {
  const r = Router();

  r.get('/', async (req, res, next) => {
    const p = stationSchema.safeParse({ stationId: req.query.stationId });
    if (!p.success) return fail(res, 400, 'VALIDATION_ERROR', 'Select a valid station.');
    try {
      const a = await access(req, p.data.stationId);
      if (a.error) return fail(res, 404, 'NOT_FOUND', 'Station not found.');
      if (!a.owner && !a.manager && !a.attendant) return fail(res, 403, 'FORBIDDEN', 'You are not assigned to this station.');
      let q = req.supabase.from('attendance_records')
        .select('id,station_id,user_id,clock_in_at,clock_out_at,status,approval_status,reviewed_by,reviewed_at,review_note,correction_note,notes,created_at')
        .eq('station_id', p.data.stationId).order('clock_in_at', { ascending: false }).limit(200);
      if (a.attendant && !a.owner && !a.manager) q = q.eq('user_id', req.user.id);
      const result = await q;
      if (result.error) throw result.error;
      const records = result.data || [];
      const userIds = [...new Set(records.map(row => row.user_id))];
      const names = new Map();
      // Auth metadata is used only to label branch attendance rows; missing profiles fall back to a short ID.
      for (let i = 0; i < userIds.length; i += 8) {
        const chunk = userIds.slice(i, i + 8);
        const profiles = await Promise.all(chunk.map(async id => {
          try { const profile = await req.supabase.auth.admin.getUserById(id); return [id, profile.data?.user || null]; }
          catch { return [id, null]; }
        }));
        for (const [id, profile] of profiles) {
          const metadata = profile?.user_metadata || {};
          names.set(id, metadata.full_name || metadata.name || metadata.display_name || profile?.email || null);
        }
      }
      return res.json({ data: { records: records.map(row => ({ ...row, staff_name: names.get(row.user_id) || null })), permissions: { canReview: a.manager, isCompanyLeadership: a.owner, isAttendant: a.attendant } } });
    } catch (e) { return next(e); }
  });

  // Outstanding shift summary is deliberately explicit so attendants know exactly
  // which record, meter session, sales report or cash handover is blocking work.
  r.get('/outstanding', async (req, res, next) => {
    const p = stationSchema.safeParse({ stationId: req.query.stationId });
    if (!p.success) return fail(res, 400, 'VALIDATION_ERROR', 'Select a valid branch.');
    try {
      const a = await access(req, p.data.stationId);
      if (a.error) return fail(res, 404, 'NOT_FOUND', 'Station not found.');
      if (!a.owner && !a.manager && !a.attendant) return fail(res, 403, 'FORBIDDEN', 'You are not assigned to this branch.');
      const attendantId = a.attendant && !a.manager && !a.owner ? req.user.id : req.query.attendantId;
      if (attendantId && !z.string().uuid().safeParse(attendantId).success) return fail(res, 400, 'INVALID_ATTENDANT', 'Select a valid attendant.');
      if (!attendantId && !a.manager && !a.owner) return fail(res, 403, 'FORBIDDEN', 'You cannot view another attendant’s outstanding records.');
      if (attendantId) {
        const membership = await req.supabase.from('station_members')
          .select('user_id')
          .eq('station_id', p.data.stationId)
          .eq('user_id', attendantId)
          .eq('role', 'ATTENDANT')
          .eq('status', 'active')
          .maybeSingle();
        if (membership.error) throw membership.error;
        if (!membership.data) return fail(res, 404, 'INVALID_ATTENDANT', 'This attendant is not actively assigned to the selected branch.');
      }
      const [attendanceQ, sessionsQ, salesQ] = await Promise.all([
        req.supabase.from('attendance_records').select('id,user_id,clock_in_at,clock_out_at,approval_status,review_note,correction_note').eq('station_id', p.data.stationId).in('approval_status', ['pending','rejected']).not('clock_out_at','is',null).order('clock_out_at',{ascending:false}).limit(100),
        req.supabase.from('nozzle_sessions').select('id,attendant_id,nozzle_id,unit_of_measure,status,claimed_at,closing_reading_id').eq('station_id',p.data.stationId).in('status',['opening_pending','active','closing_pending']).order('claimed_at',{ascending:false}).limit(100),
        req.supabase.from('attendant_sales_submissions').select('id,attendant_id,reading_id,status,expected_quantity,unit_of_measure,expected_sales,total_collected,sales_variance,cash_amount,cash_recipient_user_id,submitted_at,review_note').eq('station_id',p.data.stationId).in('status',['pending','rejected']).order('submitted_at',{ascending:false}).limit(100)
      ]);
      for (const q of [attendanceQ,sessionsQ,salesQ]) if (q.error) throw q.error;
      let handoversQ = req.supabase.from('branch_accountability_transactions').select('id,from_user_id,to_user_id,amount,status,reference,transaction_date,response_note,created_at').eq('station_id',p.data.stationId).eq('transaction_type','cash_handover').in('status',['pending_acknowledgement','disputed']).order('created_at',{ascending:false}).limit(100);
      const handovers = await handoversQ; if (handovers.error) throw handovers.error;
      const filter = rows => attendantId ? rows.filter(row => row.user_id === attendantId || row.attendant_id === attendantId || row.from_user_id === attendantId || row.to_user_id === attendantId) : rows;
      const result = { attendance: filter(attendanceQ.data || []), nozzleSessions: filter(sessionsQ.data || []), salesSubmissions: filter(salesQ.data || []), cashHandovers: filter(handovers.data || []) };
      const nozzleIds=[...new Set(result.nozzleSessions.map(row=>row.nozzle_id).filter(Boolean))];
      const nozzleLabels=new Map();
      if(nozzleIds.length){const nq=await req.supabase.from('pump_nozzles').select('id,name,pump_id,station_pumps(name)').eq('station_id',p.data.stationId).in('id',nozzleIds);if(nq.error)throw nq.error;for(const nozzle of nq.data||[])nozzleLabels.set(nozzle.id,{nozzle_name:nozzle.name,pump_name:nozzle.station_pumps?.name||null});}
      const ids = [...new Set([...result.attendance.map(x=>x.user_id),...result.nozzleSessions.map(x=>x.attendant_id),...result.salesSubmissions.map(x=>x.attendant_id),...result.cashHandovers.map(x=>x.from_user_id),...result.cashHandovers.map(x=>x.to_user_id)].filter(Boolean))];
      const names = {};
      for (const id of ids) { try { const u=await req.supabase.auth.admin.getUserById(id); const user=u.data?.user; names[id]=user?.user_metadata?.full_name||user?.user_metadata?.name||user?.email||id.slice(0,8); } catch { names[id]=id.slice(0,8); } }
      result.attendance=result.attendance.map(row=>({...row,staff_name:names[row.user_id]||null}));
      result.nozzleSessions=result.nozzleSessions.map(row=>({...row,attendant_name:names[row.attendant_id]||null,...(nozzleLabels.get(row.nozzle_id)||{})}));
      result.salesSubmissions=result.salesSubmissions.map(row=>({...row,attendant_name:names[row.attendant_id]||null}));
      result.cashHandovers=result.cashHandovers.map(row=>({...row,from_name:names[row.from_user_id]||null,to_name:names[row.to_user_id]||null}));
      return res.json({data:result,names,permissions:{canAuthorizeException:a.manager}});
    } catch (e) { return next(e); }
  });

  r.post('/exceptions', async (req, res, next) => {
    const p = z.object({stationId:z.string().uuid(),attendantId:z.string().uuid(),attendanceRecordId:z.string().uuid(),reason:z.string().trim().min(10).max(1000)}).safeParse(req.body);
    if (!p.success) return fail(res,400,'VALIDATION_ERROR','Select the exact pending attendance record and provide a reason of at least 10 characters.');
    try {
      const a=await access(req,p.data.stationId);
      if (a.error) return fail(res,404,'NOT_FOUND','Branch not found.');
      if (!a.manager || a.owner) return fail(res,403,'EXACT_BRANCH_MANAGER_REQUIRED','Only the active Branch Manager assigned to this exact branch can authorize this exception.');
      const result=await req.supabase.rpc('authorize_attendant_attendance_exception',{p_station_id:p.data.stationId,p_attendant_id:p.data.attendantId,p_attendance_record_id:p.data.attendanceRecordId,p_manager_id:req.user.id,p_reason:p.data.reason});
      if (result.error) {
        const m=String(result.error.message||'');
        if(m.includes('EXACT_BRANCH_MANAGER_REQUIRED')) return fail(res,403,'EXACT_BRANCH_MANAGER_REQUIRED','Only this branch’s active manager can authorize the exception.');
        if(m.includes('ATTENDANCE_EXCEPTION_TARGET_INVALID')) return fail(res,409,'ATTENDANCE_EXCEPTION_TARGET_INVALID','The selected attendance is no longer awaiting review. Refresh the outstanding records.');
        if(m.includes('LIVE_NOZZLE_SESSION_BLOCKS_EXCEPTION')) return fail(res,409,'LIVE_NOZZLE_SESSION_BLOCKS_EXCEPTION','A live or closing-pending nozzle session cannot be overridden. Resolve the nozzle session first.');
        if(m.includes('SALES_SUBMISSION_UNRESOLVED')) return fail(res,409,'SALES_SUBMISSION_UNRESOLVED','Pending or rejected sales submissions must be resolved first.');
        if(m.includes('CASH_HANDOVER_UNRESOLVED')) return fail(res,409,'CASH_HANDOVER_UNRESOLVED','Pending or disputed cash handovers must be resolved first.');
        if(m.includes('ATTENDANCE_EXCEPTION_ALREADY_AUTHORIZED')) return fail(res,409,'ATTENDANCE_EXCEPTION_ALREADY_AUTHORIZED','An active exception already exists for this attendance record.');
        throw result.error;
      }
      return res.status(201).json({data:result.data,message:'A one-time exception for this attendance review was authorized. Other operational and financial controls remain active.'});
    } catch(e) { return next(e); }
  });

  r.post('/clock-in', async (req, res, next) => {
    const p = stationSchema.safeParse(req.body);
    if (!p.success) return fail(res, 400, 'VALIDATION_ERROR', 'Select a valid station to clock in.');
    try {
      const a = await access(req, p.data.stationId);
      if (a.error) return fail(res, 404, 'NOT_FOUND', 'Station not found.');
      if (a.owner) return fail(res, 403, 'LEADERSHIP_ATTENDANCE_OVERSIGHT_ONLY', 'Company Owners and Directors cannot clock in or out as branch staff.');
      if (a.manager) return fail(res, 403, 'MANAGER_ATTENDANCE_REVIEW_ONLY', 'Branch Managers review attendant attendance; they do not clock in or out from the manager workspace.');
      if (!a.attendant) return fail(res, 403, 'FORBIDDEN', 'Only an assigned attendant can clock in.');
      const existing = await req.supabase.from('attendance_records').select('id').eq('station_id', p.data.stationId).eq('user_id', req.user.id).is('clock_out_at', null).limit(1);
      if (existing.error) throw existing.error;
      if (existing.data?.length) return fail(res, 409, 'SHIFT_ALREADY_OPEN', 'You already have an open attendance shift at this station.');
      const q = await req.supabase.from('attendance_records').insert({ station_id: p.data.stationId, user_id: req.user.id, clock_in_at: new Date().toISOString(), status: 'open', approval_status: 'not_submitted' })
        .select('id,station_id,user_id,clock_in_at,clock_out_at,status,approval_status,created_at').single();
      if (q.error) {
        const message = String(q.error.message || '');
        if (q.error.code === '23505' || message.includes('ATTENDANCE_ALREADY_OPEN')) return fail(res, 409, 'SHIFT_ALREADY_OPEN', 'You already have an open attendance shift at this station.');
        if (message.includes('LIVE_NOZZLE_SESSION_BLOCKS_NEW_SHIFT')) return fail(res, 409, 'LIVE_NOZZLE_SESSION_OUTSTANDING', 'Your previous nozzle session is still open or awaiting closing approval. Resolve it before starting another shift.');
        if (message.includes('SALES_SUBMISSION_UNRESOLVED')) return fail(res, 409, 'SALES_SUBMISSION_OUTSTANDING', 'A previous sales submission is pending or rejected. Review and resolve it before starting another shift.');
        if (message.includes('CASH_HANDOVER_UNRESOLVED')) return fail(res, 409, 'CASH_HANDOVER_OUTSTANDING', 'A previous cash handover is awaiting recipient confirmation or is disputed. Resolve it before starting another shift.');
        if (message.includes('ATTENDANCE_REVIEW_UNRESOLVED')) return fail(res, 409, 'ATTENDANCE_REVIEW_OUTSTANDING', 'A previous attendance record is awaiting manager review or correction. Ask your Branch Manager to review it or authorize a documented exception.');
        throw q.error;
      }
      await req.supabase.from('audit_events').insert({ company_id: a.station.company_id, station_id: a.station.id, actor_user_id: req.user.id, action: 'ATTENDANCE_CLOCK_IN', entity_type: 'attendance_record', entity_id: q.data.id, metadata: { actor_role: a.manager ? 'STATION_MANAGER' : 'ATTENDANT', branch_name: a.station.name, submission_category: 'attendance' } });
      return res.status(201).json({ data: q.data });
    } catch (e) { return next(e); }
  });

  r.post('/clock-out', async (req, res, next) => {
    const p = stationSchema.safeParse(req.body);
    if (!p.success) return fail(res, 400, 'VALIDATION_ERROR', 'Select a valid station to clock out.');
    try {
      const a = await access(req, p.data.stationId);
      if (a.error) return fail(res, 404, 'NOT_FOUND', 'Station not found.');
      if (a.owner) return fail(res, 403, 'LEADERSHIP_ATTENDANCE_OVERSIGHT_ONLY', 'Company Owners and Directors cannot clock in or out as branch staff.');
      if (a.manager) return fail(res, 403, 'MANAGER_ATTENDANCE_REVIEW_ONLY', 'Branch Managers review attendant attendance; they do not clock in or out from the manager workspace.');
      if (!a.attendant) return fail(res, 403, 'FORBIDDEN', 'Only an assigned attendant can clock out.');
      const openingSession = await req.supabase.from('nozzle_sessions').select('id').eq('station_id', p.data.stationId).eq('attendant_id', req.user.id).eq('status', 'opening_pending').maybeSingle();
      if (openingSession.error) throw openingSession.error;
      if (openingSession.data) return fail(res, 409, 'NOZZLE_OPENING_REVIEW_PENDING', 'Wait for the Branch Manager to approve or reject your opening meter before checking out.');
      const q = await req.supabase.from('attendance_records').update({ clock_out_at: new Date().toISOString(), status: 'closed', approval_status: 'pending', reviewed_by: null, reviewed_at: null, review_note: null })
        .eq('station_id', p.data.stationId).eq('user_id', req.user.id).is('clock_out_at', null)
        .select('id,station_id,user_id,clock_in_at,clock_out_at,status,approval_status').maybeSingle();
      if (q.error) throw q.error;
      if (!q.data) return fail(res, 409, 'NO_OPEN_SHIFT', 'There is no open attendance shift to clock out from.');
      await req.supabase.from('audit_events').insert({ company_id: a.station.company_id, station_id: a.station.id, actor_user_id: req.user.id, action: 'ATTENDANCE_SUBMITTED_FOR_MANAGER_REVIEW', entity_type: 'attendance_record', entity_id: q.data.id, metadata: { actor_role: a.manager ? 'STATION_MANAGER' : 'ATTENDANT', branch_name: a.station.name, submission_category: 'attendance' } });
      let notificationQueued = false;
      const targetMembership = await req.supabase.from('station_members').select('role').eq('station_id', a.station.id).eq('user_id', req.user.id).eq('status', 'active').maybeSingle();
      if (!targetMembership.error && targetMembership.data) {
        let reviewerIds = [];
        if (targetMembership.data.role === 'ATTENDANT') {
          const managerRows = await req.supabase.from('station_members').select('user_id').eq('station_id', a.station.id).eq('role', 'STATION_MANAGER').eq('status', 'active');
          if (!managerRows.error) reviewerIds = (managerRows.data || []).map(x => x.user_id);
        } else if (targetMembership.data.role === 'STATION_MANAGER') {
          const leaders = await req.supabase.from('company_members').select('user_id').eq('company_id', a.station.company_id).eq('status', 'active').in('role', ['COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR']);
          if (!leaders.error) reviewerIds = (leaders.data || []).map(x => x.user_id);
        }
        const uniqueReviewers = [...new Set(reviewerIds)].filter(id => id !== req.user.id);
        if (uniqueReviewers.length) {
          const notifications = uniqueReviewers.map(user_id => ({ user_id, company_id: a.station.company_id, station_id: a.station.id, fingerprint: `attendance-review:${q.data.id}:${user_id}`, title: 'Attendance requires review', message: `${req.user.user_metadata?.full_name || req.user.email || 'A staff member'} submitted completed attendance for ${a.station.name}. Review the record in Attendance.`, severity: 'info', notification_type: 'attendance_review', action_path: '/attendance' }));
          const saved = await req.supabase.from('notification_inbox').upsert(notifications, { onConflict: 'user_id,fingerprint', ignoreDuplicates: true });
          notificationQueued = !saved.error;
        }
      }
      return res.json({ data: q.data, message: notificationQueued ? 'Attendance saved, delivered to the responsible reviewer, and queued for approval.' : 'Attendance saved and placed in the branch review queue. The reviewer can see it in Attendance; inbox notification delivery was unavailable.' });
    } catch (e) { return next(e); }
  });

  r.post('/:id/review', async (req, res, next) => {
    if (!z.string().uuid().safeParse(req.params.id).success) return fail(res, 400, 'INVALID_ATTENDANCE_ID', 'Invalid attendance record.');
    const p = reviewSchema.safeParse(req.body);
    if (!p.success) return fail(res, 400, 'VALIDATION_ERROR', 'Provide a valid attendance review decision.');
    try {
      const a = await access(req, p.data.stationId);
      if (a.error) return fail(res, 404, 'NOT_FOUND', 'Station not found.');
      const existing = await req.supabase.from('attendance_records').select('id,station_id,user_id,approval_status,clock_out_at').eq('id', req.params.id).eq('station_id', p.data.stationId).maybeSingle();
      if (existing.error) throw existing.error;
      if (!existing.data) return fail(res, 404, 'ATTENDANCE_NOT_FOUND', 'Attendance record was not found in this branch.');
      if (existing.data.user_id === req.user.id) return fail(res, 409, 'SELF_APPROVAL_NOT_ALLOWED', 'A staff member cannot approve their own attendance.');
      const targetMembership = await req.supabase.from('station_members').select('role,status').eq('station_id', p.data.stationId).eq('user_id', existing.data.user_id).maybeSingle();
      if (targetMembership.error) throw targetMembership.error;
      if (targetMembership.data?.status !== 'active') return fail(res, 409, 'ACTIVE_STAFF_ASSIGNMENT_REQUIRED', 'The staff member no longer has an active assignment to this branch.');
      if (targetMembership.data.role === 'ATTENDANT' && (!a.manager || a.owner)) return fail(res, 403, 'EXACT_BRANCH_MANAGER_REQUIRED', 'Only the active manager assigned to this exact branch can review attendant attendance.');
      if (targetMembership.data.role === 'STATION_MANAGER' && !a.owner) return fail(res, 403, 'COMPANY_LEADERSHIP_REVIEW_REQUIRED', 'Company Owner/Director reviews branch manager attendance.');
      if (!['ATTENDANT','STATION_MANAGER'].includes(targetMembership.data.role)) return fail(res, 403, 'ACTIVE_STAFF_ASSIGNMENT_REQUIRED', 'Only assigned branch staff attendance can be reviewed.');
      if (existing.data.approval_status !== 'pending' || !existing.data.clock_out_at) return fail(res, 409, 'ATTENDANCE_NOT_PENDING', 'Only completed attendance submissions can be reviewed.');
      if (!p.data.approve && String(p.data.note || '').trim().length < 3) return fail(res, 400, 'REJECTION_REASON_REQUIRED', 'Enter a reason when rejecting attendance.');
      const result = await req.supabase.rpc('review_attendance_record', { p_attendance_id: req.params.id, p_reviewer: req.user.id, p_approve: p.data.approve, p_note: p.data.note || null });
      if (result.error) {
        const m = String(result.error.message || '');
        if (m.includes('INVALID_ATTENDANCE_REVIEW')) return fail(res, 400, 'VALIDATION_ERROR', 'A valid approval or rejection decision is required.');
        if (m.includes('EXACT_BRANCH_MANAGER_REQUIRED')) return fail(res, 403, 'EXACT_BRANCH_MANAGER_REQUIRED', 'Only the active manager assigned to this exact branch can review attendant attendance.');
        if (m.includes('COMPANY_LEADERSHIP_REVIEW_REQUIRED')) return fail(res, 403, 'COMPANY_LEADERSHIP_REVIEW_REQUIRED', 'Company Owner/Director reviews branch manager attendance.');
        if (m.includes('SELF_APPROVAL_NOT_ALLOWED')) return fail(res, 409, 'SELF_APPROVAL_NOT_ALLOWED', 'A manager cannot approve their own attendance.');
        if (m.includes('ATTENDANCE_NOT_PENDING')) return fail(res, 409, 'ATTENDANCE_NOT_PENDING', 'This attendance submission has already been reviewed.');
        if (m.includes('REJECTION_REASON_REQUIRED')) return fail(res, 400, 'REJECTION_REASON_REQUIRED', 'Enter a reason when rejecting attendance.');
        throw result.error;
      }
      return res.json({ data: result.data });
    } catch (e) { return next(e); }
  });

  r.post('/:id/resubmit', async (req, res, next) => {
    if (!z.string().uuid().safeParse(req.params.id).success) return fail(res, 400, 'INVALID_ATTENDANCE_ID', 'Invalid attendance record.');
    const p = correctionSchema.safeParse(req.body);
    if (!p.success) return fail(res, 400, 'VALIDATION_ERROR', 'Provide corrected clock-in and clock-out times and explain the correction.');

    try {
      const a = await access(req, p.data.stationId);
      if (a.error) return fail(res, 404, 'NOT_FOUND', 'Station not found.');
      if (a.owner) return fail(res, 403, 'LEADERSHIP_ATTENDANCE_OVERSIGHT_ONLY', 'Company Owners and Directors cannot submit attendant attendance corrections.');
      if (a.manager) return fail(res, 403, 'MANAGER_ATTENDANCE_REVIEW_ONLY', 'Branch Managers review attendant attendance and cannot submit attendance corrections as an attendant.');
      if (!a.attendant) return fail(res, 403, 'FORBIDDEN', 'Only an assigned attendant can correct their own attendance.')
      if (new Date(p.data.clockOutAt) <= new Date(p.data.clockInAt)) return fail(res, 400, 'INVALID_ATTENDANCE_RANGE', 'Clock-out must be later than clock-in.');

      const result = await req.supabase.rpc('resubmit_attendance_correction', {
        p_attendance_id: req.params.id,
        p_station_id: p.data.stationId,
        p_actor: req.user.id,
        p_clock_in_at: p.data.clockInAt,
        p_clock_out_at: p.data.clockOutAt,
        p_note: p.data.note
      });

      if (result.error) {
        const m = String(result.error.message || '');
        if (m.includes('INVALID_ATTENDANCE_CORRECTION')) return fail(res, 400, 'VALIDATION_ERROR', 'Provide valid corrected attendance times and a correction note.');
        if (m.includes('ATTENDANCE_NOT_FOUND')) return fail(res, 404, 'ATTENDANCE_NOT_FOUND', 'Your attendance record was not found in this branch.');
        if (m.includes('ATTENDANCE_NOT_REJECTED')) return fail(res, 409, 'ATTENDANCE_NOT_REJECTED', 'Only rejected attendance can be corrected and resubmitted.');
        if (m.includes('ACTIVE_STAFF_ASSIGNMENT_REQUIRED')) return fail(res, 403, 'ACTIVE_STAFF_ASSIGNMENT_REQUIRED', 'An active assignment to this branch is required to resubmit attendance.');
        if (m.includes('ATTENDANCE_STATION_NOT_FOUND')) return fail(res, 404, 'NOT_FOUND', 'Station not found.');
        throw result.error;
      }

      const updated = result.data;
      if (!updated) throw new Error('Attendance correction RPC returned no record.');

      // Notifications are best-effort; correction and audit are already committed.
      try {
        const targetMembership = await req.supabase
          .from('station_members')
          .select('role')
          .eq('station_id', a.station.id)
          .eq('user_id', req.user.id)
          .eq('status', 'active')
          .maybeSingle();

        if (targetMembership.error) {
          req.log?.warn?.({ err: targetMembership.error, attendanceId: req.params.id }, 'Could not determine attendance correction reviewers');
        } else {
          let reviewerIds = [];

          if (targetMembership.data?.role === 'ATTENDANT') {
            const managers = await req.supabase
              .from('station_members')
              .select('user_id')
              .eq('station_id', a.station.id)
              .eq('role', 'STATION_MANAGER')
              .eq('status', 'active');

            if (managers.error) {
              req.log?.warn?.({ err: managers.error, attendanceId: req.params.id }, 'Could not load attendance correction reviewers');
            } else {
              reviewerIds = (managers.data || []).map(x => x.user_id);
            }
          } else if (targetMembership.data?.role === 'STATION_MANAGER') {
            const leaders = await req.supabase
              .from('company_members')
              .select('user_id')
              .eq('company_id', a.station.company_id)
              .eq('status', 'active')
              .in('role', ['COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR']);

            if (leaders.error) {
              req.log?.warn?.({ err: leaders.error, attendanceId: req.params.id }, 'Could not load company attendance reviewers');
            } else {
              reviewerIds = (leaders.data || []).map(x => x.user_id);
            }
          }

          const notifications = [...new Set(reviewerIds)]
            .filter(id => id !== req.user.id)
            .map(user_id => ({
              user_id,
              company_id: a.station.company_id,
              station_id: a.station.id,
              fingerprint: `attendance-resubmitted:${req.params.id}:${Date.now()}:${user_id}`,
              title: 'Corrected attendance requires review',
              message: `${req.user.user_metadata?.full_name || req.user.email || 'A staff member'} corrected and resubmitted attendance for ${a.station.name}. Review the record in Attendance.`,
              severity: 'info',
              notification_type: 'attendance_review',
              action_path: '/attendance'
            }));

          if (notifications.length) {
            const queued = await req.supabase.from('notification_inbox').insert(notifications);
            if (queued.error) {
              req.log?.warn?.({ err: queued.error, attendanceId: req.params.id }, 'Attendance correction notification could not be queued');
            }
          }
        }
      } catch (notificationError) {
        req.log?.warn?.({ err: notificationError, attendanceId: req.params.id }, 'Attendance correction notification processing failed');
      }

      return res.json({ data: updated, message: 'Corrected attendance resubmitted to the assigned reviewer for approval.' });
    } catch (e) { return next(e); }
  });

  return r;
}
