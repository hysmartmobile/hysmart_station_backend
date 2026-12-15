-- HySmart Station v2.34.0: read-only, currency-safe Group Enterprise Control Tower.
CREATE OR REPLACE FUNCTION public.get_petroleum_group_control_tower(
  p_group_id uuid,p_user_id uuid,p_from_date date,p_to_date date
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_member public.petroleum_group_members%ROWTYPE; v_company record; v_rows jsonb:='[]'::jsonb; v_currency jsonb:='[]'::jsonb; v_exceptions jsonb:='[]'::jsonb;
BEGIN
  IF p_from_date IS NULL OR p_to_date IS NULL OR p_to_date<p_from_date OR p_to_date-p_from_date>366 THEN RAISE EXCEPTION 'INVALID_GROUP_REPORT_RANGE'; END IF;
  SELECT * INTO v_member FROM public.petroleum_group_members WHERE group_id=p_group_id AND user_id=p_user_id AND status='active';
  IF NOT FOUND THEN RAISE EXCEPTION 'GROUP_ACCESS_DENIED'; END IF;
  FOR v_company IN
    SELECT c.id,c.name,coalesce(nullif(c.currency,''),'UNKNOWN') AS currency
    FROM public.petroleum_group_companies gc JOIN public.companies c ON c.id=gc.company_id
    WHERE gc.group_id=p_group_id AND gc.status='active'
      AND (v_member.role IN ('GROUP_OWNER','GROUP_DIRECTOR') OR c.id=ANY(v_member.company_scope_ids))
    ORDER BY c.name
  LOOP
    DECLARE v_sales numeric:=0; v_collections numeric:=0; v_expenses numeric:=0; v_payroll_ngn numeric:=0;
      v_active_stations integer:=0; v_pending_expenses integer:=0; v_pending_gauges integer:=0; v_recon_exceptions integer:=0;
      v_low_tanks integer:=0; v_pumps integer:=0; v_nozzles integer:=0; v_tanks jsonb:='[]'::jsonb;
    BEGIN
      SELECT coalesce(sum(n.expected_amount),0) INTO v_sales FROM public.nozzle_meter_readings n JOIN public.stations s ON s.id=n.station_id WHERE s.company_id=v_company.id AND n.status='approved' AND n.recorded_at >= (p_from_date::timestamp AT TIME ZONE 'Africa/Lagos') AND n.recorded_at < ((p_to_date+1)::timestamp AT TIME ZONE 'Africa/Lagos');
      SELECT v_sales + coalesce(sum(k.expected_amount),0) INTO v_sales FROM public.kg_nozzle_meter_readings k JOIN public.stations s ON s.id=k.station_id WHERE s.company_id=v_company.id AND k.status='approved' AND k.recorded_at >= (p_from_date::timestamp AT TIME ZONE 'Africa/Lagos') AND k.recorded_at < ((p_to_date+1)::timestamp AT TIME ZONE 'Africa/Lagos');
      SELECT coalesce(sum(x.amount),0) INTO v_collections FROM public.sales_collections x JOIN public.stations s ON s.id=x.station_id WHERE s.company_id=v_company.id AND x.collected_at >= (p_from_date::timestamp AT TIME ZONE 'Africa/Lagos') AND x.collected_at < ((p_to_date+1)::timestamp AT TIME ZONE 'Africa/Lagos');
      SELECT v_collections - coalesce(sum(x.amount),0) INTO v_collections FROM public.sales_collection_reversals x JOIN public.stations s ON s.id=x.station_id WHERE s.company_id=v_company.id AND x.created_at >= (p_from_date::timestamp AT TIME ZONE 'Africa/Lagos') AND x.created_at < ((p_to_date+1)::timestamp AT TIME ZONE 'Africa/Lagos');
      SELECT v_collections + coalesce(sum(x.amount),0) INTO v_collections FROM public.kg_sales_collections x JOIN public.stations s ON s.id=x.station_id WHERE s.company_id=v_company.id AND x.collected_at >= (p_from_date::timestamp AT TIME ZONE 'Africa/Lagos') AND x.collected_at < ((p_to_date+1)::timestamp AT TIME ZONE 'Africa/Lagos');
      SELECT v_collections - coalesce(sum(x.amount),0) INTO v_collections FROM public.kg_sales_collection_reversals x JOIN public.stations s ON s.id=x.station_id WHERE s.company_id=v_company.id AND x.created_at >= (p_from_date::timestamp AT TIME ZONE 'Africa/Lagos') AND x.created_at < ((p_to_date+1)::timestamp AT TIME ZONE 'Africa/Lagos');
      SELECT coalesce(sum(e.amount),0) INTO v_expenses FROM public.operating_expenses e WHERE e.company_id=v_company.id AND e.status='approved' AND e.incurred_on BETWEEN p_from_date AND p_to_date;
      SELECT coalesce(sum(p.net_salary),0) INTO v_payroll_ngn FROM public.branch_payroll p WHERE p.company_id=v_company.id AND p.status='approved' AND p.period_start<=p_to_date AND p.period_end>=p_from_date;
      SELECT count(*) INTO v_active_stations FROM public.stations s WHERE s.company_id=v_company.id AND s.status='active';
      SELECT count(*) INTO v_pending_expenses FROM public.operating_expenses e WHERE e.company_id=v_company.id AND e.status='pending' AND e.incurred_on BETWEEN p_from_date AND p_to_date;
      SELECT count(*) INTO v_pending_gauges FROM public.tank_delivery_gauge_reviews g WHERE g.company_id=v_company.id AND g.status='pending' AND g.submitted_at >= (p_from_date::timestamp AT TIME ZONE 'Africa/Lagos') AND g.submitted_at < ((p_to_date+1)::timestamp AT TIME ZONE 'Africa/Lagos');
      SELECT count(*) INTO v_recon_exceptions FROM public.shift_reconciliations r JOIN public.stations s ON s.id=r.station_id WHERE s.company_id=v_company.id AND r.status IN ('short','over') AND r.shift_date BETWEEN p_from_date AND p_to_date;
      SELECT count(*) INTO v_pumps FROM public.station_pumps p JOIN public.stations s ON s.id=p.station_id WHERE s.company_id=v_company.id AND s.status='active' AND p.status='active';
      SELECT count(*) INTO v_nozzles FROM public.pump_nozzles n JOIN public.stations s ON s.id=n.station_id WHERE s.company_id=v_company.id AND s.status='active' AND n.status='active';
      SELECT coalesce(jsonb_agg(jsonb_build_object('stationId',s.id,'stationName',s.name,'tankId',t.id,'tankName',t.name,'unitOfMeasure',t.unit_of_measure,'bookStock',public.calculate_station_tank_book_stock_units(t.id),'capacity',t.capacity_units,'bookStockPercent',CASE WHEN coalesce(t.capacity_units,0)>0 THEN round((public.calculate_station_tank_book_stock_units(t.id)/t.capacity_units)*100,1) ELSE null END,'latestPhysicalVariance',CASE WHEN t.unit_of_measure='litre' THEN latest.variance_litres ELSE null END) ORDER BY s.name,t.name),'[]'::jsonb)
        INTO v_tanks FROM public.station_tanks t JOIN public.stations s ON s.id=t.station_id
        LEFT JOIN LATERAL (SELECT c.variance_litres FROM public.tank_stock_checks c WHERE c.tank_id=t.id AND c.station_id=s.id ORDER BY c.measured_at DESC LIMIT 1) latest ON true
        WHERE s.company_id=v_company.id AND s.status='active' AND t.status='active';
      SELECT count(*) INTO v_low_tanks FROM jsonb_array_elements(v_tanks) AS tank(value) WHERE (value->>'bookStockPercent') IS NOT NULL AND (value->>'bookStockPercent')::numeric<=15;
      v_rows:=v_rows||jsonb_build_array(jsonb_build_object('companyId',v_company.id,'companyName',v_company.name,'currency',v_company.currency,'activeStations',v_active_stations,'approvedSales',v_sales,'netCollections',v_collections,'approvedOperatingExpenses',v_expenses,'approvedPayrollNgn',v_payroll_ngn,'pendingExpenseReviews',v_pending_expenses,'pendingDeliveryGaugeReviews',v_pending_gauges,'shiftReconciliationExceptions',v_recon_exceptions,'lowBookStockTanks',v_low_tanks,'activePumps',v_pumps,'activeNozzles',v_nozzles,'tanks',v_tanks));
      IF v_pending_expenses>0 OR v_pending_gauges>0 OR v_recon_exceptions>0 OR v_low_tanks>0 THEN
        v_exceptions:=v_exceptions||jsonb_build_array(jsonb_build_object('companyId',v_company.id,'companyName',v_company.name,'pendingExpenseReviews',v_pending_expenses,'pendingDeliveryGaugeReviews',v_pending_gauges,'shiftReconciliationExceptions',v_recon_exceptions,'lowBookStockTanks',v_low_tanks));
      END IF;
    END;
  END LOOP;
  SELECT coalesce(jsonb_agg(jsonb_build_object('currency',x.currency,'approvedSales',x.sales,'netCollections',x.collections,'approvedOperatingExpenses',x.expenses,'companies',x.company_count) ORDER BY x.currency),'[]'::jsonb)
    INTO v_currency FROM (SELECT value->>'currency' AS currency,sum((value->>'approvedSales')::numeric) sales,sum((value->>'netCollections')::numeric) collections,sum((value->>'approvedOperatingExpenses')::numeric) expenses,count(*) company_count FROM jsonb_array_elements(v_rows) AS company(value) GROUP BY value->>'currency') x;
  RETURN jsonb_build_object('fromDate',p_from_date,'toDate',p_to_date,'companies',v_rows,'currencyTotals',v_currency,'exceptions',v_exceptions,'accountingNote','Company currency totals are grouped by currency. Payroll is shown separately in NGN. No net profit is calculated. Tank book stock is ledger-derived and is not a physical gauge reading.');
END $$;
REVOKE ALL ON FUNCTION public.get_petroleum_group_control_tower(uuid,uuid,date,date) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.get_petroleum_group_control_tower(uuid,uuid,date,date) TO service_role;
COMMENT ON FUNCTION public.get_petroleum_group_control_tower(uuid,uuid,date,date) IS 'Read-only scoped Group Enterprise operational/financial signals; never merges unlike currencies or labels incomplete cost data as profit.';
