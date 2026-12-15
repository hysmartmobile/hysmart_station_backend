-- Attendance submissions are reviewed by the active manager assigned to the same branch.
-- Existing records are preserved and explicitly marked legacy; new clock-outs enter review.
alter table public.attendance_records
  add column if not exists approval_status text not null default 'not_submitted',
  add column if not exists reviewed_by uuid references auth.users(id),
  add column if not exists reviewed_at timestamptz,
  add column if not exists review_note text,
  add column if not exists correction_note text;

do $$ begin
  if not exists (
    select 1 from pg_constraint
    where conrelid='public.attendance_records'::regclass
      and conname='attendance_records_approval_status_check'
  ) then
    alter table public.attendance_records
      add constraint attendance_records_approval_status_check
      check (approval_status in ('not_submitted','pending','approved','rejected','legacy'));
  end if;
end $$;

update public.attendance_records
set approval_status='legacy'
where approval_status='not_submitted' and clock_out_at is not null;

create index if not exists attendance_branch_review_queue_idx
  on public.attendance_records(station_id, approval_status, clock_out_at desc);

create or replace function public.review_attendance_record(
  p_attendance_id uuid,
  p_reviewer uuid,
  p_approve boolean,
  p_note text default null
) returns jsonb
language plpgsql security definer set search_path=public,pg_temp as $$
declare
  v public.attendance_records%rowtype;
  v_company_id uuid;
  v_target_role text;
begin
  select * into v from public.attendance_records
  where id=p_attendance_id for update;
  if not found then raise exception 'ATTENDANCE_NOT_FOUND'; end if;
  if v.user_id=p_reviewer then raise exception 'SELF_APPROVAL_NOT_ALLOWED'; end if;
  select s.company_id into v_company_id from public.stations s where s.id=v.station_id;
  select sm.role into v_target_role from public.station_members sm
    where sm.station_id=v.station_id and sm.user_id=v.user_id and sm.status='active';
  if v_target_role='ATTENDANT' then
    if not exists (
      select 1 from public.station_members sm
      where sm.station_id=v.station_id and sm.user_id=p_reviewer
        and sm.role='STATION_MANAGER' and sm.status='active'
    ) then raise exception 'EXACT_BRANCH_MANAGER_REQUIRED'; end if;
  elsif v_target_role='STATION_MANAGER' then
    if not exists (
      select 1 from public.company_members cm
      where cm.company_id=v_company_id and cm.user_id=p_reviewer
        and cm.role in ('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR') and cm.status='active'
    ) then raise exception 'COMPANY_LEADERSHIP_REVIEW_REQUIRED'; end if;
  else
    raise exception 'ACTIVE_STAFF_ASSIGNMENT_REQUIRED';
  end if;
  if v.clock_out_at is null then raise exception 'ATTENDANCE_NOT_CLOSED'; end if;
  if v.approval_status<>'pending' then raise exception 'ATTENDANCE_NOT_PENDING'; end if;
  if not p_approve and length(trim(coalesce(p_note,'')))<3 then
    raise exception 'REJECTION_REASON_REQUIRED';
  end if;
  update public.attendance_records
  set approval_status=case when p_approve then 'approved' else 'rejected' end,
      reviewed_by=p_reviewer, reviewed_at=now(),
      review_note=left(trim(coalesce(p_note,'')),1000),
      status=case when p_approve then 'reviewed' else 'flagged' end,
      updated_at=now()
  where id=p_attendance_id returning * into v;
  return to_jsonb(v);
end $$;
revoke all on function public.review_attendance_record(uuid,uuid,boolean,text) from public,anon,authenticated;
grant execute on function public.review_attendance_record(uuid,uuid,boolean,text) to service_role;
