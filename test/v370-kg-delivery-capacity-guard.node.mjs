import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const sql = await readFile(
  new URL('../supabase/migrations/0108_approved_inventory_calculations.sql', import.meta.url),
  'utf8'
);

const start = sql.indexOf(
  'CREATE OR REPLACE FUNCTION public.guard_unit_aware_tank_delivery_capacity()'
);
assert.notEqual(start, -1, 'KG capacity guard function must exist');

const end = sql.indexOf('$$;', start);
assert.notEqual(end, -1, 'KG capacity guard function must terminate');

const guard = sql.slice(start, end + 3);

test('KG capacity guard locks the correct tank before calculating stock', () => {
  assert.match(guard, /WHERE id = NEW\.tank_id\s+AND station_id = NEW\.station_id\s+FOR UPDATE/i);
});

test('only approved gauge-reviewed deliveries contribute to KG capacity stock', () => {
  assert.match(guard, /g\.id IS NULL OR g\.status = 'approved'/i);
  assert.match(guard, /d\.id IS DISTINCT FROM NEW\.id/i);
});

test('receipt actual quantity is used only for matched, short or over checks', () => {
  assert.match(
    guard,
    /WHEN rc\.status IN \('matched', 'short', 'over'\)\s+THEN rc\.actual_quantity\s+ELSE d\.quantity_units/i
  );
  assert.doesNotMatch(guard, /WHEN rc\.id IS NOT NULL THEN rc\.actual_quantity/i);
});

test('only approved KG nozzle sales reduce official tank stock', () => {
  assert.match(guard, /SUM\(r\.kg_sold\)/i);
  assert.match(guard, /r\.status = 'approved'/i);
  assert.match(guard, /n\.tank_id = NEW\.tank_id/i);
});

test('KG stock adjustments are included with correct direction', () => {
  assert.match(guard, /movement_type = 'adjustment_in'\s+THEN quantity_kg\s+ELSE -quantity_kg/i);
  assert.match(guard, /FROM public\.kg_tank_stock_movements/i);
});

test('new delivery is added once and cannot exceed capacity', () => {
  assert.match(guard, /v_book \+ NEW\.quantity_units > v_capacity/i);
  assert.match(guard, /RAISE EXCEPTION 'TANK_CAPACITY_EXCEEDED'/i);
});

test('negative existing KG book stock requires reconciliation', () => {
  assert.match(guard, /IF v_book < 0 THEN\s+RAISE EXCEPTION 'NEGATIVE_BOOK_STOCK_REQUIRES_RECONCILIATION'/i);
});

test('capacity guard remains limited to KG tanks and returns the new delivery', () => {
  assert.match(guard, /IF v_unit = 'kg' THEN/i);
  assert.match(guard, /RETURN NEW/i);
});
