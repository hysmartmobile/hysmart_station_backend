import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(import.meta.dirname, '..');
const route = fs.readFileSync(path.join(root, 'src/routes/branchSubmissions.js'), 'utf8');
const app = fs.readFileSync(path.join(root, 'src/app.js'), 'utf8');
const payroll = fs.readFileSync(path.join(root, 'src/routes/payroll.js'), 'utf8');
test('company-wide branch submission feed is restricted to active company leadership', () => {
  assert.match(route, /company_members/);
  assert.match(route, /\.eq\('status', 'active'\)/);
  assert.match(route, /\.in\('role', leaderRoles\)/);
  assert.match(route, /OWNER_REQUIRED/);
});
test('branch manager submissions carry branch and manager identity from active memberships', () => {
  assert.match(route, /station_members/);
  assert.match(route, /STATION_MANAGER/);
  assert.match(route, /managerName:/);
  assert.match(route, /branchName:/);
  assert.match(route, /submittedAt:/);
});
test('branch manager feed reads audit events only within owner-visible branches and is mounted', () => {
  assert.match(route, /\.in\('station_id', branchIds\)/);
  assert.match(route, /\.in\('actor_user_id', managerIds\)/);
  assert.match(app, /app\.use\('\/api\/branch-submissions'.*branchSubmissionRoutes\(\)\)/);
});
test('manager payroll submissions create an auditable owner-review event', () => {
  assert.match(payroll, /BRANCH_PAYROLL_SUBMITTED_FOR_OWNER_REVIEW/);
});
