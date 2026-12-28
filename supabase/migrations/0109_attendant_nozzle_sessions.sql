-- HySmart Station v2.46.0: attendant-owned physical nozzle sessions.
-- Additive: preserves cashier shifts, approved meter ledger and collection reconciliation.
create table if not exists public.nozzle_sessions (
  id uuid primary key default gen_random_uuid(),
  station_id uuid not null references public.stations(id) on delete cascade,
  cash_shift_id uuid not null references public.station_cash_shifts(id) on delete restrict,
  nozzle_id uuid not null,
  attendant_id uuid not null references auth.users(id),
  unit_of_measure text not null check (unit_of_measure in ('litre','kg')),
  opening_id uuid not null references public.shift_meter_openings(id) on delete restrict,
  closing_reading_id uuid,
  status text not null default 'opening_pending'
    check (status in ('opening_pending','active','closing_pending','completed','opening_rejected')),
  claimed_at timestamptz not null default now(),
  completed_at timestamptz,
  updated_at timestamptz not null default now(),
  foreign key(station_id,nozzle_id) references public.pump_nozzles(station_id,id)
);
alter table public.nozzle_sessions alter column opening_id drop not null;
alter table public.shift_meter_openings
  add column if not exists nozzle_session_id uuid references public.nozzle_sessions(id) on delete restrict;
-- Legacy manager-roster openings remain unique per shift/nozzle. Session openings
-- are unique per session so a nozzle can be reused after an approved checkout.
drop index if exists public.one_active_shift_opening_per_nozzle;
create unique index if not exists one_active_legacy_shift_opening_per_nozzle
  on public.shift_meter_openings(cash_shift_id,nozzle_id)
  where status in ('pending','approved') and nozzle_session_id is null;
create unique index if not exists one_active_opening_per_nozzle_session
  on public.shift_meter_openings(nozzle_session_id)
  where nozzle_session_id is not null and status in ('pending','approved');

create unique index if not exists nozzle_sessions_one_live_owner_per_nozzle
  on public.nozzle_sessions(station_id,nozzle_id)
  where status in ('opening_pending','active','closing_pending');
create unique index if not exists nozzle_sessions_one_live_session_per_attendant
  on public.nozzle_sessions(station_id,attendant_id)
  where status in ('opening_pending','active','closing_pending');
create index if not exists nozzle_sessions_attendant_history
  on public.nozzle_sessions(station_id,attendant_id,claimed_at desc);
create index if not exists nozzle_sessions_station_status
  on public.nozzle_sessions(station_id,status,claimed_at desc);
alter table public.nozzle_sessions enable row level security;

-- The claim and opening submission are one transaction. The nozzle row lock plus
-- partial unique index prevents two attendants from claiming the same physical nozzle.
create or replace function public.claim_nozzle_session(
  p_station_id uuid,p_cash_shift_id uuid,p_nozzle_id uuid,p_attendant_id uuid,
  p_opening_meter numeric,p_notes text default null
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
  v_shift public.station_cash_shifts%rowtype;
  v_nozzle public.pump_nozzles%rowtype;
  v_unit text;
  v_opening public.shift_meter_openings%rowtype;
  v_session public.nozzle_sessions%rowtype;
begin
  if exists(select 1 from public.nozzle_sessions s where s.station_id=p_station_id
    and s.attendant_id=p_attendant_id and s.status in ('opening_pending','active','closing_pending')) then
    raise exception 'ATTENDANT_SESSION_ALREADY_ACTIVE';
  end if;
  select * into v_shift from public.station_cash_shifts
   where id=p_cash_shift_id and station_id=p_station_id
     and cashier_user_id=p_attendant_id and status='open' for update;
  if not found then raise exception 'OPEN_CASH_SHIFT_REQUIRED'; end if;

  select n.* into v_nozzle from public.pump_nozzles n
   join public.station_pumps p on p.id=n.pump_id and p.station_id=n.station_id
   where n.id=p_nozzle_id and n.station_id=p_station_id
     and n.status='active' and p.status='active' for update of n;
  if not found then raise exception 'ACTIVE_NOZZLE_NOT_FOUND'; end if;

  select t.unit_of_measure into v_unit
   from public.station_tanks t where t.id=v_nozzle.tank_id and t.station_id=p_station_id and t.status='active';
  if v_unit is null or v_unit not in ('litre','kg') then raise exception 'INVALID_NOZZLE_FUEL_UNIT'; end if;
  if (v_unit='kg' and p_opening_meter < v_nozzle.last_meter_kg)
     or (v_unit='litre' and p_opening_meter < v_nozzle.last_meter_litres) then
    raise exception 'METER_ROLLBACK';
  end if;

  insert into public.nozzle_sessions(
    station_id,cash_shift_id,nozzle_id,attendant_id,unit_of_measure,opening_id,status
  ) values (
    p_station_id,p_cash_shift_id,p_nozzle_id,p_attendant_id,v_unit,null,'opening_pending'
  ) returning * into v_session;

  insert into public.shift_meter_openings(
    station_id,cash_shift_id,nozzle_id,unit_of_measure,opening_meter,
    submitted_by,submission_notes,nozzle_session_id
  ) values (
    p_station_id,p_cash_shift_id,p_nozzle_id,v_unit,p_opening_meter,
    p_attendant_id,left(coalesce(p_notes,''),1000),v_session.id
  ) returning * into v_opening;

  update public.nozzle_sessions set opening_id=v_opening.id,updated_at=now()
   where id=v_session.id returning * into v_session;

  return jsonb_build_object('session',to_jsonb(v_session),'opening',to_jsonb(v_opening));
exception when unique_violation then
  raise exception 'NOZZLE_ALREADY_CLAIMED';
end $$;
revoke all on function public.claim_nozzle_session(uuid,uuid,uuid,uuid,numeric,text) from public,anon,authenticated;
grant execute on function public.claim_nozzle_session(uuid,uuid,uuid,uuid,numeric,text) to service_role;

-- A checkout reading is the existing official meter-sale record. The same RPC
-- used by the current ledger calculates litres/kg and expected sales; no parallel ledger.
create or replace function public.submit_nozzle_session_checkout(
  p_session_id uuid,p_attendant_id uuid,p_current_meter numeric,p_notes text default null,p_idempotency_key uuid default null
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
  v public.nozzle_sessions%rowtype;
  v_price numeric(14,2);
  v_reading jsonb;
  v_shift public.station_cash_shifts%rowtype;
begin
  select * into v from public.nozzle_sessions where id=p_session_id for update;
  if not found then raise exception 'NOZZLE_SESSION_NOT_FOUND'; end if;
  if v.attendant_id<>p_attendant_id then raise exception 'NOZZLE_SESSION_NOT_OWNED'; end if;
  if v.status='closing_pending' and v.closing_reading_id is not null then
    if v.unit_of_measure='kg' then
      perform 1 from public.kg_nozzle_meter_readings where id=v.closing_reading_id and status='rejected';
    else
      perform 1 from public.nozzle_meter_readings where id=v.closing_reading_id and status='rejected';
    end if;
    if not found then raise exception 'CHECKOUT_ALREADY_SUBMITTED'; end if;
  elsif v.status<>'active' then
    raise exception 'NOZZLE_SESSION_NOT_ACTIVE';
  end if;
  select * into v_shift from public.station_cash_shifts
   where id=v.cash_shift_id and station_id=v.station_id and cashier_user_id=p_attendant_id and status='open' for update;
  if not found then raise exception 'OPEN_CASH_SHIFT_REQUIRED'; end if;
  select fp.approved_price_per_unit into v_price
   from public.pump_nozzles n join public.station_fuel_prices fp
     on fp.station_id=n.station_id and fp.product_id=n.product_id
   where n.id=v.nozzle_id and n.station_id=v.station_id and fp.unit_of_measure=v.unit_of_measure;
  if v_price is null then raise exception 'APPROVED_FUEL_PRICE_REQUIRED'; end if;

  if v.unit_of_measure='kg' then
    v_reading:=public.record_shift_kg_meter_reading(
      v.station_id,v.nozzle_id,p_current_meter,v_price,p_attendant_id,v.cash_shift_id,current_date,
      p_notes,p_idempotency_key
    );
  else
    v_reading:=public.record_shift_meter_reading(
      v.station_id,v.nozzle_id,p_current_meter,v_price,p_attendant_id,v.cash_shift_id,current_date,
      p_notes,p_idempotency_key
    );
  end if;
  update public.nozzle_sessions set status='closing_pending',
    closing_reading_id=(v_reading->>'id')::uuid,updated_at=now()
   where id=v.id returning * into v;
  return jsonb_build_object('session',to_jsonb(v),'reading',v_reading);
end $$;
revoke all on function public.submit_nozzle_session_checkout(uuid,uuid,numeric,text,uuid) from public,anon,authenticated;
grant execute on function public.submit_nozzle_session_checkout(uuid,uuid,numeric,text,uuid) to service_role;

-- Existing roster readiness remains in force for legacy roster-only shifts.
-- A claimed nozzle session is an explicit per-attendant assignment, so it does not
-- require the manager to pre-assign that same nozzle to a shift-wide roster.
create or replace function public.enforce_approved_shift_opening()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
declare v_unit text; v_roster_count integer; v_missing_count integer;
begin
 if tg_table_name='kg_nozzle_meter_readings' then v_unit:='kg'; else v_unit:='litre'; end if;
 if exists (
   select 1 from public.nozzle_sessions s
   where s.station_id=new.station_id and s.cash_shift_id=new.cash_shift_id
     and s.nozzle_id=new.nozzle_id and s.status in ('active','closing_pending')
 ) then
   if not exists(select 1 from public.nozzle_sessions s
      join public.shift_meter_openings o on o.id=s.opening_id
      where s.station_id=new.station_id and s.cash_shift_id=new.cash_shift_id
        and s.nozzle_id=new.nozzle_id and s.status in ('active','closing_pending')
        and o.unit_of_measure=v_unit and o.status='approved') then
     raise exception 'APPROVED_OPENING_METER_REQUIRED';
   end if;
   return new;
 end if;
 select count(*) into v_roster_count from public.shift_nozzle_roster r
  where r.station_id=new.station_id and r.cash_shift_id=new.cash_shift_id;
 if v_roster_count>0 then
   if not exists(select 1 from public.shift_nozzle_roster r where r.station_id=new.station_id
      and r.cash_shift_id=new.cash_shift_id and r.nozzle_id=new.nozzle_id) then
     raise exception 'NOZZLE_NOT_ASSIGNED_TO_SHIFT';
   end if;
   select count(*) into v_missing_count from public.shift_nozzle_roster r
    where r.station_id=new.station_id and r.cash_shift_id=new.cash_shift_id and not exists(
      select 1 from public.shift_meter_openings o where o.station_id=r.station_id
       and o.cash_shift_id=r.cash_shift_id and o.nozzle_id=r.nozzle_id and o.status='approved'
    );
   if v_missing_count>0 then raise exception 'SHIFT_OPENING_READINESS_INCOMPLETE'; end if;
 end if;
 if not exists(select 1 from public.shift_meter_openings o where o.station_id=new.station_id
   and o.cash_shift_id=new.cash_shift_id and o.nozzle_id=new.nozzle_id
   and o.unit_of_measure=v_unit and o.status='approved') then
   raise exception 'APPROVED_OPENING_METER_REQUIRED';
 end if;
 return new;
end $$;

-- Keep session state synchronized with the existing manager approval decisions.
create or replace function public.sync_nozzle_session_opening_review()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
begin
 if old.status='pending' and new.status in ('approved','rejected') then
   update public.nozzle_sessions set
     status=case when new.status='approved' then 'active' else 'opening_rejected' end,
     updated_at=now()
   where opening_id=new.id and status='opening_pending';
 end if;
 return new;
end $$;
drop trigger if exists sync_nozzle_session_opening_review on public.shift_meter_openings;
create trigger sync_nozzle_session_opening_review after update of status on public.shift_meter_openings
for each row execute function public.sync_nozzle_session_opening_review();

create or replace function public.sync_nozzle_session_checkout_review()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
begin
 if old.status='pending' and new.status in ('approved','rejected') then
   update public.nozzle_sessions set
     status=case when new.status='approved' then 'completed' else 'closing_pending' end,
     completed_at=case when new.status='approved' then now() else null end,
     updated_at=now()
   where closing_reading_id=new.id and status='closing_pending';
 end if;
 return new;
end $$;
drop trigger if exists sync_nozzle_session_litre_checkout_review on public.nozzle_meter_readings;
create trigger sync_nozzle_session_litre_checkout_review after update of status on public.nozzle_meter_readings
for each row execute function public.sync_nozzle_session_checkout_review();
drop trigger if exists sync_nozzle_session_kg_checkout_review on public.kg_nozzle_meter_readings;
create trigger sync_nozzle_session_kg_checkout_review after update of status on public.kg_nozzle_meter_readings
for each row execute function public.sync_nozzle_session_checkout_review();


-- A cashier shift cannot be closed while its attendant still owns a physical nozzle.
create or replace function public.prevent_cash_shift_close_with_live_nozzle_sessions()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
begin
 if old.status='open' and new.status='closed' and exists(
   select 1 from public.nozzle_sessions s where s.cash_shift_id=old.id
    and s.status in ('opening_pending','active','closing_pending')
 ) then
   raise exception 'NOZZLE_SESSIONS_MUST_BE_COMPLETED';
 end if;
 return new;
end $$;
drop trigger if exists prevent_cash_shift_close_with_live_nozzle_sessions on public.station_cash_shifts;
create trigger prevent_cash_shift_close_with_live_nozzle_sessions
before update of status on public.station_cash_shifts
for each row execute function public.prevent_cash_shift_close_with_live_nozzle_sessions();


create or replace function public.get_attendant_nozzle_sales_summary(p_station_id uuid,p_attendant_id uuid)
returns jsonb language sql security definer set search_path=public,pg_temp as $$
 with completed_readings as (
   select r.id as reading_id,'litre'::text as unit,r.litres_sold as units_sold,r.expected_amount
   from public.nozzle_sessions s join public.nozzle_meter_readings r on r.id=s.closing_reading_id
   where s.station_id=p_station_id and s.attendant_id=p_attendant_id
     and s.status='completed' and s.unit_of_measure='litre' and r.status='approved'
   union all
   select r.id as reading_id,'kg'::text as unit,r.kg_sold as units_sold,r.expected_amount
   from public.nozzle_sessions s join public.kg_nozzle_meter_readings r on r.id=s.closing_reading_id
   where s.station_id=p_station_id and s.attendant_id=p_attendant_id
     and s.status='completed' and s.unit_of_measure='kg' and r.status='approved'
 ), collections as (
   select c.reading_id,c.amount-coalesce(sum(rv.amount),0) as amount
   from public.sales_collections c join completed_readings r on r.reading_id=c.reading_id
   left join public.sales_collection_reversals rv on rv.collection_id=c.id
   group by c.id,c.reading_id,c.amount
   union all
   select c.reading_id,c.amount-coalesce(sum(rv.amount),0) as amount
   from public.kg_sales_collections c join completed_readings r on r.reading_id=c.reading_id
   left join public.kg_sales_collection_reversals rv on rv.collection_id=c.id
   group by c.id,c.reading_id,c.amount
 ), totals as (
   select
     coalesce(sum(units_sold) filter(where unit='litre'),0) as litres_sold,
     coalesce(sum(units_sold) filter(where unit='kg'),0) as kg_sold,
     coalesce(sum(expected_amount),0) as expected_sales
   from completed_readings
 ), collected as (
   select coalesce(sum(amount),0) as collected_sales from collections
 )
 select jsonb_build_object(
   'litres_sold',totals.litres_sold,'kg_sold',totals.kg_sold,
   'expected_sales',totals.expected_sales,'collected_sales',collected.collected_sales,
   'sales_balance',totals.expected_sales-collected.collected_sales
 ) from totals cross join collected;
$$;
revoke all on function public.get_attendant_nozzle_sales_summary(uuid,uuid) from public,anon,authenticated;
grant execute on function public.get_attendant_nozzle_sales_summary(uuid,uuid) to service_role;

create or replace function public.reconcile_station_cash_shift(
 p_station_id uuid,p_shift_id uuid,p_reconciled_by uuid,p_notes text default null
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
 v_shift public.station_cash_shifts%rowtype;
 v_expected numeric(16,2); v_cash numeric(16,2); v_pos numeric(16,2); v_bank numeric(16,2); v_other numeric(16,2);
 v_total numeric(16,2); v_var numeric(16,2); v_row public.station_shift_reconciliations%rowtype;
begin
 select * into v_shift from public.station_cash_shifts
  where id=p_shift_id and station_id=p_station_id and status='closed' for update;
 if not found then raise exception 'CLOSED_CASH_SHIFT_REQUIRED'; end if;

 -- Do not finalize a financial handover while meter/opening decisions or reversals remain unresolved.
 if exists(select 1 from public.nozzle_meter_readings where cash_shift_id=p_shift_id and status='pending')
    or exists(select 1 from public.kg_nozzle_meter_readings where cash_shift_id=p_shift_id and status='pending')
    or exists(select 1 from public.shift_meter_openings where cash_shift_id=p_shift_id and status='pending') then
   raise exception 'SHIFT_APPROVALS_PENDING';
 end if;
 if exists(select 1 from public.nozzle_sessions s where s.cash_shift_id=p_shift_id
   and s.status in ('opening_pending','active','closing_pending')) then
   raise exception 'NOZZLE_SESSIONS_MUST_BE_COMPLETED';
 end if;
 if not exists(select 1 from public.nozzle_sessions s where s.cash_shift_id=p_shift_id)
   and exists(
     select 1 from public.shift_nozzle_roster r
     where r.station_id=p_station_id and r.cash_shift_id=p_shift_id
     and not exists(select 1 from public.shift_meter_openings o where o.station_id=r.station_id and o.cash_shift_id=r.cash_shift_id and o.nozzle_id=r.nozzle_id and o.status='approved')
   ) then raise exception 'SHIFT_OPENING_READINESS_INCOMPLETE'; end if;
 if exists(select 1 from public.sales_collection_reversal_requests rr join public.sales_collections c on c.id=rr.collection_id where c.cash_shift_id=p_shift_id and rr.status='pending')
    or exists(select 1 from public.kg_collection_reversal_requests rr join public.kg_sales_collections c on c.id=rr.collection_id where c.cash_shift_id=p_shift_id and rr.status='pending') then
   raise exception 'SHIFT_REVERSALS_PENDING';
 end if;

 select coalesce(sum(expected_amount),0) into v_expected
 from public.nozzle_meter_readings where cash_shift_id=p_shift_id and status='approved';
 select v_expected+coalesce(sum(expected_amount),0) into v_expected
 from public.kg_nozzle_meter_readings where cash_shift_id=p_shift_id and status='approved';

 with all_collections as (
   select 'litre'::text as source_type,c.id,c.amount,c.payment_method from public.sales_collections c where c.cash_shift_id=p_shift_id
   union all
   select 'kg'::text as source_type,c.id,c.amount,c.payment_method from public.kg_sales_collections c where c.cash_shift_id=p_shift_id
 ), all_reversals as (
   select 'litre'::text as source_type,r.collection_id,r.amount from public.sales_collection_reversals r where r.station_id=p_station_id
   union all
   select 'kg'::text as source_type,r.collection_id,r.amount from public.kg_sales_collection_reversals r where r.station_id=p_station_id
 ), net as (
   select c.source_type,c.id,c.payment_method,c.amount-coalesce(sum(r.amount),0) as net_amount
   from all_collections c left join all_reversals r on r.collection_id=c.id and r.source_type=c.source_type group by c.source_type,c.id,c.payment_method,c.amount
 )
 select coalesce(sum(net_amount) filter(where payment_method='cash'),0),
        coalesce(sum(net_amount) filter(where payment_method='pos'),0),
        coalesce(sum(net_amount) filter(where payment_method='bank_transfer'),0),
        coalesce(sum(net_amount) filter(where payment_method='other'),0)
 into v_cash,v_pos,v_bank,v_other from net;

 v_total:=v_cash+v_pos+v_bank+v_other;
 v_var:=round(v_total-v_expected,2);
 insert into public.station_shift_reconciliations(
   station_id,cash_shift_id,expected_sales,collected_total,cash_collected,pos_collected,
   bank_transfer_collected,other_collected,sales_variance,cash_variance,status,notes,handover_note,
   reconciled_by,reconciled_at,reconciliation_version
 ) values (
   p_station_id,p_shift_id,v_expected,v_total,v_cash,v_pos,v_bank,v_other,v_var,
   round(coalesce(v_shift.variance,0),2),
   case when abs(v_var)<0.01 then 'balanced' when v_var<0 then 'short' else 'over' end,
   left(coalesce(p_notes,''),1000),left(coalesce(p_notes,''),1000),p_reconciled_by,now(),2
 ) on conflict(cash_shift_id) do update set
   expected_sales=excluded.expected_sales,collected_total=excluded.collected_total,
   cash_collected=excluded.cash_collected,pos_collected=excluded.pos_collected,
   bank_transfer_collected=excluded.bank_transfer_collected,other_collected=excluded.other_collected,
   sales_variance=excluded.sales_variance,cash_variance=excluded.cash_variance,
   status=excluded.status,notes=excluded.notes,handover_note=excluded.handover_note,
   reconciled_by=excluded.reconciled_by,reconciled_at=excluded.reconciled_at,reconciliation_version=2
 returning * into v_row;
 return to_jsonb(v_row);
end $$;
revoke all on function public.reconcile_station_cash_shift(uuid,uuid,uuid,text) from public;
grant execute on function public.reconcile_station_cash_shift(uuid,uuid,uuid,text) to service_role;

notify pgrst, 'reload schema';
