import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const read = relative => fs.readFileSync(new URL(relative, import.meta.url), 'utf8');

test('company tank accountability is restricted to active company leadership and aggregates all company branches', () => {
  const companies = read('../src/routes/companies.js');
  const route = companies.slice(companies.indexOf("r.get('/tank-accountability'"), companies.indexOf("r.get('/financial-report'"));
  assert.match(route, /companyLeadership\(req\)/);
  assert.match(route, /stations[\s\S]*\.eq\('company_id', leader\.company_id\)/);
  assert.match(route, /get_station_tank_stock_positions/);
  assert.match(route, /nozzle_meter_readings[\s\S]*\.eq\('status', 'approved'\)/);
  assert.match(route, /kg_nozzle_meter_readings[\s\S]*\.eq\('status', 'approved'\)/);
});

test('tank accountability keeps physical gauge evidence and ATG telemetry separate from book stock', () => {
  const companies = read('../src/routes/companies.js');
  const route = companies.slice(companies.indexOf("r.get('/tank-accountability'"), companies.indexOf("r.get('/financial-report'"));
  assert.match(route, /tank_stock_checks/);
  assert.match(route, /kg_tank_stock_checks/);
  assert.match(route, /atg_readings/);
  assert.match(route, /physicalVarianceUnits/);
  assert.match(route, /missingPhysicalChecks/);
  assert.match(route, /never overwrite book stock/);
});


test('pending delivery-gauge reviews are returned independently of active tank rows', () => {
  const companies = read('../src/routes/companies.js');
  const route = companies.slice(companies.indexOf("r.get('/tank-accountability'"), companies.indexOf("r.get('/financial-report'"));
  assert.match(route, /const pendingDeliveryReviews = \(reviewQ\.data \|\| \[\]\)\.map/);
  assert.match(route, /branches: branchRows, pendingDeliveryReviews/);
  assert.match(route, /Tank no longer active \/ not configured/);
  assert.match(route, /openingStockUnits: tank\.opening_stock_units/);
});


test('Owner/Director gauge review endpoint does not apply the branch-operational write guard', () => {
  const operations = read('../src/routes/operations.js');
  const start = operations.indexOf("r.post('/deliveries/gauge-reviews/:id/review'");
  const end = operations.indexOf("r.post('/", start + 10);
  const route = operations.slice(start, end > start ? end : undefined);
  assert.match(route, /checked\(req,res,p\.data\.stationId\)/);
  assert.doesNotMatch(route, /checked\(req,res,p\.data\.stationId,true\)/);
  assert.match(route, /if\(!a\.owner\)return fail\(res,403,'COMPANY_OWNER_APPROVAL_REQUIRED'/);
});


test('owner tank intelligence reports approved weekly and monthly litre/kg sales with acquisition-cost caveats', () => {
  const companies = read('../src/routes/companies.js');
  const route = companies.slice(companies.indexOf("r.get('/tank-accountability'"), companies.indexOf("r.get('/financial-report'"));
  assert.match(route, /litreWeekQ/);
  assert.match(route, /kgWeekQ/);
  assert.match(route, /litreMonthQ/);
  assert.match(route, /kgMonthQ/);
  assert.match(route, /soldWeekUnits/);
  assert.match(route, /soldMonthUnits/);
  assert.match(route, /remainingStockCost/);
  assert.match(route, /opening_stock_unit_cost/);
  assert.match(route, /reviewStatusByDelivery/);
  assert.match(route, /receiptByDelivery/);
});

test('physical stock variance is compared with the book snapshot captured at measurement time', () => {
  const companies = read('../src/routes/companies.js');
  const route = companies.slice(companies.indexOf("r.get('/tank-accountability'"), companies.indexOf("r.get('/financial-report'"));
  assert.match(route, /latestDeliveryGaugeByTank/);
  assert.match(route, /submittedByName/);
  assert.match(route, /physicalBookStockUnits/);
  assert.match(route, /physicalVarianceUnits: physical \? Number/);
  assert.match(route, /A physical-versus-book difference is a variance requiring investigation/);
});


test('delivery gauge expected stock is calculated from the approved ledger at submission time', () => {
  const migration = read('../supabase/migrations/0117_delivery_gauge_as_of_submission.sql');
  assert.match(migration, /calculate_station_tank_book_stock_units_as_of/);
  assert.match(migration, /r\.status = 'approved'/);
  assert.match(migration, /r\.recorded_at <= p_as_of/);
  assert.match(migration, /d\.delivered_at <= p_as_of/);
  assert.match(migration, /v_before := public\.calculate_station_tank_book_stock_units_as_of\(p_tank_id, now\(\)\)/i);
  assert.match(migration, /FUTURE_DELIVERY_TIME_NOT_ALLOWED/);
  assert.match(migration, /TANK_HAS_UNRESOLVED_DELIVERY_GAUGE_REVIEW/);
  assert.match(migration, /signed variance/);
  assert.match(migration, /severity = 'warning'/);
  assert.doesNotMatch(migration, /new\.variance_units\s*<\s*0\s*then 'critical'/);
  assert.match(migration, /g\.status = 'approved'/);
});
