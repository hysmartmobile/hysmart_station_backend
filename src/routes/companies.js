
import { Router } from 'express';
import { z } from 'zod';

const SUPPORTED_CURRENCIES = ['NGN','USD','CAD','GHS','KES','ZAR','GBP','EUR','AUD','INR','PKR','UGX','TZS','RWF','XOF','XAF','AED'];
const schema = z.object({
  name: z.string().trim().min(2).max(160),
  currency: z.enum(SUPPORTED_CURRENCIES).default('NGN'),
});

const datePattern = /^\d{4}-\d{2}-\d{2}$/;

function validDateRange(from, to) {
  if (
    !datePattern.test(from || '') ||
    !datePattern.test(to || '')
  ) {
    return false;
  }

  const a = new Date(`${from}T00:00:00Z`);
  const b = new Date(`${to}T00:00:00Z`);

  if (
    !Number.isFinite(a.getTime()) ||
    !Number.isFinite(b.getTime()) ||
    a.toISOString().slice(0, 10) !== from ||
    b.toISOString().slice(0, 10) !== to
  ) {
    return false;
  }

  return a <= b && (b - a) / 86400000 <= 366;
}

function inRange(q, column, from, to) {
  const start = `${from}T00:00:00.000+01:00`;
  const end = new Date(
    new Date(`${to}T00:00:00.000+01:00`).getTime() + 86400000
  ).toISOString();

  return q.gte(column, start).lt(column, end);
}

const sum = (rows, key) =>
  (rows || []).reduce(
    (total, row) => total + Number(row[key] || 0),
    0
  );

async function fetchPaged(makeQuery, orderColumn, cap = 100000) {
  const rows = [];
  for (let offset = 0; offset < cap; offset += 1000) {
    let query = makeQuery().order(orderColumn, { ascending: true });
    if (orderColumn !== 'id') query = query.order('id', { ascending: true });
    const result = await query.range(offset, Math.min(offset + 999, cap - 1));
    if (result.error) throw result.error;
    rows.push(...(result.data || []));
    if (!result.data || result.data.length < 1000) return { rows, truncated: false };
  }
  return { rows, truncated: true };
}

async function companyLeadership(req) {
  const q = await req.supabase
    .from('company_members')
    .select('company_id,role')
    .eq('user_id', req.user.id)
    .eq('status', 'active')
    .in('role', ['COMPANY_OWNER', 'COMPANY_ADMIN', 'COMPANY_DIRECTOR'])
    .limit(1)
    .maybeSingle();

  if (q.error) throw q.error;

  return q.data;
}

// Resolve the accounting currency from the authorized company record.
// Reports must never reference an undeclared currency helper or silently
// relabel financial values using a per-user preference.
async function companyCurrency(req, companyId) {
  const result = await req.supabase
    .from('companies')
    .select('currency')
    .eq('id', companyId)
    .maybeSingle();

  if (result.error) throw result.error;
  if (!result.data) {
    const error = new Error('COMPANY_NOT_FOUND');
    error.code = 'COMPANY_NOT_FOUND';
    throw error;
  }

  return result.data.currency || 'NGN';
}

export default function companyRoutes() {
  const r = Router();

  // Company base currency is a company-level accounting choice, not a per-user display toggle.
  // It can be changed only before a station is created, preventing silent relabelling of money.
  r.get('/settings', async (req, res, next) => {
    try {
      const membership = await req.supabase.from('company_members')
        .select('company_id,role').eq('user_id', req.user.id).eq('status', 'active')
        .in('role', ['COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR']).limit(1).maybeSingle();
      if (membership.error) throw membership.error;
      if (!membership.data) return res.status(403).json({error:{code:'FORBIDDEN',message:'Company owner or director access is required.'}});
      const [company, stations] = await Promise.all([
        req.supabase.from('companies').select('id,name,currency').eq('id', membership.data.company_id).single(),
        req.supabase.from('stations').select('id').eq('company_id', membership.data.company_id).limit(1),
      ]);
      if (company.error) throw company.error;
      if (stations.error) throw stations.error;
      return res.json({data:{...company.data, canChangeCurrency: (stations.data || []).length === 0, supportedCurrencies: SUPPORTED_CURRENCIES}});
    } catch (e) { next(e); }
  });

  r.put('/settings/currency', async (req, res, next) => {
    const parsed = z.object({currency:z.enum(SUPPORTED_CURRENCIES)}).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({error:{code:'INVALID_CURRENCY',message:'Choose a supported company currency.'}});
    try {
      const membership = await req.supabase.from('company_members')
        .select('company_id,role').eq('user_id', req.user.id).eq('status', 'active')
        .in('role', ['COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR']).limit(1).maybeSingle();
      if (membership.error) throw membership.error;
      if (!membership.data) return res.status(403).json({error:{code:'OWNER_REQUIRED',message:'Only a company owner or director can change the company currency.'}});
      const stations = await req.supabase.from('stations').select('id').eq('company_id', membership.data.company_id).limit(1);
      if (stations.error) throw stations.error;
      if ((stations.data || []).length) return res.status(409).json({error:{code:'CURRENCY_LOCKED',message:'Company currency is locked after the first station is created. Changing it safely requires a reviewed financial conversion.'}});
      const updated = await req.supabase.from('companies').update({currency:parsed.data.currency}).eq('id', membership.data.company_id).select('id,name,currency').single();
      if (updated.error) throw updated.error;
      await req.supabase.from('audit_events').insert({company_id:membership.data.company_id,actor_user_id:req.user.id,action:'COMPANY_CURRENCY_UPDATED',entity_type:'company',entity_id:membership.data.company_id,metadata:{currency:parsed.data.currency}});
      return res.json({data:{...updated.data,canChangeCurrency:true}});
    } catch (e) { next(e); }
  });

  // Company-wide branch manager directory and attendance aggregates.
  // Full profile details are resolved server-side and only returned to active company leaders.
  r.get('/manager-oversight', async (req, res, next) => {
    try {
      const leader = await companyLeadership(req);
      if (!leader) return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Company owner or director access is required for manager oversight.' } });

      const today = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(new Date());
      const from = typeof req.query.from === 'string' ? req.query.from : today;
      const to = typeof req.query.to === 'string' ? req.query.to : today;
      if (!validDateRange(from, to)) return res.status(400).json({ error: { code: 'INVALID_DATE_RANGE', message: 'Choose valid dates covering no more than 366 days.' } });

      const stationResult = await req.supabase.from('stations')
        .select('id,name,address,status').eq('company_id', leader.company_id).order('name').limit(500);
      if (stationResult.error) throw stationResult.error;
      const stations = stationResult.data || [];
      const currency = await companyCurrency(req, leader.company_id);
      const stationIds = stations.map(station => station.id);
      const [membershipResult, attendanceResult] = stationIds.length ? await Promise.all([
        req.supabase.from('station_members').select('station_id,user_id,role,status,created_at')
          .in('station_id', stationIds).eq('status', 'active').in('role', ['STATION_MANAGER','ATTENDANT']).limit(5000),
        req.supabase.rpc('get_company_manager_attendance_summary', { p_actor_user_id: req.user.id, p_from: from, p_to: to }),
      ]) : [{ data: [], error: null }, { data: [], error: null }];
      if (membershipResult.error) throw membershipResult.error;
      if (attendanceResult.error) throw attendanceResult.error;
      const memberships = membershipResult.data || [];
      const userIds = [...new Set(memberships.filter(member => member.role === 'STATION_MANAGER').map(member => member.user_id))];
      const userProfiles = new Map();
      // Bound concurrency to avoid overwhelming Auth Admin on larger workspaces.
      for (let i = 0; i < userIds.length; i += 5) {
        const chunk = userIds.slice(i, i + 5);
        const profiles = await Promise.all(chunk.map(async userId => {
          try {
            const result = await req.supabase.auth.admin.getUserById(userId);
            return [userId, result.error ? null : result.data?.user || null];
          } catch { return [userId, null]; }
        }));
        for (const [userId, profile] of profiles) userProfiles.set(userId, profile);
      }

      const attendanceByStation = new Map((attendanceResult.data || []).map(row => [row.station_id, row]));
      const branches = stations.map(station => {
        const branchMembers = memberships.filter(member => member.station_id === station.id);
        const managers = branchMembers.filter(member => member.role === 'STATION_MANAGER').map(member => {
          const profile = userProfiles.get(member.user_id);
          const metadata = profile?.user_metadata || {};
          const fullName = metadata.full_name || metadata.name || metadata.display_name || null;
          return {
            userId: member.user_id,
            fullName: typeof fullName === 'string' && fullName.trim() ? fullName.trim() : null,
            email: profile?.email || null,
            phone: profile?.phone || null,
            role: member.role,
            status: member.status,
            assignedAt: member.created_at,
          };
        });
        const attendance = attendanceByStation.get(station.id) || {};
        return {
          stationId: station.id,
          branchName: station.name,
          location: station.address || null,
          status: station.status,
          managers,
          managerCount: managers.length,
          attendantCount: branchMembers.filter(member => member.role === 'ATTENDANT').length,
          attendance: {
            records: Number(attendance.attendance_records || 0),
            openShifts: Number(attendance.open_shifts || 0),
            pendingReview: Number(attendance.pending_review || 0),
            attendantPendingReview: Number(attendance.attendant_pending_review || 0),
            approved: Number(attendance.approved_records || 0),
            rejected: Number(attendance.rejected_records || 0),
            managerRecords: Number(attendance.manager_attendance_records || 0),
          },
        };
      });

      return res.json({ data: {
        generatedAt: new Date().toISOString(),
        companyId: leader.company_id,
        dateRange: { from, to, timeZone: 'Africa/Lagos' },
        branches,
        totals: {
          branches: branches.length,
          managers: branches.reduce((total, branch) => total + branch.managerCount, 0),
          unassignedBranches: branches.filter(branch => branch.managerCount === 0).length,
          attendanceRecords: branches.reduce((total, branch) => total + branch.attendance.records, 0),
          pendingReview: branches.reduce((total, branch) => total + branch.attendance.pendingReview, 0),
        },
      } });
    } catch (e) { next(e); }
  });

  // Paginated attendance drill-down. The branch must belong to the caller's company.
  r.get('/manager-oversight/:stationId/attendance', async (req, res, next) => {
    try {
      const leader = await companyLeadership(req);
      if (!leader) return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Company owner or director access is required for company attendance.' } });
      if (!z.string().uuid().safeParse(req.params.stationId).success) return res.status(400).json({ error: { code: 'INVALID_STATION', message: 'Select a valid branch.' } });

      const today = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(new Date());
      const from = typeof req.query.from === 'string' ? req.query.from : today;
      const to = typeof req.query.to === 'string' ? req.query.to : today;
      if (!validDateRange(from, to)) return res.status(400).json({ error: { code: 'INVALID_DATE_RANGE', message: 'Choose valid dates covering no more than 366 days.' } });

      const page = Math.max(1, Math.min(100000, Number.parseInt(req.query.page, 10) || 1));
      const limit = Math.max(10, Math.min(100, Number.parseInt(req.query.limit, 10) || 25));
      const stationResult = await req.supabase.from('stations').select('id,name,address').eq('id', req.params.stationId).eq('company_id', leader.company_id).maybeSingle();
      if (stationResult.error) throw stationResult.error;
      if (!stationResult.data) return res.status(404).json({ error: { code: 'BRANCH_NOT_FOUND', message: 'The selected branch was not found in your company.' } });

      const start = `${from}T00:00:00.000+01:00`;
      const end = new Date(new Date(`${to}T00:00:00.000+01:00`).getTime() + 86400000).toISOString();
      const membershipResult = await req.supabase.from('station_members')
        .select('user_id,role,status').eq('station_id', req.params.stationId);
      if (membershipResult.error) throw membershipResult.error;
      const requestedStaffUserId = typeof req.query.userId === 'string' ? req.query.userId : null;
      if (requestedStaffUserId && !z.string().uuid().safeParse(requestedStaffUserId).success) return res.status(400).json({ error: { code: 'INVALID_STAFF', message: 'Select a valid staff member.' } });
      if (requestedStaffUserId) {
        const targetManager = (membershipResult.data || []).find(member => member.user_id === requestedStaffUserId && member.role === 'STATION_MANAGER' && member.status === 'active');
        if (!targetManager) return res.status(403).json({ error: { code: 'MANAGER_NOT_ASSIGNED', message: 'The selected user is not an active manager of this branch.' } });
      }
      let attendanceQuery = req.supabase.from('attendance_records')
        .select('id,station_id,user_id,clock_in_at,clock_out_at,status,approval_status,reviewed_by,reviewed_at,review_note,correction_note,notes,created_at', { count: 'exact' })
        .eq('station_id', req.params.stationId).gte('clock_in_at', start).lt('clock_in_at', end);
      if (requestedStaffUserId) attendanceQuery = attendanceQuery.eq('user_id', requestedStaffUserId);
      const attendanceResult = await attendanceQuery.order('clock_in_at', { ascending: false }).range((page - 1) * limit, (page * limit) - 1);
      if (attendanceResult.error) throw attendanceResult.error;
      const membershipByUser = new Map((membershipResult.data || []).map(member => [member.user_id, member]));
      const profileIds = [...new Set([...(attendanceResult.data || []).map(row => row.user_id), ...(attendanceResult.data || []).map(row => row.reviewed_by).filter(Boolean)])];
      const profiles = new Map();
      for (let i = 0; i < profileIds.length; i += 5) {
        const chunk = profileIds.slice(i, i + 5);
        const values = await Promise.all(chunk.map(async userId => {
          try {
            const result = await req.supabase.auth.admin.getUserById(userId);
            return [userId, result.error ? null : result.data?.user || null];
          } catch { return [userId, null]; }
        }));
        for (const [userId, profile] of values) profiles.set(userId, profile);
      }
      const nameFor = userId => {
        const profile = profiles.get(userId);
        const metadata = profile?.user_metadata || {};
        const name = metadata.full_name || metadata.name || metadata.display_name;
        return typeof name === 'string' && name.trim() ? name.trim() : null;
      };
      const records = (attendanceResult.data || []).map(row => {
        const membership = membershipByUser.get(row.user_id);
        return {
          ...row,
          staffName: nameFor(row.user_id),
          staffRole: membership?.role || 'FORMER_OR_UNASSIGNED',
          membershipStatus: membership?.status || 'inactive_or_missing',
          reviewerName: row.reviewed_by ? nameFor(row.reviewed_by) : null,
        };
      });
      const total = Number(attendanceResult.count || 0);
      return res.json({ data: {
        branch: stationResult.data,
        dateRange: { from, to, timeZone: 'Africa/Lagos' },
        records,
        filter: { staffUserId: requestedStaffUserId },
        pagination: { page, limit, total, pageCount: Math.ceil(total / limit) },
      } });
    } catch (e) { next(e); }
  });

  r.get('/dashboard-summary', async (req, res, next) => {
    try {
      const result = await req.supabase.rpc(
        'get_company_dashboard_summary',
        { p_user_id: req.user.id }
      );

      if (result.error) {
        if (
          /COMPANY_(?:OWNER|LEADERSHIP)_REQUIRED/.test(
            String(result.error.message || '')
          )
        ) {
          return res.status(403).json({
            error: {
              code: 'FORBIDDEN',
              message:
                'Company owner or director access is required for consolidated company reports.',
            },
          });
        }

        throw result.error;
      }

      return res.json({
        data: result.data || { branches: [] },
      });
    } catch (e) {
      next(e);
    }
  });


  // Single, owner-scoped action queue for the company control centre.
  // Every returned item is still reviewed through its existing transactional endpoint.
  r.get('/owner-control-centre', async (req, res, next) => {
    try {
      const leader = await companyLeadership(req);
      if (!leader) {
        return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Company owner or director access is required for the consolidated control centre.' } });
      }
      const stationResult = await req.supabase.from('stations')
        .select('id,name,status').eq('company_id', leader.company_id).order('name').limit(500);
      if (stationResult.error) throw stationResult.error;
      const stations = stationResult.data || [];
      const currency = await companyCurrency(req, leader.company_id);
      const stationIds = stations.map(item => item.id);
      if (!stationIds.length) {
        return res.json({ data: { generatedAt: new Date().toISOString(), counts: { deliveries: 0, fuelPrices: 0, litreStockAdjustments: 0, kgStockAdjustments: 0, total: 0 }, approvals: [] } });
      }
      const specs = [
        ['deliveries', req.supabase.from('tank_delivery_gauge_reviews').select('id,station_id,tank_id,delivery_id,unit_of_measure,expected_stock_units,measured_stock_units,variance_units,measurement_method,submitted_at,submission_notes').in('station_id', stationIds).eq('status','pending').order('submitted_at',{ascending:false}).limit(1000)],
        ['fuelPrices', req.supabase.from('fuel_price_change_requests').select('id,station_id,product_id,previous_price_per_unit,proposed_price_per_unit,unit_of_measure,reason,submitted_at,submitted_by').in('station_id', stationIds).eq('status','pending').order('submitted_at',{ascending:false}).limit(1000)],
        ['litreStockAdjustments', req.supabase.from('stock_adjustment_requests').select('id,station_id,tank_id,quantity_delta_litres,reason,reference,requested_at,requested_by').in('station_id', stationIds).eq('status','pending').order('requested_at',{ascending:false}).limit(1000)],
        ['kgStockAdjustments', req.supabase.from('kg_stock_adjustment_requests').select('id,station_id,tank_id,quantity_delta_kg,reason,reference,requested_at,requested_by').in('station_id', stationIds).eq('status','pending').order('requested_at',{ascending:false}).limit(1000)]
      ];
      const results = await Promise.all(specs.map(async ([key, query]) => {
        const result = await query;
        if (result.error) throw result.error;
        return [key, result.data || []];
      }));
      const raw = Object.fromEntries(results);
      const deliveryIds = raw.deliveries.map(x => x.delivery_id);
      const tankIds = [...new Set([
        ...raw.deliveries.map(x => x.tank_id),
        ...raw.litreStockAdjustments.map(x => x.tank_id),
        ...raw.kgStockAdjustments.map(x => x.tank_id)
      ])];
      const productIds = [...new Set(raw.fuelPrices.map(x => x.product_id))];
      const [deliveryResult, tankResult, productResult] = await Promise.all([
        deliveryIds.length ? req.supabase.from('tank_deliveries').select('id,supplier_name,delivery_reference,quantity_units,quantity_litres,unit_cost_per_unit,unit_cost_per_litre,delivered_at').in('id', deliveryIds) : Promise.resolve({data:[],error:null}),
        tankIds.length ? req.supabase.from('station_tanks').select('id,name,unit_of_measure').in('id', tankIds) : Promise.resolve({data:[],error:null}),
        productIds.length ? req.supabase.from('fuel_products').select('id,name').in('id', productIds) : Promise.resolve({data:[],error:null})
      ]);
      for (const result of [deliveryResult,tankResult,productResult]) if (result.error) throw result.error;
      const stationById = new Map(stations.map(x => [x.id,x.name]));
      const deliveryById = new Map((deliveryResult.data||[]).map(x => [x.id,x]));
      const tankById = new Map((tankResult.data||[]).map(x => [x.id,x.name]));
      const productById = new Map((productResult.data||[]).map(x => [x.id,x.name]));
      const decorate = (items, type, dateField) => items.map(item => ({
        ...item, type, branchName: stationById.get(item.station_id) || 'Branch',
        tankName: tankById.get(item.tank_id) || null,
        productName: productById.get(item.product_id) || null,
        submittedAt: item[dateField],
        ...(item.delivery_id ? { delivery: deliveryById.get(item.delivery_id) || null } : {})
      }));
      const approvals = [
        ...decorate(raw.deliveries,'delivery_gauge','submitted_at'),
        ...decorate(raw.fuelPrices,'fuel_price','submitted_at'),
        ...decorate(raw.litreStockAdjustments,'litre_stock_adjustment','requested_at'),
        ...decorate(raw.kgStockAdjustments,'kg_stock_adjustment','requested_at')
      ].sort((a,b) => new Date(b.submittedAt).getTime() - new Date(a.submittedAt).getTime());
      const counts = {
        deliveries: raw.deliveries.length, fuelPrices: raw.fuelPrices.length,
        litreStockAdjustments: raw.litreStockAdjustments.length,
        kgStockAdjustments: raw.kgStockAdjustments.length, total: approvals.length
      };
      const capped = Object.entries(raw).filter(([, items]) => items.length >= 1000).map(([key]) => key);
      return res.json({ data: { generatedAt: new Date().toISOString(), counts, approvals, capped } });
    } catch (e) { next(e); }
  });


  // Company-wide tank accountability is read-only oversight. It never performs
  // branch measurements, reconciliations, or attendant reviews on behalf of staff.
  r.get('/tank-accountability', async (req, res, next) => {
    try {
      const leader = await companyLeadership(req);
      if (!leader) return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Company owner or director access is required for tank accountability.' } });
      const stationResult = await req.supabase.from('stations').select('id,name,status,address').eq('company_id', leader.company_id).order('name').limit(500);
      if (stationResult.error) throw stationResult.error;
      const stations = stationResult.data || [];
      const currency = await companyCurrency(req, leader.company_id);
      const stationIds = stations.map(row => row.id);
      if (!stationIds.length) return res.json({ data: { generatedAt: new Date().toISOString(), branches: [], totals: { tanks: 0, pendingDeliveryReviews: 0, missingPhysicalChecks: 0, staleAtgReadings: 0 } } });

      const now = new Date();
      const readAllRows = async makeQuery => {
        const rows = [];
        for (let offset = 0; offset < 1000000; offset += 1000) {
          const result = await makeQuery().range(offset, offset + 999);
          if (result.error) throw result.error;
          rows.push(...(result.data || []));
          if (!result.data || result.data.length < 1000) break;
        }
        return { data: rows, error: null };
      };
      const dayStartDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
      const dayStart = dayStartDate.toISOString();
      const weekStartDate = new Date(dayStartDate);
      weekStartDate.setUTCDate(weekStartDate.getUTCDate() - ((weekStartDate.getUTCDay() + 6) % 7));
      const monthStartDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const weekStart = weekStartDate.toISOString();
      const monthStart = monthStartDate.toISOString();
      const staleBefore = new Date(now.getTime() - 15 * 60 * 1000).toISOString();
      const [tankQ, nozzleQ, litreSalesQ, kgSalesQ, litreWeekQ, kgWeekQ, litreMonthQ, kgMonthQ, litreChecksQ, kgChecksQ, atgQ, reviewQ, reviewAllQ, deliveryQ, deliveryTodayQ, receiptChecksQ] = await Promise.all([
        readAllRows(() => req.supabase.from('station_tanks').select('id,station_id,product_id,name,unit_of_measure,capacity_units,opening_stock_units,opening_stock_unit_cost,status').in('station_id', stationIds).eq('status', 'active').order('name')),
        readAllRows(() => req.supabase.from('pump_nozzles').select('id,station_id,tank_id,name').in('station_id', stationIds).order('id')),
        readAllRows(() => req.supabase.from('nozzle_meter_readings').select('station_id,nozzle_id,litres_sold,expected_amount,recorded_at').in('station_id', stationIds).eq('status', 'approved').gte('recorded_at', dayStart).order('recorded_at')),
        readAllRows(() => req.supabase.from('kg_nozzle_meter_readings').select('station_id,nozzle_id,kg_sold,expected_amount,recorded_at').in('station_id', stationIds).eq('status', 'approved').gte('recorded_at', dayStart).order('recorded_at')),
        readAllRows(() => req.supabase.from('nozzle_meter_readings').select('station_id,nozzle_id,litres_sold,expected_amount,recorded_at').in('station_id', stationIds).eq('status', 'approved').gte('recorded_at', weekStart).order('recorded_at')),
        readAllRows(() => req.supabase.from('kg_nozzle_meter_readings').select('station_id,nozzle_id,kg_sold,expected_amount,recorded_at').in('station_id', stationIds).eq('status', 'approved').gte('recorded_at', weekStart).order('recorded_at')),
        readAllRows(() => req.supabase.from('nozzle_meter_readings').select('station_id,nozzle_id,litres_sold,expected_amount,recorded_at').in('station_id', stationIds).eq('status', 'approved').gte('recorded_at', monthStart).order('recorded_at')),
        readAllRows(() => req.supabase.from('kg_nozzle_meter_readings').select('station_id,nozzle_id,kg_sold,expected_amount,recorded_at').in('station_id', stationIds).eq('status', 'approved').gte('recorded_at', monthStart).order('recorded_at')),
        readAllRows(() => req.supabase.from('tank_stock_checks').select('id,station_id,tank_id,book_stock_litres,measured_stock_litres,variance_litres,measurement_method,measured_at,notes').in('station_id', stationIds).order('measured_at', { ascending: false })),
        readAllRows(() => req.supabase.from('kg_tank_stock_checks').select('id,station_id,tank_id,book_stock_kg,measured_stock_kg,variance_kg,measurement_method,measured_at,notes').in('station_id', stationIds).order('measured_at', { ascending: false })),
        readAllRows(() => req.supabase.from('atg_readings').select('id,station_id,tank_id,observed_at,received_at,tank_level_units,unit_of_measure,level_mm,water_level_mm,temperature_c,quality,device_status').in('station_id', stationIds).order('observed_at', { ascending: false })),
        readAllRows(() => req.supabase.from('tank_delivery_gauge_reviews').select('id,station_id,tank_id,delivery_id,unit_of_measure,expected_stock_units,measured_stock_units,variance_units,measurement_method,status,submitted_at,submitted_by,submission_notes,review_note,reviewed_at').in('station_id', stationIds).eq('status', 'pending').order('submitted_at', { ascending: false })),
        readAllRows(() => req.supabase.from('tank_delivery_gauge_reviews').select('id,station_id,tank_id,delivery_id,unit_of_measure,status,expected_stock_units,measured_stock_units,variance_units,measurement_method,submitted_at,reviewed_at,review_note,submission_notes,submitted_by').in('station_id', stationIds).order('submitted_at', { ascending: false })),
        readAllRows(() => req.supabase.from('tank_deliveries').select('id,station_id,tank_id,supplier_name,delivery_reference,quantity_units,unit_of_measure,unit_cost_per_unit,delivered_at').in('station_id', stationIds).order('delivered_at', { ascending: false })),
        readAllRows(() => req.supabase.from('tank_deliveries').select('id,tank_id,quantity_units,unit_of_measure').in('station_id', stationIds).gte('delivered_at', dayStart).order('delivered_at')),
        readAllRows(() => req.supabase.from('delivery_receipt_checks').select('delivery_id,actual_quantity,status').in('station_id', stationIds)),
      ]);
      for (const result of [tankQ,nozzleQ,litreSalesQ,kgSalesQ,litreWeekQ,kgWeekQ,litreMonthQ,kgMonthQ,litreChecksQ,kgChecksQ,atgQ,reviewQ,reviewAllQ,deliveryQ,deliveryTodayQ,receiptChecksQ]) if (result.error) throw result.error;

      const tanks = tankQ.data || [];
      const productIds = [...new Set(tanks.map(row => row.product_id).filter(Boolean))];
      const [positionsByStation, productsQ] = await Promise.all([
        Promise.all(stationIds.map(async stationId => {
          const result = await req.supabase.rpc('get_station_tank_stock_positions', { p_station_id: stationId });
          if (result.error) throw result.error;
          return [stationId, result.data || []];
        })),
        productIds.length ? req.supabase.from('fuel_products').select('id,name').in('id', productIds) : Promise.resolve({ data: [], error: null }),
      ]);
      if (productsQ.error) throw productsQ.error;
      const positions = new Map(positionsByStation.flatMap(([stationId, rows]) => rows.map(row => [row.tank_id, { ...row, station_id: stationId }])));
      const productNames = new Map((productsQ.data || []).map(row => [row.id, row.name]));
      const nozzleTank = new Map((nozzleQ.data || []).map(row => [row.id, row.tank_id]));
      const sumSalesByTank = (litreRows, kgRows, quantityFieldLitre, quantityFieldKg) => {
        const totals = new Map();
        for (const row of litreRows || []) { const tankId = nozzleTank.get(row.nozzle_id); if (tankId) { const item = totals.get(tankId) || { units: 0, amount: 0 }; item.units += Number(row[quantityFieldLitre] || 0); item.amount += Number(row.expected_amount || 0); totals.set(tankId, item); } }
        for (const row of kgRows || []) { const tankId = nozzleTank.get(row.nozzle_id); if (tankId) { const item = totals.get(tankId) || { units: 0, amount: 0 }; item.units += Number(row[quantityFieldKg] || 0); item.amount += Number(row.expected_amount || 0); totals.set(tankId, item); } }
        return totals;
      };
      const dailySalesByTank = sumSalesByTank(litreSalesQ.data, kgSalesQ.data, 'litres_sold', 'kg_sold');
      const weeklySalesByTank = sumSalesByTank(litreWeekQ.data, kgWeekQ.data, 'litres_sold', 'kg_sold');
      const monthlySalesByTank = sumSalesByTank(litreMonthQ.data, kgMonthQ.data, 'litres_sold', 'kg_sold');
      const soldByTank = new Map([...dailySalesByTank].map(([id, value]) => [id, value.units]));
      const reviewStatusByDelivery = new Map((reviewAllQ.data || []).map(row => [row.delivery_id, row]));
      const receiptByDelivery = new Map((receiptChecksQ.data || []).map(row => [row.delivery_id, row]));
      const latest = rows => { const map = new Map(); for (const row of rows || []) if (!map.has(row.tank_id)) map.set(row.tank_id, row); return map; };
      const physicalByTank = new Map([...latest(litreChecksQ.data), ...latest(kgChecksQ.data)]);
      const latestDeliveryGaugeByTank = latest(reviewAllQ.data || []);
      const atgByTank = latest(atgQ.data);
      const reviewByTank = new Map();
      for (const row of reviewQ.data || []) { if (!reviewByTank.has(row.tank_id)) reviewByTank.set(row.tank_id, []); reviewByTank.get(row.tank_id).push(row); }
      const deliveryByTank = new Map();
      const approvedDeliveryCostByTank = new Map();
      for (const row of deliveryQ.data || []) {
        if (!deliveryByTank.has(row.tank_id)) deliveryByTank.set(row.tank_id, row);
        const review = reviewStatusByDelivery.get(row.id);
        if (!review || review.status === 'approved') {
          const item = approvedDeliveryCostByTank.get(row.tank_id) || { units: 0, cost: 0 };
          const receipt = receiptByDelivery.get(row.id);
          const acceptedUnits = receipt && ['matched', 'short', 'over'].includes(receipt.status) ? Number(receipt.actual_quantity || 0) : Number(row.quantity_units || 0);
          item.units += acceptedUnits;
          item.cost += acceptedUnits * Number(row.unit_cost_per_unit || 0);
          approvedDeliveryCostByTank.set(row.tank_id, item);
        }
      }
      const receivedTodayByTank = new Map();
      for (const row of deliveryTodayQ.data || []) { const review = reviewStatusByDelivery.get(row.id); if (!review || review.status === 'approved') { const receipt = receiptByDelivery.get(row.id); const acceptedUnits = receipt && ['matched', 'short', 'over'].includes(receipt.status) ? Number(receipt.actual_quantity || 0) : Number(row.quantity_units || 0); receivedTodayByTank.set(row.tank_id, (receivedTodayByTank.get(row.tank_id) || 0) + acceptedUnits); } }
      const branchRows = stations.map(station => {
        const branchTanks = tanks.filter(tank => tank.station_id === station.id).map(tank => {
          const unit = tank.unit_of_measure || 'litre';
          const position = positions.get(tank.id);
          const stockCheck = physicalByTank.get(tank.id) || null;
          const deliveryGauge = latestDeliveryGaugeByTank.get(tank.id) || null;
          const useDeliveryGauge = Boolean(deliveryGauge && (!stockCheck || new Date(deliveryGauge.submitted_at).getTime() > new Date(stockCheck.measured_at).getTime()));
          const physical = useDeliveryGauge ? { id: deliveryGauge.id, measured_at: deliveryGauge.submitted_at, book_stock_litres: unit === 'litre' ? deliveryGauge.expected_stock_units : null, book_stock_kg: unit === 'kg' ? deliveryGauge.expected_stock_units : null, measured_stock_litres: unit === 'litre' ? deliveryGauge.measured_stock_units : null, measured_stock_kg: unit === 'kg' ? deliveryGauge.measured_stock_units : null, variance_litres: unit === 'litre' ? deliveryGauge.variance_units : null, variance_kg: unit === 'kg' ? deliveryGauge.variance_units : null, measurement_method: deliveryGauge.measurement_method, notes: deliveryGauge.submission_notes || null, reviewNote: deliveryGauge.review_note || null, reviewedAt: deliveryGauge.reviewed_at || null, source: 'delivery_gauge', reviewStatus: deliveryGauge.status } : stockCheck;
          const atg = atgByTank.get(tank.id) || null;
          const latestDelivery = deliveryByTank.get(tank.id) || null;
          const pendingReviews = reviewByTank.get(tank.id) || [];
          const book = position ? Number(position.book_stock_units) : null;
          const physicalQty = physical ? Number(unit === 'kg' ? physical.measured_stock_kg : physical.measured_stock_litres) : null;
          const weekSales = weeklySalesByTank.get(tank.id) || { units: 0, amount: 0 };
          const monthSales = monthlySalesByTank.get(tank.id) || { units: 0, amount: 0 };
          const deliveryCost = approvedDeliveryCostByTank.get(tank.id) || { units: 0, cost: 0 };
          const openingQty = Number(tank.opening_stock_units || 0);
          const openingCost = tank.opening_stock_unit_cost == null ? null : Number(tank.opening_stock_unit_cost);
          const costKnown = (openingQty <= 0 || openingCost != null) && (deliveryCost.units <= 0 || deliveryCost.cost >= 0);
          const costUnits = (openingQty * (openingCost ?? 0)) + deliveryCost.cost;
          const costQty = openingQty + deliveryCost.units;
          const weightedUnitCost = costKnown && costQty > 0 ? costUnits / costQty : null;
          const remainingStockCost = weightedUnitCost == null || book == null ? null : Number((Math.max(0, book) * weightedUnitCost).toFixed(2));
          const dailySales = dailySalesByTank.get(tank.id) || { units: 0, amount: 0 };
          return {
            id: tank.id, name: tank.name, productName: productNames.get(tank.product_id) || null, unitOfMeasure: unit,
            capacityUnits: tank.capacity_units == null ? null : Number(tank.capacity_units), openingStockUnits: tank.opening_stock_units == null ? null : Number(tank.opening_stock_units), bookStockUnits: book,
            soldTodayUnits: Number(soldByTank.get(tank.id) || 0), soldWeekUnits: Number(weekSales.units.toFixed(2)), soldMonthUnits: Number(monthSales.units.toFixed(2)), salesTodayAmount: Number(dailySales.amount.toFixed(2)), salesWeekAmount: Number(weekSales.amount.toFixed(2)), salesMonthAmount: Number(monthSales.amount.toFixed(2)), weightedUnitCost: weightedUnitCost == null ? null : Number(weightedUnitCost.toFixed(4)), remainingStockCost, costBasisComplete: costKnown && weightedUnitCost != null, receivedTodayUnits: Number(receivedTodayByTank.get(tank.id) || 0), physicalCheck: physical ? { id: physical.id, measuredAt: physical.measured_at, bookStockUnits: Number(unit === 'kg' ? physical.book_stock_kg : physical.book_stock_litres), measuredStockUnits: physicalQty, varianceUnits: Number(unit === 'kg' ? physical.variance_kg : physical.variance_litres), measurementMethod: physical.measurement_method, notes: physical.notes || null, source: physical.source || 'physical_stock_check', reviewStatus: physical.reviewStatus || null, reviewNote: physical.reviewNote || null, reviewedAt: physical.reviewedAt || null } : null,
            atgReading: atg ? { id: atg.id, observedAt: atg.observed_at, tankLevelUnits: Number(atg.tank_level_units), quality: atg.quality, levelMm: atg.level_mm, waterLevelMm: atg.water_level_mm, temperatureC: atg.temperature_c, deviceStatus: atg.device_status, isFresh: new Date(atg.observed_at).getTime() >= Date.parse(staleBefore) } : null,
            latestDelivery, pendingDeliveryReviews: pendingReviews,
            physicalBookStockUnits: physical ? Number(unit === 'kg' ? physical.book_stock_kg : physical.book_stock_litres) : null,
            physicalVarianceUnits: physical ? Number(unit === 'kg' ? physical.variance_kg : physical.variance_litres) : null,
            physicalVarianceValue: physical && weightedUnitCost != null ? Number((Number(unit === 'kg' ? physical.variance_kg : physical.variance_litres) * weightedUnitCost).toFixed(2)) : null,
            stockStatus: !physical ? 'measurement_missing' : physical && Math.abs(Number(unit === 'kg' ? physical.variance_kg : physical.variance_litres)) > 0.01 ? 'variance' : atg && (new Date(atg.observed_at).getTime() < Date.parse(staleBefore) || atg.quality !== 'valid') ? 'atg_stale' : 'visible',
          };
        });
        return { id: station.id, name: station.name, address: station.address || null, status: station.status, tanks: branchTanks };
      });
      const allTanks = branchRows.flatMap(branch => branch.tanks);
      const stationById = new Map(stations.map(station => [station.id, station]));
      const tankById = new Map(tanks.map(tank => [tank.id, tank]));
      const deliveryById = new Map((deliveryQ.data || []).map(row => [row.id, row]));
      const pendingSubmitterIds = [...new Set((reviewQ.data || []).map(row => row.submitted_by).filter(Boolean))];
      const submitterProfiles = new Map();
      for (let i = 0; i < pendingSubmitterIds.length; i += 5) {
        const batch = pendingSubmitterIds.slice(i, i + 5);
        const profiles = await Promise.all(batch.map(async userId => {
          try {
            const result = await req.supabase.auth.admin.getUserById(userId);
            const user = result.data?.user;
            const metadata = user?.user_metadata || {};
            const fullName = metadata.full_name || metadata.name || metadata.display_name || null;
            return [userId, { fullName: typeof fullName === 'string' && fullName.trim() ? fullName.trim() : null, email: user?.email || null }];
          } catch { return [userId, null]; }
        }));
        for (const [userId, profile] of profiles) submitterProfiles.set(userId, profile);
      }
      const pendingDeliveryReviews = (reviewQ.data || []).map(review => {
        const delivery = deliveryById.get(review.delivery_id);
        const submitter = submitterProfiles.get(review.submitted_by);
        const varianceValue = delivery?.unit_cost_per_unit == null ? null : Number((Number(review.variance_units || 0) * Number(delivery.unit_cost_per_unit)).toFixed(2));
        return { ...review, submittedByName: submitter?.fullName || submitter?.email || 'Manager identity unavailable', supplierName: delivery?.supplier_name || null, deliveryReference: delivery?.delivery_reference || null, deliveredQuantityUnits: delivery ? Number(delivery.quantity_units || 0) : null, unitCostPerUnit: delivery?.unit_cost_per_unit == null ? null : Number(delivery.unit_cost_per_unit), varianceValue, branchName: stationById.get(review.station_id)?.name || 'Branch name unavailable', tankName: tankById.get(review.tank_id)?.name || 'Tank no longer active / not configured' };
      });
      return res.json({ data: {
        generatedAt: now.toISOString(), currency, branches: branchRows, pendingDeliveryReviews,
        totals: { tanks: allTanks.length, pendingDeliveryReviews: pendingDeliveryReviews.length, missingPhysicalChecks: allTanks.filter(tank => !tank.physicalCheck).length, staleAtgReadings: allTanks.filter(tank => tank.atgReading && !tank.atgReading.isFresh).length, varianceTanks: allTanks.filter(tank => tank.stockStatus === 'variance').length },
        periods: { weekStartsAt: weekStart, monthStartsAt: monthStart, timezone: 'UTC' },
        caveats: ['Book stock is calculated from approved deliveries, approved meter sales and recorded stock movements.', 'Physical gauge readings and ATG telemetry are displayed as separate evidence and never overwrite book stock.', 'Sales today include approved meter readings only; litres and kilograms are kept separate.', 'A missing physical check or ATG reading is reported as missing, not zero.', 'Weekly and monthly sales include approved meter readings only. Tank cost valuation is an indicative weighted-average inventory estimate and is unavailable when opening-stock cost is missing.', 'A physical-versus-book difference is a variance requiring investigation, not proof of theft, negligence or wrongdoing.'],
      } });
    } catch (e) { next(e); }
  });

  r.get('/financial-report', async (req, res, next) => {
    try {
      const from = String(req.query.from || '');
      const to = String(req.query.to || '');

      if (!validDateRange(from, to)) {
        return res.status(400).json({
          error: {
            code: 'INVALID_DATE_RANGE',
            message:
              'Provide valid from/to dates covering no more than 367 calendar days.',
          },
        });
      }

      const owner = await companyLeadership(req);

      if (!owner) {
        return res.status(403).json({
          error: {
            code: 'FORBIDDEN',
            message:
              'Company owner or director access is required for consolidated financial reports.',
          },
        });
      }

      const reportCurrency = await companyCurrency(req, owner.company_id);
      const sq = await req.supabase
        .from('stations')
        .select('id,name,address,status')
        .eq('company_id', owner.company_id)
        .order('name');

      if (sq.error) throw sq.error;

      const stations = sq.data || [];

      if (!stations.length) {
        return res.json({
          data: {
            from,
            to,
            branches: [],
            totals: {
              salesLitres: 0,
              salesKg: 0,
              expectedSales: 0,
              grossCollections: 0,
              reversals: 0,
              netCollections: 0,
              stockChecks: 0,
              attendanceRecords: 0,
              completedAttendance: 0,
              openAttendance: 0,
              attendancePendingReview: 0,
              attendanceApproved: 0,
              attendanceRejected: 0,
              stockDiscrepancies: 0,
            },
            currency: reportCurrency,
            warnings: [],
          },
        });
      }

      const ids = stations.map((station) => station.id);

      /*
       * Official sales totals include approved meter readings only.
       * Migration 0025 adds review status to both litre and kilogram
       * readings. Pending/rejected readings must never inflate company
       * sales, expected revenue, or financial summaries.
       */
      const specs = [
        [
          'litreSales',
          'nozzle_meter_readings',
          'recorded_at',
          'expected_amount',
          true,
        ],
        [
          'kgSales',
          'kg_nozzle_meter_readings',
          'recorded_at',
          'expected_amount',
          true,
        ],
        [
          'litreCollections',
          'sales_collections',
          'collected_at',
          'amount',
          false,
        ],
        [
          'kgCollections',
          'kg_sales_collections',
          'collected_at',
          'amount',
          false,
        ],
        [
          'litreReversals',
          'sales_collection_reversals',
          'created_at',
          'amount',
          false,
        ],
        [
          'kgReversals',
          'kg_sales_collection_reversals',
          'created_at',
          'amount',
          false,
        ],
        [
          'litreChecks',
          'tank_stock_checks',
          'measured_at',
          null,
          false,
        ],
        [
          'kgChecks',
          'kg_tank_stock_checks',
          'measured_at',
          null,
          false,
        ],
        [
          'attendance',
          'attendance_records',
          'clock_in_at',
          null,
          false,
        ],
      ];

      const results = await Promise.all(
        specs.map(
          async ([key, table, column, _valueField, approvedOnly]) => {
            const all = [];

            for (let offset = 0; offset < 100000; offset += 1000) {
              let q = req.supabase
                .from(table)
                .select('*')
                .in('station_id', ids);

              q = inRange(q, column, from, to);

              if (approvedOnly) {
                q = q.eq('status', 'approved');
              }

              const result = await q
                .order(column, { ascending: true })
                .range(offset, offset + 999);

              if (result.error) throw result.error;

              all.push(...(result.data || []));

              if (!result.data || result.data.length < 1000) {
                break;
              }
            }

            return [key, all, all.length >= 100000];
          }
        )
      );

      const data = Object.fromEntries(
        results.map(([key, rows]) => [key, rows])
      );

      const truncatedSources = results
        .filter(([, , truncated]) => truncated)
        .map(([key]) => key);

      const warnings = [];

      if (truncatedSources.length) {
        warnings.push(
          'A source table reached the 100,000-row reporting safety cap: ' +
            truncatedSources.join(', ') +
            '. Narrow the date range before relying on totals.'
        );
      }

      const branches = stations.map((st) => {
        const rows = (key) =>
          data[key].filter((row) => row.station_id === st.id);

        const litreSales = rows('litreSales');
        const kgSales = rows('kgSales');
        const lc = rows('litreCollections');
        const kc = rows('kgCollections');
        const lr = rows('litreReversals');
        const kr = rows('kgReversals');
        const lchecks = rows('litreChecks');
        const kchecks = rows('kgChecks');
        const attendance = rows('attendance');

        const grossCollections =
          sum(lc, 'amount') + sum(kc, 'amount');

        const reversals =
          sum(lr, 'amount') + sum(kr, 'amount');

        const variances = [
          ...lchecks.map((row) =>
            Number(row.variance_litres || 0)
          ),
          ...kchecks.map((row) =>
            Number(row.variance_kg || 0)
          ),
        ];

        return {
          stationId: st.id,
          branch: st.name,
          address: st.address,
          status: st.status,

          salesLitres: sum(litreSales, 'litres_sold'),
          salesKg: sum(kgSales, 'kg_sold'),

          litreSalesAmount: sum(
            litreSales,
            'expected_amount'
          ),
          kgSalesAmount: sum(
            kgSales,
            'expected_amount'
          ),

          expectedSales:
            sum(litreSales, 'expected_amount') +
            sum(kgSales, 'expected_amount'),

          grossCollections,
          reversals,
          netCollections: grossCollections - reversals,

          litreReadingCount: litreSales.length,
          kgReadingCount: kgSales.length,
          collectionCount: lc.length + kc.length,

          stockChecks: lchecks.length + kchecks.length,
          attendanceRecords: attendance.length,
          completedAttendance: attendance.filter(row => !!row.clock_out_at).length,
          openAttendance: attendance.filter(row => !row.clock_out_at).length,
          attendancePendingReview: attendance.filter(row => row.approval_status === 'pending').length,
          attendanceApproved: attendance.filter(row => row.approval_status === 'approved').length,
          attendanceRejected: attendance.filter(row => row.approval_status === 'rejected').length,

          stockDiscrepancies: variances.filter(
            (value) => Math.abs(value) >= 0.01
          ).length,

          largestAbsoluteStockVariance: variances.reduce(
            (maximum, value) =>
              Math.max(maximum, Math.abs(value)),
            0
          ),
        };
      });

      const totals = branches.reduce(
        (acc, branch) => {
          for (const key of [
            'salesLitres',
            'salesKg',
            'litreSalesAmount',
            'kgSalesAmount',
            'expectedSales',
            'grossCollections',
            'reversals',
            'netCollections',
            'litreReadingCount',
            'kgReadingCount',
            'collectionCount',
            'stockChecks',
            'attendanceRecords',
            'completedAttendance',
            'openAttendance',
            'attendancePendingReview',
            'attendanceApproved',
            'attendanceRejected',
            'stockDiscrepancies',
          ]) {
            acc[key] += Number(branch[key] || 0);
          }

          acc.largestAbsoluteStockVariance = Math.max(
            acc.largestAbsoluteStockVariance,
            branch.largestAbsoluteStockVariance || 0
          );

          return acc;
        },
        {
          salesLitres: 0,
          salesKg: 0,
          litreSalesAmount: 0,
          kgSalesAmount: 0,
          expectedSales: 0,
          grossCollections: 0,
          reversals: 0,
          netCollections: 0,
          litreReadingCount: 0,
          kgReadingCount: 0,
          collectionCount: 0,
          stockChecks: 0,
          attendanceRecords: 0,
          completedAttendance: 0,
          openAttendance: 0,
          attendancePendingReview: 0,
          attendanceApproved: 0,
          attendanceRejected: 0,
          stockDiscrepancies: 0,
          largestAbsoluteStockVariance: 0,
        }
      );

      return res.json({
        data: {
          from,
          to,
          branches,
          totals,
          currency: reportCurrency,
          note:
            'Litres and kilograms are reported separately. Expected sales are meter-derived; net collections subtract reversals posted during the selected period.',
          warnings,
        },
      });
    } catch (e) {
      next(e);
    }
  });

  r.get('/profit-loss-report', async (req, res, next) => {
    try {
      const from = String(req.query.from || '');
      const to = String(req.query.to || '');
      if (!validDateRange(from, to)) return res.status(400).json({ error: { code: 'INVALID_DATE_RANGE', message: 'Provide valid from/to dates covering no more than 367 calendar days.' } });
      const leader = await companyLeadership(req);
      if (!leader) return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Company owner or director access is required for profit and loss reports.' } });
      const reportCurrency = await companyCurrency(req, leader.company_id);
      const stationsQ = await req.supabase.from('stations').select('id,name,address,status').eq('company_id', leader.company_id).order('name');
      if (stationsQ.error) throw stationsQ.error;
      const stations = stationsQ.data || [];
      const ids = stations.map(s => s.id);
      if (!ids.length) return res.json({ data: { from, to, branches: [], totals: { revenue: 0, costOfGoodsSold: null, grossProfit: null, operatingExpenses: 0, netOperatingResult: null }, costCoverageComplete: false, currency: reportCurrency, warnings: ['No branches are configured.'] } });
      const endExclusive = new Date(new Date(`${to}T00:00:00.000+01:00`).getTime() + 86400000).toISOString();
      const start = `${from}T00:00:00.000+01:00`;
      const [tanksResult, deliveriesResult, nozzlesResult, litreResult, kgResult, litreMovesResult, kgMovesResult, expensesResult, payrollResult] = await Promise.all([
        fetchPaged(() => req.supabase.from('station_tanks').select('id,station_id,name,unit_of_measure,opening_stock_units,opening_stock_unit_cost').in('station_id', ids), 'created_at'),
        fetchPaged(() => req.supabase.from('tank_deliveries').select('id,station_id,tank_id,quantity_units,quantity_litres,unit_cost_per_unit,unit_cost_per_litre,unit_of_measure,delivered_at').in('station_id', ids).lt('delivered_at', endExclusive), 'delivered_at'),
        fetchPaged(() => req.supabase.from('pump_nozzles').select('id,station_id,tank_id').in('station_id', ids), 'created_at'),
        fetchPaged(() => req.supabase.from('nozzle_meter_readings').select('station_id,nozzle_id,litres_sold,expected_amount,recorded_at,status').in('station_id', ids).eq('status','approved').lt('recorded_at', endExclusive), 'recorded_at'),
        fetchPaged(() => req.supabase.from('kg_nozzle_meter_readings').select('station_id,nozzle_id,kg_sold,expected_amount,recorded_at,status').in('station_id', ids).eq('status','approved').lt('recorded_at', endExclusive), 'recorded_at'),
        fetchPaged(() => req.supabase.from('tank_stock_movements').select('station_id,tank_id,movement_type,quantity_litres,created_at').in('station_id', ids).lt('created_at', endExclusive), 'created_at'),
        fetchPaged(() => req.supabase.from('kg_tank_stock_movements').select('station_id,tank_id,movement_type,quantity_kg,created_at').in('station_id', ids).lt('created_at', endExclusive), 'created_at'),
        fetchPaged(() => req.supabase.from('operating_expenses').select('station_id,amount,incurred_on,status').eq('company_id', leader.company_id).eq('status','approved').gte('incurred_on', from).lte('incurred_on', to), 'incurred_on'),
        fetchPaged(() => req.supabase.from('branch_payroll').select('station_id,net_salary,period_start,period_end,status').eq('company_id', leader.company_id).eq('status','approved').lte('period_start', to).gte('period_end', from), 'period_start'),
      ]);
      const tanks = tanksResult.rows, deliveries = deliveriesResult.rows, nozzles = nozzlesResult.rows, litre = litreResult.rows, kg = kgResult.rows, litreMoves = litreMovesResult.rows, kgMoves = kgMovesResult.rows, expenses = expensesResult.rows, payroll = payrollResult.rows;
      const nozzleMap = new Map(nozzles.map(n => [n.id, n]));
      const periodStartMs = new Date(start).getTime();
      const periodEndMs = new Date(endExclusive).getTime();
      const revenueByStation = new Map();
      const volumeByTank = new Map();
      const cogsByStation = new Map();
      const unknownCostStations = new Set();
      const inventoryByTank = new Map();
      const eventsByTank = new Map();
      const addEvent = (tankId, event) => { const list = eventsByTank.get(tankId) || []; list.push(event); eventsByTank.set(tankId, list); };
      for (const d of deliveries) addEvent(d.tank_id, { at: d.delivered_at, kind: 'delivery', qty: Number(d.quantity_units ?? d.quantity_litres ?? 0), unitCost: Number(d.unit_cost_per_unit ?? d.unit_cost_per_litre ?? 0) });
      for (const r of [...litre, ...kg]) {
        const nozzle = nozzleMap.get(r.nozzle_id);
        if (!nozzle) { unknownCostStations.add(r.station_id); continue; }
        const unit = r.kg_sold == null ? 'litre' : 'kg';
        const qty = Number(unit === 'kg' ? r.kg_sold : r.litres_sold) || 0;
        const at = r.recorded_at;
        addEvent(nozzle.tank_id, { at, kind: 'sale', qty, stationId: r.station_id, revenue: Number(r.expected_amount || 0), inPeriod: new Date(at).getTime() >= periodStartMs && new Date(at).getTime() < periodEndMs });
        if (new Date(at).getTime() >= periodStartMs && new Date(at).getTime() < periodEndMs) {
          revenueByStation.set(r.station_id, (revenueByStation.get(r.station_id) || 0) + Number(r.expected_amount || 0));
          const item = volumeByTank.get(nozzle.tank_id) || { litres: 0, kilograms: 0 };
          if (unit === 'kg') item.kilograms += qty; else item.litres += qty;
          volumeByTank.set(nozzle.tank_id, item);
        }
      }
      for (const m of litreMoves) addEvent(m.tank_id, { at: m.created_at, kind: 'adjustment', movement: m.movement_type, qty: Number(m.quantity_litres || 0) });
      for (const m of kgMoves) addEvent(m.tank_id, { at: m.created_at, kind: 'adjustment', movement: m.movement_type, qty: Number(m.quantity_kg || 0) });
      let eventSourceTruncated = [tanksResult, deliveriesResult, nozzlesResult, litreResult, kgResult, litreMovesResult, kgMovesResult, expensesResult, payrollResult].some(x => x.truncated);
      for (const tank of tanks) {
        const openingQty = Number(tank.opening_stock_units || 0);
        const openingCost = tank.opening_stock_unit_cost == null ? null : Number(tank.opening_stock_unit_cost);
        let quantity = openingQty;
        let value = openingCost == null ? 0 : openingQty * openingCost;
        let costKnown = openingQty === 0 || openingCost != null;
        let cogs = 0;
        const events = (eventsByTank.get(tank.id) || []).sort((x,y)=>new Date(x.at).getTime()-new Date(y.at).getTime());
        for (const event of events) {
          if (event.kind === 'delivery') {
            quantity += event.qty;
            value += event.qty * event.unitCost;
          } else if (event.kind === 'adjustment') {
            const avg = quantity > 0 ? value / quantity : 0;
            if (event.movement === 'adjustment_in') { quantity += event.qty; value += event.qty * avg; if (avg <= 0 && event.qty > 0) costKnown = false; }
            else { if (event.qty > quantity + 0.01) costKnown = false; const remove = Math.min(event.qty, Math.max(quantity, 0)); quantity -= event.qty; value = Math.max(0, value - remove * avg); }
          } else {
            const avg = quantity > 0 ? value / quantity : 0;
            if (event.qty > quantity + 0.01) costKnown = false;
            if (event.inPeriod) {
              if (!costKnown) unknownCostStations.add(event.stationId);
              else cogs += event.qty * avg;
            }
            const remove = Math.min(event.qty, Math.max(quantity, 0));
            quantity -= event.qty;
            value = Math.max(0, value - remove * avg);
          }
        }
        inventoryByTank.set(tank.id, { quantity, value, costKnown });
        const stationId = tank.station_id;
        cogsByStation.set(stationId, (cogsByStation.get(stationId) || 0) + cogs);
      }
      const branches = stations.map(st => {
        const stTanks = tanks.filter(t => t.station_id === st.id);
        const unknown = unknownCostStations.has(st.id) || stTanks.some(t => (inventoryByTank.get(t.id)?.quantity ?? 0) < -0.01);
        const cogs = cogsByStation.get(st.id) || 0;
        const revenue = revenueByStation.get(st.id) || 0;
        const branchExpenses = expenses.filter(e=>e.station_id===st.id);
        const branchPayroll = payroll.filter(e=>e.station_id===st.id);
        const payrollExpense = branchPayroll.reduce((a,e)=>{const totalDays=(new Date(`${e.period_end}T00:00:00Z`)-new Date(`${e.period_start}T00:00:00Z`))/86400000+1;const overlapStart=e.period_start>from?e.period_start:from;const overlapEnd=e.period_end<to?e.period_end:to;const overlapDays=Math.max(0,(new Date(`${overlapEnd}T00:00:00Z`)-new Date(`${overlapStart}T00:00:00Z`))/86400000+1);return a+(totalDays>0?Number(e.net_salary||0)*overlapDays/totalDays:0)},0);
        const expense = branchExpenses.reduce((a,e)=>a+Number(e.amount||0),0) + payrollExpense;
        const branchCoverage = !unknown && !eventSourceTruncated;
        const volume = stTanks.reduce((a,t)=>{const v=volumeByTank.get(t.id)||{};a.litres+=v.litres||0;a.kilograms+=v.kilograms||0;return a;},{litres:0,kilograms:0});
        return { stationId:st.id, branch:st.name, address:st.address, status:st.status, revenue, costOfGoodsSold:branchCoverage?cogs:null, grossProfit:branchCoverage?revenue-cogs:null, operatingExpenses:expense, payrollExpenses:payrollExpense, otherOperatingExpenses:branchExpenses.reduce((a,e)=>a+Number(e.amount||0),0), netOperatingResult:branchCoverage?revenue-cogs-expense:null, costCoverageComplete:branchCoverage, approvedExpenseCount:branchExpenses.length+branchPayroll.length, approvedPayrollCount:branchPayroll.length, salesVolumeByUnit:volume };
      });
      const allCovered = branches.every(b=>b.costCoverageComplete);
      const totals = branches.reduce((a,b)=>({ revenue:a.revenue+b.revenue, costOfGoodsSold: allCovered ? a.costOfGoodsSold+(b.costOfGoodsSold||0) : null, grossProfit: allCovered ? a.grossProfit+(b.grossProfit||0) : null, operatingExpenses:a.operatingExpenses+b.operatingExpenses, netOperatingResult:allCovered ? a.netOperatingResult+(b.netOperatingResult||0) : null, approvedExpenseCount:a.approvedExpenseCount+b.approvedExpenseCount }),{revenue:0,costOfGoodsSold:allCovered?0:null,grossProfit:allCovered?0:null,operatingExpenses:0,netOperatingResult:allCovered?0:null,approvedExpenseCount:0});
      const warnings = [];
      if (!allCovered) warnings.push('Profit is withheld for branches with missing opening inventory cost, untraceable meter-to-tank mapping, stock deficits, or reporting-source row caps. Verify opening costs and reconcile inventory before relying on gross or net operating profit.');
      warnings.push('Cost of goods sold is replayed using a moving weighted-average inventory cost across recorded deliveries, approved meter sales and stock-adjustment movements. This remains an operational estimate, not a substitute for reviewed statutory accounts. Only approved operating expenses and approved payroll are included; payroll cost is accrued proportionally across the recorded service period, while payment status is tracked separately.');
      if ([tanksResult, deliveriesResult, nozzlesResult, litreResult, kgResult, expensesResult, payrollResult].some(x => x.truncated)) warnings.push('A source reached the 100,000-row safety cap; narrow the reporting period before relying on totals.');
      res.json({data:{from,to,branches,totals,costCoverageComplete:allCovered,costingMethod:'period_weighted_average',currency:reportCurrency,warnings}});
    } catch (e) { next(e); }
  });

  r.get('/expenses', async (req, res, next) => {
    try {
      const leader = await companyLeadership(req);
      if (!leader) return res.status(403).json({error:{code:'FORBIDDEN',message:'Company owner or director access is required to review expenses.'}});
      const q = await req.supabase.from('operating_expenses').select('*,stations(name)').eq('company_id',leader.company_id).order('incurred_on',{ascending:false}).limit(500);
      if (q.error) throw q.error;

      const expenses = q.data || [];
      const userIds = [...new Set(expenses.map(row => row.requested_by).filter(Boolean))];
      const stationIds = [...new Set(expenses.map(row => row.station_id).filter(Boolean))];

      const [membershipResult] = stationIds.length && userIds.length
        ? await Promise.all([
            req.supabase.from('station_members')
              .select('station_id,user_id,role,status')
              .in('station_id', stationIds)
              .in('user_id', userIds),
          ])
        : [{ data: [], error: null }];

      if (membershipResult.error) throw membershipResult.error;

      const membershipBySubmitter = new Map(
        (membershipResult.data || []).map(member => [
          `${member.station_id}:${member.user_id}`,
          member,
        ])
      );

      const profilesByUser = new Map();
      for (let i = 0; i < userIds.length; i += 5) {
        const profiles = await Promise.all(userIds.slice(i, i + 5).map(async userId => {
          try {
            const result = await req.supabase.auth.admin.getUserById(userId);
            return [userId, result.error ? null : result.data?.user || null];
          } catch {
            return [userId, null];
          }
        }));
        for (const [userId, profile] of profiles) profilesByUser.set(userId, profile);
      }

      const enrichedExpenses = expenses.map(expense => {
        const profile = profilesByUser.get(expense.requested_by);
        const metadata = profile?.user_metadata || {};
        const fullName = metadata.full_name || metadata.name || metadata.display_name;
        const membership = membershipBySubmitter.get(
          `${expense.station_id}:${expense.requested_by}`
        );

        return {
          ...expense,
          requested_by_name:
            typeof fullName === 'string' && fullName.trim()
              ? fullName.trim()
              : profile?.email || 'Name unavailable',
          requested_by_current_role: membership?.role || null,
          requested_by_membership_status: membership?.status || 'no_current_membership',
        };
      });

      res.json({data: enrichedExpenses});
    } catch(e) { next(e); }
  });

  r.post('/expenses', async (req, res, next) => {
    try {
      const p = z.object({stationId:z.string().uuid(),category:z.enum(['utilities','staff','maintenance','security','transport','bank_charges','rent','taxes','generator_fuel','licenses','office_supplies','insurance','communications','staff_welfare','professional_fees','repairs','other']),description:z.string().trim().min(3).max(500),amount:z.coerce.number().positive().max(100000000000),incurredOn:z.string().regex(datePattern),reference:z.string().trim().min(2).max(100)}).safeParse(req.body);
      if (!p.success) return res.status(400).json({error:{code:'VALIDATION_ERROR',message:'Enter a valid branch, category, date, amount, description and supporting reference.'}});
      if (!validDateRange(p.data.incurredOn, p.data.incurredOn)) return res.status(400).json({error:{code:'INVALID_DATE',message:'Enter a real expense date in YYYY-MM-DD format.'}});
      const stationQ=await req.supabase.from('stations').select('id,company_id').eq('id',p.data.stationId).maybeSingle();
      if(stationQ.error)throw stationQ.error;
      if(!stationQ.data)return res.status(404).json({error:{code:'NOT_FOUND',message:'Branch not found.'}});
      const [leaderQ,memberQ]=await Promise.all([
        req.supabase.from('company_members').select('role,status').eq('company_id',stationQ.data.company_id).eq('user_id',req.user.id).eq('status','active').in('role',['COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR']).maybeSingle(),
        req.supabase.from('station_members').select('role,status').eq('station_id',p.data.stationId).eq('user_id',req.user.id).eq('status','active').eq('role','STATION_MANAGER').maybeSingle()
      ]);
      if(leaderQ.error)throw leaderQ.error;if(memberQ.error)throw memberQ.error;
      if(leaderQ.data||!memberQ.data)return res.status(403).json({error:{code:'BRANCH_MANAGER_SUBMISSION_REQUIRED',message:'Routine branch expenses must be submitted by the assigned Branch Manager. Company owners/directors review and approve independently.'}});
      const q=await req.supabase.from('operating_expenses').insert({company_id:stationQ.data.company_id,station_id:p.data.stationId,category:p.data.category,description:p.data.description,amount:p.data.amount,incurred_on:p.data.incurredOn,reference:p.data.reference,requested_by:req.user.id,status:'pending'}).select('*').single();
      if(q.error)throw q.error;
      res.status(201).json({data:q.data,message:'Expense submitted for independent review. It is excluded from profit and loss until approved.'});
    } catch(e) { next(e); }
  });

  r.post('/expenses/:id/review', async (req, res, next) => {
    try {
      const p=z.object({approve:z.boolean(),note:z.string().trim().min(5).max(500)}).safeParse(req.body);
      if(!p.success)return res.status(400).json({error:{code:'VALIDATION_ERROR',message:'Choose approve or reject and provide a review reason of at least 5 characters.'}});
      const leader=await companyLeadership(req);
      if(!leader)return res.status(403).json({error:{code:'FORBIDDEN',message:'Only a company owner or director can review expenses.'}});
      const existing=await req.supabase.from('operating_expenses').select('id,company_id,status,requested_by').eq('id',req.params.id).eq('company_id',leader.company_id).maybeSingle();
      if(existing.error)throw existing.error;
      if(!existing.data)return res.status(404).json({error:{code:'NOT_FOUND',message:'Expense not found in this company.'}});
      if(existing.data.status!=='pending')return res.status(409).json({error:{code:'ALREADY_REVIEWED',message:'This expense has already been reviewed.'}});
      if(existing.data.requested_by===req.user.id)return res.status(409).json({error:{code:'SELF_APPROVAL_NOT_ALLOWED',message:'The expense submitter cannot approve their own expense.'}});
      const q=await req.supabase.from('operating_expenses').update({status:p.data.approve?'approved':'rejected',reviewed_by:req.user.id,reviewed_at:new Date().toISOString(),review_note:p.data.note||null}).eq('id',req.params.id).eq('company_id',leader.company_id).eq('status','pending').select('*').maybeSingle();
      if(q.error)throw q.error;
      if(!q.data)return res.status(409).json({error:{code:'ALREADY_REVIEWED',message:'Expense status changed before this review could be saved.'}});
      res.json({data:q.data});
    } catch(e) { next(e); }
  });

  r.post('/expenses/:id/pay', async (req, res, next) => {
    try {
      const p=z.object({paymentMethod:z.enum(['cash','bank_transfer','pos','other']),paymentReference:z.string().trim().min(3).max(120)}).safeParse(req.body);
      if(!p.success)return res.status(400).json({error:{code:'VALIDATION_ERROR',message:'Provide a payment method and a valid bank, receipt or transaction reference.'}});
      const leader=await companyLeadership(req);
      if(!leader)return res.status(403).json({error:{code:'FORBIDDEN',message:'Only a company owner or director can verify branch expense payments.'}});
      const existing=await req.supabase.from('operating_expenses').select('id,company_id,status,requested_by,payment_status').eq('id',req.params.id).eq('company_id',leader.company_id).maybeSingle();
      if(existing.error)throw existing.error;
      if(!existing.data)return res.status(404).json({error:{code:'NOT_FOUND',message:'Expense not found in this company.'}});
      if(existing.data.status!=='approved')return res.status(409).json({error:{code:'EXPENSE_NOT_APPROVED',message:'Only approved branch expenses can be marked paid.'}});
      if(existing.data.payment_status==='paid')return res.status(409).json({error:{code:'ALREADY_PAID',message:'This expense already has verified payment evidence.'}});
      if(existing.data.requested_by===req.user.id)return res.status(409).json({error:{code:'EXPENSE_SUBMITTER_PAYMENT_REVIEW',message:'The expense submitter cannot independently verify its payment.'}});
      const q=await req.supabase.from('operating_expenses').update({payment_status:'paid',paid_by:req.user.id,paid_at:new Date().toISOString(),payment_method:p.data.paymentMethod,payment_reference:p.data.paymentReference}).eq('id',req.params.id).eq('company_id',leader.company_id).eq('status','approved').eq('payment_status','unpaid').select('*').maybeSingle();
      if(q.error)throw q.error;
      if(!q.data)return res.status(409).json({error:{code:'ALREADY_PAID',message:'Expense payment state changed before verification completed.'}});
      res.json({data:q.data,message:'Expense payment evidence recorded and audited.'});
    } catch(e) { next(e); }
  });

  r.get('/branch-daily-operations', async (req, res, next) => {
    try {
      const date = String(req.query.date || '');
      const stationId = String(req.query.stationId || '');
      if (!stationId || !/^[0-9a-f-]{36}$/i.test(stationId) || !validDateRange(date, date)) {
        return res.status(400).json({ error: { code: 'INVALID_REPORT_FILTER', message: 'Choose a valid branch and reporting date.' } });
      }
      const stationQ = await req.supabase.from('stations').select('id,company_id,name,address,status').eq('id', stationId).maybeSingle();
      if (stationQ.error) throw stationQ.error;
      if (!stationQ.data) return res.status(404).json({ error: { code: 'BRANCH_NOT_FOUND', message: 'Branch not found.' } });
      const [leaderQ, managerQ] = await Promise.all([
        req.supabase.from('company_members').select('role').eq('company_id', stationQ.data.company_id).eq('user_id', req.user.id).eq('status', 'active').in('role', ['COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR']).maybeSingle(),
        req.supabase.from('station_members').select('role').eq('station_id', stationId).eq('user_id', req.user.id).eq('status', 'active').eq('role', 'STATION_MANAGER').maybeSingle(),
      ]);
      if (leaderQ.error) throw leaderQ.error;
      if (managerQ.error) throw managerQ.error;
      if (!leaderQ.data && !managerQ.data) return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Company leadership or this branch’s assigned manager is required.' } });

      const start = `${date}T00:00:00.000+01:00`;
      const end = new Date(new Date(start).getTime() + 86400000).toISOString();
      const sid = stationId;
      const paged = async (make, order) => {
        const result = await fetchPaged(make, order);
        if (result.truncated) throw new Error('REPORT_RESULT_LIMIT_EXCEEDED: narrow the date or contact support for this branch history.');
        return result.rows;
      };
      const [tanks, nozzles, pumps, shifts, litreDay, kgDay, litreHistory, kgHistory, deliveriesHistory, deliveryGaugeHistory, litreMovesHistory, kgMovesHistory, litreChecks, kgChecks, litreCollections, kgCollections, litreReversals, kgReversals, openingRows] = await Promise.all([
        req.supabase.from('station_tanks').select('id,station_id,name,product_id,unit_of_measure,capacity_units,opening_stock_units,status').eq('station_id', sid).order('name'),
        req.supabase.from('pump_nozzles').select('id,station_id,name,pump_id,tank_id,product_id,status').eq('station_id', sid).order('name'),
        req.supabase.from('station_pumps').select('id,name').eq('station_id', sid),
        paged(() => req.supabase.from('station_cash_shifts').select('id,station_id,cashier_user_id,status,opened_at,closed_at,opening_float,counted_cash,expected_cash,variance,close_notes').eq('station_id', sid).gte('opened_at', start).lt('opened_at', end), 'opened_at'),
        paged(() => req.supabase.from('nozzle_meter_readings').select('id,station_id,nozzle_id,cash_shift_id,previous_meter_litres,current_meter_litres,litres_sold,price_per_litre,expected_amount,recorded_by,recorded_at,status,notes').eq('station_id', sid).gte('recorded_at', start).lt('recorded_at', end), 'recorded_at'),
        paged(() => req.supabase.from('kg_nozzle_meter_readings').select('id,station_id,nozzle_id,cash_shift_id,previous_meter_kg,current_meter_kg,kg_sold,price_per_kg,expected_amount,recorded_by,recorded_at,status,notes').eq('station_id', sid).gte('recorded_at', start).lt('recorded_at', end), 'recorded_at'),
        paged(() => req.supabase.from('nozzle_meter_readings').select('id,station_id,nozzle_id,litres_sold,recorded_at,status').eq('station_id', sid).lt('recorded_at', end).eq('status','approved'), 'recorded_at'),
        paged(() => req.supabase.from('kg_nozzle_meter_readings').select('id,station_id,nozzle_id,kg_sold,recorded_at,status').eq('station_id', sid).lt('recorded_at', end).eq('status','approved'), 'recorded_at'),
        paged(() => req.supabase.from('tank_deliveries').select('id,station_id,tank_id,quantity_units,quantity_litres,unit_of_measure,delivered_at,supplier_name,delivery_reference').eq('station_id', sid).lt('delivered_at', end), 'delivered_at'),
        paged(() => req.supabase.from('tank_delivery_gauge_reviews').select('id,delivery_id,status,expected_stock_units,measured_stock_units,variance_units,submitted_at,reviewed_at,review_note').eq('station_id', sid), 'submitted_at'),
        paged(() => req.supabase.from('tank_stock_movements').select('id,station_id,tank_id,movement_type,quantity_litres,created_at').eq('station_id', sid).lt('created_at', end), 'created_at'),
        paged(() => req.supabase.from('kg_tank_stock_movements').select('id,station_id,tank_id,movement_type,quantity_kg,created_at').eq('station_id', sid).lt('created_at', end), 'created_at'),
        paged(() => req.supabase.from('tank_stock_checks').select('id,tank_id,book_stock_litres,measured_stock_litres,variance_litres,measurement_method,measured_at,measured_by,notes').eq('station_id', sid).gte('measured_at', start).lt('measured_at', end), 'measured_at'),
        paged(() => req.supabase.from('kg_tank_stock_checks').select('id,tank_id,book_stock_kg,measured_stock_kg,variance_kg,measurement_method,measured_at,measured_by,notes').eq('station_id', sid).gte('measured_at', start).lt('measured_at', end), 'measured_at'),
        paged(() => req.supabase.from('sales_collections').select('id,reading_id,cash_shift_id,amount,payment_method,reference,collected_by,collected_at,notes').eq('station_id', sid).gte('collected_at', start).lt('collected_at', end), 'collected_at'),
        paged(() => req.supabase.from('kg_sales_collections').select('id,reading_id,cash_shift_id,amount,payment_method,reference,collected_by,collected_at,notes').eq('station_id', sid).gte('collected_at', start).lt('collected_at', end), 'collected_at'),
        paged(() => req.supabase.from('sales_collection_reversals').select('id,collection_id,amount,payment_method,reference,reason,created_by,created_at').eq('station_id', sid).gte('created_at', start).lt('created_at', end), 'created_at'),
        paged(() => req.supabase.from('kg_sales_collection_reversals').select('id,collection_id,amount,payment_method,reference,reason,created_by,created_at').eq('station_id', sid).gte('created_at', start).lt('created_at', end), 'created_at'),
        paged(() => req.supabase.from('shift_meter_openings').select('id,cash_shift_id,nozzle_id,unit_of_measure,opening_meter,status,submitted_by,submitted_at,reviewed_by,reviewed_at').eq('station_id', sid), 'submitted_at'),
      ]);
      for (const q of [tanks,nozzles,pumps]) if (q.error) throw q.error;
      const litreRows = litreDay, kgRows = kgDay;
      const shiftIds = shifts.map(x => x.id);
      let reconciliationRows = [];
      for (let i=0;i<shiftIds.length;i+=500) {
        const chunk = shiftIds.slice(i,i+500);
        if (!chunk.length) continue;
        const rows = await paged(() => req.supabase.from('station_shift_reconciliations').select('id,cash_shift_id,expected_sales,collected_total,cash_collected,pos_collected,bank_transfer_collected,other_collected,sales_variance,cash_variance,status,reconciled_by,reconciled_at,notes,handover_note').in('cash_shift_id',chunk), 'reconciled_at');
        reconciliationRows.push(...rows);
      }
      const tankRows = tanks.data || [], nozzleRows = nozzles.data || [], pumpNames = new Map((pumps.data || []).map(p => [p.id,p.name]));
      const nozzleById = new Map(nozzleRows.map(n => [n.id,n]));
      const reconciliationByShift = new Map(reconciliationRows.map(x => [x.cash_shift_id,x]));
      const readings = [
        ...litreRows.map(x => ({...x, unit:'litre', quantity:Number(x.litres_sold||0), previousMeter:Number(x.previous_meter_litres||0), currentMeter:Number(x.current_meter_litres||0)})),
        ...kgRows.map(x => ({...x, unit:'kg', quantity:Number(x.kg_sold||0), previousMeter:Number(x.previous_meter_kg||0), currentMeter:Number(x.current_meter_kg||0)})),
      ].sort((a,b)=>new Date(a.recorded_at)-new Date(b.recorded_at));
      const approvedReadings = [...litreHistory,...kgHistory];
      const gaugeReviewByDelivery = new Map((deliveryGaugeHistory||[]).map(x=>[x.delivery_id,x]));
      const deliveries = deliveriesHistory.filter(d=>{const review=gaugeReviewByDelivery.get(d.id);return !review||review.status==='approved';});
      const pendingDeliveryApprovals = deliveriesHistory.filter(d=>gaugeReviewByDelivery.get(d.id)?.status==='pending').map(d=>({deliveryId:d.id,reference:d.delivery_reference,supplier:d.supplier_name,quantity:Number(d.quantity_units??d.quantity_litres??0),unit:d.unit_of_measure,submittedAt:gaugeReviewByDelivery.get(d.id).submitted_at,expectedStock:Number(gaugeReviewByDelivery.get(d.id).expected_stock_units),measuredStock:Number(gaugeReviewByDelivery.get(d.id).measured_stock_units),variance:Number(gaugeReviewByDelivery.get(d.id).variance_units)}));
      const litreMoves = litreMovesHistory, kgMoves = kgMovesHistory;
      const tankBalances = tankRows.map(tank => {
        const unit = tank.unit_of_measure || 'litre';
        let balance = Number(tank.opening_stock_units || 0);
        const events = [];
        for (const d of deliveries) if (d.tank_id===tank.id) events.push({at:d.delivered_at,kind:'in',qty:Number(d.quantity_units ?? d.quantity_litres ?? 0)});
        for (const r of approvedReadings) { const n=nozzleById.get(r.nozzle_id); if(n?.tank_id===tank.id) events.push({at:r.recorded_at,kind:'out',qty:Number(r.litres_sold ?? r.kg_sold ?? 0)}); }
        for (const m of [...litreMoves,...kgMoves]) if(m.tank_id===tank.id) events.push({at:m.created_at,kind:m.movement_type==='adjustment_in'?'in':'out',qty:Number(m.quantity_litres ?? m.quantity_kg ?? 0)});
        events.sort((a,b)=>new Date(a.at)-new Date(b.at));
        let openingBalance = Number(tank.opening_stock_units || 0);
        let openingCaptured = false;
        for (const e of events) {
          if (!openingCaptured && new Date(e.at).getTime() >= new Date(start).getTime()) { openingBalance = balance; openingCaptured = true; }
          balance += e.kind==='in'?e.qty:-e.qty;
        }
        if (!openingCaptured) openingBalance = balance;
        const checks = unit==='kg'?kgChecks:litreChecks;
        const check = checks.filter(x=>x.tank_id===tank.id).sort((a,b)=>new Date(b.measured_at)-new Date(a.measured_at))[0] || null;
        const daySold = readings.filter(r=>nozzleById.get(r.nozzle_id)?.tank_id===tank.id && r.unit===unit && r.status==='approved').reduce((a,r)=>a+r.quantity,0);
        const dayDelivered = deliveries.filter(d=>d.tank_id===tank.id && new Date(d.delivered_at).getTime()>=new Date(start).getTime() && new Date(d.delivered_at).getTime()<new Date(end).getTime()).reduce((a,d)=>a+Number(d.quantity_units??d.quantity_litres??0),0);
        return {tankId:tank.id,name:tank.name,unit,capacity:Number(tank.capacity_units||0),bookClosingStock:balance,remainingPercent:Number(tank.capacity_units)>0?Math.max(0,Math.min(100,balance/Number(tank.capacity_units)*100)):null,dayOpeningStock:openingBalance,deliveredToday:dayDelivered,soldToday:daySold,physicalGauge:check?{measuredStock:Number(check.measured_stock_litres??check.measured_stock_kg),bookStock:Number(check.book_stock_litres??check.book_stock_kg),variance:Number(check.variance_litres??check.variance_kg),measuredAt:check.measured_at,method:check.measurement_method}:null};
      });
      const collections = [...(litreCollections||[]),...(kgCollections||[])].sort((a,b)=>new Date(a.collected_at)-new Date(b.collected_at));
      const paymentTotals = collections.reduce((acc,c)=>{acc[c.payment_method]=(acc[c.payment_method]||0)+Number(c.amount||0);acc.total+=Number(c.amount||0);return acc;},{cash:0,pos:0,bank_transfer:0,other:0,total:0});
      const reversals = [...(litreReversals||[]),...(kgReversals||[])].sort((a,b)=>new Date(a.created_at)-new Date(b.created_at));
      const reversalTotal = reversals.reduce((a,r)=>a+Number(r.amount||0),0);
      const reversalByCollection = new Map();
      for (const reversal of reversals) reversalByCollection.set(reversal.collection_id,(reversalByCollection.get(reversal.collection_id)||0)+Number(reversal.amount||0));
      const cashierIds = [...new Set(shifts.map(shift=>shift.cashier_user_id).filter(Boolean))];
      const cashierProfiles = new Map();
      for (let i=0;i<cashierIds.length;i+=5) {
        const chunk=cashierIds.slice(i,i+5);
        const profiles=await Promise.all(chunk.map(async userId=>{
          try { const result=await req.supabase.auth.admin.getUserById(userId); return [userId,result.error?null:result.data?.user||null]; }
          catch { return [userId,null]; }
        }));
        for (const [userId,profile] of profiles) cashierProfiles.set(userId,profile);
      }
      const cashierName = userId => {
        const metadata=cashierProfiles.get(userId)?.user_metadata||{};
        const name=metadata.full_name||metadata.name||metadata.display_name;
        return typeof name==='string'&&name.trim()?name.trim():null;
      };
      const shiftReports = shifts.map(shift=>{
        const shiftReadings=readings.filter(x=>x.cash_shift_id===shift.id);
        const approvedShiftReadings=shiftReadings.filter(x=>x.status==='approved');
        const shiftCollections=collections.filter(x=>x.cash_shift_id===shift.id);
        const rec=reconciliationByShift.get(shift.id)||null;
        const opening=openingRows.filter(x=>x.cash_shift_id===shift.id);
        const liveExpected=approvedShiftReadings.reduce((sum,row)=>sum+Number(row.expected_amount||0),0);
        const liveCollections=shiftCollections.reduce((sum,row)=>sum+Number(row.amount||0)-(reversalByCollection.get(row.id)||0),0);
        const hasLedger=approvedShiftReadings.length>0||shiftCollections.length>0;
        const expectedSales=hasLedger?Number(liveExpected.toFixed(2)):Number(rec?.expected_sales||0);
        const collectedTotal=hasLedger?Number(liveCollections.toFixed(2)):Number(rec?.collected_total||0);
        const salesVariance=hasLedger?Number((collectedTotal-expectedSales).toFixed(2)):rec?Number(rec.sales_variance||0):null;
        const cashVariance=shift.variance==null?(rec?Number(rec.cash_variance||0):null):Number(shift.variance);
        const balanceStatus=hasLedger?(Math.abs(Number(salesVariance||0))<0.01?(rec?'balanced':'provisional_balanced'):Number(salesVariance||0)<0?'short':'over'):(rec?.status|| (shift.status==='open'?'in_progress':'awaiting_reconciliation'));
        const cashierProfile=cashierProfiles.get(shift.cashier_user_id);
        return {shiftId:shift.id,cashierUserId:shift.cashier_user_id,cashierName:cashierName(shift.cashier_user_id),cashierEmail:cashierProfile?.email||null,status:shift.status,openedAt:shift.opened_at,closedAt:shift.closed_at,openingFloat:Number(shift.opening_float||0),countedCash:shift.counted_cash==null?null:Number(shift.counted_cash),shiftVariance:shift.variance==null?null:Number(shift.variance),closeNotes:shift.close_notes,expectedSales,collectedTotal,salesVariance,cashVariance,balanceStatus,meterLitres:approvedShiftReadings.filter(x=>x.unit==='litre').reduce((sum,row)=>sum+Number(row.quantity||0),0),meterKg:approvedShiftReadings.filter(x=>x.unit==='kg').reduce((sum,row)=>sum+Number(row.quantity||0),0),pendingMeterReadings:shiftReadings.filter(x=>x.status==='pending').length,rejectedMeterReadings:shiftReadings.filter(x=>x.status==='rejected').length,openMeters:opening.map(x=>({nozzleId:x.nozzle_id,nozzleName:nozzleById.get(x.nozzle_id)?.name||'Unknown nozzle',pumpName:pumpNames.get(nozzleById.get(x.nozzle_id)?.pump_id)||'—',unit:x.unit_of_measure,reading:Number(x.opening_meter),status:x.status,submittedAt:x.submitted_at,reviewedAt:x.reviewed_at})),meterReadings:shiftReadings.map(x=>({id:x.id,nozzleId:x.nozzle_id,nozzleName:nozzleById.get(x.nozzle_id)?.name||'Unknown nozzle',pumpName:pumpNames.get(nozzleById.get(x.nozzle_id)?.pump_id)||'—',unit:x.unit,openingMeter:x.previousMeter,closingMeter:x.currentMeter,quantitySold:x.quantity,expectedAmount:Number(x.expected_amount||0),status:x.status,recordedAt:x.recorded_at,recordedBy:x.recorded_by})),collections:shiftCollections.map(x=>({id:x.id,amount:Number(x.amount||0),netAmount:Number((Number(x.amount||0)-(reversalByCollection.get(x.id)||0)).toFixed(2)),method:x.payment_method,reference:x.reference,collectedAt:x.collected_at,collectedBy:x.collected_by,readingId:x.reading_id})),reconciliation:rec?{expectedSales:Number(rec.expected_sales||0),collectedTotal:Number(rec.collected_total||0),cashCollected:Number(rec.cash_collected||0),posCollected:Number(rec.pos_collected||0),bankTransferCollected:Number(rec.bank_transfer_collected||0),otherCollected:Number(rec.other_collected||0),salesVariance:Number(rec.sales_variance||0),cashVariance:Number(rec.cash_variance||0),status:rec.status,reconciledAt:rec.reconciled_at,handoverNote:rec.handover_note||rec.notes||null}:null};
      });
      const approved = readings.filter(x=>x.status==='approved');
      const tankTotals = tankBalances.reduce((acc,t)=>{if(t.unit==='kg'){acc.remainingKg+=t.bookClosingStock;if(t.physicalGauge)acc.physicalGaugeKg+=t.physicalGauge.measuredStock;}else{acc.remainingLitres+=t.bookClosingStock;if(t.physicalGauge)acc.physicalGaugeLitres+=t.physicalGauge.measuredStock;}if(t.physicalGauge)acc.tanksWithPhysicalGauge+=1;return acc;},{remainingLitres:0,remainingKg:0,physicalGaugeLitres:0,physicalGaugeKg:0,tanksWithPhysicalGauge:0});
      const totals = {approvedLitres:approved.filter(x=>x.unit==='litre').reduce((a,x)=>a+x.quantity,0),approvedKilograms:approved.filter(x=>x.unit==='kg').reduce((a,x)=>a+x.quantity,0),expectedSales:approved.reduce((a,x)=>a+Number(x.expected_amount||0),0),collections:paymentTotals,grossCollections:paymentTotals.total,reversals:reversalTotal,netCollections:paymentTotals.total-reversalTotal,...tankTotals,tankCount:tankBalances.length,shiftCount:shifts.length,openShifts:shifts.filter(x=>x.status==='open').length,unreconciledShifts:shiftReports.filter(x=>x.status==='closed'&&!x.reconciliation).length};
      res.json({data:{date,branch:{id:sid,name:stationQ.data.name,address:stationQ.data.address,status:stationQ.data.status},currency:await companyCurrency(req,stationQ.data.company_id),totals,tanks:tankBalances,shifts:shiftReports,transactions:readings.map(x=>({id:x.id,shiftId:x.cash_shift_id,nozzleId:x.nozzle_id,nozzleName:nozzleById.get(x.nozzle_id)?.name||'Unknown nozzle',pumpName:pumpNames.get(nozzleById.get(x.nozzle_id)?.pump_id)||'—',unit:x.unit,openingMeter:x.previousMeter,closingMeter:x.currentMeter,quantitySold:x.quantity,expectedAmount:Number(x.expected_amount||0),status:x.status,recordedAt:x.recorded_at,recordedBy:x.recorded_by})),collections,reversals,stockChecks:[...(litreChecks||[]),...(kgChecks||[])],deliveries:deliveries.filter(x=>new Date(x.delivered_at).getTime()>=new Date(start).getTime()&&new Date(x.delivered_at).getTime()<new Date(end).getTime()),pendingDeliveryApprovals,warnings:['Tank book balances are calculated from recorded opening stock, recorded deliveries, approved meter sales and approved stock movements through the selected date. They are not live electronic gauge readings.','Pending or rejected meter readings are shown in transaction details but excluded from official sold volume and expected sales. New fuel deliveries with pending or rejected post-delivery gauge reviews are excluded from official stock until owner/director approval.','A physical gauge value appears only when a tank stock check was recorded on the selected date.']}});
    } catch (e) { next(e); }
  });
  r.get('/daily-closing-report', async (req, res, next) => {
    try {
      const date = String(req.query.date || '');

      if (
        !datePattern.test(date) ||
        !Number.isFinite(
          new Date(`${date}T00:00:00Z`).getTime()
        ) ||
        new Date(`${date}T00:00:00Z`)
          .toISOString()
          .slice(0, 10) !== date
      ) {
        return res.status(400).json({
          error: {
            code: 'INVALID_DATE',
            message:
              'Provide a valid report date in YYYY-MM-DD format.',
          },
        });
      }

      const owner = await companyLeadership(req);

      if (!owner) {
        return res.status(403).json({
          error: {
            code: 'FORBIDDEN',
            message:
              'Only an active company owner or director can view the consolidated daily closing report.',
          },
        });
      }

      const reportCurrency = await companyCurrency(req, owner.company_id);
      const stationsResult = await req.supabase
        .from('stations')
        .select('id,name,address,status')
        .eq('company_id', owner.company_id)
        .order('name');

      if (stationsResult.error) throw stationsResult.error;

      const stations = stationsResult.data || [];

      if (!stations.length) {
        return res.json({
          data: {
            date,
            currency: reportCurrency,
            branches: [],
            totals: {
              shifts: 0,
              openShifts: 0,
              closedUnreconciled: 0,
              reconciledShifts: 0,
              expectedSales: 0,
              collections: 0,
              salesVariance: 0,
              cashVariance: 0,
            },
            note: 'No branches are configured for this company.',
          },
        });
      }

      const ids = stations.map((station) => station.id);
      // Daily closing uses the same Africa/Lagos business-day boundary as
      // branch operations and company financial reporting (UTC+01:00).
      const start = `${date}T00:00:00.000+01:00`;
      const end = new Date(
        new Date(start).getTime() + 86400000
      ).toISOString();

      const managerCloseResult = await req.supabase
        .from('station_daily_closing_reviews')
        .select(
          'id,station_id,business_date,status,submitted_by,submitted_at,manager_note,summary,reviewed_by,reviewed_at,review_note'
        )
        .in('station_id', ids)
        .eq('business_date', date)
        .order('submitted_at', { ascending: false });

      if (managerCloseResult.error) throw managerCloseResult.error;

      const managerCloseRevisionResult = await req.supabase
        .from('station_daily_closing_review_revisions')
        .select('id,submission_id,station_id,business_date,revision,submitted_by,manager_note,summary,status,submitted_at,reviewed_by,reviewed_at,review_note,archived_at')
        .in('station_id', ids)
        .eq('business_date', date)
        .order('revision', { ascending: false });

      if (managerCloseRevisionResult.error) throw managerCloseRevisionResult.error;

      // PostgREST commonly caps a response at 1,000 rows. Page explicitly so
      // the daily report does not silently omit shifts on busy branches.
      const pageSize = 1000;
      const maxRows = 100000;
      const shiftRows = [];
      let shiftsTruncated = false;

      for (let offset = 0; offset < maxRows; offset += pageSize) {
        const result = await req.supabase
          .from('station_cash_shifts')
          .select(
            'id,station_id,cashier_user_id,status,opened_at,closed_at,opening_float,counted_cash,variance'
          )
          .in('station_id', ids)
          .gte('opened_at', start)
          .lt('opened_at', end)
          .order('opened_at', { ascending: true })
          .order('id', { ascending: true })
          .range(offset, offset + pageSize - 1);

        if (result.error) throw result.error;
        const page = result.data || [];
        shiftRows.push(...page);
        if (page.length < pageSize) break;
        if (offset + pageSize >= maxRows) shiftsTruncated = true;
      }

      // Reconciliations are keyed to the shifts in this report. Fetching every
      // reconciliation for every branch (then taking an arbitrary 10,000) can
      // associate old records with today's report and silently lose recent data.
      const recRows = [];
      const shiftIds = shiftRows.map((shift) => shift.id);
      for (let i = 0; i < shiftIds.length; i += 500) {
        const chunk = shiftIds.slice(i, i + 500);
        for (let offset = 0; offset < maxRows; offset += pageSize) {
          const result = await req.supabase
            .from('station_shift_reconciliations')
            .select(
              'id,station_id,cash_shift_id,expected_sales,collected_total,sales_variance,cash_variance,status,reconciled_by,reconciled_at,notes,handover_note'
            )
            .in('cash_shift_id', chunk)
            .order('reconciled_at', { ascending: false })
            .range(offset, offset + pageSize - 1);

          if (result.error) throw result.error;
          const page = result.data || [];
          recRows.push(...page);
          if (page.length < pageSize) break;
          if (offset + pageSize >= maxRows) {
            throw new Error('REPORT_RESULT_LIMIT_EXCEEDED: reconciliation rows');
          }
        }
      }

      // Build a second, transparent view from the underlying approved meter
      // readings and collections. This lets the owner see each attendant's
      // sales and current balance even before a manager has finalized the shift.
      // Pending/rejected readings are counted for oversight but never included
      // in official meter sales.
      const ledgerByShift = new Map();
      const addLedger = (shiftId) => {
        if (!ledgerByShift.has(shiftId)) ledgerByShift.set(shiftId, {
          gaugeExpectedSales: 0, gaugeLitres: 0, gaugeKg: 0,
          approvedReadings: 0, pendingReadings: 0, rejectedReadings: 0,
          grossCollections: 0, reversals: 0, netCollections: 0,
        });
        return ledgerByShift.get(shiftId);
      };
      const readingRows = [];
      const collectionRows = [];
      for (let i = 0; i < shiftIds.length; i += 500) {
        const chunk = shiftIds.slice(i, i + 500);
        const [litreReadings, kgReadings, litreCollections, kgCollections] = await Promise.all([
          paged(() => req.supabase.from('nozzle_meter_readings')
            .select('id,cash_shift_id,litres_sold,expected_amount,status,recorded_by')
            .in('cash_shift_id', chunk), 'id'),
          paged(() => req.supabase.from('kg_nozzle_meter_readings')
            .select('id,cash_shift_id,kg_sold,expected_amount,status,recorded_by')
            .in('cash_shift_id', chunk), 'id'),
          paged(() => req.supabase.from('sales_collections')
            .select('id,cash_shift_id,amount,collected_by,payment_method')
            .in('cash_shift_id', chunk), 'id'),
          paged(() => req.supabase.from('kg_sales_collections')
            .select('id,cash_shift_id,amount,collected_by,payment_method')
            .in('cash_shift_id', chunk), 'id'),
        ]);
        readingRows.push(...litreReadings, ...kgReadings);
        collectionRows.push(...litreCollections, ...kgCollections);
      }
      const collectionIds = collectionRows.map((item) => item.id);
      const collectionShiftIds = new Set(collectionRows.map((item) => item.cash_shift_id));
      const reversalByCollection = new Map();
      for (let i = 0; i < collectionIds.length; i += 500) {
        const chunk = collectionIds.slice(i, i + 500);
        if (!chunk.length) continue;
        const [litreReversals, kgReversals] = await Promise.all([
          paged(() => req.supabase.from('sales_collection_reversals')
            .select('collection_id,amount').in('collection_id', chunk), 'collection_id'),
          paged(() => req.supabase.from('kg_sales_collection_reversals')
            .select('collection_id,amount').in('collection_id', chunk), 'collection_id'),
        ]);
        for (const reversal of [...litreReversals, ...kgReversals]) {
          reversalByCollection.set(reversal.collection_id,
            (reversalByCollection.get(reversal.collection_id) || 0) + Number(reversal.amount || 0));
        }
      }
      for (const reading of readingRows) {
        const ledger = addLedger(reading.cash_shift_id);
        if (reading.status === 'approved') {
          ledger.approvedReadings += 1;
          ledger.gaugeExpectedSales += Number(reading.expected_amount || 0);
          if (Object.hasOwn(reading, 'litres_sold')) ledger.gaugeLitres += Number(reading.litres_sold || 0);
          if (Object.hasOwn(reading, 'kg_sold')) ledger.gaugeKg += Number(reading.kg_sold || 0);
        } else if (reading.status === 'pending') ledger.pendingReadings += 1;
        else if (reading.status === 'rejected') ledger.rejectedReadings += 1;
      }
      for (const collection of collectionRows) {
        const ledger = addLedger(collection.cash_shift_id);
        const amount = Number(collection.amount || 0);
        ledger.grossCollections += amount;
        ledger.reversals += reversalByCollection.get(collection.id) || 0;
      }
      for (const ledger of ledgerByShift.values()) {
        ledger.netCollections = Number((ledger.grossCollections - ledger.reversals).toFixed(2));
      }

      const profileIds = [...new Set([
        ...shiftRows.map((shift) => shift.cashier_user_id),
        ...(managerCloseResult.data || []).flatMap((item) => [item.submitted_by, item.reviewed_by]),
        ...(managerCloseRevisionResult.data || []).flatMap((item) => [item.submitted_by, item.reviewed_by]),
      ].filter(Boolean))];
      const profileById = new Map();
      for (let i = 0; i < profileIds.length; i += 5) {
        const chunk = profileIds.slice(i, i + 5);
        const profiles = await Promise.all(chunk.map(async (userId) => {
          try {
            const result = await req.supabase.auth.admin.getUserById(userId);
            return [userId, result.error ? null : result.data?.user || null];
          } catch { return [userId, null]; }
        }));
        for (const [userId, profile] of profiles) profileById.set(userId, profile);
      }
      const profileName = (userId) => {
        const profile = profileById.get(userId);
        const metadata = profile?.user_metadata || {};
        const name = metadata.full_name || metadata.name || metadata.display_name;
        if (typeof name === 'string' && name.trim()) return name.trim();
        const email = profile?.email;
        return typeof email === 'string' && email.trim() ? email.trim() : null;
      };
      const managerCloses = new Map(
        (managerCloseResult.data || []).map((item) => [item.station_id, {
          ...item,
          submittedByName: profileName(item.submitted_by),
          reviewedByName: profileName(item.reviewed_by),
        }])
      );
      const managerCloseRevisions = new Map();
      for (const item of managerCloseRevisionResult.data || []) {
        if (!managerCloseRevisions.has(item.station_id)) {
          managerCloseRevisions.set(item.station_id, []);
        }
        managerCloseRevisions.get(item.station_id).push({
          ...item,
          submittedByName: profileName(item.submitted_by),
          reviewedByName: profileName(item.reviewed_by),
        });
      }
      // Rows are ordered newest-first. Keep the first row for each shift so
      // duplicate historical reconciliations cannot overwrite the latest one.
      const recs = new Map();
      for (const item of recRows) {
        if (!recs.has(item.cash_shift_id)) recs.set(item.cash_shift_id, item);
      }

      const branches = stations.map((st) => {
        const shifts = shiftRows
          .filter((shift) => shift.station_id === st.id)
          .map((shift) => {
            const reconciliation = recs.get(shift.id) || null;
            const ledger = ledgerByShift.get(shift.id) || {
              gaugeExpectedSales: 0, gaugeLitres: 0, gaugeKg: 0,
              approvedReadings: 0, pendingReadings: 0, rejectedReadings: 0,
              grossCollections: 0, reversals: 0, netCollections: 0,
            };
            const hasLedger = ledger.approvedReadings > 0 || collectionShiftIds.has(shift.id);
            // Live approved meter and net-collection rows are the current ledger.
            // The saved reconciliation is retained as evidence, but it must not
            // hide a later approved reversal or other legitimate ledger change.
            const expectedSales = hasLedger
              ? Number(ledger.gaugeExpectedSales.toFixed(2))
              : reconciliation ? Number(reconciliation.expected_sales || 0) : 0;
            const collections = hasLedger
              ? Number(ledger.netCollections.toFixed(2))
              : reconciliation ? Number(reconciliation.collected_total || 0) : 0;
            const salesVariance = hasLedger
              ? Number((collections - expectedSales).toFixed(2))
              : reconciliation ? Number(reconciliation.sales_variance || 0) : null;
            const cashVariance = shift.variance == null
              ? reconciliation ? Number(reconciliation.cash_variance || 0) : null
              : Number(shift.variance);
            const closingState = shift.status === 'open'
              ? 'open'
              : reconciliation ? 'reconciled' : 'closed_unreconciled';
            const cashierProfile = profileById.get(shift.cashier_user_id);

            return {
              shiftId: shift.id,
              cashierUserId: shift.cashier_user_id,
              attendantName: profileName(shift.cashier_user_id),
              attendantEmail: cashierProfile?.email || null,
              status: shift.status,
              openedAt: shift.opened_at,
              closedAt: shift.closed_at,
              openingFloat: Number(shift.opening_float || 0),
              countedCash: shift.counted_cash == null ? null : Number(shift.counted_cash),
              shiftCashVariance: shift.variance == null ? null : Number(shift.variance),
              closingState,
              gaugeLitres: Number(ledger.gaugeLitres.toFixed(3)),
              gaugeKg: Number(ledger.gaugeKg.toFixed(3)),
              gaugeExpectedSales: Number(ledger.gaugeExpectedSales.toFixed(2)),
              approvedMeterReadings: ledger.approvedReadings,
              pendingMeterReadings: ledger.pendingReadings,
              rejectedMeterReadings: ledger.rejectedReadings,
              recordedCollections: Number(ledger.netCollections.toFixed(2)),
              expectedSales,
              collections,
              salesVariance,
              cashVariance,
              balanceStatus: hasLedger
                ? Math.abs(Number(salesVariance || 0)) < 0.01 ? (reconciliation ? 'balanced' : 'provisional_balanced') : Number(salesVariance || 0) < 0 ? 'short' : 'over'
                : reconciliation?.status || (shift.status === 'open' ? 'in_progress' : 'awaiting_reconciliation'),
              reconciliation: reconciliation
                ? {
                    id: reconciliation.id,
                    expectedSales: Number(
                      reconciliation.expected_sales || 0
                    ),
                    collections: Number(
                      reconciliation.collected_total || 0
                    ),
                    salesVariance: Number(
                      reconciliation.sales_variance || 0
                    ),
                    cashVariance: Number(
                      reconciliation.cash_variance || 0
                    ),
                    status: reconciliation.status,
                    reconciledBy: reconciliation.reconciled_by,
                    reconciledAt: reconciliation.reconciled_at,
                    handoverNote:
                      reconciliation.handover_note ?? reconciliation.notes ?? null,
                  }
                : null,
            };
          });

        const attendantsById = new Map();
        for (const shift of shifts) {
          const key = shift.cashierUserId || `unassigned:${shift.shiftId}`;
          if (!attendantsById.has(key)) attendantsById.set(key, {
            userId: shift.cashierUserId,
            name: shift.attendantName || (shift.cashierUserId ? `Attendant ${shift.cashierUserId.slice(0, 8)}` : 'Unassigned cashier'),
            email: shift.attendantEmail || null,
            shiftCount: 0, expectedSales: 0, collections: 0, salesVariance: 0,
            cashVariance: 0, gaugeLitres: 0, gaugeKg: 0,
            pendingMeterReadings: 0, rejectedMeterReadings: 0, shifts: [],
          });
          const attendant = attendantsById.get(key);
          attendant.shiftCount += 1;
          attendant.expectedSales += Number(shift.expectedSales || 0);
          attendant.collections += Number(shift.collections || 0);
          if (shift.salesVariance != null) attendant.salesVariance += Number(shift.salesVariance || 0);
          if (shift.cashVariance != null) attendant.cashVariance += Number(shift.cashVariance || 0);
          attendant.gaugeLitres += Number(shift.gaugeLitres || 0);
          attendant.gaugeKg += Number(shift.gaugeKg || 0);
          attendant.pendingMeterReadings += Number(shift.pendingMeterReadings || 0);
          attendant.rejectedMeterReadings += Number(shift.rejectedMeterReadings || 0);
          attendant.shifts.push({
            shiftId: shift.shiftId, status: shift.status, closingState: shift.closingState,
            expectedSales: shift.expectedSales, collections: shift.collections,
            salesVariance: shift.salesVariance, cashVariance: shift.cashVariance,
            gaugeLitres: shift.gaugeLitres, gaugeKg: shift.gaugeKg,
          });
        }
        const attendantRows = [...attendantsById.values()].map((item) => ({
          ...item,
          expectedSales: Number(item.expectedSales.toFixed(2)),
          collections: Number(item.collections.toFixed(2)),
          salesVariance: Number(item.salesVariance.toFixed(2)),
          cashVariance: Number(item.cashVariance.toFixed(2)),
          gaugeLitres: Number(item.gaugeLitres.toFixed(3)),
          gaugeKg: Number(item.gaugeKg.toFixed(3)),
        }));
        const branchExpectedSales = shifts.reduce((total, shift) => total + Number(shift.expectedSales || 0), 0);
        const branchCollections = shifts.reduce((total, shift) => total + Number(shift.collections || 0), 0);
        const branchSalesVariance = shifts.reduce((total, shift) => total + Number(shift.salesVariance || 0), 0);
        const branchCashVariance = shifts.reduce((total, shift) => total + Number(shift.cashVariance || 0), 0);
        const balancedShifts = shifts.filter((shift) => shift.reconciliation && Math.abs(Number(shift.salesVariance || 0)) < 0.01).length;
        const shortShifts = shifts.filter((shift) => shift.reconciliation && Number(shift.salesVariance || 0) < -0.01).length;
        const overShifts = shifts.filter((shift) => shift.reconciliation && Number(shift.salesVariance || 0) > 0.01).length;

        return {
          stationId: st.id,
          branch: st.name,
          address: st.address,
          status: st.status,
          dailyCloseSubmission: managerCloses.get(st.id) || null,
          dailyCloseRevisions: managerCloseRevisions.get(st.id) || [],
          attendants: attendantRows,
          expectedSales: Number(branchExpectedSales.toFixed(2)),
          collections: Number(branchCollections.toFixed(2)),
          salesVariance: Number(branchSalesVariance.toFixed(2)),
          cashVariance: Number(branchCashVariance.toFixed(2)),
          gaugeLitres: Number(shifts.reduce((total, shift) => total + Number(shift.gaugeLitres || 0), 0).toFixed(3)),
          gaugeKg: Number(shifts.reduce((total, shift) => total + Number(shift.gaugeKg || 0), 0).toFixed(3)),
          balancedShifts,
          shortShifts,
          overShifts,
          shiftsAwaitingReconciliation: shifts.filter((shift) => shift.closingState === 'closed_unreconciled').length,
          pendingManagerReview: managerCloses.get(st.id)?.status === 'submitted' ? 1 : 0,
          shifts,
          shiftCount: shifts.length,
          openShifts: shifts.filter(
            (shift) => shift.closingState === 'open'
          ).length,
          closedUnreconciled: shifts.filter(
            (shift) =>
              shift.closingState === 'closed_unreconciled'
          ).length,
          reconciledShifts: shifts.filter(
            (shift) => shift.closingState === 'reconciled'
          ).length,
        };
      });

      const totals = branches.reduce(
        (acc, branch) => {
          for (const key of [
            'openShifts',
            'closedUnreconciled',
            'reconciledShifts',
            'expectedSales',
            'collections',
            'salesVariance',
            'cashVariance',
            'gaugeLitres',
            'gaugeKg',
            'balancedShifts',
            'shortShifts',
            'overShifts',
            'shiftsAwaitingReconciliation',
            'pendingManagerReview',
          ]) {
            acc[key] += branch[key] || 0;
          }

          acc.shifts += branch.shiftCount || 0;

          return acc;
        },
        {
          shifts: 0,
          openShifts: 0,
          closedUnreconciled: 0,
          reconciledShifts: 0,
          expectedSales: 0,
          collections: 0,
          salesVariance: 0,
          cashVariance: 0,
          gaugeLitres: 0,
          gaugeKg: 0,
          balancedShifts: 0,
          shortShifts: 0,
          overShifts: 0,
          shiftsAwaitingReconciliation: 0,
          pendingManagerReview: 0,
        }
      );

      return res.json({
        data: {
          date,
          currency: reportCurrency,
          branches,
          totals,
          warnings: shiftsTruncated
            ? ['The report reached the 100,000-shift safety cap. Narrow the date scope before relying on totals.']
            : [],
          note:
            'Sales are based only on approved meter readings. Collections are net of recorded reversals. Per-attendant figures are grouped by assigned cashier shift. Open or unreconciled shifts are provisional and must not be treated as finalized. Variances are review signals and require human investigation; this report does not automatically close shifts or post accounting entries.',
        },
      });
    } catch (e) {
      next(e);
    }
  });

  r.post('/daily-closing-review/:id', async (req, res, next) => {
    try {
      const id = String(req.params.id || '');

      if (!/^[0-9a-f-]{36}$/i.test(id)) {
        return res.status(400).json({
          error: {
            code: 'INVALID_ID',
            message: 'Select a valid daily closing submission.',
          },
        });
      }

      const body = z
        .object({
          approve: z.boolean(),
          note: z.string().trim().max(1500).optional(),
        })
        .safeParse(req.body);

      if (!body.success) {
        return res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            message:
              'Choose approve or reject and provide an optional review note.',
          },
        });
      }

      // The database RPC independently verifies active Owner/Director
      // membership against the company that owns this exact submission.
      // COMPANY_ADMIN is intentionally not permitted to review daily closes.
      const review = await req.supabase.rpc('review_station_daily_close', {
        p_submission_id: id,
        p_reviewer: req.user.id,
        p_approve: body.data.approve,
        p_note: body.data.note || null,
      });

      if (review.error) {
        const message = String(review.error.message || '');

        if (message.includes('OWNER_DIRECTOR_REVIEW_REQUIRED')) {
          return res.status(403).json({
            error: {
              code: 'FORBIDDEN',
              message: 'Only an active company owner or director can review branch daily closes.',
            },
          });
        }

        if (message.includes('DAILY_CLOSE_NOT_FOUND')) {
          return res.status(404).json({
            error: {
              code: 'NOT_FOUND',
              message: 'Daily closing submission not found in your company.',
            },
          });
        }

        if (message.includes('DAILY_CLOSE_ALREADY_REVIEWED')) {
          return res.status(409).json({
            error: {
              code: 'ALREADY_REVIEWED',
              message: 'This submission has already been reviewed. A new manager submission is required to change it.',
            },
          });
        }

        if (message.includes('INVALID_DAILY_CLOSE_REVIEW')) {
          return res.status(400).json({
            error: {
              code: 'VALIDATION_ERROR',
              message: 'The daily close review is invalid.',
            },
          });
        }

        throw review.error;
      }

      return res.json({ data: review.data });
    } catch (e) {
      next(e);
    }
  });

  r.get('/audit', async (req, res, next) => {
    try {
      const from = req.query.from
        ? String(req.query.from)
        : null;
      const to = req.query.to ? String(req.query.to) : null;

      if ((from || to) && !validDateRange(from, to)) {
        return res.status(400).json({
          error: {
            code: 'INVALID_DATE_RANGE',
            message:
              'Provide valid from/to dates covering no more than 367 calendar days.',
          },
        });
      }

      const membership = await companyLeadership(req);

      if (!membership) {
        return res.status(403).json({
          error: {
            code: 'FORBIDDEN',
            message:
              'Company owner access is required to view the company-wide audit trail.',
          },
        });
      }

      let eq = req.supabase
        .from('audit_events')
        .select(
          'id,station_id,actor_user_id,action,entity_type,entity_id,metadata,created_at'
        )
        .eq('company_id', membership.company_id)
        .order('created_at', { ascending: false })
        .limit(500);

      if (from && to) {
        eq = inRange(eq, 'created_at', from, to);
      }

      const [events, stations] = await Promise.all([
        eq,
        req.supabase
          .from('stations')
          .select('id,name')
          .eq('company_id', membership.company_id),
      ]);

      if (events.error) throw events.error;
      if (stations.error) throw stations.error;

      const names = new Map(
        (stations.data || []).map((station) => [
          station.id,
          station.name,
        ])
      );

      return res.json({
        data: {
          events: (events.data || []).map((event) => ({
            ...event,
            station_name:
              names.get(event.station_id) || 'Company-wide',
          })),
          count: (events.data || []).length,
          from,
          to,
          limit: 500,
        },
      });
    } catch (e) {
      next(e);
    }
  });

  r.post('/', async (req, res, next) => {
    const parsed = schema.safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Company name must contain 2–160 characters.',
        },
      });
    }

    try {
      const {
        data: existing,
        error: lookupError,
      } = await req.supabase
        .from('company_members')
        .select('company_id')
        .eq('user_id', req.user.id)
        .eq('status', 'active')
        .limit(1);

      if (lookupError) throw lookupError;

      if (existing?.length) {
        return res.status(409).json({
          error: {
            code: 'COMPANY_ALREADY_EXISTS',
            message:
              'Your account already belongs to an active company.',
          },
        });
      }

      const q = await req.supabase.rpc(
        'bootstrap_company_owner',
        {
          p_user_id: req.user.id,
          p_company_name: parsed.data.name,
          p_company_currency: parsed.data.currency,
        }
      );

      if (q.error) {
        const message = String(q.error.message || '');
        if (/ACCOUNT_ALREADY_HAS_COMPANY|User already belongs to an active company/i.test(message)) {
          return res.status(409).json({ error: { code: 'ACCOUNT_ALREADY_HAS_COMPANY', message: 'This account already belongs to a company. Sign in with the existing account instead of creating another company.' } });
        }
        if (/COMPANY_NAME_ALREADY_EXISTS|companies_normalized_name_unique/i.test(message) || q.error.code === '23505') {
          return res.status(409).json({ error: { code: 'COMPANY_NAME_ALREADY_EXISTS', message: 'A company with this name already exists on HySmart. Please enter your correct company name and choose a unique company name.' } });
        }
        throw q.error;
      }

      return res.status(201).json({ data: q.data });
    } catch (e) {
      next(e);
    }
  });

  return r;
}
