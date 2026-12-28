import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const read=p=>readFile(resolve(root,p),'utf8');

test('attendant meter and opening submissions are routed to the exact assigned branch manager for review',async()=>{
 const [ops,controls,shiftUi,controlsUi,migration]=await Promise.all([
  read('src/routes/operations.js'),read('src/routes/controls.js'),read('../station_pwa/src/pages/ShiftOpeningWorkflow.jsx'),read('../station_pwa/src/pages/ControlsPage.jsx'),read('supabase/migrations/0065_branch_manager_review_authority.sql')
 ]);
 assert.match(ops,/if\(!a\.manager\)return fail\(res,403,'BRANCH_MANAGER_ASSIGNMENT_REQUIRED'/);
 assert.match(ops,/if\(!a\.manager\)return fail\(res,403,'BRANCH_MANAGER_REVIEW_REQUIRED'/);
 assert.match(controls,/OWNER_OPERATIONAL_ENTRY_DISABLED[\s\S]*The assigned branch manager manages shift assignments/);
 assert.match(shiftUi,/assets\?\.permissions\?\.isManager/);
 assert.match(controlsUi,/!assets\?\.permissions\?\.isManager/);
 assert.match(migration,/sm\.station_id=p_station_id and sm\.user_id=p_assigned_by[\s\S]*sm\.role='STATION_MANAGER'/);
 assert.match(migration,/sm\.station_id=v\.station_id and sm\.user_id=p_reviewer[\s\S]*sm\.role='STATION_MANAGER'/);
});

test('company leadership remains the independent reviewer of branch daily close submissions',async()=>{
 const [controls,companies]=await Promise.all([read('src/routes/controls.js'),read('src/routes/companies.js')]);
 assert.match(controls,/MANAGER_SUBMISSION_REQUIRED/);
 assert.match(companies,/Only an active company owner or director can review branch daily closes/);
 assert.match(companies,/\.eq\('company_id', owner\.company_id\)/);
 assert.match(controls,/businessDate}T00:00:00\.000\+01:00/);
 assert.match(companies,/date}T00:00:00\.000\+01:00/);
});

test('company reports provide one-click day/week/month/year periods and letterheaded PDF print outputs',async()=>{
 const [reports,daily,companies]=await Promise.all([read('../station_pwa/src/pages/ReportsPage.jsx'),read('../station_pwa/src/pages/CompanyDailyClosing.jsx'),read('src/routes/companies.js')]);
 for(const period of ['Today','This week','This month','This year','Year to date','Last year']) assert.ok(reports.includes(period));
 assert.match(reports,/void load\(nextFrom,nextTo\)/);
 assert.match(reports,/Print \/ Save PDF/);
 assert.match(reports,/General Branch Account Details/);
 assert.match(daily,/printCompanyDailyClosing/);
 assert.match(daily,/HYSMART STATION/);
 assert.match(daily,/Print \/ Save PDF/);
 assert.match(companies,/'attendance',\s*'attendance_records',\s*'clock_in_at'/);
 assert.match(companies,/attendancePendingReview/);
 assert.match(reports,/Attendance awaiting review/);
 assert.match(reports,/attendancePendingReview/);
 assert.ok(daily.indexOf('const pdfMoney =') < daily.indexOf('const branches ='), 'PDF currency formatter must be initialized before branch rows are rendered');
});
