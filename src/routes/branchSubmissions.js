import { Router } from 'express';

const leaderRoles = ['COMPANY_OWNER', 'COMPANY_ADMIN', 'COMPANY_DIRECTOR'];
const managerRole = 'STATION_MANAGER';

async function profileNames(supabase, ids) {
  const names = new Map();
  for (let i = 0; i < ids.length; i += 8) {
    const batch = await Promise.all(ids.slice(i, i + 8).map(async id => {
      try {
        const result = await supabase.auth.admin.getUserById(id);
        const user = result.data?.user;
        const meta = user?.user_metadata || {};
        return [id, meta.full_name || meta.name || meta.display_name || user?.email || null];
      } catch { return [id, null]; }
    }));
    for (const [id, name] of batch) names.set(id, name);
  }
  return names;
}

export default function branchSubmissionRoutes() {
  const router = Router();
  router.get('/', async (req, res, next) => {
    try {
      const memberships = await req.supabase.from('company_members')
        .select('company_id,role').eq('user_id', req.user.id).eq('status', 'active').in('role', leaderRoles);
      if (memberships.error) throw memberships.error;
      const companyIds = [...new Set((memberships.data || []).map(row => row.company_id).filter(Boolean))];
      if (!companyIds.length) return res.status(403).json({ error: { code: 'OWNER_REQUIRED', message: 'Company Owner or Director access is required.' } });

      const branchResult = await req.supabase.from('stations')
        .select('id,name,address,company_id').in('company_id', companyIds).order('name');
      if (branchResult.error) throw branchResult.error;
      const branches = branchResult.data || [];
      const branchIds = branches.map(row => row.id);
      if (!branchIds.length) return res.json({ data: { branches: [], managers: [], submissions: [], truncated: false } });

      const managerResult = await req.supabase.from('station_members')
        .select('station_id,user_id,role,status,created_at')
        .in('station_id', branchIds).eq('role', managerRole);
      if (managerResult.error) throw managerResult.error;
      const managerMemberships = managerResult.data || [];
      const activeManagers = managerMemberships.filter(row => row.status === 'active');
      const managerIds = [...new Set(managerMemberships.map(row => row.user_id))];
      if (!managerIds.length) return res.json({ data: { branches, managers: [], submissions: [], truncated: false } });
      const eventResult = await req.supabase.from('audit_events')
        .select('id,company_id,station_id,actor_user_id,action,entity_type,entity_id,metadata,created_at')
        .in('station_id', branchIds).in('actor_user_id', managerIds)
        .order('created_at', { ascending: false }).limit(3000);
      if (eventResult.error) throw eventResult.error;
      const submissions = eventResult.data || [];
      const nameIds = [...new Set([...managerIds, ...submissions.map(row => row.actor_user_id)])];
      const names = await profileNames(req.supabase, nameIds);
      const branchById = new Map(branches.map(row => [row.id, row]));
      const managerRows = activeManagers.map(row => ({
        stationId: row.station_id,
        stationName: branchById.get(row.station_id)?.name || 'Branch',
        userId: row.user_id,
        fullName: names.get(row.user_id) || 'Name unavailable',
        role: row.role,
      }));
      const managerByKey = new Map(managerMemberships.map(row => [`${row.station_id}:${row.user_id}`, { stationId: row.station_id, stationName: branchById.get(row.station_id)?.name || 'Branch', userId: row.user_id, fullName: names.get(row.user_id) || 'Name unavailable', role: row.role, status: row.status }]));
      const rows = submissions.map(row => {
        const manager = managerByKey.get(`${row.station_id}:${row.actor_user_id}`);
        return {
          id: row.id,
          stationId: row.station_id,
          branchName: branchById.get(row.station_id)?.name || 'Branch',
          companyId: row.company_id,
          managerUserId: row.actor_user_id,
          managerName: manager?.fullName || names.get(row.actor_user_id) || 'Name unavailable',
          managerRole: row.metadata?.actor_role || manager?.role || managerRole,
          submissionCategory: row.metadata?.submission_category || row.entity_type || 'branch_activity',
          action: row.action,
          entityType: row.entity_type,
          entityId: row.entity_id,
          metadata: row.metadata || {},
          submittedAt: row.created_at,
        };
      });
      return res.json({ data: { branches, managers: managerRows, submissions: rows, truncated: (eventResult.data || []).length >= 3000 } });
    } catch (error) { return next(error); }
  });
  return router;
}
