-- Make attendance review decisions and their audit events atomic.
-- If the audit insert fails, the attendance update must roll back.

create or replace function public.review_attendance_record(
  p_attendance_id uuid,
  p_reviewer uuid,
  p_approve boolean,
  p_note text default null
) returns jsonb
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
  v public.attendance_records%rowtype;
  v_company_id uuid;
  v_branch_name text;
  v_target_role text;
  v_reviewer_role text;
begin
  if p_approve is null then
    raise exception 'INVALID_ATTENDANCE_REVIEW';
  end if;

  select * into v
  from public.attendance_records
  where id=p_attendance_id
  for update;

  if not found then
    raise exception 'ATTENDANCE_NOT_FOUND';
  end if;

  if v.user_id=p_reviewer then
    raise exception 'SELF_APPROVAL_NOT_ALLOWED';
  end if;

  select s.company_id, s.name
  into v_company_id, v_branch_name
  from public.stations s
  where s.id=v.station_id;

  select sm.role into v_target_role
  from public.station_members sm
  where sm.station_id=v.station_id
    and sm.user_id=v.user_id
    and sm.status='active';

  if v_target_role='ATTENDANT' then
    if not exists (
      select 1
      from public.station_members sm
      where sm.station_id=v.station_id
        and sm.user_id=p_reviewer
        and sm.role='STATION_MANAGER'
        and sm.status='active'
    ) then
      raise exception 'EXACT_BRANCH_MANAGER_REQUIRED';
    end if;

    v_reviewer_role := 'STATION_MANAGER';

  elsif v_target_role='STATION_MANAGER' then
    select cm.role into v_reviewer_role
    from public.company_members cm
    where cm.company_id=v_company_id
      and cm.user_id=p_reviewer
      and cm.role in ('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR')
      and cm.status='active'
    limit 1;

    if v_reviewer_role is null then
      raise exception 'COMPANY_LEADERSHIP_REVIEW_REQUIRED';
    end if;

  else
    raise exception 'ACTIVE_STAFF_ASSIGNMENT_REQUIRED';
  end if;

  if v.clock_out_at is null then
    raise exception 'ATTENDANCE_NOT_CLOSED';
  end if;

  if v.approval_status<>'pending' then
    raise exception 'ATTENDANCE_NOT_PENDING';
  end if;

  if not p_approve and length(trim(coalesce(p_note,'')))<3 then
    raise exception 'REJECTION_REASON_REQUIRED';
  end if;

  update public.attendance_records
  set approval_status=case when p_approve then 'approved' else 'rejected' end,
      reviewed_by=p_reviewer,
      reviewed_at=now(),
      review_note=left(trim(coalesce(p_note,'')),1000),
      status=case when p_approve then 'reviewed' else 'flagged' end,
      updated_at=now()
  where id=p_attendance_id
  returning * into v;

  -- This insert shares the transaction with the attendance update.
  -- Any audit constraint or database error aborts the entire RPC.
  insert into public.audit_events (
    company_id,
    station_id,
    actor_user_id,
    action,
    entity_type,
    entity_id,
    metadata
  ) values (
    v_company_id,
    v.station_id,
    p_reviewer,
    case when p_approve then 'ATTENDANCE_APPROVED' else 'ATTENDANCE_REJECTED' end,
    'attendance_record',
    v.id::text,
    jsonb_build_object(
      'actor_role', case
        when v_reviewer_role in ('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR')
          then 'COMPANY_LEADERSHIP'
        else 'STATION_MANAGER'
      end,
      'reviewer_role', v_reviewer_role,
      'target_user_id', v.user_id,
      'target_role', v_target_role,
      'branch_name', v_branch_name,
      'submission_category', 'attendance_review',
      'note', nullif(left(trim(coalesce(p_note,'')),1000),''),
      'reviewed_at', v.reviewed_at
    )
  );

  return to_jsonb(v);
end;
$$;

revoke all on function public.review_attendance_record(uuid,uuid,boolean,text)
  from public,anon,authenticated;

grant execute on function public.review_attendance_record(uuid,uuid,boolean,text)
  to service_role;
