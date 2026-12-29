import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = relative => fs.readFileSync(new URL(relative, import.meta.url), 'utf8');

test('Owner and Director remain authorised for company-wide dashboard, oversight and daily-close reporting', () => {
  const companies = read('../src/routes/companies.js');
  const me = read('../src/routes/me.js');
  const dashboardMigration = read('../supabase/migrations/0064_role_dashboard_and_inventory_hardening.sql');
  assert.match(companies, /\['COMPANY_OWNER',\s*'COMPANY_ADMIN',\s*'COMPANY_DIRECTOR'\]/);
  assert.match(me, /'COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR'/);
  assert.match(dashboardMigration, /'COMPANY_OWNER', 'COMPANY_ADMIN', 'COMPANY_DIRECTOR'/);
  assert.match(companies, /r\.get\('\/owner-control-centre'[\s\S]*?companyLeadership\(req\)/);
  assert.match(companies, /r\.get\('\/daily-closing-report'[\s\S]*?companyLeadership\(req\)/);
});

test('company leadership cannot bypass the exact Branch Manager when reviewing attendant sales submissions', () => {
  const migration = read('../supabase/migrations/0116_separate_company_oversight_from_manager_sales_review.sql');
  assert.match(migration, /COMPANY_LEADERSHIP_REVIEW_FORBIDDEN/);
  assert.match(migration, /EXACT_BRANCH_MANAGER_REQUIRED/);
  assert.match(migration, /role in \('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR'\)/);
});
