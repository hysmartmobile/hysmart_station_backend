-- v2.30.2: branch manager is the accountable reviewer for attendant shift/meter submissions.
-- Company owners/directors retain company-wide visibility and review the manager's daily close,
-- but do not perform routine cashier-shift or attendant meter approval actions.

create or replace function public.review_meter_reading(
  p_reading_id uuid, p_reviewer uuid, p_approve boolean, p_note text default null
) returns jsonb
language plpgsql security definer set search_path=public,pg_temp as $$
declare v public.nozzle_meter_readings%rowtype;
begin
  select * into v from public.nozzle_meter_readings where id=p_reading_id for update;
  if not found then raise exception 'READING_NOT_FOUND'; end if;
  if not exists (
    select 1 from public.station_members sm
    where sm.station_id=v.station_id and sm.user_id=p_reviewer
      and sm.role='STATION_MANAGER' and sm.status='active'
  ) then raise exception 'BRANCH_MANAGER_REVIEW_REQUIRED'; end if;
  if v.status <> 'pending' then raise exception 'READING_ALREADY_REVIEWED'; end if;
  if v.recorded_by=p_reviewer then raise exception 'SELF_APPROVAL_NOT_ALLOWED'; end if;
  if not p_approve and length(trim(coalesce(p_note,'')))<3 then raise exception 'REVIEW_EXPLANATION_REQUIRED'; end if;
  if p_approve then
    update public.pump_nozzles set last_meter_litres=v.current_meter_litres where id=v.nozzle_id and station_id=v.station_id;
    update public.nozzle_meter_readings set status='approved',reviewed_by=p_reviewer,reviewed_at=now(),review_note=left(coalesce(p_note,''),1000) where id=p_reading_id returning * into v;
  else
    update public.nozzle_meter_readings set status='rejected',reviewed_by=p_reviewer,reviewed_at=now(),review_note=left(coalesce(p_note,''),1000) where id=p_reading_id returning * into v;
  end if;
  return to_jsonb(v);
end $$;
revoke all on function public.review_meter_reading(uuid,uuid,boolean,text) from public,anon,authenticated;
grant execute on function public.review_meter_reading(uuid,uuid,boolean,text) to service_role;

create or replace function public.review_kg_meter_reading(
  p_reading_id uuid, p_reviewer uuid, p_approve boolean, p_note text default null
) returns jsonb
language plpgsql security definer set search_path=public,pg_temp as $$
declare v public.kg_nozzle_meter_readings%rowtype;
begin
  select * into v from public.kg_nozzle_meter_readings where id=p_reading_id for update;
  if not found then raise exception 'READING_NOT_FOUND'; end if;
  if not exists (
    select 1 from public.station_members sm
    where sm.station_id=v.station_id and sm.user_id=p_reviewer
      and sm.role='STATION_MANAGER' and sm.status='active'
  ) then raise exception 'BRANCH_MANAGER_REVIEW_REQUIRED'; end if;
  if v.status <> 'pending' then raise exception 'READING_ALREADY_REVIEWED'; end if;
  if v.recorded_by=p_reviewer then raise exception 'SELF_APPROVAL_NOT_ALLOWED'; end if;
  if not p_approve and length(trim(coalesce(p_note,'')))<3 then raise exception 'REVIEW_EXPLANATION_REQUIRED'; end if;
  if p_approve then
    update public.pump_nozzles set last_meter_kg=v.current_meter_kg where id=v.nozzle_id and station_id=v.station_id;
    update public.kg_nozzle_meter_readings set status='approved',reviewed_by=p_reviewer,reviewed_at=now(),review_note=left(coalesce(p_note,''),1000) where id=p_reading_id returning * into v;
  else
    update public.kg_nozzle_meter_readings set status='rejected',reviewed_by=p_reviewer,reviewed_at=now(),review_note=left(coalesce(p_note,''),1000) where id=p_reading_id returning * into v;
  end if;
  return to_jsonb(v);
end $$;
revoke all on function public.review_kg_meter_reading(uuid,uuid,boolean,text) from public,anon,authenticated;
grant execute on function public.review_kg_meter_reading(uuid,uuid,boolean,text) to service_role;

create or replace function public.review_shift_meter_opening(
  p_opening_id uuid, p_reviewer uuid, p_approve boolean, p_note text default null
) returns jsonb
language plpgsql security definer set search_path=public,pg_temp as $$
declare v public.shift_meter_openings%rowtype; v_shift public.station_cash_shifts%rowtype; v_nozzle public.pump_nozzles%rowtype;
begin
  select * into v from public.shift_meter_openings where id=p_opening_id for update;
  if not found then raise exception 'OPENING_READING_NOT_FOUND'; end if;
  if not exists (
    select 1 from public.station_members sm
    where sm.station_id=v.station_id and sm.user_id=p_reviewer
      and sm.role='STATION_MANAGER' and sm.status='active'
  ) then raise exception 'BRANCH_MANAGER_REVIEW_REQUIRED'; end if;
  if v.status <> 'pending' then raise exception 'OPENING_READING_ALREADY_REVIEWED'; end if;
  if v.submitted_by=p_reviewer then raise exception 'SELF_APPROVAL_NOT_ALLOWED'; end if;
  if not p_approve and length(trim(coalesce(p_note,'')))<3 then raise exception 'REVIEW_EXPLANATION_REQUIRED'; end if;
  select * into v_shift from public.station_cash_shifts where id=v.cash_shift_id and station_id=v.station_id for update;
  if not found or v_shift.status <> 'open' then raise exception 'OPEN_CASH_SHIFT_REQUIRED'; end if;
  if p_approve then
    select * into v_nozzle from public.pump_nozzles where id=v.nozzle_id and station_id=v.station_id for update;
    if not found or v_nozzle.status <> 'active' then raise exception 'ACTIVE_NOZZLE_NOT_FOUND'; end if;
    if v.unit_of_measure='kg' then
      if v.opening_meter < v_nozzle.last_meter_kg then raise exception 'METER_ROLLBACK'; end if;
      update public.pump_nozzles set last_meter_kg=v.opening_meter where id=v.nozzle_id and station_id=v.station_id;
    else
      if v.opening_meter < v_nozzle.last_meter_litres then raise exception 'METER_ROLLBACK'; end if;
      update public.pump_nozzles set last_meter_litres=v.opening_meter where id=v.nozzle_id and station_id=v.station_id;
    end if;
    update public.shift_meter_openings set status='approved',reviewed_by=p_reviewer,reviewed_at=now(),review_note=left(coalesce(p_note,''),1000) where id=p_opening_id returning * into v;
  else
    update public.shift_meter_openings set status='rejected',reviewed_by=p_reviewer,reviewed_at=now(),review_note=left(coalesce(p_note,''),1000) where id=p_opening_id returning * into v;
  end if;
  return to_jsonb(v);
end $$;
revoke all on function public.review_shift_meter_opening(uuid,uuid,boolean,text) from public,anon,authenticated;
grant execute on function public.review_shift_meter_opening(uuid,uuid,boolean,text) to service_role;

create or replace function public.set_shift_nozzle_roster(
  p_station_id uuid, p_shift_id uuid, p_nozzle_ids uuid[], p_assigned_by uuid
) returns jsonb
language plpgsql security definer set search_path=public,pg_temp as $$
declare v_shift public.station_cash_shifts%rowtype; v_count integer; v_expected integer;
begin
  if not exists (
    select 1 from public.station_members sm
    where sm.station_id=p_station_id and sm.user_id=p_assigned_by
      and sm.role='STATION_MANAGER' and sm.status='active'
  ) then raise exception 'BRANCH_MANAGER_ASSIGNMENT_REQUIRED'; end if;
  select * into v_shift from public.station_cash_shifts where id=p_shift_id and station_id=p_station_id for update;
  if not found or v_shift.status <> 'open' then raise exception 'OPEN_CASH_SHIFT_REQUIRED'; end if;
  if exists(select 1 from public.nozzle_meter_readings where cash_shift_id=p_shift_id)
     or exists(select 1 from public.kg_nozzle_meter_readings where cash_shift_id=p_shift_id)
     or exists(select 1 from public.shift_meter_openings where cash_shift_id=p_shift_id) then
    raise exception 'ROSTER_LOCKED_AFTER_ACTIVITY';
  end if;
  select count(*) into v_count from (select distinct unnest(coalesce(p_nozzle_ids,'{}'::uuid[])) as id) x;
  if v_count=0 then raise exception 'EMPTY_SHIFT_NOZZLE_ROSTER'; end if;
  select count(*) into v_expected from public.pump_nozzles n
    where n.station_id=p_station_id and n.status='active' and n.id=any(coalesce(p_nozzle_ids,'{}'::uuid[]));
  if v_expected<>v_count then raise exception 'INVALID_SHIFT_NOZZLE'; end if;
  delete from public.shift_nozzle_roster where cash_shift_id=p_shift_id and station_id=p_station_id;
  insert into public.shift_nozzle_roster(station_id,cash_shift_id,nozzle_id,assigned_by)
    select p_station_id,p_shift_id,x.id,p_assigned_by from (select distinct unnest(p_nozzle_ids) id) x;
  return jsonb_build_object('cash_shift_id',p_shift_id,'nozzle_count',v_count,'nozzle_ids',to_jsonb(p_nozzle_ids));
end $$;
revoke all on function public.set_shift_nozzle_roster(uuid,uuid,uuid[],uuid) from public,anon,authenticated;
grant execute on function public.set_shift_nozzle_roster(uuid,uuid,uuid[],uuid) to service_role;
