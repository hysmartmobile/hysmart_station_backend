-- Keep attendant sales approval exclusively within the Branch Manager workflow.
-- Company leadership reviews branch submissions through the company oversight workflow.

create or replace function public.review_attendant_sales_submission(
  p_submission_id uuid,
  p_station_id uuid,
  p_reviewer uuid,
  p_approve boolean,
  p_note text default null
) returns jsonb
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
  v public.attendant_sales_submissions%rowtype;
  v_collection jsonb;
  v_id uuid;
  v_method text;
  v_amount numeric(16,2);
begin
  select * into v
  from public.attendant_sales_submissions
  where id=p_submission_id and station_id=p_station_id
  for update;

  if not found then
    raise exception 'SALES_SUBMISSION_NOT_FOUND';
  end if;

  if v.status<>'pending' then
    raise exception 'SALES_SUBMISSION_ALREADY_REVIEWED';
  end if;

  if v.attendant_id=p_reviewer then
    raise exception 'SELF_APPROVAL_NOT_ALLOWED';
  end if;

  if exists(
    select 1
    from public.stations st
    join public.company_members cm on cm.company_id=st.company_id
    where st.id=p_station_id
      and cm.user_id=p_reviewer
      and cm.status='active'
      and cm.role in ('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR')
  ) then
    raise exception 'COMPANY_LEADERSHIP_REVIEW_FORBIDDEN';
  end if;

  if not exists(
    select 1
    from public.station_members
    where station_id=p_station_id
      and user_id=p_reviewer
      and role='STATION_MANAGER'
      and status='active'
  ) then
    raise exception 'EXACT_BRANCH_MANAGER_REQUIRED';
  end if;

  if not p_approve and length(trim(coalesce(p_note,'')))<3 then
    raise exception 'REJECTION_REASON_REQUIRED';
  end if;

  if p_approve and abs(v.sales_variance)>=0.01
     and length(trim(coalesce(p_note,'')))<3 then
    raise exception 'VARIANCE_REVIEW_NOTE_REQUIRED';
  end if;

  if p_approve then
    for v_method,v_amount in
      select * from (values
        ('cash'::text,v.cash_amount),
        ('pos'::text,v.pos_amount),
        ('bank_transfer'::text,v.bank_transfer_amount),
        ('other'::text,v.other_amount)
      ) as payment(method,amount)
      where amount>0
    loop
      if v.unit_of_measure='kg' then
        v_collection:=public.record_kg_sales_collection(
          p_station_id,v.reading_id,v.cash_shift_id,v_amount,v_method,
          null,v.attendant_id,
          'Approved attendant sales submission '||v.id,
          gen_random_uuid()
        );
        v_id:=(v_collection->>'id')::uuid;
        update public.kg_sales_collections
        set attendant_submission_id=v.id
        where id=v_id;
      else
        v_collection:=public.record_shift_sales_collection(
          p_station_id,v.reading_id,v.cash_shift_id,v_amount,v_method,
          null,v.attendant_id,
          'Approved attendant sales submission '||v.id,
          gen_random_uuid()
        );
        v_id:=(v_collection->>'id')::uuid;
        update public.sales_collections
        set attendant_submission_id=v.id
        where id=v_id;
      end if;
    end loop;
  end if;

  update public.attendant_sales_submissions
  set status=case when p_approve then 'approved' else 'rejected' end,
      reviewed_by=p_reviewer,
      reviewed_at=now(),
      review_note=left(coalesce(p_note,''),1000)
  where id=v.id
  returning * into v;

  insert into public.audit_events(
    company_id,station_id,actor_user_id,action,entity_type,entity_id,metadata
  )
  select st.company_id,p_station_id,p_reviewer,
    case when p_approve
      then 'ATTENDANT_SALES_SUBMISSION_APPROVED'
      else 'ATTENDANT_SALES_SUBMISSION_REJECTED'
    end,
    'attendant_sales_submission',
    v.id,
    jsonb_build_object(
      'attendantId',v.attendant_id,
      'expectedSales',v.expected_sales,
      'totalCollected',v.total_collected,
      'salesVariance',v.sales_variance,
      'note',left(coalesce(p_note,''),1000)
    )
  from public.stations st
  where st.id=p_station_id;

  return to_jsonb(v);
end;
$$;

revoke all on function public.review_attendant_sales_submission(uuid,uuid,uuid,boolean,text)
  from public,anon,authenticated;

grant execute on function public.review_attendant_sales_submission(uuid,uuid,uuid,boolean,text)
  to service_role;

notify pgrst, 'reload schema';
