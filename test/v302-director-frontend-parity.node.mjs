import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const read=p=>readFile(resolve(root,p),'utf8');
test('company director receives the same frontend company-management access as owner across branches, team and alerts',async()=>{
 const [stations,team,alerts,overview,layout]=await Promise.all([
  read('../station_pwa/src/pages/StationsPage.jsx'),read('../station_pwa/src/pages/TeamPage.jsx'),
  read('../station_pwa/src/pages/AlertsPage.jsx'),read('../station_pwa/src/pages/OverviewPage.jsx'),
  read('../station_pwa/src/layouts/AppLayout.jsx')
 ]);
 assert.match(stations,/setIsOwner[\s\S]*COMPANY_DIRECTOR/);
 assert.match(stations,/setCanCreateBranch[\s\S]*COMPANY_DIRECTOR/);
 assert.match(team,/setIsOwner[\s\S]*COMPANY_DIRECTOR/);
 assert.equal((alerts.match(/COMPANY_DIRECTOR/g)||[]).length,2);
 assert.match(overview,/COMPANY_DIRECTOR.*Company Director/);
 assert.match(layout,/COMPANY_OWNER', 'COMPANY_ADMIN', 'COMPANY_DIRECTOR/);
});
test('legacy COMPANY_ADMIN remains inside the owner/director permission group and is not shown as a fourth role',async()=>{
 const overview=await read('../station_pwa/src/pages/OverviewPage.jsx');
 assert.match(overview,/COMPANY_ADMIN' \? 'Company Owner\/Director'/);
});
