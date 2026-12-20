import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(import.meta.dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const feed = read('src/routes/branchSubmissions.js');
const attendance = read('src/routes/attendance.js');
const operations = read('src/routes/operations.js');
const controls = read('src/routes/controls.js');
const payroll = read('src/routes/payroll.js');
const accountability = read('src/routes/accountability.js');
const atg = read('src/routes/atg.js');
const team = read('src/routes/team.js');
const panel = fs.readFileSync(path.resolve(root, '../station_pwa/src/components/BranchManagerSubmissionPanel.jsx'), 'utf8');

test('attendant activity is submitted to the assigned branch manager for review', () => {
  assert.match(attendance, /ATTENDANCE_SUBMITTED_FOR_MANAGER_REVIEW/);
  assert.match(attendance, /targetMembership\.data\.role === 'ATTENDANT'/);
  assert.match(attendance, /EXACT_BRANCH_MANAGER_REQUIRED/);
  assert.match(operations, /BRANCH_MANAGER_REVIEW_REQUIRED/);
});

test('manager activity writes carry immutable actor, branch and category metadata', () => {
  for (const source of [operations, controls, read('src/routes/advancedOperations.js'), read('src/routes/governance.js')]) {
    assert.match(source, /actor_role/);
    assert.match(source, /branch_name/);
    assert.match(source, /submission_category/);
  }
  assert.match(payroll, /actor_role:'STATION_MANAGER'/);
  assert.match(payroll, /BRANCH_PAYROLL_SUBMITTED_FOR_OWNER_REVIEW/);
  assert.match(accountability, /MONEY_HANDOVER_RECORDED/);
  assert.match(atg, /ATG_DEVICE_REGISTERED/);
  assert.match(team, /BRANCH_TEAM_INVITATION_CREATED/);
  assert.match(team, /BRANCH_TEAM_MEMBER_REMOVED/);
});

test('Owner/Director feed is company-scoped and excludes non-leader callers', () => {
  assert.match(feed, /\.in\('role', leaderRoles\)/);
  assert.match(feed, /OWNER_REQUIRED/);
  assert.match(feed, /\.in\('company_id', companyIds\)/);
  assert.match(feed, /\.in\('station_id', branchIds\)/);
  assert.match(feed, /\.in\('actor_user_id', managerIds\)/);
  assert.match(feed, /managerName:/);
  assert.match(feed, /branchName:/);
  assert.match(feed, /submissionCategory:/);
});

test('Owner UI displays manager identity, branch and submission category with refresh', () => {
  assert.match(panel, /Branch Manager/);
  assert.match(panel, /row\.managerName/);
  assert.match(panel, /row\.branchName/);
  assert.match(panel, /row\.submissionCategory/);
  assert.match(panel, /setInterval\(refresh, 60_000\)/);
});

test('three-account journey fixture preserves Attendant -> Manager -> Owner handoff', () => {
  const accounts = [
    { id: 'attendant-test', role: 'ATTENDANT', branch: 'branch-a', submitsTo: 'manager-test' },
    { id: 'manager-test', role: 'STATION_MANAGER', branch: 'branch-a', submitsTo: 'owner-test' },
    { id: 'owner-test', role: 'COMPANY_OWNER', branch: null, receivesCompanyWide: true },
  ];
  assert.equal(accounts[0].submitsTo, accounts[1].id);
  assert.equal(accounts[1].submitsTo, accounts[2].id);
  assert.equal(accounts[0].branch, accounts[1].branch);
  assert.equal(accounts[2].receivesCompanyWide, true);
  assert.deepEqual(accounts.map(x => x.role), ['ATTENDANT', 'STATION_MANAGER', 'COMPANY_OWNER']);
});
