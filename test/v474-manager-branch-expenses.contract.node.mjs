import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const managerTasks = await readFile(new URL('../../station_pwa/src/components/ManagerTaskCentre.jsx', import.meta.url), 'utf8');
const controls = await readFile(new URL('../../station_pwa/src/pages/ControlsPage.jsx', import.meta.url), 'utf8');
const companies = await readFile(new URL('../src/routes/companies.js', import.meta.url), 'utf8');

test('manager workspace exposes branch expense submission and own submission tracking', () => {
  assert.match(managerTasks, /apiRequest\('\/payroll'/);
  assert.match(managerTasks, /row\.requested_by === currentUserId/);
  assert.match(managerTasks, /Submit and track branch expenses/);
  assert.match(managerTasks, /Link to="\/payroll"/); // Payroll workspace now contains the branch expense register and salary workflow.
  assert.match(managerTasks, /rejectedExpenses/);
  assert.match(managerTasks, /Your recent branch expenses/);
  assert.match(managerTasks, /row\.review_note/);
});

test('branch expense form exposes all supported operating expense categories', () => {
  assert.match(controls, /id="branch-expenses"/);
  for (const category of ['generator_fuel','licenses','office_supplies','insurance','communications','staff_welfare','professional_fees','repairs']) {
    assert.match(controls, new RegExp(category));
  }
});

test('company expense rejection requires a meaningful reason', () => {
  const start = companies.indexOf("r.post('/expenses/:id/review'");
  assert.notEqual(start, -1);
  const end = companies.indexOf("r.post('/expenses/:id/pay'", start);
  const route = companies.slice(start, end);
  assert.match(route, /superRefine/);
  assert.match(route, /!value\.approve/);
  assert.match(route, /value\.note\.length<3/);
  assert.match(route, /rejection reason of at least 3 characters/i);
});
