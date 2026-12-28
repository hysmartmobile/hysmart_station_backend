import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const testDir = dirname(fileURLToPath(import.meta.url));
const backend = await readFile(resolve(testDir, '../src/routes/operations.js'), 'utf8');
const frontendPath = process.env.HYSMART_FRONTEND_DIR
  ? resolve(process.env.HYSMART_FRONTEND_DIR, 'src/pages/SalesPage.jsx')
  : resolve(testDir, '../../station_pwa/src/pages/SalesPage.jsx');
const frontend = await readFile(frontendPath, 'utf8');

test('company owners and directors are rejected from litre and kg meter-entry endpoints', () => {
  const litre = backend.slice(backend.indexOf("r.post('/meter-readings'"), backend.indexOf("r.post('/kg-meter-readings'"));
  assert.match(litre, /a\.owner\|\|\(!a\.manager&&!a\.attendant\)/);
});

test('company owners and directors are rejected from litre and kg collection-entry endpoints', () => {
  const kg = backend.slice(backend.indexOf("r.post('/kg-meter-readings'"), backend.indexOf("r.post('/kg-stock-checks'"));
  const litreCollection = backend.slice(backend.indexOf("r.post('/collections'"), backend.indexOf("r.post('/reconcile-cash-shift'"));
  const kgCollection = backend.slice(backend.indexOf("r.post('/kg-collections'"), backend.indexOf("r.post('/kg-stock-checks'"));
  for (const route of [kg, litreCollection, kgCollection]) assert.match(route, /a\.owner\|\|\(!a\.manager&&!a\.attendant\)/);
  assert.match(backend, /isOwner:a\.owner,isManager:a\.manager&&!a\.owner/);
});

test('Sales page exposes entry forms only to attendants while managers receive review-only controls', () => {
  assert.match(frontend, /data\?\.permissions\?\.isAttendant&&<div className=\"content-card\"><div className=\"card-heading\"><Gauge\/>/);
  assert.match(frontend, /Branch Manager workspace is review-only/);
});

test('legacy manager meter and collection endpoints are review-only', () => {
  for (const endpoint of ["r.post('/meter-readings'", "r.post('/kg-meter-readings'", "r.post('/collections'", "r.post('/kg-collections'"]) {
    const start = backend.indexOf(endpoint);
    const next = backend.indexOf("r.post('", start + endpoint.length);
    assert.match(backend.slice(start, next < 0 ? undefined : next), /BRANCH_MANAGER_REVIEW_ONLY/);
  }
});
