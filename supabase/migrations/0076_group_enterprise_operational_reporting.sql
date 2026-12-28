-- Read-only group operational reporting. Financial amounts stay grouped by each
-- company's own base currency; no cross-currency sum or implicit FX conversion.
CREATE OR REPLACE FUNCTION public.get_petroleum_group_operational_report(
  p_group_id uuid, p_user_id uuid, p_from_date date, p_to_date date
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_result jsonb;
BEGIN
  IF p_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.petroleum_group_members gm
    WHERE gm.group_id=p_group_id AND gm.user_id=p_user_id AND gm.status='active'
  ) THEN RAISE EXCEPTION 'GROUP_ACCESS_DENIED'; END IF;
  IF p_from_date IS NULL OR p_to_date IS NULL OR p_from_date>p_to_date OR p_to_date-p_from_date>366 THEN
    RAISE EXCEPTION 'INVALID_GROUP_REPORT_RANGE';
  END IF;
  WITH visible_companies AS (
    SELECT c.id,c.name,coalesce(c.currency,'NGN') AS currency
    FROM public.petroleum_group_companies gc
    JOIN public.companies c ON c.id=gc.company_id
    JOIN public.petroleum_group_members gm ON gm.group_id=gc.group_id AND gm.user_id=p_user_id AND gm.status='active'
    WHERE gc.group_id=p_group_id AND gc.status='active'
      AND (gm.role IN ('GROUP_OWNER','GROUP_DIRECTOR') OR gc.company_id=ANY(gm.company_scope_ids))
  ), company_metrics AS (
    SELECT vc.id,vc.name,vc.currency,
      (SELECT count(*) FROM public.stations s WHERE s.company_id=vc.id AND s.status='active') AS active_stations,
      (SELECT coalesce(sum(n.expected_amount),0) FROM public.nozzle_meter_readings n JOIN public.stations s ON s.id=n.station_id
        WHERE s.company_id=vc.id AND n.status='approved' AND n.recorded_at >= (p_from_date::timestamp AT TIME ZONE 'Africa/Lagos')
          AND n.recorded_at < ((p_to_date+1)::timestamp AT TIME ZONE 'Africa/Lagos'))
      + (SELECT coalesce(sum(k.expected_amount),0) FROM public.kg_nozzle_meter_readings k JOIN public.stations s ON s.id=k.station_id
        WHERE s.company_id=vc.id AND k.status='approved' AND k.recorded_at >= (p_from_date::timestamp AT TIME ZONE 'Africa/Lagos')
          AND k.recorded_at < ((p_to_date+1)::timestamp AT TIME ZONE 'Africa/Lagos')) AS sales,
      (SELECT coalesce(sum(x.amount),0) FROM public.sales_collections x JOIN public.stations s ON s.id=x.station_id
        WHERE s.company_id=vc.id AND x.collected_at >= (p_from_date::timestamp AT TIME ZONE 'Africa/Lagos')
          AND x.collected_at < ((p_to_date+1)::timestamp AT TIME ZONE 'Africa/Lagos'))
      - (SELECT coalesce(sum(x.amount),0) FROM public.sales_collection_reversals x JOIN public.stations s ON s.id=x.station_id
        WHERE s.company_id=vc.id AND x.created_at >= (p_from_date::timestamp AT TIME ZONE 'Africa/Lagos')
          AND x.created_at < ((p_to_date+1)::timestamp AT TIME ZONE 'Africa/Lagos'))
      + (SELECT coalesce(sum(x.amount),0) FROM public.kg_sales_collections x JOIN public.stations s ON s.id=x.station_id
        WHERE s.company_id=vc.id AND x.collected_at >= (p_from_date::timestamp AT TIME ZONE 'Africa/Lagos')
          AND x.collected_at < ((p_to_date+1)::timestamp AT TIME ZONE 'Africa/Lagos'))
      - (SELECT coalesce(sum(x.amount),0) FROM public.kg_sales_collection_reversals x JOIN public.stations s ON s.id=x.station_id
        WHERE s.company_id=vc.id AND x.created_at >= (p_from_date::timestamp AT TIME ZONE 'Africa/Lagos')
          AND x.created_at < ((p_to_date+1)::timestamp AT TIME ZONE 'Africa/Lagos')) AS collections,
      (SELECT count(*) FROM public.attendance_records a JOIN public.stations s ON s.id=a.station_id
        WHERE s.company_id=vc.id AND a.clock_in_at >= (p_from_date::timestamp AT TIME ZONE 'Africa/Lagos')
          AND a.clock_in_at < ((p_to_date+1)::timestamp AT TIME ZONE 'Africa/Lagos')) AS attendance_records
    FROM visible_companies vc
  )
  SELECT jsonb_build_object(
    'groupId',p_group_id,'fromDate',p_from_date,'toDate',p_to_date,
    'companies',coalesce((SELECT jsonb_agg(jsonb_build_object(
      'companyId',cm.id,'companyName',cm.name,'currency',cm.currency,'activeStations',cm.active_stations,
      'sales',cm.sales,'collections',cm.collections,'attendanceRecords',cm.attendance_records,
      'stations',coalesce((SELECT jsonb_agg(jsonb_build_object(
        'stationId',s.id,'stationName',s.name,
        'sales',(SELECT coalesce(sum(n.expected_amount),0) FROM public.nozzle_meter_readings n WHERE n.station_id=s.id AND n.status='approved' AND n.recorded_at >= (p_from_date::timestamp AT TIME ZONE 'Africa/Lagos') AND n.recorded_at < ((p_to_date+1)::timestamp AT TIME ZONE 'Africa/Lagos'))
          +(SELECT coalesce(sum(k.expected_amount),0) FROM public.kg_nozzle_meter_readings k WHERE k.station_id=s.id AND k.status='approved' AND k.recorded_at >= (p_from_date::timestamp AT TIME ZONE 'Africa/Lagos') AND k.recorded_at < ((p_to_date+1)::timestamp AT TIME ZONE 'Africa/Lagos')),
        'collections',(SELECT coalesce(sum(x.amount),0) FROM public.sales_collections x WHERE x.station_id=s.id AND x.collected_at >= (p_from_date::timestamp AT TIME ZONE 'Africa/Lagos') AND x.collected_at < ((p_to_date+1)::timestamp AT TIME ZONE 'Africa/Lagos'))
          -(SELECT coalesce(sum(x.amount),0) FROM public.sales_collection_reversals x WHERE x.station_id=s.id AND x.created_at >= (p_from_date::timestamp AT TIME ZONE 'Africa/Lagos') AND x.created_at < ((p_to_date+1)::timestamp AT TIME ZONE 'Africa/Lagos'))
          +(SELECT coalesce(sum(x.amount),0) FROM public.kg_sales_collections x WHERE x.station_id=s.id AND x.collected_at >= (p_from_date::timestamp AT TIME ZONE 'Africa/Lagos') AND x.collected_at < ((p_to_date+1)::timestamp AT TIME ZONE 'Africa/Lagos'))
          -(SELECT coalesce(sum(x.amount),0) FROM public.kg_sales_collection_reversals x WHERE x.station_id=s.id AND x.created_at >= (p_from_date::timestamp AT TIME ZONE 'Africa/Lagos') AND x.created_at < ((p_to_date+1)::timestamp AT TIME ZONE 'Africa/Lagos'))
      ) ORDER BY s.name) FROM public.stations s WHERE s.company_id=cm.id AND s.status='active'),'[]'::jsonb),
      'daily',coalesce((SELECT jsonb_agg(jsonb_build_object('date',d.day::date,
        'sales',(SELECT coalesce(sum(n.expected_amount),0) FROM public.nozzle_meter_readings n JOIN public.stations s ON s.id=n.station_id WHERE s.company_id=cm.id AND n.status='approved' AND n.recorded_at >= (d.day::date::timestamp AT TIME ZONE 'Africa/Lagos') AND n.recorded_at < ((d.day::date+1)::timestamp AT TIME ZONE 'Africa/Lagos'))
          +(SELECT coalesce(sum(k.expected_amount),0) FROM public.kg_nozzle_meter_readings k JOIN public.stations s ON s.id=k.station_id WHERE s.company_id=cm.id AND k.status='approved' AND k.recorded_at >= (d.day::date::timestamp AT TIME ZONE 'Africa/Lagos') AND k.recorded_at < ((d.day::date+1)::timestamp AT TIME ZONE 'Africa/Lagos')),
        'collections',(SELECT coalesce(sum(x.amount),0) FROM public.sales_collections x JOIN public.stations s ON s.id=x.station_id WHERE s.company_id=cm.id AND x.collected_at >= (d.day::date::timestamp AT TIME ZONE 'Africa/Lagos') AND x.collected_at < ((d.day::date+1)::timestamp AT TIME ZONE 'Africa/Lagos'))
          -(SELECT coalesce(sum(x.amount),0) FROM public.sales_collection_reversals x JOIN public.stations s ON s.id=x.station_id WHERE s.company_id=cm.id AND x.created_at >= (d.day::date::timestamp AT TIME ZONE 'Africa/Lagos') AND x.created_at < ((d.day::date+1)::timestamp AT TIME ZONE 'Africa/Lagos'))
          +(SELECT coalesce(sum(x.amount),0) FROM public.kg_sales_collections x JOIN public.stations s ON s.id=x.station_id WHERE s.company_id=cm.id AND x.collected_at >= (d.day::date::timestamp AT TIME ZONE 'Africa/Lagos') AND x.collected_at < ((d.day::date+1)::timestamp AT TIME ZONE 'Africa/Lagos'))
          -(SELECT coalesce(sum(x.amount),0) FROM public.kg_sales_collection_reversals x JOIN public.stations s ON s.id=x.station_id WHERE s.company_id=cm.id AND x.created_at >= (d.day::date::timestamp AT TIME ZONE 'Africa/Lagos') AND x.created_at < ((d.day::date+1)::timestamp AT TIME ZONE 'Africa/Lagos'))
      ) ORDER BY d.day) FROM generate_series(p_from_date::timestamp,p_to_date::timestamp,interval '1 day') AS d(day)),'[]'::jsonb)
    ) ORDER BY cm.name) FROM company_metrics cm),'[]'::jsonb),
    'currencyTotals',coalesce((SELECT jsonb_agg(jsonb_build_object('currency',x.currency,'sales',x.sales,'collections',x.collections,'companies',x.company_count) ORDER BY x.currency)
      FROM (SELECT currency,sum(sales) AS sales,sum(collections) AS collections,count(*) AS company_count FROM company_metrics GROUP BY currency) x),'[]'::jsonb)
  ) INTO v_result;
  RETURN v_result;
END $$;
REVOKE ALL ON FUNCTION public.get_petroleum_group_operational_report(uuid,uuid,date,date) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.get_petroleum_group_operational_report(uuid,uuid,date,date) TO service_role;
COMMENT ON FUNCTION public.get_petroleum_group_operational_report(uuid,uuid,date,date) IS 'Read-only group reporting with per-company currency totals and explicit membership/company-scope checks; never adds unlike currencies together.';
