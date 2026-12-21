import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const route = readFileSync(new URL('../src/routes/companies.js', import.meta.url), 'utf8');
const ownerPage = readFileSync(new URL('../../station_pwa/src/pages/CompanyDailyClosing.jsx', import.meta.url), 'utf8');
const managerPage = readFileSync(new URL('../../station_pwa/src/pages/BranchDailyClose.jsx', import.meta.url), 'utf8');
const controlsRoute = readFileSync(new URL('../src/routes/controls.js', import.meta.url), 'utf8');

test('owner daily close report calculates per-shift approved meter sales and net collections', () => {
  const start = route.indexOf("r.get('/daily-closing-report'");
  const end = route.indexOf("r.post('/daily-closing-review/:id'", start);
  const section = route.slice(start, end);
  for (const token of [
    "from('nozzle_meter_readings')", "from('kg_nozzle_meter_readings')",
    "from('sales_collections')", "from('kg_sales_collections')",
    "from('sales_collection_reversals')", "from('kg_sales_collection_reversals')",
    'gaugeExpectedSales', 'gaugeLitres', 'gaugeKg', 'pendingMeterReadings',
    'attendantName', 'attendants: attendantRows', 'balancedShifts', 'shortShifts', 'overShifts',
  ]) assert.ok(section.includes(token), `missing owner accountability field/query: ${token}`);
  assert.match(section, /reading\.status === 'approved'/);
  assert.match(section, /ledger\.netCollections/);
  assert.match(section, /companyLeadership\(req\)/);
});

test('owner daily closing UI exposes branch totals and attendant-level sales reconciliation', () => {
  for (const label of ['Branch sales & reconciliation at a glance', 'Attendant / cashier sales by branch', 'Approved meter sales', 'Net collections', 'Difference', 'pending manager review']) assert.ok(ownerPage.toLowerCase().includes(label.toLowerCase()), `missing UI label ${label}`);
  assert.match(ownerPage, /branch\.attendants/);
  assert.match(ownerPage, /shift\.attendantName/);
});

test('branch manager submits the daily close for owner review while attendants remain in their own entry workflow', () => {
  assert.match(managerPage, /Submit daily close for owner review/);
  assert.match(managerPage, /!canManage\)return null/);
  assert.match(controlsRoute, /MANAGER_SUBMISSION_REQUIRED/);
  assert.match(route, /Only an active company owner or director can review branch daily closes/);
});
