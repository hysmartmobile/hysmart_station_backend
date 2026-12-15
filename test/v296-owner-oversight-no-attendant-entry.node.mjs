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

test('Sales page only exposes attendant entry forms to assigned managers and attendants', () => {
  assert.match(frontend, /data\?\.permissions\?\.isManager\|\|data\?\.permissions\?\.isAttendant/);
  assert.doesNotMatch(frontend, /\(data\?\.permissions\?\.canManage\|\|data\?\.permissions\?\.isAttendant\)/);
});

test('attendant entry view does not expose manager-only stock-check and reconciliation tabs', () => {
  assert.match(frontend, /data\?\.permissions\?\.isManager\?\[\['kg-stock-check','LPG stock check'\],\['reconcile','Reconcile shift'\]\]/);
});
