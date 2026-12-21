-- HySmart Station v2.45.22: one company-scoped inventory overview query for Owner/Director dashboards.
-- The function returns branch-level aggregates; litres and kilograms remain separate.

create or replace function public.get_company_inventory_overview(p_company_id uuid)
returns table(
  station_id uuid,
  station_name text,
  station_status text,
  tank_count bigint,
  pump_count bigint,
  nozzle_count bigint,
  litres numeric,
  kilograms numeric,
  pending_delivery_reviews bigint,
  pending_price_requests bigint,
  approved_price_count bigint
)
language sql security definer set search_path=public,pg_temp as $$
  select s.id,
         s.name,
         s.status,
         (select count(*) from public.station_tanks t where t.station_id=s.id and t.status='active'),
         (select count(*) from public.station_pumps p where p.station_id=s.id and p.status='active'),
         (select count(*) from public.pump_nozzles n where n.station_id=s.id and n.status='active'),
         (select coalesce(sum(public.calculate_station_tank_book_stock_units(t.id)),0)
            from public.station_tanks t where t.station_id=s.id and t.status='active' and t.unit_of_measure='litre'),
         (select coalesce(sum(public.calculate_station_tank_book_stock_units(t.id)),0)
            from public.station_tanks t where t.station_id=s.id and t.status='active' and t.unit_of_measure='kg'),
         (select count(*) from public.tank_delivery_gauge_reviews d where d.station_id=s.id and d.status='pending'),
         (select count(*) from public.fuel_price_change_requests f where f.station_id=s.id and f.status='pending'),
         (select count(*) from public.station_fuel_prices fp where fp.station_id=s.id)
    from public.stations s
   where s.company_id=p_company_id
   order by s.name;
$$;
revoke all on function public.get_company_inventory_overview(uuid) from public,anon,authenticated;
grant execute on function public.get_company_inventory_overview(uuid) to service_role;
