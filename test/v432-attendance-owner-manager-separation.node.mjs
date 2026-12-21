import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const migration = readFileSync(new URL('../supabase/migrations/0094_company_attendance_review_role_separation.sql', import.meta.url), 'utf8');
const route = readFileSync(new URL('../src/routes/companies.js', import.meta.url), 'utf8');
const component = readFileSync(new URL('../../station_pwa/src/components/BranchManagerOversight.jsx', import.meta.url), 'utf8');

test('company oversight separates manager attendance awaiting owner review from attendant attendance awaiting manager review', () => {
  assert.match(migration, /pending_review bigint[\s\S]*attendant_pending_review bigint/);
  assert.match(migration, /sm\.role = 'STATION_MANAGER' and sm\.status = 'active'/);
  assert.match(migration, /sm\.role = 'ATTENDANT' and sm\.status = 'active'/);
  assert.match(route, /attendantPendingReview: Number\(attendance\.attendant_pending_review \|\| 0\)/);
  assert.match(component, /Manager attendance awaiting owner review/);
  assert.match(component, /Attendant attendance awaiting branch manager/);
});
