import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = path => readFile(resolve(root, path), 'utf8');

const [attendance, operations, overview, tasks, attendanceUi, salesUi, shiftOpeningUi] = await Promise.all([
  read('src/routes/attendance.js'),
  read('src/routes/operations.js'),
  read('../station_pwa/src/pages/OverviewPage.jsx'),
  read('../station_pwa/src/components/ManagerTaskCentre.jsx'),
  read('../station_pwa/src/pages/AttendancePage.jsx'),
  read('../station_pwa/src/pages/SalesPage.jsx'),
  read('../station_pwa/src/pages/ShiftOpeningWorkflow.jsx'),
]);

test('Branch Managers cannot clock in, clock out or submit attendant attendance corrections', () => {
  assert.equal((attendance.match(/MANAGER_ATTENDANCE_REVIEW_ONLY/g) || []).length, 3);
  assert.match(attendance, /Only an assigned attendant can clock in/);
  assert.match(attendance, /Only an assigned attendant can clock out/);
});

test('manager dashboard prioritizes attendant queues and owner daily-close handoff', () => {
  assert.match(overview, /<ManagerTaskCentre/);
  assert.match(tasks, /attendance\/outstanding/);
  assert.match(tasks, /operations\/shift-openings/);
  assert.match(tasks, /operations\/attendant-sales-submissions/);
  assert.match(tasks, /Prepare and submit branch daily close/);
  assert.match(tasks, /AttendantSalesSubmissionReview/);
  assert.match(tasks, /cash handover/i);
  assert.match(shiftOpeningUi, /Explain why this opening meter is being rejected/);
  assert.match(shiftOpeningUi, /rejection reason of at least 3 characters is required/);
});

test('manager attendance page is review-only and does not show personal clock controls', () => {
  assert.match(attendanceUi, /managerReviewer/);
  assert.match(attendanceUi, /Attendant attendance inbox/);
  assert.match(attendanceUi, /!managerReviewer && <div className="content-card"/);
});

test('manager sales page displays attendant review without attendant data-entry form', () => {
  assert.match(salesUi, /data\?\.permissions\?\.isManager&&stationId&&<AttendantSalesSubmissionReview/);
  assert.match(salesUi, /data\?\.permissions\?\.isAttendant&&<div className="content-card"/);
  assert.match(salesUi, /Branch Manager workspace is review-only/);
});

test('manager cannot bypass attendant submission by writing legacy meter or collection entries', () => {
  for (const route of ["r.post('/meter-readings'", "r.post('/kg-meter-readings'", "r.post('/collections'", "r.post('/kg-collections'"]) {
    const start = operations.indexOf(route);
    assert.notEqual(start, -1, `${route} exists`);
    const nextRoute = operations.indexOf("r.post('", start + route.length);
    const chunk = operations.slice(start, nextRoute === -1 ? undefined : nextRoute);
    assert.match(chunk, /BRANCH_MANAGER_REVIEW_ONLY/);
  }
});
