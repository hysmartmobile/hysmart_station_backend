import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../src/routes/accountability.js', import.meta.url), 'utf8');

test('Owner accountability scope includes all active company memberships rather than an arbitrary first company', () => {
  assert.match(source, /select\('company_id,role'\)[\s\S]*?\.in\('role',leaders\)/);
  assert.match(source, /const leaderCompanyIds=\[\.\.\.new Set\(\(leaderQ\.data\|\|\[\]\)\.map\(x=>x\.company_id\)/);
  assert.match(source, /\.in\('company_id',leaderCompanyIds\)/);
  assert.doesNotMatch(source, /\.limit\(1\)\.maybeSingle\(\)/);
  assert.match(source, /\.in\('company_id',companyIds\)/);
});
