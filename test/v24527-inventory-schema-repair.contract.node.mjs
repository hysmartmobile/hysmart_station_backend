import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const sql=readFileSync(new URL('../supabase/migrations/0098_missing_fuel_price_schema_and_inventory_rpc.sql',import.meta.url),'utf8');
test('repair creates both missing inventory price tables idempotently',()=>{assert.match(sql,/create table if not exists public\.station_fuel_prices/i);assert.match(sql,/create table if not exists public\.fuel_price_change_requests/i)});
test('repair preserves existing approved prices and seeds only missing rows',()=>{assert.match(sql,/on conflict\(station_id,product_id\) do nothing/i);assert.doesNotMatch(sql,/drop table|truncate table|delete from public\.station_fuel_prices/i)});
test('repair installs company overview RPC and reloads PostgREST schema',()=>{assert.match(sql,/create or replace function public\.get_company_inventory_overview\(p_company_id uuid\)/i);assert.match(sql,/notify pgrst, 'reload schema'/i)});
