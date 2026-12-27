-- Prevent a physical nozzle from being assigned to multiple open cashier shifts.
-- Lock nozzle rows before checking other rosters to serialize concurrent assignments.

create or replace function public.set_shift_nozzle_roster(
  p_station_id uuid,
  p_shift_id uuid,
  p_nozzle_ids uuid[],
  p_assigned_by uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_shift public.station_cash_shifts%rowtype;
  v_count integer;
  v_expected integer;
begin
  if not exists (
    select 1
    from public.station_members sm
    where sm.station_id = p_station_id
      and sm.user_id = p_assigned_by
      and sm.role = 'STATION_MANAGER'
      and sm.status = 'active'
  ) then
    raise exception 'BRANCH_MANAGER_ASSIGNMENT_REQUIRED';
  end if;

  select *
  into v_shift
  from public.station_cash_shifts
  where id = p_shift_id
    and station_id = p_station_id
  for update;

  if not found or v_shift.status <> 'open' then
    raise exception 'OPEN_CASH_SHIFT_REQUIRED';
  end if;

  if exists (
    select 1 from public.nozzle_meter_readings
    where cash_shift_id = p_shift_id
  ) or exists (
    select 1 from public.kg_nozzle_meter_readings
    where cash_shift_id = p_shift_id
  ) or exists (
    select 1 from public.shift_meter_openings
    where cash_shift_id = p_shift_id
  ) then
    raise exception 'ROSTER_LOCKED_AFTER_ACTIVITY';
  end if;

  select count(*)
  into v_count
  from (
    select distinct unnest(
      coalesce(p_nozzle_ids, '{}'::uuid[])
    ) as id
  ) x;

  if v_count = 0 then
    raise exception 'EMPTY_SHIFT_NOZZLE_ROSTER';
  end if;

  select count(*)
  into v_expected
  from public.pump_nozzles n
  where n.station_id = p_station_id
    and n.status = 'active'
    and n.id = any(coalesce(p_nozzle_ids, '{}'::uuid[]));

  if v_expected <> v_count then
    raise exception 'INVALID_SHIFT_NOZZLE';
  end if;

  -- Serialize assignments involving the same physical nozzles.
  perform n.id
  from public.pump_nozzles n
  where n.station_id = p_station_id
    and n.id = any(coalesce(p_nozzle_ids, '{}'::uuid[]))
  order by n.id
  for update;

  -- A nozzle may belong to this shift, but not another open shift.
  if exists (
    select 1
    from public.shift_nozzle_roster r
    join public.station_cash_shifts s
      on s.id = r.cash_shift_id
     and s.station_id = r.station_id
    where r.station_id = p_station_id
      and r.nozzle_id = any(coalesce(p_nozzle_ids, '{}'::uuid[]))
      and r.cash_shift_id <> p_shift_id
      and s.status = 'open'
  ) then
    raise exception 'NOZZLE_ALREADY_ASSIGNED_TO_OPEN_SHIFT';
  end if;

  delete from public.shift_nozzle_roster
  where cash_shift_id = p_shift_id
    and station_id = p_station_id;

  insert into public.shift_nozzle_roster (
    station_id,
    cash_shift_id,
    nozzle_id,
    assigned_by
  )
  select
    p_station_id,
    p_shift_id,
    x.id,
    p_assigned_by
  from (
    select distinct unnest(p_nozzle_ids) as id
  ) x;

  return jsonb_build_object(
    'cash_shift_id', p_shift_id,
    'nozzle_count', v_count,
    'nozzle_ids', to_jsonb(p_nozzle_ids)
  );
end;
$$;

revoke all on function public.set_shift_nozzle_roster(uuid, uuid, uuid[], uuid)
from public, anon, authenticated;

grant execute on function public.set_shift_nozzle_roster(uuid, uuid, uuid[], uuid)
to service_role;
