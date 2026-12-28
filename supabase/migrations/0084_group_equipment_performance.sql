-- HySmart Station v2.36.0: read-only pump/nozzle performance using approved meter records only.
CREATE OR REPLACE FUNCTION public.get_petroleum_group_equipment_performance(
  p_group_id uuid, p_user_id uuid, p_from_date date, p_to_date date
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_member public.petroleum_group_members%ROWTYPE; v_result jsonb;
BEGIN
  IF p_from_date IS NULL OR p_to_date IS NULL OR p_to_date < p_from_date OR p_to_date-p_from_date > 366 THEN
    RAISE EXCEPTION 'INVALID_GROUP_REPORT_RANGE';
  END IF;
  SELECT * INTO v_member FROM public.petroleum_group_members
   WHERE group_id=p_group_id AND user_id=p_user_id AND status='active';
  IF NOT FOUND THEN RAISE EXCEPTION 'GROUP_ACCESS_DENIED'; END IF;

  WITH visible_companies AS (
    SELECT c.id company_id,c.name company_name,coalesce(nullif(c.currency,''),'UNKNOWN') currency
    FROM public.petroleum_group_companies gc JOIN public.companies c ON c.id=gc.company_id
    WHERE gc.group_id=p_group_id AND gc.status='active'
      AND (v_member.role IN ('GROUP_OWNER','GROUP_DIRECTOR') OR c.id=ANY(coalesce(v_member.company_scope_ids,'{}'::uuid[])))
  ), readings AS (
    SELECT vc.company_id,vc.company_name,vc.currency,s.id station_id,s.name station_name,
      sp.id pump_id,sp.name pump_name,pn.id nozzle_id,pn.name nozzle_name,fp.name product_name,
      coalesce(fp.unit_of_measure,'litre') unit_of_measure,(n.recorded_at AT TIME ZONE 'Africa/Lagos')::date reading_date,
      n.litres_sold quantity,n.expected_amount amount,n.status
    FROM public.nozzle_meter_readings n
    JOIN public.stations s ON s.id=n.station_id JOIN visible_companies vc ON vc.company_id=s.company_id
    JOIN public.pump_nozzles pn ON pn.id=n.nozzle_id AND pn.station_id=n.station_id
    JOIN public.station_pumps sp ON sp.id=pn.pump_id AND sp.station_id=pn.station_id
    JOIN public.fuel_products fp ON fp.id=pn.product_id
    WHERE n.recorded_at >= (p_from_date::timestamp AT TIME ZONE 'Africa/Lagos')
      AND n.recorded_at < ((p_to_date+1)::timestamp AT TIME ZONE 'Africa/Lagos')
    UNION ALL
    SELECT vc.company_id,vc.company_name,vc.currency,s.id,s.name,sp.id,sp.name,pn.id,pn.name,fp.name,
      'kg',(k.recorded_at AT TIME ZONE 'Africa/Lagos')::date,k.kg_sold,k.expected_amount,k.status
    FROM public.kg_nozzle_meter_readings k
    JOIN public.stations s ON s.id=k.station_id JOIN visible_companies vc ON vc.company_id=s.company_id
    JOIN public.pump_nozzles pn ON pn.id=k.nozzle_id AND pn.station_id=k.station_id
    JOIN public.station_pumps sp ON sp.id=pn.pump_id AND sp.station_id=pn.station_id
    JOIN public.fuel_products fp ON fp.id=pn.product_id
    WHERE k.recorded_at >= (p_from_date::timestamp AT TIME ZONE 'Africa/Lagos')
      AND k.recorded_at < ((p_to_date+1)::timestamp AT TIME ZONE 'Africa/Lagos')
  ), approved AS (SELECT * FROM readings WHERE status='approved'),
  station_rows AS (
    SELECT company_id,company_name,currency,station_id,station_name,unit_of_measure,
      sum(quantity) quantity_sold,sum(amount) approved_sales,count(*) approved_readings
    FROM approved GROUP BY company_id,company_name,currency,station_id,station_name,unit_of_measure
  ), equipment_rows AS (
    SELECT company_id,company_name,currency,station_id,station_name,pump_id,pump_name,nozzle_id,nozzle_name,product_name,unit_of_measure,
      sum(quantity) quantity_sold,sum(amount) approved_sales,count(*) approved_readings
    FROM approved GROUP BY company_id,company_name,currency,station_id,station_name,pump_id,pump_name,nozzle_id,nozzle_name,product_name,unit_of_measure
  ), daily_rows AS (
    SELECT company_id,company_name,currency,reading_date,unit_of_measure,sum(quantity) quantity_sold,sum(amount) approved_sales,count(*) approved_readings
    FROM approved GROUP BY company_id,company_name,currency,reading_date,unit_of_measure
  ), pending_rows AS (
    SELECT company_id,station_id,nozzle_id,count(*) pending_readings
    FROM readings WHERE status IS DISTINCT FROM 'approved' GROUP BY company_id,station_id,nozzle_id
  )
  SELECT jsonb_build_object(
    'fromDate',p_from_date,'toDate',p_to_date,
    'stations',coalesce((SELECT jsonb_agg(to_jsonb(x) ORDER BY x.company_name,x.station_name,x.unit_of_measure) FROM station_rows x),'[]'::jsonb),
    'equipment',coalesce((SELECT jsonb_agg(to_jsonb(x) ORDER BY x.company_name,x.station_name,x.pump_name,x.nozzle_name,x.unit_of_measure) FROM equipment_rows x),'[]'::jsonb),
    'daily',coalesce((SELECT jsonb_agg(to_jsonb(x) ORDER BY x.reading_date,x.company_name,x.unit_of_measure) FROM daily_rows x),'[]'::jsonb),
    'nonApprovedReadings',coalesce((SELECT jsonb_agg(jsonb_build_object('companyId',p.company_id,'stationId',p.station_id,'nozzleId',p.nozzle_id,'count',p.pending_readings)) FROM pending_rows p),'[]'::jsonb),
    'scopeNote','Only approved litre and kilogram meter readings are included in performance totals. Pending, rejected and unreviewed readings are excluded. Amounts remain grouped by company currency; litres and kilograms are never combined.'
  ) INTO v_result;
  RETURN v_result;
END $$;
REVOKE ALL ON FUNCTION public.get_petroleum_group_equipment_performance(uuid,uuid,date,date) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.get_petroleum_group_equipment_performance(uuid,uuid,date,date) TO service_role;
COMMENT ON FUNCTION public.get_petroleum_group_equipment_performance(uuid,uuid,date,date) IS 'Scoped read-only pump/nozzle/station performance based exclusively on approved litre and kg meter readings.';
