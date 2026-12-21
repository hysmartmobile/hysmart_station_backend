-- Keep company-owner attendance oversight separate from branch-manager review work.
-- The owner sees pending manager attendance; attendant attendance remains the
-- assigned branch manager's review responsibility.
drop function if exists public.get_company_manager_attendance_summary(uuid, date, date);

create function public.get_company_manager_attendance_summary(
  p_actor_user_id uuid,
  p_from date,
  p_to date
)
returns table (
  station_id uuid,
  attendance_records bigint,
  open_shifts bigint,
  pending_review bigint,
  approved_records bigint,
  rejected_records bigint,
  manager_attendance_records bigint,
  attendant_pending_review bigint
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_company_id uuid;
begin
  if p_actor_user_id is null then raise exception 'COMPANY_LEADERSHIP_REQUIRED'; end if;
  if p_from is null or p_to is null or p_from > p_to or (p_to - p_from) > 365 then
    raise exception 'INVALID_DATE_RANGE';
  end if;

  select cm.company_id into v_company_id
  from public.company_members cm
  where cm.user_id = p_actor_user_id
    and cm.status = 'active'
    and cm.role in ('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR')
  order by cm.created_at
  limit 1;

  if v_company_id is null then raise exception 'COMPANY_LEADERSHIP_REQUIRED'; end if;

  return query
  select
    s.id,
    count(ar.id)::bigint,
    count(ar.id) filter (where ar.clock_out_at is null)::bigint,
    count(ar.id) filter (where ar.approval_status = 'pending' and exists (
      select 1 from public.station_members sm
      where sm.station_id = s.id and sm.user_id = ar.user_id
        and sm.role = 'STATION_MANAGER' and sm.status = 'active'
    ))::bigint,
    count(ar.id) filter (where ar.approval_status = 'approved')::bigint,
    count(ar.id) filter (where ar.approval_status = 'rejected')::bigint,
    count(ar.id) filter (where exists (
      select 1 from public.station_members sm
      where sm.station_id = s.id and sm.user_id = ar.user_id
        and sm.role = 'STATION_MANAGER' and sm.status = 'active'
    ))::bigint,
    count(ar.id) filter (where ar.approval_status = 'pending' and exists (
      select 1 from public.station_members sm
      where sm.station_id = s.id and sm.user_id = ar.user_id
        and sm.role = 'ATTENDANT' and sm.status = 'active'
    ))::bigint
  from public.stations s
  left join public.attendance_records ar
    on ar.station_id = s.id
   and ar.clock_in_at >= (p_from::timestamp at time zone 'Africa/Lagos')
   and ar.clock_in_at < ((p_to + 1)::timestamp at time zone 'Africa/Lagos')
  where s.company_id = v_company_id
  group by s.id;
end;
$$;

revoke all on function public.get_company_manager_attendance_summary(uuid, date, date) from public, anon, authenticated;
grant execute on function public.get_company_manager_attendance_summary(uuid, date, date) to service_role;
