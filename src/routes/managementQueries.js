import { Router } from 'express';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';

const LEADERSHIP_ROLES = ['COMPANY_OWNER', 'COMPANY_DIRECTOR'];
const MANAGER_ROLE = 'STATION_MANAGER';
const EVIDENCE_BUCKET = 'enterprise-payment-evidence';

function fail(res, status, code, message) {
  return res.status(status).json({ error: { code, message } });
}

async function getProfiles(supabase, userIds) {
  const ids = [...new Set(userIds.filter(Boolean))];
  const profiles = new Map();

  for (let i = 0; i < ids.length; i += 5) {
    const batch = ids.slice(i, i + 5);
    const results = await Promise.all(batch.map(async id => {
      try {
        const result = await supabase.auth.admin.getUserById(id);
        const metadata = result.data?.user?.user_metadata || {};
        return [id, {
          fullName: metadata.full_name || metadata.name ||
            metadata.display_name || 'Name unavailable'
        }];
      } catch {
        return [id, { fullName: 'Name unavailable' }];
      }
    }));

    for (const [id, profile] of results) profiles.set(id, profile);
  }

  return profiles;
}

async function getAccessScope(req) {
  const userId = req.user.id;
  const [leadershipResult, managerResult] = await Promise.all([
    req.supabase.from('company_members')
      .select('company_id,role')
      .eq('user_id', userId)
      .eq('status', 'active')
      .in('role', LEADERSHIP_ROLES),
    req.supabase.from('station_members')
      .select('station_id')
      .eq('user_id', userId)
      .eq('role', MANAGER_ROLE)
      .eq('status', 'active')
  ]);

  if (leadershipResult.error) throw leadershipResult.error;
  if (managerResult.error) throw managerResult.error;

  const stationIds = [...new Set(
    (managerResult.data || []).map(row => row.station_id).filter(Boolean)
  )];

  return {
    companyIds: [...new Set((leadershipResult.data || []).map(row => row.company_id))],
    stationIds,
    isManager: stationIds.length > 0
  };
}

async function getQueryAccess(req, queryId) {
  const queryResult = await req.supabase.from('management_queries')
    .select('*')
    .eq('id', queryId)
    .maybeSingle();

  if (queryResult.error) throw queryResult.error;
  const query = queryResult.data;
  if (!query) return { error: 'not_found' };

  if (query.assigned_manager_user_id === req.user.id) {
    const managerMembership = await req.supabase.from('station_members')
      .select('station_id')
      .eq('station_id', query.station_id)
      .eq('user_id', req.user.id)
      .eq('role', MANAGER_ROLE)
      .eq('status', 'active')
      .maybeSingle();

    if (managerMembership.error) throw managerMembership.error;
    if (managerMembership.data) return { query, role: MANAGER_ROLE };
  }

  const membership = await req.supabase.from('company_members')
    .select('role')
    .eq('company_id', query.company_id)
    .eq('user_id', req.user.id)
    .eq('status', 'active')
    .in('role', LEADERSHIP_ROLES)
    .maybeSingle();

  if (membership.error) throw membership.error;
  if (membership.data) return { query, role: membership.data.role };

  return { error: 'forbidden' };
}

export default function managementQueryRoutes() {
  const r = Router();

  // Branches available for formal queries. Only Owner/Director can use this list.
  r.get('/branches', async (req, res, next) => {
    try {
      const scope = await getAccessScope(req);
      if (!scope.companyIds.length) {
        return fail(res, 403, 'MANAGEMENT_QUERY_LEADERSHIP_REQUIRED',
          'Only Company Owners and Directors can issue management queries.');
      }

      const branchesResult = await req.supabase.from('stations')
        .select('id,company_id,name,address,status')
        .in('company_id', scope.companyIds)
        .eq('status', 'active')
        .order('name');

      if (branchesResult.error) throw branchesResult.error;
      const branches = branchesResult.data || [];
      const stationIds = branches.map(branch => branch.id);

      if (!stationIds.length) return res.json({ data: [] });

      const managersResult = await req.supabase.from('station_members')
        .select('station_id,user_id')
        .in('station_id', stationIds)
        .eq('role', MANAGER_ROLE)
        .eq('status', 'active');

      if (managersResult.error) throw managersResult.error;

      const managers = managersResult.data || [];
      const profiles = await getProfiles(
        req.supabase,
        managers.map(manager => manager.user_id)
      );

      const byStation = new Map();
      for (const manager of managers) {
        const list = byStation.get(manager.station_id) || [];
        list.push(manager);
        byStation.set(manager.station_id, list);
      }

      res.json({
        data: branches.map(branch => {
          const assigned = byStation.get(branch.id) || [];
          const manager = assigned.length === 1 ? assigned[0] : null;
          return {
            ...branch,
            managerUserId: manager?.user_id || null,
            managerName: manager
              ? profiles.get(manager.user_id)?.fullName || 'Name unavailable'
              : null,
            managerAssignmentReady: assigned.length === 1
          };
        })
      });
    } catch (error) {
      next(error);
    }
  });

  // Company-wide leadership view and permanently assigned Manager view.
  r.get('/', async (req, res, next) => {
    try {
      const scope = await getAccessScope(req);
      if (!scope.companyIds.length && !scope.isManager) {
        return fail(res, 403, 'MANAGEMENT_QUERY_ACCESS_REQUIRED',
          'Management Queries are available only to Company Owners, Directors and assigned Branch Managers.');
      }

      const results = [];

      if (scope.companyIds.length) {
        const leadershipQueries = await req.supabase.from('management_queries')
          .select('*')
          .in('company_id', scope.companyIds)
          .order('created_at', { ascending: false })
          .limit(200);

        if (leadershipQueries.error) throw leadershipQueries.error;
        results.push(...(leadershipQueries.data || []));
      }

      if (scope.isManager) {
        const managerQueries = await req.supabase.from('management_queries')
          .select('*')
          .eq('assigned_manager_user_id', req.user.id)
          .in('station_id', scope.stationIds)
          .order('created_at', { ascending: false })
          .limit(200);

        if (managerQueries.error) throw managerQueries.error;
        results.push(...(managerQueries.data || []));
      }

      const uniqueQueries = [...new Map(results.map(query => [query.id, query])).values()]
        .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

      const stationIds = [...new Set(uniqueQueries.map(query => query.station_id))];
      const userIds = [...new Set(uniqueQueries.flatMap(query => [
        query.created_by, query.assigned_manager_user_id
      ]))];

      const [stationsResult, profiles] = await Promise.all([
        stationIds.length
          ? req.supabase.from('stations').select('id,name').in('id', stationIds)
          : Promise.resolve({ data: [], error: null }),
        getProfiles(req.supabase, userIds)
      ]);

      if (stationsResult.error) throw stationsResult.error;
      const stationNames = new Map(
        (stationsResult.data || []).map(station => [station.id, station.name])
      );

      res.json({
        data: uniqueQueries.map(query => ({
          ...query,
          branchName: stationNames.get(query.station_id) || 'Branch unavailable',
          creatorName: profiles.get(query.created_by)?.fullName || 'Name unavailable',
          managerName: profiles.get(query.assigned_manager_user_id)?.fullName ||
            'Name unavailable'
        }))
      });
    } catch (error) {
      next(error);
    }
  });

  // Full query detail and immutable event history.
  r.get('/:id', async (req, res, next) => {
    try {
      const queryId = z.string().uuid().safeParse(req.params.id);
      if (!queryId.success) {
        return fail(res, 400, 'INVALID_QUERY_ID', 'A valid query ID is required.');
      }

      const access = await getQueryAccess(req, queryId.data);
      if (access.error === 'not_found') {
        return fail(res, 404, 'MANAGEMENT_QUERY_NOT_FOUND', 'This management query was not found.');
      }
      if (access.error) {
        return fail(res, 403, 'MANAGEMENT_QUERY_FORBIDDEN', 'You cannot access this management query.');
      }

      const [eventsResult, stationResult] = await Promise.all([
        req.supabase.from('management_query_events')
          .select('*')
          .eq('query_id', queryId.data)
          .order('created_at', { ascending: true }),
        req.supabase.from('stations')
          .select('id,name')
          .eq('id', access.query.station_id)
          .maybeSingle()
      ]);

      if (eventsResult.error) throw eventsResult.error;
      if (stationResult.error) throw stationResult.error;

      const events = eventsResult.data || [];
      const profiles = await getProfiles(
        req.supabase,
        events.map(event => event.actor_user_id)
      );

      const detailedEvents = await Promise.all(events.map(async event => {
        const paths = Array.isArray(event.evidence_paths) ? event.evidence_paths : [];
        const evidence = await Promise.all(paths.map(async path => {
          const signed = await req.supabase.storage
            .from(EVIDENCE_BUCKET)
            .createSignedUrl(path, 600);

          return {
            path,
            url: signed.error ? null : signed.data?.signedUrl || null
          };
        }));

        return {
          ...event,
          actorName: profiles.get(event.actor_user_id)?.fullName || 'Name unavailable',
          evidence
        };
      }));

      res.json({
        data: {
          ...access.query,
          branchName: stationResult.data?.name || 'Branch unavailable',
          managerName: (await getProfiles(req.supabase, [
            access.query.assigned_manager_user_id
          ])).get(access.query.assigned_manager_user_id)?.fullName || 'Name unavailable',
          accessRole: access.role,
          events: detailedEvents
        }
      });
    } catch (error) {
      next(error);
    }
  });
  // Create a formal query and atomically assign the active Branch Manager.
  r.post('/', async (req, res, next) => {
    try {
      const parsed = z.object({
        stationId: z.string().uuid(),
        subject: z.string().trim().min(3).max(180),
        details: z.string().trim().min(3).max(10000)
      }).strict().safeParse(req.body);

      if (!parsed.success) {
        return fail(res, 400, 'INVALID_MANAGEMENT_QUERY_INPUT',
          'Provide a valid branch, subject and query details.');
      }

      const scope = await getAccessScope(req);
      if (!scope.companyIds.length) {
        return fail(res, 403, 'MANAGEMENT_QUERY_LEADERSHIP_REQUIRED',
          'Only Company Owners and Directors can issue management queries.');
      }

      const station = await req.supabase.from('stations')
        .select('id,company_id')
        .eq('id', parsed.data.stationId)
        .maybeSingle();

      if (station.error) throw station.error;
      if (!station.data || !scope.companyIds.includes(station.data.company_id)) {
        return fail(res, 404, 'MANAGEMENT_QUERY_STATION_UNAVAILABLE',
          'The selected branch is unavailable to your account.');
      }

      const created = await req.supabase.rpc('create_management_query', {
        p_actor_user_id: req.user.id,
        p_station_id: parsed.data.stationId,
        p_subject: parsed.data.subject,
        p_details: parsed.data.details
      });

      if (created.error) {
        const code = created.error.message || '';
        if (code.includes('ACTIVE_BRANCH_MANAGER_NOT_FOUND') ||
            code.includes('MULTIPLE_ACTIVE_BRANCH_MANAGERS')) {
          return fail(res, 409, code, 'The branch must have exactly one active Branch Manager.');
        }
        if (code.includes('MANAGEMENT_QUERY_STATION_UNAVAILABLE')) {
          return fail(res, 409, 'MANAGEMENT_QUERY_STATION_UNAVAILABLE',
            'The branch is not currently available for a query.');
        }
        if (code.includes('MANAGEMENT_QUERY_CREATION_FORBIDDEN')) {
          return fail(res, 403, 'MANAGEMENT_QUERY_CREATION_FORBIDDEN',
            'You are not authorized to issue this query.');
        }
        throw created.error;
      }

      res.status(201).json({ data: { id: created.data } });
    } catch (error) {
      next(error);
    }
  });

  // Issue a signed upload URL only to the Manager assigned to this query.
  r.post('/:id/evidence-upload', async (req, res, next) => {
    try {
      const id = z.string().uuid().safeParse(req.params.id);
      const input = z.object({
        fileName: z.string().trim().min(1).max(180),
        contentType: z.enum(['image/jpeg', 'image/png', 'application/pdf'])
      }).strict().safeParse(req.body);

      if (!id.success || !input.success) {
        return fail(res, 400, 'INVALID_EVIDENCE_UPLOAD',
          'Provide a valid query ID, file name and supported file type.');
      }

      const access = await getQueryAccess(req, id.data);
      if (access.error === 'not_found') {
        return fail(res, 404, 'MANAGEMENT_QUERY_NOT_FOUND', 'This query was not found.');
      }
      if (access.error || access.role !== MANAGER_ROLE) {
        return fail(res, 403, 'MANAGEMENT_QUERY_EVIDENCE_FORBIDDEN',
          'Only the assigned Branch Manager can attach evidence.');
      }
      if (!['awaiting_manager_response', 'clarification_required', 'reopened']
        .includes(access.query.status)) {
        return fail(res, 409, 'MANAGEMENT_QUERY_NOT_AWAITING_RESPONSE',
          'Evidence can only be uploaded while a response is pending.');
      }

      const extension = {
        'image/jpeg': 'jpg',
        'image/png': 'png',
        'application/pdf': 'pdf'
      }[input.data.contentType];

      const path = `management-queries/${id.data}/${req.user.id}/${randomUUID()}.${extension}`;
      const signed = await req.supabase.storage
        .from(EVIDENCE_BUCKET)
        .createSignedUploadUrl(path);

      if (signed.error) throw signed.error;

      res.status(201).json({
        data: {
          bucket: EVIDENCE_BUCKET,
          path,
          token: signed.data.token,
          contentType: input.data.contentType,
          maxBytes: 5 * 1024 * 1024
        }
      });
    } catch (error) {
      next(error);
    }
  });

  // Submit a Manager response or an Owner/Director decision.
  r.post('/:id/transition', async (req, res, next) => {
    try {
      const id = z.string().uuid().safeParse(req.params.id);
      const input = z.object({
        action: z.enum([
          'manager_response',
          'clarification_requested',
          'resolved',
          'reopened'
        ]),
        message: z.string().trim().min(1).max(10000),
        evidencePaths: z.array(z.string().min(1).max(500)).max(5).default([])
      }).strict().safeParse(req.body);

      if (!id.success || !input.success) {
        return fail(res, 400, 'INVALID_MANAGEMENT_QUERY_TRANSITION',
          'Provide a valid query ID, action, message and evidence list.');
      }

      const access = await getQueryAccess(req, id.data);
      if (access.error === 'not_found') {
        return fail(res, 404, 'MANAGEMENT_QUERY_NOT_FOUND',
          'This management query was not found.');
      }
      if (access.error) {
        return fail(res, 403, 'MANAGEMENT_QUERY_FORBIDDEN',
          'You cannot access this management query.');
      }

      const { action, message, evidencePaths } = input.data;
      const isManager = access.role === MANAGER_ROLE;

      if (isManager && action !== 'manager_response') {
        return fail(res, 403, 'MANAGEMENT_QUERY_MANAGER_ACTION_FORBIDDEN',
          'Branch Managers may only submit responses to their assigned queries.');
      }
      if (!isManager && ![
        'clarification_requested', 'resolved', 'reopened'
      ].includes(action)) {
        return fail(res, 403, 'MANAGEMENT_QUERY_LEADERSHIP_ACTION_REQUIRED',
          'Only Company Owners and Directors may review or decide on responses.');
      }

      if (isManager) {
        const prefix = `management-queries/${id.data}/${req.user.id}/`;
        for (const path of evidencePaths) {
          if (!path.startsWith(prefix) || path.includes('..')) {
            return fail(res, 400, 'INVALID_MANAGEMENT_QUERY_EVIDENCE',
              'Evidence must belong to this query and your assigned Manager account.');
          }

          const existing = await req.supabase.storage
            .from(EVIDENCE_BUCKET)
            .createSignedUrl(path, 60);

          if (existing.error || !existing.data?.signedUrl) {
            return fail(res, 400, 'MANAGEMENT_QUERY_EVIDENCE_NOT_FOUND',
              'One or more evidence files could not be verified.');
          }
        }
      } else if (evidencePaths.length) {
        return fail(res, 400, 'MANAGEMENT_QUERY_EVIDENCE_NOT_ALLOWED',
          'Evidence attachments are only accepted with a Branch Manager response.');
      }

      const transitioned = await req.supabase.rpc('transition_management_query', {
        p_actor_user_id: req.user.id,
        p_query_id: id.data,
        p_action: action,
        p_message: message,
        p_evidence_paths: evidencePaths
      });

      if (transitioned.error) {
        const errorText = transitioned.error.message || '';
        const knownErrors = [
          'MANAGEMENT_QUERY_NOT_FOUND',
          'MANAGEMENT_QUERY_MANAGER_FORBIDDEN',
          'MANAGEMENT_QUERY_RESPONSE_NOT_ALLOWED',
          'MANAGEMENT_QUERY_LEADERSHIP_FORBIDDEN',
          'MANAGEMENT_QUERY_CLARIFICATION_NOT_ALLOWED',
          'MANAGEMENT_QUERY_RESOLUTION_NOT_ALLOWED',
          'MANAGEMENT_QUERY_REOPEN_NOT_ALLOWED',
          'INVALID_MANAGEMENT_QUERY_TRANSITION'
        ];
        const matched = knownErrors.find(code => errorText.includes(code));

        if (matched) {
          const status = matched.includes('FORBIDDEN') ? 403
            : matched.includes('NOT_FOUND') ? 404
              : matched.includes('INVALID') ? 400 : 409;
          return fail(res, status, matched,
            'This action is not permitted for the query’s current status or your role.');
        }
        throw transitioned.error;
      }

      res.json({ data: { id: id.data, status: transitioned.data } });
    } catch (error) {
      next(error);
    }
  });

  return r;
}
