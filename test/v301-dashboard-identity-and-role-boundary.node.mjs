import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = p => readFileSync(resolve(root, p), 'utf8');

test('dashboard identity displays user name, company role, company and branch location', () => {
  const me = read('src/routes/me.js');
  const overview = read('../station_pwa/src/pages/OverviewPage.jsx');
  assert.match(me, /displayName:/);
  assert.match(me, /companies\(id,name,currency,trial_started_at,trial_ends_at\)/);
  assert.match(me, /company_name=/);
  assert.match(overview, /Company Director/);
  assert.match(overview, /Branch Manager/);
  assert.match(overview, /Assigned nozzle\(s\)/);
  assert.match(overview, /identity-summary-location/);
  assert.match(overview, /assignedNozzles\.map/);
});

test('attendant operations response hides owner inventory/finance review datasets while exposing active equipment for nozzle selection', () => {
  const operations = read('src/routes/operations.js');
  assert.match(operations, /const attendantHidden=new Set/);
  assert.match(operations, /tank_delivery_gauge_reviews/);
  assert.match(operations, /data\.tank_stock_positions=\[\]/);
  assert.match(operations, /station_tanks:'id,station_id,product_id,name,unit_of_measure,status'/);
  assert.match(operations, /fuel_products:'id,company_id,name,code,unit_of_measure,status'/);
  assert.match(operations, /data\.assignedNozzleIds=assignedNozzles\.map\(row=>row\.id\)/);
  assert.match(operations, /\.eq\('status','active'\)/);
  assert.match(operations, /assignedNozzles/);
});

test('company director is included in backend owner access and price intelligence navigation is available to managers', () => {
  const operations = read('src/routes/operations.js');
  const price = read('src/routes/priceIntelligence.js');
  const layout = read('../station_pwa/src/layouts/AppLayout.jsx');
  assert.match(operations, /COMPANY_OWNER', 'COMPANY_ADMIN', 'COMPANY_DIRECTOR/);
  assert.match(price, /COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR/);
  assert.match(layout, /const managerRoutes[\s\S]*?'\/price-intelligence'/);
});

test('corrective migration hardens adjustment reviewer identity and attaches kilogram capacity trigger', () => {
  const sql = read('supabase/migrations/0064_role_dashboard_and_inventory_hardening.sql');
  assert.match(sql, /company_members_role_check/);
  assert.match(sql, /create or replace function public\.create_station_for_owner/);
  assert.match(sql, /create or replace function public\.get_company_dashboard_summary/);
  assert.match(sql, /review_stock_adjustment/);
  assert.match(sql, /review_kg_stock_adjustment/);
  assert.match(sql, /cm\.user_id=p_reviewer[\s\S]*?COMPANY_DIRECTOR/);
  assert.match(sql, /create trigger trg_guard_unit_aware_tank_delivery_capacity[\s\S]*?before insert on public\.tank_deliveries/);
});
