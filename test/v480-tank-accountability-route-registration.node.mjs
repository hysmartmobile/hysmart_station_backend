import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');

test('tank accountability endpoint is registered on the company router mounted at /api/companies', () => {
  const app = read('src/app.js');
  const companies = read('src/routes/companies.js');
  assert.match(app, /app\.use\(['"]\/api\/companies['"],\s*companyRoutes\(\)\)/);
  assert.match(companies, /r\.get\(['"]\/tank-accountability['"]/);
});

test('tank accountability response includes a generated timestamp and stable report arrays', () => {
  const companies = read('src/routes/companies.js');
  const start = companies.indexOf("r.get('/tank-accountability'");
  const end = companies.indexOf("r.get('/financial-report'", start);
  assert.ok(start >= 0 && end > start, 'tank accountability route block must exist');
  const route = companies.slice(start, end);
  assert.match(route, /generatedAt:\s*new Date\(\)\.toISOString\(\)/);
  assert.match(route, /branches:/);
  assert.match(route, /pendingDeliveryReviews,/);
});
