import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const operations = await readFile(new URL('../src/routes/operations.js', import.meta.url), 'utf8');
const overview = await readFile(new URL('../../station_pwa/src/pages/OverviewPage.jsx', import.meta.url), 'utf8');
const reports = await readFile(new URL('../../station_pwa/src/pages/ReportsPage.jsx', import.meta.url), 'utf8');
const controls = await readFile(new URL('../src/routes/controls.js', import.meta.url), 'utf8');
const attendance = await readFile(new URL('../src/routes/attendance.js', import.meta.url), 'utf8');

test('company leadership has oversight access but cannot use branch operational write routes', () => {
  assert.match(operations, /canManage:manager&&!owner/);
  assert.match(operations, /LEADERSHIP_OVERSIGHT_ONLY/);
  assert.match(operations, /branch operational changes must be performed by the assigned Branch Manager/);
});

test('Owner/Director cannot submit physical branch tank dips or attendant shift actions', () => {
  assert.match(controls, /Physical tank-dip readings must be entered by the assigned Branch Manager/);
  assert.match(controls, /if \(!a\.manager \|\| a\.owner\)/);
  assert.match(attendance, /targetMembership\.data\.role === 'ATTENDANT' && \(!a\.manager \|\| a\.owner\)/);
  assert.match(attendance, /LEADERSHIP_ATTENDANCE_OVERSIGHT_ONLY/);
  assert.match(operations, /Company leadership cannot perform attendant shift tasks/);
});

test('attendant meter reading review is restricted to the exact assigned Branch Manager', () => {
  assert.match(operations, /if\(!a\.manager\|\|a\.owner\)return fail\(res,403,'BRANCH_MANAGER_REVIEW_REQUIRED'/);
  assert.match(operations, /Only the active Branch Manager assigned to this exact branch can review attendant meter readings/);
});

test('Owner/Director overview links to accounts and does not show operational shortcuts', () => {
  assert.match(overview, /Company financial accounts/);
  assert.match(overview, /Daily accounts/);
  assert.match(overview, /Weekly accounts/);
  assert.match(overview, /Monthly accounts/);
  assert.match(overview, /\{!manager && !owner && <>/);
});

test('financial reports explain the daily, weekly, monthly and consolidated account basis', () => {
  for (const phrase of ['Daily account:', 'Weekly account:', 'Monthly account:', 'Consolidated company account:']) assert.ok(reports.includes(phrase), `Missing ${phrase}`);
  assert.match(reports, /not a complete statutory financial statement or audited balance sheet/);
});
