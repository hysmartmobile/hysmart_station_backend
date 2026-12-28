-- HySmart Station v2.45.26: targeted, idempotent inventory RPC repair.
-- Re-establishes read functions only; does not modify or reset inventory records.
create or replace function public.calculate_station_tank_book_stock_units(p_tank_id uuid)
returns numeric(16,2) language plpgsql security definer set search_path=public,pg_temp as $$
declare v_tank public.station_tanks%rowtype; v_delivered numeric(16,2); v_sold numeric(16,2); v_adjustments numeric(16,2);
begin
 select * into v_tank from public.station_tanks where id=p_tank_id and status='active';
 if not found then raise exception 'ACTIVE_TANK_NOT_FOUND'; end if;
 select coalesce(sum(case when rc.id is not null then rc.actual_quantity else d.quantity_units end),0) into v_delivered
 from public.tank_deliveries d left join public.tank_delivery_gauge_reviews g on g.delivery_id=d.id
 left join public.delivery_receipt_checks rc on rc.delivery_id=d.id
 where d.tank_id=p_tank_id and d.station_id=v_tank.station_id and (g.id is null or g.status='approved');
 if v_tank.unit_of_measure='kg' then
  select coalesce(sum(r.kg_sold),0) into v_sold from public.kg_nozzle_meter_readings r join public.pump_nozzles n on n.id=r.nozzle_id and n.station_id=r.station_id where n.tank_id=p_tank_id and r.station_id=v_tank.station_id and r.status='approved';
  select coalesce(sum(case when movement_type='adjustment_in' then quantity_kg else -quantity_kg end),0) into v_adjustments from public.kg_tank_stock_movements where tank_id=p_tank_id and station_id=v_tank.station_id;
 else
  select coalesce(sum(r.litres_sold),0) into v_sold from public.nozzle_meter_readings r join public.pump_nozzles n on n.id=r.nozzle_id and n.station_id=r.station_id where n.tank_id=p_tank_id and r.station_id=v_tank.station_id and r.status='approved';
  select coalesce(sum(case when movement_type='adjustment_in' then quantity_litres else -quantity_litres end),0) into v_adjustments from public.tank_stock_movements where tank_id=p_tank_id and station_id=v_tank.station_id;
 end if;
 return round(coalesce(v_tank.opening_stock_units,0)+v_delivered-v_sold+v_adjustments,2);
end $$;
revoke all on function public.calculate_station_tank_book_stock_units(uuid) from public,anon,authenticated;
grant execute on function public.calculate_station_tank_book_stock_units(uuid) to service_role;

create or replace function public.get_station_tank_stock_positions(p_station_id uuid)
returns table(tank_id uuid,unit_of_measure text,book_stock_units numeric(16,2)) language sql security definer set search_path=public,pg_temp as $$
 select t.id,t.unit_of_measure,public.calculate_station_tank_book_stock_units(t.id) from public.station_tanks t where t.station_id=p_station_id and t.status='active' order by t.name;
$$;
revoke all on function public.get_station_tank_stock_positions(uuid) from public,anon,authenticated;
grant execute on function public.get_station_tank_stock_positions(uuid) to service_role;

create or replace function public.get_company_inventory_overview(p_company_id uuid)
returns table(station_id uuid,station_name text,station_status text,tank_count bigint,pump_count bigint,nozzle_count bigint,litres numeric,kilograms numeric,pending_delivery_reviews bigint,pending_price_requests bigint,approved_price_count bigint)
language sql security definer set search_path=public,pg_temp as $$
 select s.id,s.name,s.status,
  (select count(*) from public.station_tanks t where t.station_id=s.id and t.status='active'),
  (select count(*) from public.station_pumps p where p.station_id=s.id and p.status='active'),
  (select count(*) from public.pump_nozzles n where n.station_id=s.id and n.status='active'),
  (select coalesce(sum(public.calculate_station_tank_book_stock_units(t.id)),0) from public.station_tanks t where t.station_id=s.id and t.status='active' and t.unit_of_measure='litre'),
  (select coalesce(sum(public.calculate_station_tank_book_stock_units(t.id)),0) from public.station_tanks t where t.station_id=s.id and t.status='active' and t.unit_of_measure='kg'),
  (select count(*) from public.tank_delivery_gauge_reviews d where d.station_id=s.id and d.status='pending'),
  (select count(*) from public.fuel_price_change_requests f where f.station_id=s.id and f.status='pending'),
  (select count(*) from public.station_fuel_prices fp where fp.station_id=s.id)
 from public.stations s where s.company_id=p_company_id order by s.name;
$$;
revoke all on function public.get_company_inventory_overview(uuid) from public,anon,authenticated;
grant execute on function public.get_company_inventory_overview(uuid) to service_role;
