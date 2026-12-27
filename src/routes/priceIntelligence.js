import { Router } from 'express';
import { z } from 'zod';
import { calculateProductDecision, calculatePortfolio, calculateSalesHistoryDays } from '../services/priceIntelligence.js';

const uuid = z.string().uuid();
const fail = (res, status, code, message) => res.status(status).json({ error: { code, message } });
const day = n => { const parts = new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Lagos',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date()); const p=Object.fromEntries(parts.map(x=>[x.type,x.value])); return new Date(Date.UTC(Number(p.year),Number(p.month)-1,Number(p.day)-n)).toISOString().slice(0,10); };
const rows = q => q.then(r => { if (r.error) throw r.error; return r.data || []; });
async function pagedRows(makeQuery, orderColumn, cap=50000) { const out=[]; for(let offset=0;offset<cap;offset+=1000){ const result=await makeQuery().order(orderColumn,{ascending:true}).range(offset,Math.min(offset+999,cap-1)); if(result.error)throw result.error; out.push(...(result.data||[])); if(!result.data||result.data.length<1000)return out; } return out; }
async function scope(req, stationId = null) {
  const memberships = await rows(req.supabase.from('company_members').select('company_id,role,status').eq('user_id', req.user.id).eq('status','active').in('role',['COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR']));
  if (memberships.length) {
    const companyId = memberships[0].company_id;
    const stations = await rows(req.supabase.from('stations').select('id,company_id,name,address,status,created_at').eq('company_id',companyId).eq('status','active').order('name').limit(500));
    if (stationId && !stations.some(s => s.id === stationId)) return null;
    return { companyId, owner: true, stations: stationId ? stations.filter(s => s.id === stationId) : stations };
  }
  if (!stationId) return null;
  const station = await req.supabase.from('stations').select('id,company_id,name,address,status,created_at').eq('id',stationId).eq('status','active').maybeSingle();
  if (station.error) throw station.error;
  if (!station.data) return null;
  const member = await req.supabase.from('station_members').select('role,status').eq('station_id',stationId).eq('user_id',req.user.id).eq('status','active').maybeSingle();
  if (member.error) throw member.error;
  if (!member.data || member.data.role !== 'STATION_MANAGER') return null;
  return { companyId: station.data.company_id, owner: false, role: member.data.role, stations: [station.data] };
}
async function audit(req, companyId, stationId, action, type, id, metadata = {}) {
  const result = await req.supabase.from('audit_events').insert({ company_id: companyId, station_id: stationId || null, actor_user_id: req.user.id, action, entity_type: type, entity_id: String(id), metadata });
  if (result.error) throw result.error;
}
async function upsertAlert(supabase, companyId, stationId, productId, alert) {
  const existing = await supabase.from('price_intelligence_alerts').select('id,status,resolution_reason').eq('company_id',companyId).eq('state_key',alert.state_key).maybeSingle();
  if (existing.error) throw existing.error;
  if (existing.data?.status === 'resolved' && existing.data.resolution_reason === 'reviewed') return;
  const payload={company_id:companyId,station_id:stationId,product_id:productId,...alert,status:'open',last_seen_at:new Date().toISOString(),resolved_at:null,resolved_by:null,resolution_reason:null,resolution_note:null};
  const result=existing.data ? await supabase.from('price_intelligence_alerts').update(payload).eq('id',existing.data.id) : await supabase.from('price_intelligence_alerts').insert(payload);
  if (result.error) throw result.error;
}
async function dashboard(req, sc) {
  const stationIds = sc.stations.map(s => s.id);
  if (!stationIds.length) return { summary: calculatePortfolio([]), stations: [], products: [], alerts: [] };
  const [products, settings, replacement, terms, commitments, competitors, competitorPrices] = await Promise.all([
    rows(req.supabase.from('fuel_products').select('id,name,code,unit_of_measure').eq('company_id',sc.companyId).eq('status','active').order('name').limit(100)),
    rows(req.supabase.from('station_price_intelligence_settings').select('*').in('station_id',stationIds)),
    rows(req.supabase.from('price_intelligence_replacement_costs').select('*').eq('company_id',sc.companyId).order('effective_date',{ascending:false}).limit(500)),
    rows(req.supabase.from('price_intelligence_supplier_terms').select('*').eq('company_id',sc.companyId).limit(500)),
    rows(req.supabase.from('price_intelligence_commitments').select('*').in('station_id',stationIds).in('status',['open','in_transit']).limit(2000)),
    rows(req.supabase.from('price_intelligence_competitors').select('*').eq('company_id',sc.companyId).order('name').limit(500)),
    rows(req.supabase.from('price_intelligence_competitor_prices').select('*').in('station_id',stationIds).gte('observed_at',new Date(Date.now()-14*86400000).toISOString()).order('observed_at',{ascending:false}).limit(3000)),
  ]);
  const settingByStation = new Map(settings.map(x => [x.station_id,x]));
  const replacementByProduct = new Map();
  for (const item of replacement) if (!replacementByProduct.has(item.product_id)) replacementByProduct.set(item.product_id,item);
  const buildStation = async station => {
    const [tanks, nozzles, deliveries, prices, oldSnapshot] = await Promise.all([
      rows(req.supabase.from('station_tanks').select('id,product_id,unit_of_measure,status,capacity_units,opening_stock_units,opening_stock_litres,opening_stock_unit_cost').eq('station_id',station.id).eq('status','active').limit(500)),
      rows(req.supabase.from('pump_nozzles').select('id,product_id,tank_id,status').eq('station_id',station.id).eq('status','active').limit(1000)),
      rows(req.supabase.from('tank_deliveries').select('id,tank_id,supplier_name,unit_cost_per_unit,unit_cost_per_litre,delivered_at').eq('station_id',station.id).order('delivered_at',{ascending:false}).limit(1000)),
      rows(req.supabase.from('station_fuel_prices').select('product_id,unit_of_measure,approved_price_per_unit,updated_at').eq('station_id',station.id).limit(500)),
      rows(req.supabase.from('price_intelligence_daily_snapshots').select('product_id,replacement_cost').eq('station_id',station.id).gte('snapshot_date',day(8)).lte('snapshot_date',day(7)).order('snapshot_date',{ascending:false}).limit(100)),
    ]);
    const deliveryIds = deliveries.map(d => d.id);
    const [gaugeReviewsForDeliveries, receiptChecks] = deliveryIds.length
      ? await Promise.all([
          rows(req.supabase.from('tank_delivery_gauge_reviews')
            .select('delivery_id,status')
            .eq('station_id', station.id)
            .in('delivery_id', deliveryIds)
            .limit(1000)),
          rows(req.supabase.from('delivery_receipt_checks')
            .select('delivery_id,status')
            .eq('station_id', station.id)
            .in('delivery_id', deliveryIds)
            .limit(1000)),
        ])
      : [[], []];
    const gaugeReviewStatusByDelivery = new Map(gaugeReviewsForDeliveries.map(row => [row.delivery_id, row.status]));
    const receiptStatusByDelivery = new Map(receiptChecks.map(row => [row.delivery_id, row.status]));
    const allNozzleIds = nozzles.map(n => n.id);
    const [allStockPositions, allReadings] = await Promise.all([
      Promise.all(tanks.map(t => req.supabase.rpc('calculate_station_tank_book_stock_units',{p_tank_id:t.id}).then(r => { if (r.error) throw r.error; return { tankId:t.id, stock:Number(r.data || 0) }; }))),
      allNozzleIds.length ? pagedRows(()=>req.supabase.from('nozzle_meter_readings').select('nozzle_id,litres_sold,recorded_at,status').in('nozzle_id',allNozzleIds).eq('station_id',station.id).eq('status','approved').gte('recorded_at',new Date(Date.now()-60*86400000).toISOString()),'recorded_at',50000) : Promise.resolve([]),
    ]);
    const setting = settingByStation.get(station.id);
    const decisions = [];
    for (const product of products.filter(p=>tanks.some(t=>t.product_id===p.id))) {
      const unit = product.unit_of_measure || 'litre';
      if (unit !== 'litre') continue; // kg is deliberately excluded from litre-based formulas.
      const productTanks = tanks.filter(t => t.product_id === product.id && (t.unit_of_measure || 'litre') === 'litre');
      const productNozzles = nozzles.filter(n => n.product_id === product.id);
      const nozzleIds = productNozzles.map(n => n.id);
      const stockPositions = allStockPositions.filter(x => productTanks.some(t => t.id === x.tankId));
      const readings = allReadings.filter(r => nozzleIds.includes(r.nozzle_id));
      const stockUnits = productTanks.length ? stockPositions.reduce((sum,x)=>sum+x.stock,0) : null;
      const tankCapacityHeadroom = productTanks.length ? productTanks.reduce((sum,t)=>sum+Math.max(0,Number(t.capacity_units||0)-(stockPositions.find(x=>x.tankId===t.id)?.stock||0)),0) : null;
      const productDeliveries = deliveries.filter(d => {
        if (!productTanks.some(t => t.id === d.tank_id)) return false;
        const gaugeStatus = gaugeReviewStatusByDelivery.get(d.id);
        if (gaugeStatus !== undefined && gaugeStatus !== 'approved') return false;
        const receiptStatus = receiptStatusByDelivery.get(d.id);
        return receiptStatus === undefined || ['matched', 'short', 'over'].includes(receiptStatus);
      });
      const latestDelivery = productDeliveries[0];
      const openingCostRows = productTanks.map(t=>({quantity:Number(t.opening_stock_units??t.opening_stock_litres??0),cost:t.opening_stock_unit_cost==null?null:Number(t.opening_stock_unit_cost)})).filter(x=>x.quantity>0);
      const openingCostComplete = openingCostRows.length>0 && openingCostRows.every(x=>x.cost!=null);
      const openingCost = openingCostComplete ? openingCostRows.reduce((sum,x)=>sum+x.quantity*x.cost,0)/openingCostRows.reduce((sum,x)=>sum+x.quantity,0) : null;
      const latestCost = latestDelivery ? Number(latestDelivery.unit_cost_per_unit ?? latestDelivery.unit_cost_per_litre) : openingCost;
      const landedCostMethod = latestDelivery ? 'latest approved/legacy delivery landed cost; batch depletion costing is not available' : openingCost!=null ? 'verified opening-stock unit cost weighted across tanks; estimated current inventory cost because batch depletion costing is not available' : null;
      const sales7Days = readings.filter(r => r.recorded_at >= new Date(Date.now()-7*86400000).toISOString()).reduce((s,r)=>s+Number(r.litres_sold||0),0);
      const sales30Days = readings.reduce((s,r)=>s+Number(r.litres_sold||0),0);
      const currentPrice = prices.find(p=>p.product_id===product.id)?.approved_price_per_unit ?? null;
      const replacement = replacementByProduct.get(product.id);
      const previousSnapshot = oldSnapshot.find(s=>s.product_id===product.id);
      let replacementTrend = 'unknown';
      if (replacement && previousSnapshot?.replacement_cost != null) replacementTrend = Number(replacement.replacement_cost_per_litre) < Number(previousSnapshot.replacement_cost) ? 'falling' : Number(replacement.replacement_cost_per_litre) > Number(previousSnapshot.replacement_cost) ? 'rising' : 'flat';
      const termsBySupplier = latestDelivery ? terms.find(t=>t.supplier_name.toLowerCase()===String(latestDelivery.supplier_name).toLowerCase()) : null;
      const openCommitmentUnits = commitments.filter(c=>c.station_id===station.id&&c.product_id===product.id).reduce((s,c)=>s+Number(c.quantity_units),0);
      const competitorRows = competitorPrices.filter(p=>p.station_id===station.id&&p.product_id===product.id).slice(0,10).map(p=>({...p,competitor:competitors.find(c=>c.id===p.competitor_id)?.name||'Competitor'}));
      const monthlyOverhead = setting?.monthly_overhead != null ? Number(setting.monthly_overhead) : null;
      // If overhead has not been configured, do not infer it from accounting history.
      const decision = calculateProductDecision({productId:product.id,productName:product.name,unit,stockUnits,latestLandedCost:latestCost,landedCostMethod,currentPrice,replacementCost:replacement?.replacement_cost_per_litre??null,targetMargin:setting?.target_margin??0.04,monthlyOverhead,overheadPerLitreOverride:setting?.overhead_per_litre_override??null,sales7Days,sales30Days,leadTimeDays:termsBySupplier?.lead_time_days??3,replacementTrend,openCommitmentUnits,tankCapacityHeadroom,competitorPrices:competitorRows,salesHistoryDays:calculateSalesHistoryDays(readings)});
      decision.stationId=station.id; decision.stationName=station.name; decision.supplierName=latestDelivery?.supplier_name||null; decision.replacementCostUpdatedAt=replacement?.updated_at||replacement?.created_at||null; decision.replacementCostStale=!replacement||((Date.now()-new Date(replacement.updated_at||replacement.created_at).getTime())>3*86400000); decision.competitorUpdatedAt=competitorRows[0]?.observed_at||null;
      decisions.push(decision);
    }
    return {station,settings:setting||null,products:decisions};
  };
  const stationResults=[];
  for(let i=0;i<sc.stations.length;i+=5){stationResults.push(...await Promise.all(sc.stations.slice(i,i+5).map(buildStation)));}
  const stationsOut=stationResults;
  const allDecisions=stationResults.flatMap(s=>s.products);
  let alertQuery=req.supabase.from('price_intelligence_alerts').select('*').eq('company_id',sc.companyId).eq('status','open').order('last_seen_at',{ascending:false}).limit(100);if(!sc.owner)alertQuery=alertQuery.in('station_id',stationIds);const alerts=await rows(alertQuery);
  const visibleCompetitors=sc.owner?competitors:competitors.filter(c=>c.created_by===req.user.id||competitorPrices.some(p=>p.competitor_id===c.id&&stationIds.includes(p.station_id)));
  const visibleTerms=sc.owner?terms:terms.filter(t=>allDecisions.some(p=>p.supplierName&&p.supplierName.toLowerCase()===t.supplier_name.toLowerCase()));
  const portfolioSummary=calculatePortfolio(allDecisions);portfolioSummary.totalStations=sc.stations.length;portfolioSummary.staleReplacementCosts=allDecisions.filter(p=>p.replacementCostStale).length;
  return { summary: portfolioSummary, stations: stationsOut, products: allDecisions, competitors:visibleCompetitors, supplierTerms: visibleTerms, commitments, alerts, generatedAt:new Date().toISOString(), formulas:{wapc:'Σ(remaining batch litres × landed cost) ÷ remaining batch litres. Phase 1 uses latest approved/legacy delivery cost as an explicitly estimated fallback because batch depletion allocation is not available.',breakEven:'(landed cost per litre + overhead per litre) ÷ (1 − target gross margin). Overhead per litre = monthly station overhead ÷ trailing 30-day litres sold.',inventoryCover:'approved book stock litres ÷ trailing 7-day average daily approved litres sold.',exposure:'Σ current book stock litres × max(0, estimated acquisition cost − owner-entered replacement cost). This is estimated inventory replacement-value exposure, not realised loss.'}};
}

export async function runDailyPriceIntelligence(supabase, user) {
  const req = { supabase, user };
  const sc = await scope(req);
  if (!sc?.owner) throw new Error('OWNER_REQUIRED');
  const data = await dashboard(req, sc);
  const date = day(0);
  const payload = data.products.map(p => ({ company_id: sc.companyId, station_id: p.stationId, product_id: p.productId, snapshot_date: date, stock_units: p.stockUnits, landed_cost: p.wapc, replacement_cost: p.replacementCost, break_even_price: p.breakEvenPrice, current_price: p.currentPrice, inventory_cover_days: p.inventoryCoverDays, exposure: p.exposure, recommendation: p.recommendation, data_quality: p.dataQuality, calculation: p }));
  if (payload.length) {
    const saved = await supabase.from('price_intelligence_daily_snapshots').upsert(payload, { onConflict: 'station_id,product_id,snapshot_date' });
    if (saved.error) throw saved.error;
  }
  for (const item of data.products) {
    const alerts = [];
    if (item.breakEvenStatus === 'BELOW_BREAK_EVEN') alerts.push({ alert_type: 'BELOW_BREAK_EVEN', state_key: `BELOW_BREAK_EVEN:${date}:${item.stationId}:${item.productId}`, severity: 'critical', title: `${item.stationName}: ${item.productName} below break-even`, explanation: `Current pump price ${item.currentPrice} is ${Math.abs(item.deltaPercent || 0).toFixed(2)}% below break-even ${item.displayedBreakEvenPrice}. Review landed cost, overhead and authorised pricing.` });
    if (item.recommendation === 'STOP') alerts.push({ alert_type: 'STOP_RESTOCK', state_key: `STOP_RESTOCK:${item.stationId}:${item.productId}`, severity: 'warning', title: `Stop restocking ${item.productName} at ${item.stationName}`, explanation: item.recommendationReason });
    if (item.replacementCostStale) alerts.push({ alert_type: 'REPLACEMENT_COST_STALE', state_key: `REPLACEMENT_COST_STALE:${item.stationId}:${item.productId}`, severity: 'warning', title: `Replacement cost needs updating: ${item.productName} · ${item.stationName}`, explanation: 'The owner-entered replacement cost is missing or more than three days old. Exposure and restock trend decisions may be incomplete.' });
    for (const alert of alerts) await upsertAlert(supabase, sc.companyId, item.stationId, item.productId, alert);
    for (const [type, active] of [['BELOW_BREAK_EVEN', item.breakEvenStatus === 'BELOW_BREAK_EVEN'], ['STOP_RESTOCK', item.recommendation === 'STOP'], ['REPLACEMENT_COST_STALE', item.replacementCostStale]]) {
      if (!active) {
        const resolved = await supabase.from('price_intelligence_alerts').update({ status: 'resolved', resolved_at: new Date().toISOString(), resolution_reason: 'condition_cleared', resolved_by: null }).eq('company_id', sc.companyId).eq('station_id', item.stationId).eq('product_id', item.productId).eq('alert_type', type).in('status', ['open','resolved']).or('resolution_reason.is.null,resolution_reason.eq.reviewed');
        if (resolved.error) throw resolved.error;
      }
    }
  }
  const yesterday = await rows(supabase.from('price_intelligence_daily_snapshots').select('exposure,data_quality').eq('company_id', sc.companyId).eq('snapshot_date', day(1)));
  const priorExposure = yesterday.reduce((sum, x) => sum + Number(x.exposure || 0), 0);
  if (yesterday.length === data.products.length && yesterday.every(x => x.exposure != null) && priorExposure > 0 && data.summary.exposureComplete && data.summary.exposure != null && data.summary.exposure > priorExposure * 1.1) {
    await upsertAlert(supabase, sc.companyId, null, null, { alert_type: 'EXPOSURE_INCREASE', state_key: `EXPOSURE_INCREASE:${date}`, severity: 'warning', title: 'Portfolio replacement-cost exposure increased by more than 10%', explanation: `Estimated exposure increased from ${priorExposure.toFixed(2)} to ${Number(data.summary.exposure).toFixed(2)} compared with yesterday. Review product replacement costs and inventory quantities.` });
  }
  return { snapshotDate: date, rowsSaved: payload.length, summary: data.summary };
}

export default function priceIntelligenceRoutes() {
  const r = Router();
  r.get('/', async (req,res,next) => { try { const stationId=req.query.stationId?String(req.query.stationId):null; const sc=await scope(req,stationId); if(!sc)return fail(res,403,'FORBIDDEN','Company owner/director access or an assigned station manager branch is required.'); const data=await dashboard(req,sc); res.json({data:{...data,permissions:{owner:sc.owner,canEditCompanySettings:sc.owner,canEnterCompetitorPrices:true,canManageCommitments:sc.owner}}}); } catch(e){next(e);} });
  r.put('/settings/:stationId', async(req,res,next)=>{ const p=z.object({monthlyOverhead:z.coerce.number().min(0).max(1e12).nullable().optional(),overheadPerLitreOverride:z.coerce.number().min(0).max(1e6).nullable().optional(),targetMargin:z.coerce.number().min(0).max(.49).default(.04)}).safeParse(req.body); if(!p.success)return fail(res,400,'VALIDATION_ERROR','Enter a valid monthly overhead, overhead-per-litre override and target margin below 50%.'); try{const sc=await scope(req,req.params.stationId);if(!sc)return fail(res,403,'FORBIDDEN','You are not authorised for this branch.');if(!sc.owner)return fail(res,403,'OWNER_REQUIRED','Only the company owner/director can change financial intelligence settings.');const payload={station_id:req.params.stationId,company_id:sc.companyId,monthly_overhead:p.data.monthlyOverhead??null,overhead_per_litre_override:p.data.overheadPerLitreOverride??null,target_margin:p.data.targetMargin,updated_by:req.user.id,updated_at:new Date().toISOString()};const q=await req.supabase.from('station_price_intelligence_settings').upsert(payload,{onConflict:'station_id'}).select('*').single();if(q.error)throw q.error;await audit(req,sc.companyId,req.params.stationId,'PRICE_INTELLIGENCE_SETTINGS_UPDATED','station_price_intelligence_settings',req.params.stationId,payload);res.json({data:q.data});}catch(e){next(e);} });
  r.post('/replacement-cost', async(req,res,next)=>{const p=z.object({productId:uuid,pricePerLitre:z.coerce.number().min(0).max(1e6),effectiveDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()}).safeParse(req.body);if(!p.success)return fail(res,400,'VALIDATION_ERROR','Provide a valid product, replacement cost and effective date.');try{const sc=await scope(req);if(!sc?.owner)return fail(res,403,'OWNER_REQUIRED','Only the company owner/director can update portfolio replacement costs.');const product=await req.supabase.from('fuel_products').select('id,unit_of_measure').eq('id',p.data.productId).eq('company_id',sc.companyId).maybeSingle();if(product.error)throw product.error;if(!product.data||product.data.unit_of_measure!=='litre')return fail(res,409,'LITRE_PRODUCT_REQUIRED','Replacement-cost intelligence in this release accepts litre-based products only.');const q=await req.supabase.from('price_intelligence_replacement_costs').upsert({company_id:sc.companyId,product_id:p.data.productId,replacement_cost_per_litre:p.data.pricePerLitre,effective_date:p.data.effectiveDate||day(0),entered_by:req.user.id,updated_at:new Date().toISOString()},{onConflict:'company_id,product_id,effective_date'}).select('*').single();if(q.error)throw q.error;await audit(req,sc.companyId,null,'REPLACEMENT_COST_UPDATED','price_intelligence_replacement_cost',q.data.id,{productId:p.data.productId,pricePerLitre:p.data.pricePerLitre});res.status(201).json({data:q.data});}catch(e){next(e);} });
  r.post('/competitors', async(req,res,next)=>{const p=z.object({stationId:uuid,name:z.string().trim().min(2).max(160),location:z.string().trim().min(2).max(240)}).safeParse(req.body);if(!p.success)return fail(res,400,'VALIDATION_ERROR','Provide a competitor name, location and branch.');try{const sc=await scope(req,p.data.stationId);if(!sc)return fail(res,403,'FORBIDDEN','You are not authorised for this branch.');const q=await req.supabase.from('price_intelligence_competitors').upsert({company_id:sc.companyId,name:p.data.name,location:p.data.location,created_by:req.user.id},{onConflict:'company_id,name,location'}).select('*').single();if(q.error)throw q.error;await audit(req,sc.companyId,p.data.stationId,'COMPETITOR_REGISTERED','price_intelligence_competitor',q.data.id,{name:p.data.name,location:p.data.location});res.status(201).json({data:q.data});}catch(e){next(e);} });
  r.post('/competitor-prices', async(req,res,next)=>{const p=z.object({stationId:uuid,competitorId:uuid,productId:uuid,pricePerLitre:z.coerce.number().min(0).max(1e6),latitude:z.coerce.number().min(-90).max(90).optional(),longitude:z.coerce.number().min(-180).max(180).optional(),notes:z.string().max(500).optional()}).safeParse(req.body);if(!p.success)return fail(res,400,'VALIDATION_ERROR','Provide branch, competitor, product and observed price.');try{const sc=await scope(req,p.data.stationId);if(!sc)return fail(res,403,'FORBIDDEN','You are not authorised to submit competitor prices for this branch.');const product=await req.supabase.from('fuel_products').select('id,unit_of_measure').eq('id',p.data.productId).eq('company_id',sc.companyId).maybeSingle();if(product.error)throw product.error;if(!product.data||product.data.unit_of_measure!=='litre')return fail(res,409,'LITRE_PRODUCT_REQUIRED','Competitor price observations in this release accept litre-based products only.');const competitorExists=await req.supabase.from('price_intelligence_competitors').select('id').eq('id',p.data.competitorId).eq('company_id',sc.companyId).maybeSingle();if(competitorExists.error)throw competitorExists.error;if(!competitorExists.data)return fail(res,404,'COMPETITOR_NOT_FOUND','Choose a competitor registered to this company.');const duplicate=await req.supabase.from('price_intelligence_competitor_prices').select('id').eq('station_id',p.data.stationId).eq('competitor_id',p.data.competitorId).eq('product_id',p.data.productId).eq('price_per_litre',p.data.pricePerLitre).eq('entered_by',req.user.id).gte('observed_at',new Date(Date.now()-120000).toISOString()).limit(1);if(duplicate.error)throw duplicate.error;if(duplicate.data?.length)return fail(res,409,'DUPLICATE_COMPETITOR_OBSERVATION','The same price was just submitted for this competitor and product. Check the latest observation before submitting again.');const q=await req.supabase.from('price_intelligence_competitor_prices').insert({company_id:sc.companyId,station_id:p.data.stationId,competitor_id:p.data.competitorId,product_id:p.data.productId,price_per_litre:p.data.pricePerLitre,entered_by:req.user.id,latitude:p.data.latitude??null,longitude:p.data.longitude??null,notes:p.data.notes||null}).select('*').single();if(q.error)throw q.error;await audit(req,sc.companyId,p.data.stationId,'COMPETITOR_PRICE_RECORDED','price_intelligence_competitor_price',q.data.id,{productId:p.data.productId,pricePerLitre:p.data.pricePerLitre});res.status(201).json({data:q.data});}catch(e){next(e);} });
  r.post('/supplier-terms', async(req,res,next)=>{const p=z.object({supplierName:z.string().trim().min(2).max(160),leadTimeDays:z.coerce.number().int().min(0).max(90)}).safeParse(req.body);if(!p.success)return fail(res,400,'VALIDATION_ERROR','Provide a supplier name and lead time between 0 and 90 days.');try{const sc=await scope(req);if(!sc?.owner)return fail(res,403,'OWNER_REQUIRED','Only company owners/directors can configure supplier lead times.');const q=await req.supabase.from('price_intelligence_supplier_terms').upsert({company_id:sc.companyId,supplier_name:p.data.supplierName,lead_time_days:p.data.leadTimeDays,created_by:req.user.id,updated_at:new Date().toISOString()},{onConflict:'company_id,supplier_name'}).select('*').single();if(q.error)throw q.error;await audit(req,sc.companyId,null,'SUPPLIER_LEAD_TIME_UPDATED','price_intelligence_supplier_term',q.data.id,{supplierName:p.data.supplierName,leadTimeDays:p.data.leadTimeDays});res.status(201).json({data:q.data});}catch(e){next(e);}});
  r.post('/commitments', async(req,res,next)=>{const p=z.object({stationId:uuid,productId:uuid,supplierName:z.string().trim().min(2).max(160),orderReference:z.string().trim().min(2).max(120),quantityUnits:z.coerce.number().positive().max(1e9),expectedArrival:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),status:z.enum(['open','in_transit','received','cancelled']).default('open')}).safeParse(req.body);if(!p.success)return fail(res,400,'VALIDATION_ERROR','Provide a valid procurement commitment.');try{const sc=await scope(req,p.data.stationId);if(!sc?.owner)return fail(res,403,'OWNER_REQUIRED','Only company owners/directors can record portfolio procurement commitments.');const product=await req.supabase.from('fuel_products').select('id,unit_of_measure').eq('id',p.data.productId).eq('company_id',sc.companyId).maybeSingle();if(product.error)throw product.error;if(!product.data||product.data.unit_of_measure!=='litre')return fail(res,409,'LITRE_PRODUCT_REQUIRED','Procurement commitments in this module require a litre-based product belonging to this company.');const q=await req.supabase.from('price_intelligence_commitments').upsert({company_id:sc.companyId,station_id:p.data.stationId,product_id:p.data.productId,supplier_name:p.data.supplierName,order_reference:p.data.orderReference,quantity_units:p.data.quantityUnits,expected_arrival:p.data.expectedArrival||null,status:p.data.status,created_by:req.user.id,updated_at:new Date().toISOString()},{onConflict:'company_id,order_reference'}).select('*').single();if(q.error)throw q.error;await audit(req,sc.companyId,p.data.stationId,'PROCUREMENT_COMMITMENT_RECORDED','price_intelligence_commitment',q.data.id,{orderReference:p.data.orderReference,status:p.data.status});res.status(201).json({data:q.data});}catch(e){next(e);} });
  r.post('/daily-run', async(req,res,next)=>{try{const result=await runDailyPriceIntelligence(req.supabase,req.user);res.json({data:result});}catch(e){if(e.message==='OWNER_REQUIRED')return fail(res,403,'OWNER_REQUIRED','Only company owners/directors can run company-wide daily price intelligence.');next(e);}});
  r.post('/alerts/:id/resolve', async(req,res,next)=>{const id=uuid.safeParse(req.params.id);const p=z.object({note:z.string().trim().max(1000).optional()}).safeParse(req.body||{});if(!id.success||!p.success)return fail(res,400,'VALIDATION_ERROR','Provide a valid alert and optional resolution note.');try{const found=await req.supabase.from('price_intelligence_alerts').select('id,company_id,station_id,product_id,status,title').eq('id',id.data).maybeSingle();if(found.error)throw found.error;if(!found.data)return fail(res,404,'ALERT_NOT_FOUND','Price Intelligence alert was not found.');const sc=await scope(req,found.data.station_id||null);if(!sc||sc.companyId!==found.data.company_id||(!sc.owner&&!found.data.station_id))return fail(res,403,'FORBIDDEN','You are not authorised to resolve this alert.');if(found.data.status==='resolved')return res.json({data:found.data,note:'This alert has already been resolved.'});const updated=await req.supabase.from('price_intelligence_alerts').update({status:'resolved',resolved_at:new Date().toISOString(),resolved_by:req.user.id,resolution_reason:'reviewed',resolution_note:p.data.note||null}).eq('id',id.data).eq('company_id',sc.companyId).eq('status','open').select('*').single();if(updated.error)throw updated.error;await audit(req,sc.companyId,found.data.station_id,'PRICE_INTELLIGENCE_ALERT_RESOLVED','price_intelligence_alert',id.data,{note:p.data.note||null,title:found.data.title});res.json({data:updated.data});}catch(e){next(e);}});
  r.post('/simulate', async(req,res,next)=>{const p=z.object({stationId:uuid,productId:uuid,proposedPrice:z.coerce.number().min(0).max(1e6)}).safeParse(req.body);if(!p.success)return fail(res,400,'VALIDATION_ERROR','Provide a branch, product and proposed pump price.');try{const sc=await scope(req,p.data.stationId);if(!sc)return fail(res,403,'FORBIDDEN','You are not authorised for this branch.');const data=await dashboard(req,sc);const item=data.products.find(x=>x.productId===p.data.productId);if(!item)return fail(res,404,'PRODUCT_NOT_FOUND','No litre-based price intelligence record was found for this product.');if(item.breakEvenPrice==null)return fail(res,409,'INSUFFICIENT_DATA','The break-even calculation is incomplete. Resolve the listed data gaps before simulating a decision.');const delta=p.data.proposedPrice-item.breakEvenPrice;const contribution=p.data.proposedPrice-item.wapc-item.overheadPerLitre;res.json({data:{proposedPrice:p.data.proposedPrice,breakEvenPrice:item.breakEvenPrice,contributionPerLitre: contribution,deltaPerLitre:delta,marginPercent:p.data.proposedPrice>0?contribution/p.data.proposedPrice*100:null,estimatedDailyContribution:(p.data.proposedPrice-item.wapc-item.overheadPerLitre)*(item.sales30Days/30),warning:'Scenario only. This does not change the approved pump price or guarantee demand, sales volume or realised profit.'}});}catch(e){next(e);} });
  return r;
}
