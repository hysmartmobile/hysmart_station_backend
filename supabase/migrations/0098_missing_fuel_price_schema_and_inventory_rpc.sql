-- HySmart Station v2.45.27: repair missing fuel-price schema and company inventory RPC.
-- Safe/idempotent: creates missing schema objects and seeds only absent price rows. No reset/deletion.
create table if not exists public.station_fuel_prices (
 id uuid primary key default gen_random_uuid(),
 company_id uuid not null references public.companies(id) on delete cascade,
 station_id uuid not null references public.stations(id) on delete cascade,
 product_id uuid not null references public.fuel_products(id) on delete cascade,
 unit_of_measure text not null check(unit_of_measure in ('litre','kg')),
 approved_price_per_unit numeric(14,2) not null check(approved_price_per_unit>=0),
 effective_at timestamptz not null default now(),
 updated_by uuid references auth.users(id),
 updated_at timestamptz not null default now(),
 unique(station_id,product_id)
);
create table if not exists public.fuel_price_change_requests (
 id uuid primary key default gen_random_uuid(),
 company_id uuid not null references public.companies(id) on delete cascade,
 station_id uuid not null references public.stations(id) on delete cascade,
 product_id uuid not null references public.fuel_products(id) on delete cascade,
 previous_price_per_unit numeric(14,2) not null check(previous_price_per_unit>=0),
 proposed_price_per_unit numeric(14,2) not null check(proposed_price_per_unit>=0),
 unit_of_measure text not null check(unit_of_measure in ('litre','kg')),
 reason text not null check(length(trim(reason))>=5),
 status text not null default 'pending' check(status in ('pending','approved','rejected')),
 submitted_by uuid not null references auth.users(id),
 submitted_at timestamptz not null default now(),
 reviewed_by uuid references auth.users(id),
 reviewed_at timestamptz,
 review_note text
);
create unique index if not exists one_pending_fuel_price_request_per_product
 on public.fuel_price_change_requests(station_id,product_id) where status='pending';
create index if not exists fuel_price_requests_station_status_idx
 on public.fuel_price_change_requests(station_id,status,submitted_at desc);
alter table public.station_fuel_prices enable row level security;
alter table public.fuel_price_change_requests enable row level security;

-- Preserve existing approved prices; initialize only missing branch/product price rows.
insert into public.station_fuel_prices(company_id,station_id,product_id,unit_of_measure,approved_price_per_unit)
select s.company_id,s.id,p.id,p.unit_of_measure,
 coalesce((select case when p.unit_of_measure='kg' then kr.price_per_kg else lr.price_per_litre end
   from public.pump_nozzles n
   left join lateral (select r.price_per_litre from public.nozzle_meter_readings r where r.nozzle_id=n.id and r.station_id=n.station_id and r.status='approved' order by r.recorded_at desc limit 1) lr on true
   left join lateral (select r.price_per_kg from public.kg_nozzle_meter_readings r where r.nozzle_id=n.id and r.station_id=n.station_id and r.status='approved' order by r.recorded_at desc limit 1) kr on true
   where n.station_id=s.id and n.product_id=p.id order by n.created_at limit 1),p.default_price_per_unit)
from public.stations s join public.fuel_products p on p.company_id=s.company_id and p.status='active'
on conflict(station_id,product_id) do nothing;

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

notify pgrst, 'reload schema';
