-- v2.47.1: transaction-safe attendant outstanding shift protection.
-- Exceptions are narrowly scoped to a pending attendance review only. They never
-- bypass live nozzle, meter, sales-submission, cash-handover or reconciliation controls.
create table if not exists public.attendant_shift_exceptions (
  id uuid primary key default gen_random_uuid(),
  station_id uuid not null references public.stations(id) on delete cascade,
  attendant_id uuid not null references auth.users(id) on delete restrict,
  attendance_record_id uuid not null references public.attendance_records(id) on delete restrict,
  authorized_by uuid not null references auth.users(id) on delete restrict,
  reason text not null check (length(trim(reason)) >= 10),
  status text not null default 'authorized' check (status in ('authorized','consumed','revoked')),
  authorized_at timestamptz not null default now(),
  consumed_at timestamptz,
  consumed_by_attendance_id uuid references public.attendance_records(id) on delete restrict,
  created_at timestamptz not null default now(),
  constraint attendant_shift_exception_consumption check (
    (status='consumed' and consumed_at is not null and consumed_by_attendance_id is not null)
    or (status<>'consumed' and consumed_at is null and consumed_by_attendance_id is null)
  )
);
create unique index if not exists attendant_shift_exception_one_authorization
  on public.attendant_shift_exceptions(attendance_record_id);
create index if not exists attendant_shift_exception_station_queue
  on public.attendant_shift_exceptions(station_id,status,authorized_at desc);
alter table public.attendant_shift_exceptions enable row level security;
revoke all on public.attendant_shift_exceptions from anon,authenticated;
grant select on public.attendant_shift_exceptions to service_role;

create or replace function public.authorize_attendant_attendance_exception(
  p_station_id uuid,p_attendant_id uuid,p_attendance_record_id uuid,p_manager_id uuid,p_reason text
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_attendance public.attendance_records%rowtype; v_exception public.attendant_shift_exceptions%rowtype;
begin
  if length(trim(coalesce(p_reason,'')))<10 then raise exception 'EXCEPTION_REASON_REQUIRED'; end if;
  if not exists(select 1 from public.station_members m where m.station_id=p_station_id and m.user_id=p_manager_id and m.role='STATION_MANAGER' and m.status='active') then
    raise exception 'EXACT_BRANCH_MANAGER_REQUIRED';
  end if;
  if p_attendant_id=p_manager_id or not exists(select 1 from public.station_members m where m.station_id=p_station_id and m.user_id=p_attendant_id and m.role='ATTENDANT' and m.status='active') then
    raise exception 'ACTIVE_ATTENDANT_ASSIGNMENT_REQUIRED';
  end if;
  select * into v_attendance from public.attendance_records
   where id=p_attendance_record_id and station_id=p_station_id and user_id=p_attendant_id
     and clock_out_at is not null and approval_status='pending' for update;
  if not found then raise exception 'ATTENDANCE_EXCEPTION_TARGET_INVALID'; end if;
  if exists(select 1 from public.nozzle_sessions s where s.station_id=p_station_id and s.attendant_id=p_attendant_id and s.status in ('opening_pending','active','closing_pending')) then
    raise exception 'LIVE_NOZZLE_SESSION_BLOCKS_EXCEPTION';
  end if;
  if exists(select 1 from public.attendant_sales_submissions s where s.station_id=p_station_id and s.attendant_id=p_attendant_id and s.status in ('pending','rejected')) then
    raise exception 'SALES_SUBMISSION_UNRESOLVED';
  end if;
  if exists(select 1 from public.branch_accountability_transactions h where h.station_id=p_station_id and h.from_user_id=p_attendant_id and h.transaction_type='cash_handover' and h.status in ('pending_acknowledgement','disputed')) then
    raise exception 'CASH_HANDOVER_UNRESOLVED';
  end if;
  insert into public.attendant_shift_exceptions(station_id,attendant_id,attendance_record_id,authorized_by,reason)
  values(p_station_id,p_attendant_id,p_attendance_record_id,p_manager_id,trim(p_reason)) returning * into v_exception;
  insert into public.audit_events(company_id,station_id,actor_user_id,action,entity_type,entity_id,metadata)
  select st.company_id,p_station_id,p_manager_id,'ATTENDANT_SHIFT_EXCEPTION_AUTHORIZED','attendance_record',p_attendance_record_id,
    jsonb_build_object('exception_id',v_exception.id,'attendant_id',p_attendant_id,'reason',trim(p_reason),'scope','pending_attendance_review_only')
  from public.stations st where st.id=p_station_id;
  return to_jsonb(v_exception);
exception when unique_violation then raise exception 'ATTENDANCE_EXCEPTION_ALREADY_AUTHORIZED';
end $$;
revoke all on function public.authorize_attendant_attendance_exception(uuid,uuid,uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.authorize_attendant_attendance_exception(uuid,uuid,uuid,uuid,text) to service_role;

create or replace function public.guard_attendant_new_attendance()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
declare v_blocker public.attendance_records%rowtype; v_exception public.attendant_shift_exceptions%rowtype;
begin
  -- This guard is specifically for attendant clock-ins; manager attendance retains its existing review path.
  if not exists(select 1 from public.station_members m where m.station_id=new.station_id and m.user_id=new.user_id and m.role='ATTENDANT' and m.status='active') then
    return new;
  end if;
  -- An active attendance period is never bypassable.
  if exists(select 1 from public.attendance_records a where a.station_id=new.station_id and a.user_id=new.user_id and a.clock_out_at is null) then
    raise exception 'ATTENDANCE_ALREADY_OPEN';
  end if;
  -- Physical nozzle and money controls are never bypassable by an attendance exception.
  if exists(select 1 from public.nozzle_sessions s where s.station_id=new.station_id and s.attendant_id=new.user_id and s.status in ('opening_pending','active','closing_pending')) then
    raise exception 'LIVE_NOZZLE_SESSION_BLOCKS_NEW_SHIFT';
  end if;
  if exists(select 1 from public.attendant_sales_submissions s where s.station_id=new.station_id and s.attendant_id=new.user_id and s.status in ('pending','rejected')) then
    raise exception 'SALES_SUBMISSION_UNRESOLVED';
  end if;
  if exists(select 1 from public.branch_accountability_transactions h where h.station_id=new.station_id and h.from_user_id=new.user_id and h.transaction_type='cash_handover' and h.status in ('pending_acknowledgement','disputed')) then
    raise exception 'CASH_HANDOVER_UNRESOLVED';
  end if;
  -- The only manager exception supported is a completed attendance awaiting review.
  if exists(
    select 1 from public.attendance_records a
    where a.station_id=new.station_id and a.user_id=new.user_id and a.clock_out_at is not null
      and a.approval_status in ('pending','rejected')
      and not exists(select 1 from public.attendant_shift_exceptions e where e.attendance_record_id=a.id and e.status='authorized')
  ) then raise exception 'ATTENDANCE_REVIEW_UNRESOLVED'; end if;
  for v_exception in
    select e.* from public.attendant_shift_exceptions e
    join public.attendance_records a on a.id=e.attendance_record_id
    where e.station_id=new.station_id and e.attendant_id=new.user_id and e.status='authorized'
      and a.clock_out_at is not null and a.approval_status='pending'
    for update of e
  loop
    update public.attendant_shift_exceptions set status='consumed',consumed_at=now(),consumed_by_attendance_id=new.id
     where id=v_exception.id;
    insert into public.audit_events(company_id,station_id,actor_user_id,action,entity_type,entity_id,metadata)
    select st.company_id,new.station_id,new.user_id,'ATTENDANT_SHIFT_EXCEPTION_CONSUMED','attendance_record',new.id,
      jsonb_build_object('exception_id',v_exception.id,'previous_attendance_id',v_exception.attendance_record_id,'authorized_by',v_exception.authorized_by)
    from public.stations st where st.id=new.station_id;
  end loop;
  return new;
end $$;
drop trigger if exists attendant_new_attendance_outstanding_guard on public.attendance_records;
create trigger attendant_new_attendance_outstanding_guard
before insert on public.attendance_records for each row execute function public.guard_attendant_new_attendance();
