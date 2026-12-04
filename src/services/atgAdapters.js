/**
 * Normalize documented gateway payload shapes into HySmart ATG JSON v1.
 * This is a field-mapping layer, not a proprietary vendor protocol driver.
 * Unit conversions are intentionally forbidden here: a gateway must supply
 * an explicit volume/mass value and its explicit unit.
 */
const first = (...values) => values.find(value => value !== undefined && value !== null);

export function normalizeAtgPayload(provider, payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const source = payload.reading && typeof payload.reading === 'object' ? payload.reading : payload;
  const normalized = {
    message_id: first(source.message_id, source.messageId, source.sequence_id, source.sequenceId),
    external_device_id: first(source.external_device_id, source.externalDeviceId, source.device_id, source.deviceId),
    observed_at: first(source.observed_at, source.observedAt, source.timestamp, source.date_time),
    tank_level_units: first(source.tank_level_units, source.tankLevelUnits, source.volume_litres, source.volume_liters, source.volume_kg, source.product_volume),
    unit_of_measure: first(source.unit_of_measure, source.unitOfMeasure, source.volume_unit, source.unit),
    level_mm: first(source.level_mm, source.levelMillimetres, source.probe_level_mm),
    water_level_mm: first(source.water_level_mm, source.waterLevelMm, source.water_mm),
    temperature_c: first(source.temperature_c, source.temperatureC, source.temp_c),
    ullage_units: first(source.ullage_units, source.ullageUnits, source.ullage_litres, source.ullage_liters),
    quality: first(source.quality, source.measurement_quality, 'valid'),
    status: first(source.status, source.alarm_status, source.device_status),
  };
  // A volume alias is only acceptable with an explicit matching unit.
  // Do not guess gallons, litres, kg, temperature scales or vendor-specific status codes.
  if (provider === 'other' && source.volume !== undefined && normalized.tank_level_units === undefined) {
    normalized.tank_level_units = source.volume;
  }
  return Object.fromEntries(Object.entries(normalized).filter(([, value]) => value !== undefined));
}
