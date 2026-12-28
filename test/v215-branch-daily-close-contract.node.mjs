import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const root=new URL('../',import.meta.url);const read=path=>readFile(new URL(path,root),'utf8');
test('v2.15 manager daily close is branch-scoped, requires reconciled shifts, and uses the atomic submission RPC',async()=>{const route=await read('src/routes/controls.js');const migration=await read('supabase/migrations/0102_atomic_daily_close_review_audit.sql');assert.match(route,/r\.get\('\/daily-closing'/);assert.match(route,/r\.post\('\/daily-closing\/submit'/);assert.match(route,/checked\(req,res,parsed\.data\.stationId,true\)/);assert.match(route,/Only the assigned branch manager or company owner can view daily closing readiness/);assert.match(route,/DAILY_CLOSE_BLOCKED/);assert.match(route,/submit_station_daily_close_revision/);assert.match(migration,/BRANCH_DAILY_CLOSE_SUBMITTED/);assert.match(migration,/INSERT INTO public\.audit_events/i);assert.match(route,/station_daily_closing_reviews/);});
test('v2.15 owner review uses the atomic company leadership RPC',async()=>{const route=await read('src/routes/companies.js');const migration=await read('supabase/migrations/0105_company_admin_daily_close_review_parity.sql');const start=route.indexOf("r.post('/daily-closing-review/:id'");const end=route.indexOf("r.get('/audit'",start);const handler=route.slice(start,end);assert.ok(start>=0&&end>start);assert.match(handler,/review_station_daily_close/);assert.doesNotMatch(handler,/companyLeadership\(req\)/);assert.doesNotMatch(handler,/\.from\('station_daily_closing_reviews'\)/);assert.doesNotMatch(handler,/\.from\('audit_events'\)/);assert.match(handler,/ALREADY_REVIEWED/);assert.match(migration,/COMPANY_OWNER', 'COMPANY_ADMIN', 'COMPANY_DIRECTOR/);assert.match(migration,/BRANCH_DAILY_CLOSE_APPROVED/);assert.match(migration,/BRANCH_DAILY_CLOSE_REJECTED/);});
test('v2.15 migration persists branch/day submissions with constrained status and unique branch date',async()=>{const sql=await read('supabase/migrations/0029_branch_daily_close_review.sql');assert.match(sql,/unique\(station_id,business_date\)/i);assert.match(sql,/submitted.*approved.*rejected/);assert.match(sql,/enable row level security/i);assert.match(sql,/revoke all/i);});
test('v2.15 manager and owner UIs expose submit and review actions',async()=>{const manager=await read('../station_pwa/src/pages/BranchDailyClose.jsx');const owner=await read('../station_pwa/src/pages/CompanyDailyClosing.jsx');const controls=await read('../station_pwa/src/pages/ControlsPage.jsx');assert.match(manager,/Submit daily close for owner review/);assert.match(manager,/report\.ready/);assert.match(owner,/daily-closing-review/);assert.match(owner,/Approve/);assert.match(owner,/Reject/);assert.match(controls,/BranchDailyClose/);});

test('daily close revisions preserve history and permit resubmission only after rejection', async () => {
  const route = await read('src/routes/controls.js');
  const migration = await read('supabase/migrations/0099_daily_close_revision_history.sql');

  assert.match(route, /submit_station_daily_close_revision/);
  assert.match(route, /DAILY_CLOSE_APPROVED_LOCKED/);
  assert.match(route, /DAILY_CLOSE_NOT_REJECTED/);
  assert.match(route, /station_daily_closing_review_revisions/);
  assert.match(route, /revisions:revisionsQ\.data/);

  assert.match(migration, /CREATE TABLE IF NOT EXISTS public\.station_daily_closing_review_revisions/i);
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.submit_station_daily_close_revision/i);
  assert.match(migration, /DAILY_CLOSE_APPROVED_LOCKED/);
  assert.match(migration, /DAILY_CLOSE_NOT_REJECTED/);
  assert.match(migration, /INSERT INTO public\.station_daily_closing_review_revisions/i);
  assert.match(migration, /revision\s*=\s*v_current\.revision\s*\+\s*1/i);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.submit_station_daily_close_revision/i);
});

test('company daily close report exposes revision history and reviewer identities', async () => {
  const route = await read('src/routes/companies.js');

  assert.match(route, /station_daily_closing_review_revisions/);
  assert.match(route, /managerCloseRevisions/);
  assert.match(route, /dailyCloseRevisions:\s*managerCloseRevisions\.get\(st\.id\)/);
  assert.match(route, /reviewedByName/);
  assert.match(route, /submittedByName/);
});

test('manager and owner daily close screens expose revision history and correction workflow', async () => {
  const manager = await read('../station_pwa/src/pages/BranchDailyClose.jsx');
  const owner = await read('../station_pwa/src/pages/CompanyDailyClosing.jsx');

  assert.match(manager, /report\.revisions/);
  assert.match(manager, /status==='rejected'/);
  assert.match(manager, /Resubmit corrected daily close/);
  assert.match(manager, /report\.submission\.revision/);

  assert.match(owner, /dailyCloseRevisions/);
  assert.match(owner, /Previous revisions/);
  assert.match(owner, /reviewedByName/);
  assert.match(owner, /Approve/);
  assert.match(owner, /Reject/);
});


test('daily close RPCs enforce exact branch and company leadership authorization with atomic audit', async () => {
  const submitSql = await read('supabase/migrations/0102_atomic_daily_close_review_audit.sql');
  const reviewSql = await read('supabase/migrations/0105_company_admin_daily_close_review_parity.sql');
  const submit = submitSql.slice(
    submitSql.indexOf('CREATE OR REPLACE FUNCTION public.submit_station_daily_close_revision'),
    submitSql.indexOf('CREATE OR REPLACE FUNCTION public.review_station_daily_close')
  );
  const review = reviewSql.slice(
    reviewSql.indexOf('CREATE OR REPLACE FUNCTION public.review_station_daily_close')
  );

  assert.match(submit, /station_members/);
  assert.match(submit, /sm\.station_id = p_station_id/);
  assert.match(submit, /sm\.user_id = p_submitted_by/);
  assert.match(submit, /sm\.role = 'STATION_MANAGER'/);
  assert.match(submit, /sm\.status = 'active'/);
  assert.match(submit, /FOR UPDATE/);
  assert.match(submit, /station_daily_closing_review_revisions/);
  assert.match(submit, /INSERT INTO public\.audit_events/);
  assert.match(submit, /BRANCH_DAILY_CLOSE_SUBMITTED/);

  assert.match(review, /FOR UPDATE/);
  assert.match(review, /cm\.company_id = v\.company_id/);
  assert.match(review, /cm\.user_id = p_reviewer/);
  assert.match(review, /cm\.status = 'active'/);
  assert.match(review, /'COMPANY_OWNER', 'COMPANY_ADMIN', 'COMPANY_DIRECTOR'/);
  assert.match(review, /OWNER_DIRECTOR_REVIEW_REQUIRED/);
  assert.match(review, /DAILY_CLOSE_NOT_FOUND/);
  assert.match(review, /INSERT INTO public\.audit_events/);
  assert.match(review, /BRANCH_DAILY_CLOSE_APPROVED/);
  assert.match(review, /BRANCH_DAILY_CLOSE_REJECTED/);
  assert.match(review, /REVOKE ALL ON FUNCTION public\.review_station_daily_close/i);
});
