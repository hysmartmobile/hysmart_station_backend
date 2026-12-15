import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const route = readFileSync(new URL('../src/routes/companies.js', import.meta.url), 'utf8');
const overview = readFileSync(new URL('../../station_pwa/src/pages/OverviewPage.jsx', import.meta.url), 'utf8');

test('owner control-centre endpoint requires active company owner/director membership', () => {
  const start = route.indexOf("r.get('/owner-control-centre'");
  assert.notEqual(start, -1);
  const section = route.slice(start, route.indexOf("r.get('/financial-report'", start));
  assert.match(section, /companyLeadership\(req\)/);
  assert.match(section, /if \(!leader\)/);
  assert.match(section, /res\.status\(403\)/);
  assert.match(section, /eq\('company_id', leader\.company_id\)/);
});

test('owner approval queue is constrained to the authorised company branches', () => {
  const start = route.indexOf("r.get('/owner-control-centre'");
  const section = route.slice(start, route.indexOf("r.get('/financial-report'", start));
  for (const table of ['tank_delivery_gauge_reviews','fuel_price_change_requests','nozzle_meter_readings','kg_nozzle_meter_readings','stock_adjustment_requests','kg_stock_adjustment_requests']) {
    assert.ok(section.includes(`from('${table}')`), `missing ${table}`);
    assert.ok(section.includes(".in('station_id', stationIds)"), `missing branch scope for ${table}`);
  }
});

test('owner dashboard surfaces the six existing pending approval workflows without bypassing their review endpoints', () => {
  assert.match(overview, /owner-control-centre/);
  for (const label of ['Delivery gauges','Fuel prices','Meter readings','Stock adjustments']) assert.ok(overview.includes(label));
  assert.match(overview, /Review in/);
  assert.match(overview, /Approval actions remain subject to branch ownership/);
});
