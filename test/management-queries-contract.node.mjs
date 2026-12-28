import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const read = path => readFile(new URL(path, root), 'utf8');

test('management query API exposes all required endpoints and RPCs', async () => {
  const route = await read('src/routes/managementQueries.js');
  assert.match(route, /r\.get\('\/branches'/);
  assert.match(route, /r\.get\('\/'/);
  assert.match(route, /r\.get\('\/:id'/);
  assert.match(route, /r\.post\('\/'/);
  assert.match(route, /r\.post\('\/:id\/evidence-upload'/);
  assert.match(route, /r\.post\('\/:id\/transition'/);
  assert.match(route, /create_management_query/);
  assert.match(route, /transition_management_query/);
});

test('only Company Owner and Director have leadership permissions', async () => {
  const route = await read('src/routes/managementQueries.js');
  assert.match(route, /const LEADERSHIP_ROLES = \['COMPANY_OWNER', 'COMPANY_DIRECTOR'\]/);
  assert.match(route, /const MANAGER_ROLE = 'STATION_MANAGER'/);
  assert.doesNotMatch(route, /COMPANY_ADMIN/);
  assert.match(route, /Only Company Owners and Directors can issue management queries/);
  assert.match(route, /Only Company Owners and Directors may review or decide on responses/);
});

test('assigned Manager can only respond to their assigned query', async () => {
  const route = await read('src/routes/managementQueries.js');
  assert.match(route, /query\.assigned_manager_user_id === req\.user\.id/);
  assert.match(route, /if \(isManager && action !== 'manager_response'\)/);
  assert.match(route, /'clarification_requested', 'resolved', 'reopened'/);
  assert.match(route, /assigned_manager_user_id', req\.user\.id/);
});

test('evidence is restricted to supported types and assigned Manager paths', async () => {
  const route = await read('src/routes/managementQueries.js');
  assert.match(route, /image\/jpeg/);
  assert.match(route, /image\/png/);
  assert.match(route, /application\/pdf/);
  assert.match(route, /management-queries\/\$\{id\.data\}\/\$\{req\.user\.id\}\//);
  assert.match(route, /path\.startsWith\(prefix\)/);
  assert.match(route, /createSignedUrl\(path, 60\)/);
  assert.match(route, /maxBytes: 5 \* 1024 \* 1024/);
});

test('migration constrains query statuses and persists event history', async () => {
  const sql = await read('supabase/migrations/0100_management_queries_foundation.sql');
  for (const status of [
    'awaiting_manager_response', 'response_submitted',
    'clarification_required', 'resolved', 'reopened'
  ]) assert.ok(sql.includes(status), `Missing status: ${status}`);
  assert.match(sql, /CREATE TABLE public\.management_queries/i);
  assert.match(sql, /CREATE TABLE public\.management_query_events/i);
  assert.match(sql, /CREATE TABLE public\.management_query_alerts/i);
  assert.match(sql, /FOR UPDATE/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.create_management_query/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.transition_management_query/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.create_management_query/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.transition_management_query/i);
});

test('query creation assigns the active Manager and records the initial event and alert', async () => {
  const sql = await read('supabase/migrations/0100_management_queries_foundation.sql');
  assert.match(sql, /ACTIVE_BRANCH_MANAGER_NOT_FOUND/);
  assert.match(sql, /MULTIPLE_ACTIVE_BRANCH_MANAGERS/);
  assert.match(sql, /assigned_manager_user_id/);
  assert.match(sql, /query_created/);
  assert.match(sql, /management_query_alerts/);
  assert.match(sql, /management_query/);
  assert.match(sql, /\/management-queries/);
});

test('query notifications and realtime alerts cover both sides of the workflow', async () => {
  const sql = await read('supabase/migrations/0100_management_queries_foundation.sql');
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.notify_management_query_event/i);
  assert.match(sql, /notification_type[\s\S]{0,500}management_query/);
  assert.match(sql, /action_path[\s\S]{0,500}\/management-queries/);
  assert.match(sql, /COMPANY_OWNER/);
  assert.match(sql, /COMPANY_DIRECTOR/);
  assert.match(sql, /assigned_manager_user_id/);
  assert.match(sql, /management_query_alerts/);
  assert.match(sql, /supabase_realtime/);
});

test('Manager access requires current active membership on the query branch', async () => {
  const route = await read('src/routes/managementQueries.js');
  const scope = route.slice(
    route.indexOf('async function getAccessScope'),
    route.indexOf('async function getQueryAccess')
  );
  const access = route.slice(
    route.indexOf('async function getQueryAccess'),
    route.indexOf('export default function managementQueryRoutes')
  );

  assert.match(scope, /\.eq\('role', MANAGER_ROLE\)/);
  assert.match(scope, /\.eq\('status', 'active'\)/);
  assert.match(scope, /stationIds\.length > 0/);
  assert.doesNotMatch(scope, /assignedResult|management_queries/);

  assert.match(access, /\.eq\('station_id', query\.station_id\)/);
  assert.match(access, /\.eq\('user_id', req\.user\.id\)/);
  assert.match(access, /\.eq\('role', MANAGER_ROLE\)/);
  assert.match(access, /\.eq\('status', 'active'\)/);
  assert.match(access, /if \(managerMembership\.data\)/);
});

test('database transition RPC independently rejects removed Managers', async () => {
  const sql = await read('supabase/migrations/0100_management_queries_foundation.sql');
  const transition = sql.slice(
    sql.indexOf('CREATE OR REPLACE FUNCTION public.transition_management_query'),
    sql.indexOf('REVOKE ALL ON FUNCTION public.transition_management_query')
  );

  assert.match(transition, /v_query\.assigned_manager_user_id <> p_actor_user_id/);
  assert.match(transition, /FROM public\.station_members sm/);
  assert.match(transition, /sm\.station_id = v_query\.station_id/);
  assert.match(transition, /sm\.user_id = p_actor_user_id/);
  assert.match(transition, /sm\.role = 'STATION_MANAGER'/);
  assert.match(transition, /sm\.status = 'active'/);
  assert.match(transition, /MANAGEMENT_QUERY_MANAGER_FORBIDDEN/);
});
