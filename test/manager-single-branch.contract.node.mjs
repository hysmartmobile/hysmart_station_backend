import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const migration = readFileSync(resolve(here, '../supabase/migrations/0113_single_branch_manager_assignment.sql'), 'utf8');
const stationsRoute = readFileSync(resolve(here, '../src/routes/stations.js'), 'utf8');
const payrollRoute = readFileSync(resolve(here, '../src/routes/payroll.js'), 'utf8');

test('database prevents one active Branch Manager from being assigned to multiple branches', () => {
  assert.match(migration, /enforce_single_branch_manager_assignment/);
  assert.match(migration, /pg_advisory_xact_lock/);
  assert.match(migration, /MANAGER_BRANCH_ASSIGNMENT_CONFLICT/);
  assert.match(migration, /station_manager_branch_conflicts/);
  assert.match(migration, /does not delete|preserved and exposed/i);
});

test('station discovery fails closed for legacy multi-branch manager assignments', () => {
  assert.match(stationsRoute, /MANAGER_BRANCH_ASSIGNMENT_CONFLICT/);
});

test('payroll and expense workspace fails closed for legacy multi-branch manager assignments', () => {
  assert.match(payrollRoute, /MANAGER_BRANCH_ASSIGNMENT_CONFLICT/);
});
