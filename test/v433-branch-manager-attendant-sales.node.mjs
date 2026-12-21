import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const route=readFileSync(new URL('../src/routes/companies.js',import.meta.url),'utf8');
const panel=readFileSync(new URL('../../station_pwa/src/components/BranchDailyOperationsPanel.jsx',import.meta.url),'utf8');

test('branch daily operations returns attendant identity and per-shift sales/collection differences',()=>{
 const start=route.indexOf("r.get('/branch-daily-operations'");
 const end=route.indexOf("r.get('/daily-closing-report'",start);
 const section=route.slice(start,end);
 for(const token of ['cashierName','cashierEmail','expectedSales','collectedTotal','salesVariance','cashVariance','balanceStatus','meterLitres','meterKg']) assert.ok(section.includes(token),`missing per-attendant shift field ${token}`);
 assert.match(section,/auth\.admin\.getUserById/);
 assert.match(section,/approvedShiftReadings/);
});

test('branch manager daily operations displays attendant identity, meter sales, net collections and differences',()=>{
 for(const token of ['Attendant / cashier:','Approved meter sales','Net collections','Sales difference','Cash variance','Approved meter volume']) assert.ok(panel.includes(token),`missing manager accountability display ${token}`);
});
