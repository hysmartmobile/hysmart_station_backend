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

  r.post('/clock-in', async (req, res, next) => {
    const p = stationSchema.safeParse(req.body);
    if (!p.success) return fail(res, 400, 'VALIDATION_ERROR', 'Select a valid station to clock in.');
    try {
      const a = await access(req, p.data.stationId);
      if (a.error) return fail(res, 404, 'NOT_FOUND', 'Station not found.');
      if (!a.attendant && !a.manager) return fail(res, 403, 'FORBIDDEN', 'Only assigned station staff can clock in.');
      const existing = await req.supabase.from('attendance_records').select('id').eq('station_id', p.data.stationId).eq('user_id', req.user.id).is('clock_out_at', null).limit(1);
      if (existing.error) throw existing.error;
      if (existing.data?.length) return fail(res, 409, 'SHIFT_ALREADY_OPEN', 'You already have an open attendance shift at this station.');
      const q = await req.supabase.from('attendance_records').insert({ station_id: p.data.stationId, user_id: req.user.id, clock_in_at: new Date().toISOString(), status: 'open', approval_status: 'not_submitted' })
        .select('id,station_id,user_id,clock_in_at,clock_out_at,status,approval_status,created_at').single();
      if (q.error) {
        if (q.error.code === '23505') return fail(res, 409, 'SHIFT_ALREADY_OPEN', 'You already have an open attendance shift at this station.');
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
      if (!a.attendant && !a.manager) return fail(res, 403, 'FORBIDDEN', 'Only assigned station staff can clock out.');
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
      if (targetMembership.data.role === 'ATTENDANT' && !a.manager) return fail(res, 403, 'EXACT_BRANCH_MANAGER_REQUIRED', 'Only the active manager assigned to this exact branch can review attendant attendance.');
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
      if (!a.attendant && !a.manager) return fail(res, 403, 'FORBIDDEN', 'Only assigned staff can correct their own attendance.');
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
