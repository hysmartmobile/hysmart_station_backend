import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateProductDecision, calculatePortfolio, calculateSalesHistoryDays, roundToHalfNaira } from '../src/services/priceIntelligence.js';

const base = { productId:'p1',productName:'PMS',unit:'litre',stockUnits:10000,latestLandedCost:900,currentPrice:950,replacementCost:850,targetMargin:.04,monthlyOverhead:300000,sales30Days:30000,sales7Days:7000,leadTimeDays:3,replacementTrend:'falling',openCommitmentUnits:0,tankCapacityHeadroom:50000 };

test('break-even uses cost, overhead per litre and gross margin; display rounds to nearest 50 kobo',()=>{
 const r=calculateProductDecision(base);
 assert.equal(r.overheadPerLitre,10);
 assert.equal(r.displayedBreakEvenPrice,948);
 assert.equal(r.breakEvenStatus,'ABOVE_BREAK_EVEN');
 assert.equal(roundToHalfNaira(10.24),10);
 assert.equal(roundToHalfNaira(10.26),10.5);
});

test('missing overhead or required cost never produces a break-even number',()=>{
 const r=calculateProductDecision({...base,monthlyOverhead:null,latestLandedCost:null});
 assert.equal(r.breakEvenPrice,null);
 assert.equal(r.dataQuality,'INSUFFICIENT_DATA');
 assert.ok(r.missingFields.includes('verified landed procurement cost'));
});

test('inventory cover and restock thresholds include lead time safety buffer',()=>{
 const restock=calculateProductDecision({...base,stockUnits:4000,sales7Days:7000});
 assert.equal(restock.recommendation,'RESTOCK');
 const hold=calculateProductDecision({...base,stockUnits:9000,sales7Days:7000});
 assert.equal(hold.recommendation,'HOLD');
 const stop=calculateProductDecision({...base,stockUnits:20000,sales7Days:7000,replacementTrend:'falling'});
 assert.equal(stop.recommendation,'STOP');
});

test('no sales and unknown replacement trend never create false STOP advice',()=>{
 const r=calculateProductDecision({...base,sales7Days:0,replacementTrend:'unknown'});
 assert.equal(r.inventoryCoverDays,null);
 assert.equal(r.noSalesRecorded,true);
 assert.equal(r.recommendation,'REVIEW');
});

test('existing purchase commitments downgrade urgent restock to review',()=>{
 const r=calculateProductDecision({...base,stockUnits:1000,sales7Days:7000,openCommitmentUnits:12000});
 assert.equal(r.recommendation,'REVIEW');
 assert.match(r.recommendationReason,/committed or in transit/);
 const stopWithCommitment=calculateProductDecision({...base,stockUnits:20000,sales7Days:7000,replacementTrend:'falling',openCommitmentUnits:5000});
 assert.equal(stopWithCommitment.recommendation,'REVIEW');
});

test('replacement-cost exposure is a valuation sensitivity, never negative',()=>{
 const r=calculateProductDecision(base);
 assert.equal(r.exposure,500000);
 const higherReplacement=calculateProductDecision({...base,replacementCost:950});
 assert.equal(higherReplacement.exposure,0);
});

test('kilogram products are explicitly excluded from litre pricing calculations',()=>{
 const r=calculateProductDecision({...base,unit:'kg'});
 assert.equal(r.breakEvenPrice,null);
 assert.ok(r.missingFields.some(x=>x.includes('kilogram')));
});

test('portfolio summary withholds total exposure when any product is incomplete',()=>{
 const a=calculateProductDecision(base);
 const b=calculateProductDecision({...base,productId:'p2',replacementCost:null});
 const p=calculatePortfolio([a,b]);
 assert.equal(p.exposure,null);
 assert.equal(p.exposureComplete,false);
 assert.equal(p.belowBreakEven,0);
});

test('less than 30 days of operating history withholds break-even',()=>{
 const r=calculateProductDecision({...base,salesHistoryDays:12});
 assert.equal(r.breakEvenPrice,null);
 assert.ok(r.missingFields.includes('at least 30 days of station operating history'));
});

test('negative book stock is treated as a data-quality exception and cannot create exposure',()=>{
 const r=calculateProductDecision({...base,stockUnits:-250});
 assert.equal(r.exposure,null);
 assert.equal(r.dataQuality,'INSUFFICIENT_DATA');
 assert.ok(r.missingFields.some(x=>x.includes('non-negative approved book stock')));
});


test('operating-history gate is based on approved meter-reading history, not station creation date', () => {
 const now = Date.parse('2026-12-12T12:00:00.000Z');
 assert.equal(calculateSalesHistoryDays([], now), 0);
 assert.equal(calculateSalesHistoryDays([{ recorded_at: '2026-12-02T12:00:00.000Z' }], now), 10);
 assert.equal(calculateSalesHistoryDays([{ recorded_at: '2026-11-12T12:00:00.000Z' }], now), 30);
 assert.equal(calculateSalesHistoryDays([{ recorded_at: 'not-a-date' }], now), 0);
});

test('a long-existing station with less than 30 days of approved meter history cannot receive a break-even figure', () => {
 const historyDays = calculateSalesHistoryDays([{ recorded_at: '2026-12-02T12:00:00.000Z' }], Date.parse('2026-12-12T12:00:00.000Z'));
 const r = calculateProductDecision({ ...base, salesHistoryDays: historyDays });
 assert.equal(r.breakEvenPrice, null);
 assert.ok(r.missingFields.includes('at least 30 days of station operating history'));
});
