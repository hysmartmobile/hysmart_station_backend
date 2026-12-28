-- HySmart Station v2.28.0: mandatory post-delivery physical gauge and owner approval.
-- New deliveries are excluded from official book stock until owner/director approval.
create table if not exists public.tank_delivery_gauge_reviews (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  station_id uuid not null references public.stations(id) on delete cascade,
  tank_id uuid not null,
  delivery_id uuid not null unique references public.tank_deliveries(id) on delete cascade,
  unit_of_measure text not null check (unit_of_measure in ('litre','kg')),
  expected_stock_units numeric(16,3) not null check (expected_stock_units >= 0),
  measured_stock_units numeric(16,3) not null check (measured_stock_units >= 0),
  variance_units numeric(16,3) generated always as (measured_stock_units - expected_stock_units) stored,
  measurement_method text not null check (measurement_method in ('dip_stick','manual_estimate','electronic_gauge','weigh_scale')),
  status text not null default 'pending' check (status in ('pending','approved','rejected')),
  submitted_by uuid not null references auth.users(id),
  submitted_at timestamptz not null default now(),
  reviewed_by uuid references auth.users(id),
  reviewed_at timestamptz,
  review_note text,
  submission_notes text,
  created_at timestamptz not null default now(),
  foreign key (station_id,tank_id) references public.station_tanks(station_id,id)
);
create index if not exists tank_delivery_gauge_reviews_station_status_idx
  on public.tank_delivery_gauge_reviews(station_id,status,submitted_at desc);
alter table public.tank_delivery_gauge_reviews enable row level security;

-- Keep old deliveries (without a review row) unchanged. Only newly submitted pending/rejected
-- deliveries are excluded until a company owner/director approves the physical gauge.
create or replace function public.calculate_tank_book_stock(p_tank_id uuid)
returns numeric(16,2) language plpgsql security definer set search_path=public,pg_temp as $$
declare v_tank public.station_tanks%rowtype; v_delivered numeric(16,2); v_sold numeric(16,2); v_adjustments numeric(16,2);
begin
 select * into v_tank from public.station_tanks where id=p_tank_id;
 if not found then raise exception 'TANK_NOT_FOUND'; end if;
 if v_tank.unit_of_measure is distinct from 'litre' then return null; end if;
 select coalesce(sum(case when rc.id is not null then rc.actual_quantity else d.quantity_litres end),0) into v_delivered
 from public.tank_deliveries d left join public.tank_delivery_gauge_reviews g on g.delivery_id=d.id
 left join public.delivery_receipt_checks rc on rc.delivery_id=d.id
 where d.tank_id=p_tank_id and (g.id is null or g.status='approved');
 select coalesce(sum(r.litres_sold),0) into v_sold from public.nozzle_meter_readings r join public.pump_nozzles n on n.id=r.nozzle_id and n.station_id=r.station_id where n.tank_id=p_tank_id and r.station_id=v_tank.station_id and r.status='approved';
 select coalesce(sum(case when movement_type='adjustment_in' then quantity_litres else -quantity_litres end),0) into v_adjustments from public.tank_stock_movements where tank_id=p_tank_id and station_id=v_tank.station_id;
 return round(coalesce(v_tank.opening_stock_litres,0)+v_delivered-v_sold+v_adjustments,2);
end $$;
revoke all on function public.calculate_tank_book_stock(uuid) from public,anon,authenticated;
grant execute on function public.calculate_tank_book_stock(uuid) to service_role;

create or replace function public.calculate_station_tank_book_stock_units(p_tank_id uuid)
returns numeric(16,2) language plpgsql security definer set search_path=public,pg_temp as $$
declare v_tank public.station_tanks%rowtype; v_delivered numeric(16,2); v_sold numeric(16,2); v_adjustments numeric(16,2);
begin
 select * into v_tank from public.station_tanks where id=p_tank_id and status='active';
 if not found then raise exception 'ACTIVE_TANK_NOT_FOUND'; end if;
 select coalesce(sum(case when rc.id is not null then rc.actual_quantity else d.quantity_units end),0) into v_delivered from public.tank_deliveries d
 left join public.tank_delivery_gauge_reviews g on g.delivery_id=d.id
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
returns table(tank_id uuid,unit_of_measure text,book_stock_units numeric(16,2))
language sql security definer set search_path=public,pg_temp as $$
 select t.id,t.unit_of_measure,public.calculate_station_tank_book_stock_units(t.id)
 from public.station_tanks t where t.station_id=p_station_id and t.status='active' order by t.name;
$$;
revoke all on function public.get_station_tank_stock_positions(uuid) from public,anon,authenticated;
grant execute on function public.get_station_tank_stock_positions(uuid) to service_role;

create or replace function public.record_delivery_with_gauge(
 p_station_id uuid,p_tank_id uuid,p_supplier_name text,p_delivery_reference text,
 p_quantity_units numeric,p_unit_cost_per_unit numeric,p_delivered_at timestamptz,
 p_notes text,p_submitted_by uuid,p_measured_stock_units numeric,
 p_measurement_method text,p_gauge_notes text
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_tank public.station_tanks%rowtype; v_company uuid; v_before numeric(16,3); v_expected numeric(16,3); v_delivery public.tank_deliveries%rowtype; v_review public.tank_delivery_gauge_reviews%rowtype;
begin
 if p_quantity_units is null or p_quantity_units<=0 or p_unit_cost_per_unit is null or p_unit_cost_per_unit<0 or p_measured_stock_units is null or p_measured_stock_units<0 then raise exception 'INVALID_DELIVERY_OR_GAUGE_VALUE'; end if;
 if length(trim(coalesce(p_supplier_name,''))) not between 2 and 160 or length(trim(coalesce(p_delivery_reference,''))) not between 1 and 100 then raise exception 'INVALID_DELIVERY_REFERENCE'; end if;
 if p_measurement_method not in ('dip_stick','manual_estimate','electronic_gauge','weigh_scale') then raise exception 'INVALID_MEASUREMENT_METHOD'; end if;
 select t,s.company_id into v_tank,v_company from public.station_tanks t join public.stations s on s.id=t.station_id where t.id=p_tank_id and t.station_id=p_station_id and t.status='active' for update of t;
 if not found then raise exception 'ACTIVE_TANK_NOT_FOUND'; end if;
 if p_measured_stock_units>v_tank.capacity_units then raise exception 'MEASURED_STOCK_EXCEEDS_CAPACITY'; end if;
 v_before:=public.calculate_station_tank_book_stock_units(p_tank_id);
 if v_before<0 then raise exception 'NEGATIVE_BOOK_STOCK_REQUIRES_RECONCILIATION'; end if;
 v_expected:=round(v_before+p_quantity_units,3);
 if v_expected>v_tank.capacity_units then raise exception 'TANK_CAPACITY_EXCEEDED'; end if;
 insert into public.tank_deliveries(station_id,tank_id,supplier_name,delivery_reference,quantity_litres,unit_cost_per_litre,unit_of_measure,quantity_units,unit_cost_per_unit,delivered_at,entered_by,notes)
 values(p_station_id,p_tank_id,trim(p_supplier_name),trim(p_delivery_reference),case when v_tank.unit_of_measure='litre' then p_quantity_units else null end,case when v_tank.unit_of_measure='litre' then p_unit_cost_per_unit else null end,v_tank.unit_of_measure,p_quantity_units,p_unit_cost_per_unit,coalesce(p_delivered_at,now()),p_submitted_by,nullif(trim(p_notes),'')) returning * into v_delivery;
 insert into public.tank_delivery_gauge_reviews(company_id,station_id,tank_id,delivery_id,unit_of_measure,expected_stock_units,measured_stock_units,measurement_method,submitted_by,submission_notes)
 values(v_company,p_station_id,p_tank_id,v_delivery.id,v_tank.unit_of_measure,v_expected,p_measured_stock_units,p_measurement_method,p_submitted_by,nullif(trim(p_gauge_notes),'')) returning * into v_review;
 return jsonb_build_object('delivery',to_jsonb(v_delivery),'gaugeReview',to_jsonb(v_review),'previousBookStock',v_before,'expectedStock',v_expected,'variance',round(p_measured_stock_units-v_expected,3));
exception when unique_violation then raise exception 'DUPLICATE_DELIVERY_REFERENCE';
end $$;
revoke all on function public.record_delivery_with_gauge(uuid,uuid,text,text,numeric,numeric,timestamptz,text,uuid,numeric,text,text) from public,anon,authenticated;
grant execute on function public.record_delivery_with_gauge(uuid,uuid,text,text,numeric,numeric,timestamptz,text,uuid,numeric,text,text) to service_role;

create or replace function public.review_tank_delivery_gauge(p_review_id uuid,p_reviewer uuid,p_approve boolean,p_note text default null)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_review public.tank_delivery_gauge_reviews%rowtype; v_is_owner boolean;
begin
 select * into v_review from public.tank_delivery_gauge_reviews where id=p_review_id for update;
 if not found then raise exception 'DELIVERY_GAUGE_REVIEW_NOT_FOUND'; end if;
 select exists(select 1 from public.company_members where company_id=v_review.company_id and user_id=p_reviewer and status='active' and role in ('COMPANY_OWNER','COMPANY_ADMIN')) into v_is_owner;
 if not v_is_owner then raise exception 'COMPANY_OWNER_APPROVAL_REQUIRED'; end if;
 if v_review.status<>'pending' then raise exception 'DELIVERY_GAUGE_ALREADY_REVIEWED'; end if;
 if v_review.submitted_by=p_reviewer then raise exception 'SELF_APPROVAL_NOT_ALLOWED'; end if;
 if (not p_approve or abs(v_review.variance_units)>0.001) and length(trim(coalesce(p_note,'')))<5 then raise exception 'REVIEW_EXPLANATION_REQUIRED'; end if;
 update public.tank_delivery_gauge_reviews set status=case when p_approve then 'approved' else 'rejected' end,reviewed_by=p_reviewer,reviewed_at=now(),review_note=nullif(trim(p_note),'') where id=p_review_id returning * into v_review;
 return to_jsonb(v_review);
end $$;
revoke all on function public.review_tank_delivery_gauge(uuid,uuid,boolean,text) from public,anon,authenticated;
grant execute on function public.review_tank_delivery_gauge(uuid,uuid,boolean,text) to service_role;

-- Physical stock checks now compare against only approved delivery movements.
create or replace function public.record_tank_stock_check(
 p_station_id uuid,p_tank_id uuid,p_measured_stock_litres numeric,p_measured_by uuid,
 p_measurement_method text default 'dip_stick',p_notes text default null
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_tank public.station_tanks%rowtype; v_book numeric(14,2); v_row public.tank_stock_checks%rowtype;
begin
 if p_measured_stock_litres is null or p_measured_stock_litres<0 then raise exception 'INVALID_MEASURED_STOCK'; end if;
 if p_measurement_method not in ('dip_stick','electronic_gauge','manual_estimate') then raise exception 'INVALID_MEASUREMENT_METHOD'; end if;
 select * into v_tank from public.station_tanks where id=p_tank_id and station_id=p_station_id and status='active' for update;
 if not found then raise exception 'ACTIVE_TANK_NOT_FOUND'; end if;
 if v_tank.unit_of_measure is distinct from 'litre' then raise exception 'FUEL_UNIT_MISMATCH_USE_KG_WORKFLOW'; end if;
 if p_measured_stock_litres>v_tank.capacity_litres then raise exception 'MEASURED_STOCK_EXCEEDS_CAPACITY'; end if;
 v_book:=public.calculate_tank_book_stock(p_tank_id);
 insert into public.tank_stock_checks(station_id,tank_id,book_stock_litres,measured_stock_litres,measurement_method,measured_by,notes)
 values(p_station_id,p_tank_id,v_book,p_measured_stock_litres,p_measurement_method,p_measured_by,left(p_notes,1000)) returning * into v_row;
 return to_jsonb(v_row);
end $$;
revoke all on function public.record_tank_stock_check(uuid,uuid,numeric,uuid,text,text) from public,anon,authenticated;
grant execute on function public.record_tank_stock_check(uuid,uuid,numeric,uuid,text,text) to service_role;

create or replace function public.record_kg_tank_stock_check(
 p_station_id uuid,p_tank_id uuid,p_measured_stock_kg numeric,p_measured_by uuid,
 p_measurement_method text default 'manual_estimate',p_notes text default null
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_tank public.station_tanks%rowtype; v_book numeric(14,2); v_row public.kg_tank_stock_checks%rowtype;
begin
 if p_measured_stock_kg is null or p_measured_stock_kg<0 then raise exception 'INVALID_MEASURED_STOCK'; end if;
 if p_measurement_method not in ('manual_estimate','weigh_scale','electronic_gauge') then raise exception 'INVALID_MEASUREMENT_METHOD'; end if;
 select * into v_tank from public.station_tanks where id=p_tank_id and station_id=p_station_id and status='active' for update;
 if not found then raise exception 'ACTIVE_TANK_NOT_FOUND'; end if;
 if v_tank.unit_of_measure is distinct from 'kg' then raise exception 'FUEL_UNIT_MISMATCH_USE_LITRE_WORKFLOW'; end if;
 if p_measured_stock_kg>v_tank.capacity_units then raise exception 'MEASURED_STOCK_EXCEEDS_CAPACITY'; end if;
 v_book:=public.calculate_station_tank_book_stock_units(p_tank_id);
 insert into public.kg_tank_stock_checks(station_id,tank_id,book_stock_kg,measured_stock_kg,measurement_method,measured_by,notes)
 values(p_station_id,p_tank_id,v_book,p_measured_stock_kg,p_measurement_method,p_measured_by,left(p_notes,1000)) returning * into v_row;
 return to_jsonb(v_row);
end $$;
revoke all on function public.record_kg_tank_stock_check(uuid,uuid,numeric,uuid,text,text) from public,anon,authenticated;
grant execute on function public.record_kg_tank_stock_check(uuid,uuid,numeric,uuid,text,text) to service_role;

-- Branch-specific selling prices: no new meter sale can choose an arbitrary price.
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

-- Seed branch price baselines from the latest approved nozzle reading; otherwise use the
-- company's configured product default. This preserves historical sale prices unchanged.
insert into public.station_fuel_prices(company_id,station_id,product_id,unit_of_measure,approved_price_per_unit)
select s.company_id,s.id,p.id,p.unit_of_measure,
 coalesce((select case when p.unit_of_measure='kg' then kr.price_per_kg else lr.price_per_litre end
   from public.pump_nozzles n
   left join lateral (select r.price_per_litre from public.nozzle_meter_readings r where r.nozzle_id=n.id and r.station_id=n.station_id and r.status='approved' order by r.recorded_at desc limit 1) lr on true
   left join lateral (select r.price_per_kg from public.kg_nozzle_meter_readings r where r.nozzle_id=n.id and r.station_id=n.station_id and r.status='approved' order by r.recorded_at desc limit 1) kr on true
   where n.station_id=s.id and n.product_id=p.id order by n.created_at limit 1),p.default_price_per_unit)
from public.stations s join public.fuel_products p on p.company_id=s.company_id and p.status='active'
on conflict(station_id,product_id) do nothing;

create or replace function public.request_station_fuel_price_change(
 p_station_id uuid,p_product_id uuid,p_proposed_price numeric,p_reason text,p_submitted_by uuid
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_station public.stations%rowtype; v_product public.fuel_products%rowtype; v_price public.station_fuel_prices%rowtype; v_request public.fuel_price_change_requests%rowtype; v_authorized boolean;
begin
 if p_proposed_price is null or p_proposed_price<0 or length(trim(coalesce(p_reason,'')))<5 then raise exception 'INVALID_PRICE_REQUEST'; end if;
 select * into v_station from public.stations where id=p_station_id;
 if not found then raise exception 'STATION_NOT_FOUND'; end if;
 select * into v_product from public.fuel_products where id=p_product_id and company_id=v_station.company_id and status='active';
 if not found then raise exception 'FUEL_PRODUCT_NOT_FOUND'; end if;
 select exists(select 1 from public.company_members where company_id=v_station.company_id and user_id=p_submitted_by and status='active' and role in ('COMPANY_OWNER','COMPANY_ADMIN')) or exists(select 1 from public.station_members where station_id=p_station_id and user_id=p_submitted_by and role='STATION_MANAGER' and status='active') into v_authorized;
 if not v_authorized then raise exception 'MANAGER_OR_OWNER_REQUIRED'; end if;
 select * into v_price from public.station_fuel_prices where station_id=p_station_id and product_id=p_product_id for update;
 if not found then raise exception 'APPROVED_FUEL_PRICE_NOT_CONFIGURED'; end if;
 if round(p_proposed_price,2)=round(v_price.approved_price_per_unit,2) then raise exception 'PRICE_UNCHANGED'; end if;
 insert into public.fuel_price_change_requests(company_id,station_id,product_id,previous_price_per_unit,proposed_price_per_unit,unit_of_measure,reason,submitted_by)
 values(v_station.company_id,p_station_id,p_product_id,v_price.approved_price_per_unit,p_proposed_price,v_product.unit_of_measure,trim(p_reason),p_submitted_by) returning * into v_request;
 return to_jsonb(v_request);
exception when unique_violation then raise exception 'PRICE_CHANGE_ALREADY_PENDING';
end $$;
revoke all on function public.request_station_fuel_price_change(uuid,uuid,numeric,text,uuid) from public,anon,authenticated;
grant execute on function public.request_station_fuel_price_change(uuid,uuid,numeric,text,uuid) to service_role;

create or replace function public.review_station_fuel_price_change(p_request_id uuid,p_reviewer uuid,p_approve boolean,p_note text default null)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_req public.fuel_price_change_requests%rowtype; v_owner boolean;
begin
 select * into v_req from public.fuel_price_change_requests where id=p_request_id for update;
 if not found then raise exception 'PRICE_REQUEST_NOT_FOUND'; end if;
 select exists(select 1 from public.company_members where company_id=v_req.company_id and user_id=p_reviewer and status='active' and role in ('COMPANY_OWNER','COMPANY_ADMIN')) into v_owner;
 if not v_owner then raise exception 'COMPANY_OWNER_APPROVAL_REQUIRED'; end if;
 if v_req.status<>'pending' then raise exception 'PRICE_REQUEST_ALREADY_REVIEWED'; end if;
 if v_req.submitted_by=p_reviewer then raise exception 'SELF_APPROVAL_NOT_ALLOWED'; end if;
 if not p_approve and length(trim(coalesce(p_note,'')))<5 then raise exception 'REVIEW_EXPLANATION_REQUIRED'; end if;
 update public.fuel_price_change_requests set status=case when p_approve then 'approved' else 'rejected' end,reviewed_by=p_reviewer,reviewed_at=now(),review_note=nullif(trim(p_note),'') where id=p_request_id returning * into v_req;
 if p_approve then
   update public.station_fuel_prices set approved_price_per_unit=v_req.proposed_price_per_unit,effective_at=now(),updated_by=p_reviewer,updated_at=now()
   where station_id=v_req.station_id and product_id=v_req.product_id;
 end if;
 return to_jsonb(v_req);
end $$;
revoke all on function public.review_station_fuel_price_change(uuid,uuid,boolean,text) from public,anon,authenticated;
grant execute on function public.review_station_fuel_price_change(uuid,uuid,boolean,text) to service_role;

-- Keep stock-adjustment reviews and kg delivery capacity checks on the same approved ledger.
create or replace function public.review_stock_adjustment(p_request_id uuid,p_reviewer uuid,p_approve boolean,p_note text default null)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_req public.stock_adjustment_requests%rowtype; v_tank public.station_tanks%rowtype; v_book numeric(14,2); v_next numeric(14,2);
begin
 select * into v_req from public.stock_adjustment_requests where id=p_request_id for update;
 if not found then raise exception 'ADJUSTMENT_NOT_FOUND'; end if;
 if v_req.status<>'pending' then raise exception 'ADJUSTMENT_ALREADY_REVIEWED'; end if;
 if v_req.requested_by=p_reviewer then raise exception 'SELF_APPROVAL_NOT_ALLOWED'; end if;
 if not p_approve then update public.stock_adjustment_requests set status='rejected',reviewed_by=p_reviewer,reviewed_at=now(),review_note=left(coalesce(p_note,''),1000) where id=p_request_id returning * into v_req; return to_jsonb(v_req); end if;
 select * into v_tank from public.station_tanks where id=v_req.tank_id and station_id=v_req.station_id for update;
 if not found then raise exception 'TANK_NOT_FOUND'; end if;
 v_book:=public.calculate_tank_book_stock(v_tank.id);
 v_next:=v_book+v_req.quantity_delta_litres;
 if v_next<0 then raise exception 'ADJUSTMENT_NEGATIVE_STOCK'; end if;
 if v_next>v_tank.capacity_litres then raise exception 'ADJUSTMENT_EXCEEDS_CAPACITY'; end if;
 insert into public.tank_stock_movements(station_id,tank_id,movement_type,quantity_litres,adjustment_request_id,created_by)
 values(v_req.station_id,v_req.tank_id,case when v_req.quantity_delta_litres>0 then 'adjustment_in' else 'adjustment_out' end,abs(v_req.quantity_delta_litres),v_req.id,p_reviewer);
 update public.stock_adjustment_requests set status='approved',reviewed_by=p_reviewer,reviewed_at=now(),review_note=left(coalesce(p_note,''),1000) where id=p_request_id returning * into v_req;
 return to_jsonb(v_req);
end $$;
revoke all on function public.review_stock_adjustment(uuid,uuid,boolean,text) from public,anon,authenticated;
grant execute on function public.review_stock_adjustment(uuid,uuid,boolean,text) to service_role;

create or replace function public.review_kg_stock_adjustment(p_request_id uuid,p_reviewer uuid,p_approve boolean,p_note text default null)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_req public.kg_stock_adjustment_requests%rowtype; v_tank public.station_tanks%rowtype; v_book numeric(14,2); v_next numeric(14,2);
begin
 select * into v_req from public.kg_stock_adjustment_requests where id=p_request_id for update;
 if not found then raise exception 'KG_ADJUSTMENT_NOT_FOUND'; end if;
 if v_req.status<>'pending' then raise exception 'KG_ADJUSTMENT_ALREADY_REVIEWED'; end if;
 if v_req.requested_by=p_reviewer then raise exception 'SELF_APPROVAL_NOT_ALLOWED'; end if;
 select * into v_tank from public.station_tanks where id=v_req.tank_id and station_id=v_req.station_id and status='active' for update;
 if not found then raise exception 'TANK_NOT_FOUND'; end if;
 if v_tank.unit_of_measure is distinct from 'kg' then raise exception 'FUEL_UNIT_MISMATCH'; end if;
 if not p_approve then update public.kg_stock_adjustment_requests set status='rejected',reviewed_by=p_reviewer,reviewed_at=now(),review_note=left(coalesce(p_note,''),1000) where id=p_request_id returning * into v_req; return to_jsonb(v_req); end if;
 v_book:=public.calculate_station_tank_book_stock_units(v_tank.id);
 v_next:=v_book+v_req.quantity_delta_kg;
 if v_next<0 then raise exception 'ADJUSTMENT_NEGATIVE_STOCK'; end if;
 if v_next>v_tank.capacity_units then raise exception 'ADJUSTMENT_EXCEEDS_CAPACITY'; end if;
 insert into public.kg_tank_stock_movements(station_id,tank_id,movement_type,quantity_kg,adjustment_request_id,created_by)
 values(v_req.station_id,v_req.tank_id,case when v_req.quantity_delta_kg>0 then 'adjustment_in' else 'adjustment_out' end,abs(v_req.quantity_delta_kg),v_req.id,p_reviewer);
 update public.kg_stock_adjustment_requests set status='approved',reviewed_by=p_reviewer,reviewed_at=now(),review_note=left(coalesce(p_note,''),1000) where id=p_request_id returning * into v_req;
 return to_jsonb(v_req);
end $$;
revoke all on function public.review_kg_stock_adjustment(uuid,uuid,boolean,text) from public,anon,authenticated;
grant execute on function public.review_kg_stock_adjustment(uuid,uuid,boolean,text) to service_role;

create or replace function public.guard_unit_aware_tank_delivery_capacity() returns trigger language plpgsql as $$
declare v_capacity numeric; v_opening numeric; v_unit text; v_prior_deliveries numeric; v_kg_sold numeric; v_book numeric;
begin
 select capacity_units,opening_stock_units,unit_of_measure into v_capacity,v_opening,v_unit from public.station_tanks where id=new.tank_id and station_id=new.station_id for update;
 if v_unit='kg' then
  select coalesce(sum(case when rc.id is not null then rc.actual_quantity else d.quantity_units end),0) into v_prior_deliveries from public.tank_deliveries d
   left join public.tank_delivery_gauge_reviews g on g.delivery_id=d.id
   left join public.delivery_receipt_checks rc on rc.delivery_id=d.id
   where d.tank_id=new.tank_id and d.station_id=new.station_id and d.id is distinct from new.id and (g.id is null or g.status='approved');
  select coalesce(sum(r.kg_sold),0) into v_kg_sold from public.kg_nozzle_meter_readings r join public.pump_nozzles n on n.id=r.nozzle_id and n.station_id=r.station_id where n.tank_id=new.tank_id and r.station_id=new.station_id and r.status='approved';
  select coalesce(sum(case when movement_type='adjustment_in' then quantity_kg else -quantity_kg end),0) into v_book from public.kg_tank_stock_movements where tank_id=new.tank_id and station_id=new.station_id;
  v_book:=coalesce(v_opening,0)+v_prior_deliveries-v_kg_sold+coalesce(v_book,0);
  if v_book+new.quantity_units>v_capacity then raise exception 'TANK_CAPACITY_EXCEEDED'; end if;
  if v_book<0 then raise exception 'NEGATIVE_BOOK_STOCK_REQUIRES_RECONCILIATION'; end if;
 end if;
 return new;
end $$;

create or replace function public.resubmit_tank_delivery_gauge(
 p_review_id uuid,p_submitted_by uuid,p_measured_stock_units numeric,p_measurement_method text,p_notes text default null
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_review public.tank_delivery_gauge_reviews%rowtype; v_delivery public.tank_deliveries%rowtype; v_tank public.station_tanks%rowtype; v_authorized boolean; v_expected numeric(16,3);
begin
 if p_measured_stock_units is null or p_measured_stock_units<0 then raise exception 'INVALID_MEASURED_STOCK'; end if;
 if p_measurement_method not in ('dip_stick','manual_estimate','electronic_gauge','weigh_scale') then raise exception 'INVALID_MEASUREMENT_METHOD'; end if;
 select * into v_review from public.tank_delivery_gauge_reviews where id=p_review_id for update;
 if not found then raise exception 'DELIVERY_GAUGE_REVIEW_NOT_FOUND'; end if;
 if v_review.status<>'rejected' then raise exception 'DELIVERY_GAUGE_NOT_REJECTED'; end if;
 select exists(select 1 from public.company_members where company_id=v_review.company_id and user_id=p_submitted_by and status='active' and role in ('COMPANY_OWNER','COMPANY_ADMIN')) or exists(select 1 from public.station_members where station_id=v_review.station_id and user_id=p_submitted_by and role='STATION_MANAGER' and status='active') into v_authorized;
 if not v_authorized then raise exception 'MANAGER_OR_OWNER_REQUIRED'; end if;
 select * into v_delivery from public.tank_deliveries where id=v_review.delivery_id and station_id=v_review.station_id;
 select * into v_tank from public.station_tanks where id=v_review.tank_id and station_id=v_review.station_id and status='active' for update;
 if not found or v_delivery.id is null then raise exception 'ACTIVE_TANK_NOT_FOUND'; end if;
 if p_measured_stock_units>v_tank.capacity_units then raise exception 'MEASURED_STOCK_EXCEEDS_CAPACITY'; end if;
 v_expected:=public.calculate_station_tank_book_stock_units(v_tank.id)+v_delivery.quantity_units;
 if v_expected>v_tank.capacity_units then raise exception 'TANK_CAPACITY_EXCEEDED'; end if;
 update public.tank_delivery_gauge_reviews set expected_stock_units=v_expected,measured_stock_units=p_measured_stock_units,measurement_method=p_measurement_method,status='pending',submitted_by=p_submitted_by,submitted_at=now(),reviewed_by=null,reviewed_at=null,review_note=null,submission_notes=nullif(trim(p_notes),'') where id=p_review_id returning * into v_review;
 return to_jsonb(v_review);
end $$;
revoke all on function public.resubmit_tank_delivery_gauge(uuid,uuid,numeric,text,text) from public,anon,authenticated;
grant execute on function public.resubmit_tank_delivery_gauge(uuid,uuid,numeric,text,text) to service_role;

-- Keep the branch-price catalogue complete when new products or branches are created.
create or replace function public.seed_station_prices_for_new_station()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
begin
 insert into public.station_fuel_prices(company_id,station_id,product_id,unit_of_measure,approved_price_per_unit)
 select new.company_id,new.id,p.id,p.unit_of_measure,p.default_price_per_unit
 from public.fuel_products p where p.company_id=new.company_id and p.status='active'
 on conflict(station_id,product_id) do nothing;
 return new;
end $$;
create or replace function public.seed_station_prices_for_new_product()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
begin
 insert into public.station_fuel_prices(company_id,station_id,product_id,unit_of_measure,approved_price_per_unit)
 select new.company_id,s.id,new.id,new.unit_of_measure,new.default_price_per_unit
 from public.stations s where s.company_id=new.company_id
 on conflict(station_id,product_id) do nothing;
 return new;
end $$;
drop trigger if exists stations_seed_fuel_prices on public.stations;
create trigger stations_seed_fuel_prices after insert on public.stations for each row execute function public.seed_station_prices_for_new_station();
drop trigger if exists fuel_products_seed_station_prices on public.fuel_products;
create trigger fuel_products_seed_station_prices after insert or update of status on public.fuel_products for each row execute function public.seed_station_prices_for_new_product();

-- Persist discrepancy cases and notify branch managers plus company owners/directors.
create or replace function public.alert_tank_delivery_gauge_variance()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
declare v_delivery public.tank_deliveries%rowtype; v_station_name text; v_severity text; v_fingerprint text;
begin
 select * into v_delivery from public.tank_deliveries where id=new.delivery_id;
 select name into v_station_name from public.stations where id=new.station_id;
 if abs(new.variance_units)<=0.001 then
   update public.operational_anomaly_cases set status='acknowledged',description='A corrected physical tank gauge now matches the expected balance. The delivery still requires owner/director approval before entering official stock.',next_escalation_at=null,updated_at=now() where station_id=new.station_id and fingerprint='tank_delivery_gauge_variance:'||new.delivery_id::text and status='open';
   insert into public.notification_inbox(user_id,company_id,station_id,fingerprint,title,message,severity,notification_type,action_path)
   select cm.user_id,new.company_id,new.station_id,'delivery-gauge-review:'||new.id::text||':'||cm.user_id::text,'Delivery gauge approval required',coalesce(v_station_name,'Branch')||' submitted delivery '||coalesce(v_delivery.delivery_reference,'unknown')||'. Expected and measured tank balances match ('||new.expected_stock_units||' '||new.unit_of_measure||'). Review and approve the delivery before it enters official stock.','info','delivery_gauge_approval','/inventory'
   from public.company_members cm where cm.company_id=new.company_id and cm.status='active' and cm.role in ('COMPANY_OWNER','COMPANY_ADMIN')
   on conflict(user_id,fingerprint) do update set message=excluded.message,read_at=null,created_at=now();
   return new;
 end if;
 v_severity:=case when new.variance_units<0 then 'critical' else 'warning' end;
 v_fingerprint:='tank_delivery_gauge_variance:'||new.delivery_id::text;
 insert into public.operational_anomaly_cases(company_id,station_id,fingerprint,anomaly_type,severity,title,description,source_table,source_id,status,next_escalation_at,updated_at)
 values(new.company_id,new.station_id,v_fingerprint,'tank_delivery_gauge_variance',v_severity,'Post-delivery tank-gauge discrepancy',coalesce(v_station_name,'Branch')||' · delivery '||coalesce(v_delivery.delivery_reference,'unknown')||': expected tank balance '||new.expected_stock_units||' '||new.unit_of_measure||', physical gauge '||new.measured_stock_units||' '||new.unit_of_measure||', variance '||new.variance_units||' '||new.unit_of_measure||'. Owner/director review and an explanation are required.', 'tank_delivery_gauge_reviews',new.id,'open',now()+interval '1 hour',now())
 on conflict(station_id,fingerprint) do update set severity=excluded.severity,title=excluded.title,description=excluded.description,source_id=excluded.source_id,status='open',occurrence_count=operational_anomaly_cases.occurrence_count+1,last_seen_at=now(),next_escalation_at=now()+interval '1 hour',updated_at=now();
 insert into public.notification_inbox(user_id,company_id,station_id,fingerprint,title,message,severity,notification_type,action_path)
 select recipients.user_id,new.company_id,new.station_id,'tank-gauge-variance:'||new.delivery_id::text||':'||recipients.user_id::text,'Post-delivery tank-gauge discrepancy',coalesce(v_station_name,'Branch')||' has a delivery gauge variance of '||new.variance_units||' '||new.unit_of_measure||'. Expected '||new.expected_stock_units||'; measured '||new.measured_stock_units||'. Review the delivery before approving stock.',case when new.variance_units<0 then 'critical' else 'warning' end,'operational_anomaly','/inventory'
 from (
   select user_id from public.company_members where company_id=new.company_id and status='active' and role in ('COMPANY_OWNER','COMPANY_ADMIN')
   union select user_id from public.station_members where station_id=new.station_id and status='active' and role='STATION_MANAGER'
 ) recipients
 on conflict(user_id,fingerprint) do update set title=excluded.title,message=excluded.message,severity=excluded.severity,read_at=null,created_at=now();
 return new;
end $$;
drop trigger if exists tank_delivery_gauge_variance_alert on public.tank_delivery_gauge_reviews;
create trigger tank_delivery_gauge_variance_alert after insert or update of expected_stock_units,measured_stock_units on public.tank_delivery_gauge_reviews for each row execute function public.alert_tank_delivery_gauge_variance();

-- Notify owners when a manager requests a new price and notify the requester of the decision.
create or replace function public.notify_fuel_price_change()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
declare v_product_name text; v_station_name text; v_message text;
begin
 select name into v_product_name from public.fuel_products where id=new.product_id;
 select name into v_station_name from public.stations where id=new.station_id;
 if tg_op='INSERT' then
   v_message:=coalesce(v_station_name,'Branch')||' manager requested a new '||coalesce(v_product_name,'fuel')||' price: '||new.previous_price_per_unit||' → '||new.proposed_price_per_unit||' per '||new.unit_of_measure||'. Reason: '||new.reason;
   insert into public.notification_inbox(user_id,company_id,station_id,fingerprint,title,message,severity,notification_type,action_path)
   select cm.user_id,new.company_id,new.station_id,'fuel-price-request:'||new.id::text||':'||cm.user_id::text,'Fuel price approval required',v_message,'warning','fuel_price_approval','/inventory'
   from public.company_members cm where cm.company_id=new.company_id and cm.status='active' and cm.role in ('COMPANY_OWNER','COMPANY_ADMIN')
   on conflict(user_id,fingerprint) do update set message=excluded.message,severity=excluded.severity,read_at=null,created_at=now();
 elsif old.status='pending' and new.status in ('approved','rejected') then
   v_message:=case when new.status='approved' then 'Your requested '||coalesce(v_product_name,'fuel')||' price was approved and is now active for subsequent meter readings.' else 'Your requested '||coalesce(v_product_name,'fuel')||' price was rejected. Reason: '||coalesce(new.review_note,'Contact the company owner/director.') end;
   insert into public.notification_inbox(user_id,company_id,station_id,fingerprint,title,message,severity,notification_type,action_path)
   values(new.submitted_by,new.company_id,new.station_id,'fuel-price-decision:'||new.id::text,'Fuel price request '||new.status,v_message,case when new.status='approved' then 'success' else 'warning' end,'fuel_price_approval','/inventory')
   on conflict(user_id,fingerprint) do update set message=excluded.message,severity=excluded.severity,read_at=null,created_at=now();
 end if;
 return new;
end $$;
drop trigger if exists fuel_price_change_notifications on public.fuel_price_change_requests;
create trigger fuel_price_change_notifications after insert or update of status on public.fuel_price_change_requests for each row execute function public.notify_fuel_price_change();
