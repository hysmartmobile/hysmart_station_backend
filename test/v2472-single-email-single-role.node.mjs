import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const migration = readFileSync(new URL('../supabase/migrations/0112_single_email_single_role_registration.sql', import.meta.url), 'utf8');
const teamRoute = readFileSync(new URL('../src/routes/team.js', import.meta.url), 'utf8');
const companiesRoute = readFileSync(new URL('../src/routes/companies.js', import.meta.url), 'utf8');
const loginPage = readFileSync(new URL('../../station_pwa/src/pages/LoginPage.jsx', import.meta.url), 'utf8');
const invitePage = readFileSync(new URL('../../station_pwa/src/pages/InvitePage.jsx', import.meta.url), 'utf8');

test('database blocks conflicting active roles across company and station memberships', () => {
  assert.match(migration, /pg_advisory_xact_lock[\s\S]*hysmart-single-role:/);
  assert.match(migration, /company_members_single_role_guard/);
  assert.match(migration, /station_members_single_role_guard/);
  assert.match(migration, /FROM public\.station_members[\s\S]*role <> NEW\.role/);
  assert.match(migration, /FROM public\.company_members[\s\S]*role <> NEW\.role/);
  assert.match(migration, /ACCOUNT_ROLE_CONFLICT/);
  assert.match(migration, /CREATE OR REPLACE VIEW public\.account_role_conflicts/);
});

test('invite acceptance returns a clear conflict response for an account with another role', () => {
  assert.match(teamRoute, /ACCOUNT_ROLE_CONFLICT/);
  assert.match(teamRoute, /One account can have only one role/);
});

test('signup flows detect existing email identities and direct users to login', () => {
  assert.match(loginPage, /already been used to register a HySmart account/);
  assert.match(invitePage, /data\.user\.identities\) && data\.user\.identities\.length === 0/);
  assert.match(invitePage, /switch to Sign in/);
});

test('company registration exposes normalized duplicate-name guidance', () => {
  assert.match(companiesRoute, /A company with this name already exists on HySmart/);
  assert.match(migration, /companies_normalized_name_unique/);
});
