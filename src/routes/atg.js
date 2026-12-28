import { Router } from 'express';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { normalizeAtgPayload } from '../services/atgAdapters.js';

const uuid = z.string().uuid();
const providers = ['veeder_root', 'opw', 'franklin_fueling', 'incon', 'other'];
const createSchema = z.object({
  stationId: uuid, tankId: uuid,
  provider: z.enum(providers), model: z.string().trim().max(100).optional().default(''),
  externalDeviceId: z.string().trim().min(1).max(120), serialNumber: z.string().trim().max(120).optional().default(''),
  adapterProtocol: z.enum(['hysmart_json_v1']).default('hysmart_json_v1'),
});
const readingSchema = z.object({
  message_id: z.string().trim().min(8).max(160),
  external_device_id: z.string().trim().min(1).max(120),
  observed_at: z.string().datetime({ offset: true }),
  tank_level_units: z.coerce.number().min(0).max(100000000),
  unit_of_measure: z.enum(['litre', 'kg']),
  level_mm: z.coerce.number().min(0).max(1000000).optional().nullable(),
  water_level_mm: z.coerce.number().min(0).max(1000000).optional().nullable(),
  temperature_c: z.coerce.number().min(-50).max(120).optional().nullable(),
  ullage_units: z.coerce.number().min(0).max(100000000).optional().nullable(),
  quality: z.enum(['valid', 'suspect', 'invalid']).default('valid'),
  status: z.string().trim().max(80).optional().nullable(),
}).strict();

const hash = (value) => createHash('sha256').update(value).digest('hex');
const fail = (res, status, code, message) => res.status(status).json({ error: { code, message } });

async function stationAccess(req, stationId) {
  const { data: station, error } = await req.supabase.from('stations').select('id,company_id,name').eq('id', stationId).maybeSingle();
  if (error) throw error;
  if (!station) return { missing: true };
  const [{ data: companyMember, error: cmError }, { data: stationMember, error: smError }] = await Promise.all([
    req.supabase.from('company_members').select('role,status').eq('company_id', station.company_id).eq('user_id', req.user.id).maybeSingle(),
    req.supabase.from('station_members').select('role,status').eq('station_id', stationId).eq('user_id', req.user.id).maybeSingle(),
  ]);
  if (cmError) throw cmError; if (smError) throw smError;
  const leadership = ['COMPANY_OWNER', 'COMPANY_ADMIN', 'COMPANY_DIRECTOR'].includes(companyMember?.role) && companyMember?.status === 'active';
  const manager = stationMember?.role === 'STATION_MANAGER' && stationMember?.status === 'active';
  const attendant = stationMember?.role === 'ATTENDANT' && stationMember?.status === 'active';
  return { station, leadership, manager, attendant, canManage: leadership || manager, canView: leadership || manager || attendant };
}


async function auditAtg(req, access, action, deviceId, metadata = {}) {
  const result = await req.supabase.from('audit_events').insert({
    company_id: access.station.company_id, station_id: access.station.id, actor_user_id: req.user.id,
    action, entity_type: 'atg_device', entity_id: String(deviceId),
    metadata: { ...metadata, actor_role: access.leadership ? 'COMPANY_LEADERSHIP' : 'STATION_MANAGER', branch_name: access.station.name, submission_category: 'tank_gauge_integration' },
  });
  if (result.error) throw result.error;
}

export function atgIngestRoutes(supabase) {
  const router = Router();
  router.post('/ingest', async (req, res, next) => {
    if (!supabase) return fail(res, 503, 'SERVICE_NOT_CONFIGURED', 'Device ingestion is not configured.');
    try {
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!token || token.length < 32) return fail(res, 401, 'DEVICE_AUTH_REQUIRED', 'A valid device credential is required.');
      const tokenHash = hash(token);
      const { data: device, error: deviceError } = await supabase.from('atg_devices').select('id,station_id,tank_id,external_device_id,provider,status').eq('device_key_hash', tokenHash).maybeSingle();
      if (deviceError) throw deviceError;
      if (!device || device.status !== 'active') return fail(res, 401, 'DEVICE_AUTH_INVALID', 'Device credential is invalid or disabled.');
      const normalizedPayload = normalizeAtgPayload(device.provider, req.body);
      const parsed = readingSchema.safeParse(normalizedPayload);
      if (!parsed.success) return fail(res, 400, 'INVALID_READING', 'The reading does not match the HySmart ATG JSON v1 contract.');
      const reading = parsed.data;
      if (reading.external_device_id !== device.external_device_id) return fail(res, 403, 'DEVICE_ID_MISMATCH', 'The payload device identity does not match the registered device.');
      const observed = Date.parse(reading.observed_at);
      if (!Number.isFinite(observed) || observed > Date.now() + 5 * 60_000 || observed < Date.now() - 7 * 24 * 60 * 60_000) return fail(res, 400, 'READING_TIMESTAMP_INVALID', 'Reading timestamp must be within the last seven days and not more than five minutes in the future.');
      const [{ data: tank, error: tankError }, { data: station, error: stationError }] = await Promise.all([
        supabase.from('station_tanks').select('id,unit_of_measure,capacity_units,capacity_litres').eq('id', device.tank_id).eq('station_id', device.station_id).maybeSingle(),
        supabase.from('stations').select('id,company_id').eq('id', device.station_id).maybeSingle(),
      ]);
      if (tankError) throw tankError; if (stationError) throw stationError;
      if (!tank || !station) return fail(res, 409, 'DEVICE_MAPPING_INVALID', 'The registered tank or branch mapping no longer exists.');
      const tankUnit = tank.unit_of_measure || 'litre';
      const capacity = Number(tank.capacity_units ?? tank.capacity_litres ?? 0);
      if (reading.unit_of_measure !== tankUnit) return fail(res, 422, 'UNIT_MISMATCH', `This tank is configured in ${tankUnit}; the device sent ${reading.unit_of_measure}.`);
      if (capacity > 0 && reading.tank_level_units > capacity * 1.05) return fail(res, 422, 'LEVEL_EXCEEDS_CAPACITY', 'The reported tank volume exceeds configured tank capacity by more than five percent.');
      const insert = await supabase.from('atg_readings').insert({
        device_id: device.id, station_id: device.station_id, tank_id: device.tank_id,
        message_id: reading.message_id, observed_at: reading.observed_at,
        tank_level_units: reading.tank_level_units, unit_of_measure: reading.unit_of_measure,
        level_mm: reading.level_mm, water_level_mm: reading.water_level_mm,
        temperature_c: reading.temperature_c, ullage_units: reading.ullage_units,
        quality: reading.quality, device_status: reading.status || null,
        raw_payload: req.body,
      }).select('id').single();
      if (insert.error?.code === '23505') {
        const now = new Date().toISOString();
        const heartbeat = await supabase.from('atg_devices')
          .update({ last_seen_at: now, last_error: null })
          .eq('id', device.id);
        if (heartbeat.error) throw heartbeat.error;
        return res.status(200).json({ data: { accepted: true, duplicate: true, message: 'Duplicate message safely ignored.' } });
      }
      if (insert.error) throw insert.error;
      const now = new Date().toISOString();
      const update = await supabase.from('atg_devices').update({ last_seen_at: now, last_error: null }).eq('id', device.id);
      if (update.error) throw update.error;
      return res.status(202).json({ data: { accepted: true, duplicate: false, readingId: insert.data.id, receivedAt: now } });
    } catch (error) { next(error); }
  });
  return router;
}

export default function atgManagementRoutes() {
  const router = Router();
  router.get('/', async (req, res, next) => {
    const stationId = String(req.query.stationId || '');
    if (!uuid.safeParse(stationId).success) return fail(res, 400, 'VALIDATION_ERROR', 'A valid stationId is required.');
    try {
      const access = await stationAccess(req, stationId);
      if (access.missing) return fail(res, 404, 'NOT_FOUND', 'Station not found.');
      if (!access.canView) return fail(res, 403, 'FORBIDDEN', 'You are not assigned to this station.');
      const [{ data: devices, error: deviceError }, { data: readings, error: readingError }] = await Promise.all([
        req.supabase.from('atg_devices').select('id,station_id,tank_id,provider,model,external_device_id,serial_number,adapter_protocol,status,last_seen_at,last_error,created_at').eq('station_id', stationId).order('created_at', { ascending: false }),
        req.supabase.from('atg_readings').select('id,device_id,tank_id,message_id,observed_at,received_at,tank_level_units,unit_of_measure,level_mm,water_level_mm,temperature_c,ullage_units,quality,device_status').eq('station_id', stationId).order('observed_at', { ascending: false }).limit(100),
      ]);
      if (deviceError) throw deviceError; if (readingError) throw readingError;
      return res.json({ data: { devices: devices || [], readings: readings || [], permissions: { canManage: access.canManage } } });
    } catch (error) { next(error); }
  });
  router.post('/', async (req, res, next) => {
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) return fail(res, 400, 'VALIDATION_ERROR', 'Provide a valid station, tank, manufacturer and external device ID.');
    try {
      const input = parsed.data;
      const access = await stationAccess(req, input.stationId);
      if (access.missing) return fail(res, 404, 'NOT_FOUND', 'Station not found.');
      if (!access.canManage) return fail(res, 403, 'FORBIDDEN', 'Only company leadership or the assigned branch manager can register tank-gauge devices.');
      const { data: tank, error: tankError } = await req.supabase.from('station_tanks').select('id,unit_of_measure').eq('id', input.tankId).eq('station_id', input.stationId).maybeSingle();
      if (tankError) throw tankError; if (!tank) return fail(res, 404, 'TANK_NOT_FOUND', 'The selected tank does not belong to this branch.');
      const deviceKey = randomBytes(32).toString('base64url');
      const { data, error } = await req.supabase.from('atg_devices').insert({
        station_id: input.stationId, tank_id: input.tankId, provider: input.provider,
        model: input.model, external_device_id: input.externalDeviceId,
        serial_number: input.serialNumber, adapter_protocol: input.adapterProtocol,
        device_key_hash: hash(deviceKey), status: 'active',
      }).select('id,station_id,tank_id,provider,model,external_device_id,serial_number,adapter_protocol,status,created_at').single();
      if (error?.code === '23505') return fail(res, 409, 'DEVICE_ALREADY_REGISTERED', 'This external device ID is already registered.');
      if (error) throw error;
      await auditAtg(req, access, 'ATG_DEVICE_REGISTERED', data.id, { provider: data.provider, externalDeviceId: data.external_device_id });
      return res.status(201).json({ data: { device: data, deviceKey, ingestPath: '/api/integrations/atg/ingest', warning: 'Copy this credential now. It is shown only once; store it securely in the gateway.' } });
    } catch (error) { next(error); }
  });
  router.post('/:deviceId/rotate-key', async (req, res, next) => {
    const id = req.params.deviceId;
    const parsed = z.object({ stationId: uuid }).safeParse(req.body);
    if (!uuid.safeParse(id).success || !parsed.success) return fail(res, 400, 'VALIDATION_ERROR', 'Provide a valid device ID and stationId.');
    try {
      const access = await stationAccess(req, parsed.data.stationId);
      if (!access.canManage) return fail(res, access.missing ? 404 : 403, access.missing ? 'NOT_FOUND' : 'FORBIDDEN', 'You cannot rotate this device credential.');
      const deviceKey = randomBytes(32).toString('base64url');
      const { data, error } = await req.supabase.from('atg_devices').update({ device_key_hash: hash(deviceKey) }).eq('id', id).eq('station_id', parsed.data.stationId).select('id,external_device_id,status').maybeSingle();
      if (error) throw error; if (!data) return fail(res, 404, 'NOT_FOUND', 'Device not found.');
      await auditAtg(req, access, 'ATG_DEVICE_KEY_ROTATED', data.id, { externalDeviceId: data.external_device_id });
      return res.json({ data: { device: data, deviceKey, warning: 'The previous credential is now invalid. Store this new credential securely; it is shown only once.' } });
    } catch (error) { next(error); }
  });
  router.patch('/:deviceId/status', async (req, res, next) => {
    const id = req.params.deviceId; const parsed = z.object({ stationId: uuid, status: z.enum(['active', 'disabled']) }).safeParse(req.body);
    if (!uuid.safeParse(id).success || !parsed.success) return fail(res, 400, 'VALIDATION_ERROR', 'Provide a valid device ID, stationId and status.');
    try {
      const access = await stationAccess(req, parsed.data.stationId);
      if (!access.canManage) return fail(res, access.missing ? 404 : 403, access.missing ? 'NOT_FOUND' : 'FORBIDDEN', 'You cannot change this device.');
      const { data, error } = await req.supabase.from('atg_devices').update({ status: parsed.data.status }).eq('id', id).eq('station_id', parsed.data.stationId).select('id,status').maybeSingle();
      if (error) throw error; if (!data) return fail(res, 404, 'NOT_FOUND', 'Device not found.');
      await auditAtg(req, access, 'ATG_DEVICE_STATUS_CHANGED', data.id, { status: data.status });
      return res.json({ data });
    } catch (error) { next(error); }
  });
  return router;
}
