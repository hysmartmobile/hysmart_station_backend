import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const me = readFileSync(new URL('../src/routes/me.js', import.meta.url), 'utf8');
const migration = readFileSync(new URL('../supabase/migrations/0092_workspace_query_scaling.sql', import.meta.url), 'utf8');

test('workspace branch retrieval is batched rather than one database query per company', () => {
  assert.match(me, /\.in\('company_id',ownerCompanyIds\)/);
  assert.doesNotMatch(me, /for\s*\([^)]*companies[^)]*\)\s*\{[\s\S]{0,500}?from\('stations'\)/);
});

test('workspace team count is aggregated in the database without transferring membership rows', () => {
  assert.match(me, /rpc\('count_active_station_team_members'/);
  assert.doesNotMatch(me, /from\('station_members'\)\.select\('user_id'\)/);
  assert.match(migration, /count\(DISTINCT sm\.user_id\)/i);
});

test('team-count RPC validates every requested station against the actor membership', () => {
  assert.match(migration, /p_actor_user_id uuid/);
  assert.match(migration, /p_station_ids uuid\[\]/);
  assert.match(migration, /COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR/);
  assert.match(migration, /own_sm\.status = 'active'/);
  assert.match(migration, /Workspace team-count access denied/);
});

test('team-count RPC is service-role only and lookup indexes are additive', () => {
  assert.match(migration, /CREATE INDEX IF NOT EXISTS company_members_user_status_role_idx/);
  assert.match(migration, /CREATE INDEX IF NOT EXISTS station_members_station_status_user_idx/);
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.count_active_station_team_members\(uuid, uuid\[\]\) FROM anon, authenticated/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.count_active_station_team_members\(uuid, uuid\[\]\) TO service_role/);
});
