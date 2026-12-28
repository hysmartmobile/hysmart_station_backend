-- HySmart Station v2.45.10: durable idempotency for cashier shift commands.
-- Additive only: existing shift rows, sales, meter readings and reconciliation data are untouched.
create table if not exists public.cash_shift_command_receipts (
  id uuid primary key default gen_random_uuid(),
  actor_user_id uuid not null references auth.users(id) on delete restrict,
  idempotency_key uuid not null,
  operation text not null check (operation in ('open','close')),
  station_id uuid not null references public.stations(id) on delete restrict,
  request_fingerprint jsonb not null,
  response jsonb not null,
  created_at timestamptz not null default now(),
  unique(actor_user_id, idempotency_key)
);
create index if not exists cash_shift_command_receipts_station_created_idx
  on public.cash_shift_command_receipts(station_id, created_at desc);
alter table public.cash_shift_command_receipts enable row level security;
revoke all on public.cash_shift_command_receipts from public, anon, authenticated;
grant select, insert on public.cash_shift_command_receipts to service_role;

create or replace function public.open_station_cash_shift_idempotent(
  p_station_id uuid, p_cashier_user_id uuid, p_opened_by uuid,
  p_opening_float numeric, p_idempotency_key uuid, p_request_fingerprint jsonb
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_receipt public.cash_shift_command_receipts%rowtype;
        v_shift public.station_cash_shifts%rowtype;
        v_response jsonb;
begin
  if p_station_id is null or p_cashier_user_id is null or p_opened_by is null
     or p_idempotency_key is null or p_request_fingerprint is null
     or p_opening_float is null or p_opening_float < 0 then
    raise exception 'INVALID_SHIFT_COMMAND';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_opened_by::text || ':' || p_idempotency_key::text, 0));
  select * into v_receipt from public.cash_shift_command_receipts
   where actor_user_id=p_opened_by and idempotency_key=p_idempotency_key for update;
  if found then
    if v_receipt.operation <> 'open' or v_receipt.station_id <> p_station_id
       or v_receipt.request_fingerprint <> p_request_fingerprint then
      raise exception 'IDEMPOTENCY_KEY_REUSED';
    end if;
    return v_receipt.response || jsonb_build_object('_idempotentReplay', true);
  end if;
  insert into public.station_cash_shifts(station_id,cashier_user_id,opened_by,opening_float)
   values(p_station_id,p_cashier_user_id,p_opened_by,p_opening_float) returning * into v_shift;
  v_response := to_jsonb(v_shift);
  insert into public.cash_shift_command_receipts(actor_user_id,idempotency_key,operation,station_id,request_fingerprint,response)
   values(p_opened_by,p_idempotency_key,'open',p_station_id,p_request_fingerprint,v_response);
  return v_response || jsonb_build_object('_idempotentReplay', false);
exception when unique_violation then
  -- The existing one-open-shift-per-cashier constraint remains authoritative.
  raise exception 'SHIFT_ALREADY_OPEN';
end $$;
revoke all on function public.open_station_cash_shift_idempotent(uuid,uuid,uuid,numeric,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.open_station_cash_shift_idempotent(uuid,uuid,uuid,numeric,uuid,jsonb) to service_role;

create or replace function public.close_station_cash_shift_idempotent(
  p_shift_id uuid, p_closed_by uuid, p_counted_cash numeric, p_note text,
  p_idempotency_key uuid, p_station_id uuid, p_request_fingerprint jsonb
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_receipt public.cash_shift_command_receipts%rowtype;
        v_response jsonb;
        v_shift public.station_cash_shifts%rowtype;
begin
  if p_shift_id is null or p_closed_by is null or p_idempotency_key is null
     or p_station_id is null or p_request_fingerprint is null
     or p_counted_cash is null or p_counted_cash < 0 then
    raise exception 'INVALID_SHIFT_COMMAND';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_closed_by::text || ':' || p_idempotency_key::text, 0));
  select * into v_receipt from public.cash_shift_command_receipts
   where actor_user_id=p_closed_by and idempotency_key=p_idempotency_key for update;
  if found then
    if v_receipt.operation <> 'close' or v_receipt.station_id <> p_station_id
       or v_receipt.request_fingerprint <> p_request_fingerprint then
      raise exception 'IDEMPOTENCY_KEY_REUSED';
    end if;
    return v_receipt.response || jsonb_build_object('_idempotentReplay', true);
  end if;
  select * into v_shift from public.station_cash_shifts
   where id=p_shift_id and station_id=p_station_id for update;
  if not found then raise exception 'SHIFT_NOT_FOUND'; end if;
  if v_shift.status <> 'open' then raise exception 'SHIFT_ALREADY_CLOSED'; end if;
  v_response := public.close_station_cash_shift(p_shift_id,p_closed_by,p_counted_cash,p_note);
  insert into public.cash_shift_command_receipts(actor_user_id,idempotency_key,operation,station_id,request_fingerprint,response)
   values(p_closed_by,p_idempotency_key,'close',p_station_id,p_request_fingerprint,v_response);
  return v_response || jsonb_build_object('_idempotentReplay', false);
end $$;
revoke all on function public.close_station_cash_shift_idempotent(uuid,uuid,numeric,text,uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.close_station_cash_shift_idempotent(uuid,uuid,numeric,text,uuid,uuid,jsonb) to service_role;
