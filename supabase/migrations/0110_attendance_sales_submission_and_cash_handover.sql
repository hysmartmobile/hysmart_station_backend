-- HySmart Station v2.47.0: attendance-gated nozzle operation and manager-approved sales collections.
-- Additive migration. Existing approved meter and collection ledgers remain authoritative.

alter table public.nozzle_sessions
  add column if not exists attendance_record_id uuid references public.attendance_records(id) on delete restrict;
create index if not exists nozzle_sessions_attendance_idx
  on public.nozzle_sessions(attendance_record_id, claimed_at desc);

-- A nozzle claim is only valid inside the attendant's currently open attendance record.
create or replace function public.claim_nozzle_session(
  p_station_id uuid,p_cash_shift_id uuid,p_nozzle_id uuid,p_attendant_id uuid,
  p_opening_meter numeric,p_notes text default null
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
  v_shift public.station_cash_shifts%rowtype;
  v_nozzle public.pump_nozzles%rowtype;
  v_attendance public.attendance_records%rowtype;
  v_unit text;
  v_opening public.shift_meter_openings%rowtype;
  v_session public.nozzle_sessions%rowtype;
begin
  if exists(select 1 from public.nozzle_sessions s where s.station_id=p_station_id
    and s.attendant_id=p_attendant_id and s.status in ('opening_pending','active','closing_pending')) then
    raise exception 'ATTENDANT_SESSION_ALREADY_ACTIVE';
  end if;
  select * into v_attendance from public.attendance_records
   where station_id=p_station_id and user_id=p_attendant_id and clock_out_at is null
   order by clock_in_at desc limit 1 for update;
  if not found then raise exception 'ATTENDANCE_CHECK_IN_REQUIRED'; end if;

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
    station_id,cash_shift_id,nozzle_id,attendant_id,unit_of_measure,opening_id,attendance_record_id,status
  ) values (
    p_station_id,p_cash_shift_id,p_nozzle_id,p_attendant_id,v_unit,null,v_attendance.id,'opening_pending'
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

-- Checkout is deliberately submitted only after the attendance clock-out event.
create or replace function public.submit_nozzle_session_checkout(
  p_session_id uuid,p_attendant_id uuid,p_current_meter numeric,p_notes text default null,p_idempotency_key uuid default null
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
  v public.nozzle_sessions%rowtype;
  v_price numeric(14,2);
  v_reading jsonb;
  v_shift public.station_cash_shifts%rowtype;
  v_attendance public.attendance_records%rowtype;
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
  if v.attendance_record_id is not null then
    select * into v_attendance from public.attendance_records
     where id=v.attendance_record_id and station_id=v.station_id and user_id=p_attendant_id;
    if not found or v_attendance.clock_out_at is null then raise exception 'ATTENDANCE_CHECKOUT_REQUIRED'; end if;
  else
    -- Grandfather a session created before v2.47.0; if it has a matching attendance
    -- record, that record must be checked out before the legacy session can close.
    select * into v_attendance from public.attendance_records
     where station_id=v.station_id and user_id=p_attendant_id order by clock_in_at desc limit 1;
    if found and v_attendance.clock_out_at is null then raise exception 'ATTENDANCE_CHECKOUT_REQUIRED'; end if;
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
    v_reading:=public.record_shift_kg_meter_reading(v.station_id,v.nozzle_id,p_current_meter,v_price,p_attendant_id,v.cash_shift_id,current_date,p_notes,p_idempotency_key);
  else
    v_reading:=public.record_shift_meter_reading(v.station_id,v.nozzle_id,p_current_meter,v_price,p_attendant_id,v.cash_shift_id,current_date,p_notes,p_idempotency_key);
  end if;
  update public.nozzle_sessions set status='closing_pending',closing_reading_id=(v_reading->>'id')::uuid,updated_at=now()
   where id=v.id returning * into v;
  return jsonb_build_object('session',to_jsonb(v),'reading',v_reading);
end $$;
revoke all on function public.submit_nozzle_session_checkout(uuid,uuid,numeric,text,uuid) from public,anon,authenticated;
grant execute on function public.submit_nozzle_session_checkout(uuid,uuid,numeric,text,uuid) to service_role;

create table if not exists public.attendant_sales_submissions (
  id uuid primary key,
  station_id uuid not null references public.stations(id) on delete cascade,
  cash_shift_id uuid not null references public.station_cash_shifts(id) on delete restrict,
  attendance_record_id uuid not null references public.attendance_records(id) on delete restrict,
  nozzle_session_id uuid not null references public.nozzle_sessions(id) on delete restrict,
  reading_id uuid not null,
  unit_of_measure text not null check(unit_of_measure in ('litre','kg')),
  revision integer not null check(revision > 0),
  attendant_id uuid not null references auth.users(id),
  expected_quantity numeric(16,3) not null check(expected_quantity >= 0),
  expected_sales numeric(16,2) not null check(expected_sales >= 0),
  cash_amount numeric(16,2) not null default 0 check(cash_amount >= 0),
  pos_amount numeric(16,2) not null default 0 check(pos_amount >= 0),
  bank_transfer_amount numeric(16,2) not null default 0 check(bank_transfer_amount >= 0),
  other_amount numeric(16,2) not null default 0 check(other_amount >= 0),
  total_collected numeric(16,2) generated always as (cash_amount+pos_amount+bank_transfer_amount+other_amount) stored,
  sales_variance numeric(16,2) generated always as (cash_amount+pos_amount+bank_transfer_amount+other_amount-expected_sales) stored,
  cash_recipient_user_id uuid references auth.users(id),
  cash_handover_id uuid references public.branch_accountability_transactions(id) on delete restrict,
  idempotency_key uuid not null unique,
  notes text,
  status text not null default 'pending' check(status in ('pending','approved','rejected')),
  submitted_at timestamptz not null default now(),
  reviewed_by uuid references auth.users(id),
  reviewed_at timestamptz,
  review_note text,
  constraint attendant_sales_submission_cash_recipient check(cash_amount=0 or (cash_recipient_user_id is not null and cash_handover_id is not null)),
  constraint attendant_sales_submission_review_integrity check(
    (status='pending' and reviewed_by is null and reviewed_at is null)
    or (status in ('approved','rejected') and reviewed_by is not null and reviewed_at is not null)
  ),
  unique(unit_of_measure,reading_id,revision)
);
create unique index if not exists attendant_sales_submission_one_open_per_reading
  on public.attendant_sales_submissions(unit_of_measure,reading_id) where status in ('pending','approved');
create index if not exists attendant_sales_submission_branch_queue
  on public.attendant_sales_submissions(station_id,status,submitted_at desc);
create index if not exists attendant_sales_submission_attendant_history
  on public.attendant_sales_submissions(attendant_id,submitted_at desc);
create or replace function public.guard_attendant_sales_submission_change()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
begin
  if tg_op='DELETE' then raise exception 'ATTENDANT_SALES_SUBMISSION_IMMUTABLE'; end if;
  if row(new.id,new.station_id,new.cash_shift_id,new.attendance_record_id,new.nozzle_session_id,new.reading_id,
      new.unit_of_measure,new.revision,new.attendant_id,new.expected_quantity,new.expected_sales,new.cash_amount,
      new.pos_amount,new.bank_transfer_amount,new.other_amount,new.cash_recipient_user_id,new.cash_handover_id,
      new.idempotency_key,new.notes,new.submitted_at)
     is distinct from
     row(old.id,old.station_id,old.cash_shift_id,old.attendance_record_id,old.nozzle_session_id,old.reading_id,
      old.unit_of_measure,old.revision,old.attendant_id,old.expected_quantity,old.expected_sales,old.cash_amount,
      old.pos_amount,old.bank_transfer_amount,old.other_amount,old.cash_recipient_user_id,old.cash_handover_id,
      old.idempotency_key,old.notes,old.submitted_at) then
    raise exception 'ATTENDANT_SALES_SUBMISSION_IMMUTABLE';
  end if;
  if old.status<>'pending' or new.status not in ('approved','rejected') or new.reviewed_by is null or new.reviewed_at is null then
    raise exception 'INVALID_ATTENDANT_SALES_REVIEW_TRANSITION';
  end if;
  return new;
end $$;
drop trigger if exists attendant_sales_submission_immutable_guard on public.attendant_sales_submissions;
create trigger attendant_sales_submission_immutable_guard
before update or delete on public.attendant_sales_submissions
for each row execute function public.guard_attendant_sales_submission_change();
alter table public.attendant_sales_submissions enable row level security;
revoke all on public.attendant_sales_submissions from anon,authenticated;
revoke insert,update,delete on public.attendant_sales_submissions from service_role;
grant select on public.attendant_sales_submissions to service_role;

alter table public.sales_collections
  add column if not exists attendant_submission_id uuid references public.attendant_sales_submissions(id) on delete restrict;
alter table public.kg_sales_collections
  add column if not exists attendant_submission_id uuid references public.attendant_sales_submissions(id) on delete restrict;
create index if not exists sales_collections_attendant_submission_idx on public.sales_collections(attendant_submission_id) where attendant_submission_id is not null;
create index if not exists kg_sales_collections_attendant_submission_idx on public.kg_sales_collections(attendant_submission_id) where attendant_submission_id is not null;

create or replace function public.submit_attendant_sales_submission(
  p_station_id uuid,p_reading_id uuid,p_unit text,p_attendant_id uuid,
  p_cash_amount numeric,p_pos_amount numeric,p_bank_transfer_amount numeric,p_other_amount numeric,
  p_cash_recipient_user_id uuid,p_notes text,p_idempotency_key uuid
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
  v_session public.nozzle_sessions%rowtype;
  v_attendance public.attendance_records%rowtype;
  v_shift public.station_cash_shifts%rowtype;
  v_company_id uuid;
  v_expected numeric(16,2);
  v_quantity numeric(16,3);
  v_cash numeric(16,2):=round(coalesce(p_cash_amount,0),2);
  v_pos numeric(16,2):=round(coalesce(p_pos_amount,0),2);
  v_bank numeric(16,2):=round(coalesce(p_bank_transfer_amount,0),2);
  v_other numeric(16,2):=round(coalesce(p_other_amount,0),2);
  v_revision integer;
  v_id uuid:=gen_random_uuid();
  v_handover_id uuid;
  v_reference text;
  v_submission public.attendant_sales_submissions%rowtype;
  v_previous public.attendant_sales_submissions%rowtype;
  v_recipient_valid boolean:=false;
begin
  if p_idempotency_key is null then raise exception 'IDEMPOTENCY_KEY_REQUIRED'; end if;
  select * into v_submission from public.attendant_sales_submissions where idempotency_key=p_idempotency_key;
  if found then
    if v_submission.station_id<>p_station_id or v_submission.attendant_id<>p_attendant_id or v_submission.reading_id<>p_reading_id then raise exception 'IDEMPOTENCY_KEY_REUSED'; end if;
    return to_jsonb(v_submission);
  end if;
  if p_unit is null or p_unit not in ('litre','kg') or least(v_cash,v_pos,v_bank,v_other)<0 then
    raise exception 'INVALID_SALES_COLLECTION_SPLIT';
  end if;
  select * into v_session from public.nozzle_sessions
   where station_id=p_station_id and attendant_id=p_attendant_id and status='completed'
     and closing_reading_id=p_reading_id and unit_of_measure=p_unit for update;
  if not found then raise exception 'APPROVED_COMPLETED_NOZZLE_SESSION_REQUIRED'; end if;
  if not exists(select 1 from public.station_members where station_id=p_station_id and role='STATION_MANAGER' and status='active') then
    raise exception 'ACTIVE_BRANCH_MANAGER_REQUIRED';
  end if;
  select * into v_attendance from public.attendance_records
   where id=v_session.attendance_record_id and station_id=p_station_id and user_id=p_attendant_id;
  if not found or v_attendance.clock_out_at is null then raise exception 'ATTENDANCE_CHECKOUT_REQUIRED'; end if;
  select * into v_shift from public.station_cash_shifts
   where id=v_session.cash_shift_id and station_id=p_station_id and cashier_user_id=p_attendant_id and status='open' for update;
  if not found then raise exception 'OPEN_CASH_SHIFT_REQUIRED'; end if;
  select company_id into v_company_id from public.stations where id=p_station_id;
  if p_unit='kg' then
    select expected_amount,kg_sold into v_expected,v_quantity from public.kg_nozzle_meter_readings
     where id=p_reading_id and station_id=p_station_id and cash_shift_id=v_shift.id and recorded_by=p_attendant_id and status='approved';
  else
    select expected_amount,litres_sold into v_expected,v_quantity from public.nozzle_meter_readings
     where id=p_reading_id and station_id=p_station_id and cash_shift_id=v_shift.id and recorded_by=p_attendant_id and status='approved';
  end if;
  if v_expected is null then raise exception 'APPROVED_READING_NOT_FOUND'; end if;
  if v_cash>0 then
    if p_cash_recipient_user_id is null or p_cash_recipient_user_id=p_attendant_id then raise exception 'VALID_CASH_RECIPIENT_REQUIRED'; end if;
    select exists(select 1 from public.station_members where station_id=p_station_id and user_id=p_cash_recipient_user_id and role='STATION_MANAGER' and status='active')
      or exists(select 1 from public.company_members where company_id=v_company_id and user_id=p_cash_recipient_user_id and role in ('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR') and status='active')
      into v_recipient_valid;
    if not v_recipient_valid then raise exception 'CASH_RECIPIENT_NOT_AUTHORIZED'; end if;
  end if;
  select coalesce(max(revision),0)+1 into v_revision from public.attendant_sales_submissions
   where unit_of_measure=p_unit and reading_id=p_reading_id;
  if v_revision>1 then
    select * into v_previous from public.attendant_sales_submissions
     where unit_of_measure=p_unit and reading_id=p_reading_id and revision=v_revision-1 and status='rejected';
    if not found then raise exception 'SALES_SUBMISSION_ALREADY_EXISTS'; end if;
  end if;
  if v_previous.cash_handover_id is not null then
    -- Cash custody is a separate immutable transaction. A rejected sales report
    -- may correct POS/bank figures, but cannot silently alter or duplicate the cash handover.
    if v_cash<>v_previous.cash_amount or p_cash_recipient_user_id is distinct from v_previous.cash_recipient_user_id then
      raise exception 'CASH_HANDOVER_REVISION_MISMATCH';
    end if;
    v_handover_id:=v_previous.cash_handover_id;
  elsif v_cash>0 then
    v_reference:='CASH-'||replace(upper(v_id::text),'-','');
    insert into public.branch_accountability_transactions(
      company_id,station_id,transaction_type,direction,from_user_id,to_user_id,amount,currency,
      transaction_date,reference,description,related_shift_id,recorded_by
    ) values (
      v_company_id,p_station_id,'cash_handover','outgoing',p_attendant_id,p_cash_recipient_user_id,v_cash,'NGN',
      current_date,v_reference,'Cash collected from approved nozzle sales; recipient confirmation required.',v_shift.id,p_attendant_id
    ) returning id into v_handover_id;
  end if;
  insert into public.attendant_sales_submissions(
    id,station_id,cash_shift_id,attendance_record_id,nozzle_session_id,reading_id,unit_of_measure,revision,
    attendant_id,expected_quantity,expected_sales,cash_amount,pos_amount,bank_transfer_amount,other_amount,
    cash_recipient_user_id,cash_handover_id,idempotency_key,notes
  ) values (
    v_id,p_station_id,v_shift.id,v_attendance.id,v_session.id,p_reading_id,p_unit,v_revision,
    p_attendant_id,v_quantity,v_expected,v_cash,v_pos,v_bank,v_other,p_cash_recipient_user_id,v_handover_id,
    p_idempotency_key,left(coalesce(p_notes,''),1000)
  ) returning * into v_submission;
  insert into public.audit_events(company_id,station_id,actor_user_id,action,entity_type,entity_id,metadata)
  values(v_company_id,p_station_id,p_attendant_id,'ATTENDANT_SALES_SUBMISSION_CREATED','attendant_sales_submission',v_submission.id,
    jsonb_build_object('readingId',p_reading_id,'unit',p_unit,'expectedQuantity',v_quantity,'expectedSales',v_expected,
      'cashAmount',v_cash,'posAmount',v_pos,'bankTransferAmount',v_bank,'otherAmount',v_other,
      'totalCollected',v_cash+v_pos+v_bank+v_other,'cashHandoverId',v_handover_id));
  return to_jsonb(v_submission);
end $$;
revoke all on function public.submit_attendant_sales_submission(uuid,uuid,text,uuid,numeric,numeric,numeric,numeric,uuid,text,uuid) from public,anon,authenticated;
grant execute on function public.submit_attendant_sales_submission(uuid,uuid,text,uuid,numeric,numeric,numeric,numeric,uuid,text,uuid) to service_role;

create or replace function public.review_attendant_sales_submission(
  p_submission_id uuid,p_station_id uuid,p_reviewer uuid,p_approve boolean,p_note text default null
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
  v public.attendant_sales_submissions%rowtype;
  v_collection jsonb;
  v_id uuid;
  v_method text;
  v_amount numeric(16,2);
begin
  select * into v from public.attendant_sales_submissions
   where id=p_submission_id and station_id=p_station_id for update;
  if not found then raise exception 'SALES_SUBMISSION_NOT_FOUND'; end if;
  if v.status<>'pending' then raise exception 'SALES_SUBMISSION_ALREADY_REVIEWED'; end if;
  if v.attendant_id=p_reviewer then raise exception 'SELF_APPROVAL_NOT_ALLOWED'; end if;
  if not exists(select 1 from public.station_members where station_id=p_station_id and user_id=p_reviewer and role='STATION_MANAGER' and status='active') then
    raise exception 'EXACT_BRANCH_MANAGER_REQUIRED';
  end if;
  if not p_approve and length(trim(coalesce(p_note,'')))<3 then raise exception 'REJECTION_REASON_REQUIRED'; end if;
  if p_approve and abs(v.sales_variance)>=0.01 and length(trim(coalesce(p_note,'')))<3 then raise exception 'VARIANCE_REVIEW_NOTE_REQUIRED'; end if;
  if p_approve then
    for v_method,v_amount in select * from (values
      ('cash'::text,v.cash_amount),('pos'::text,v.pos_amount),('bank_transfer'::text,v.bank_transfer_amount),('other'::text,v.other_amount)
    ) as payment(method,amount) where amount>0
    loop
      if v.unit_of_measure='kg' then
        v_collection:=public.record_kg_sales_collection(p_station_id,v.reading_id,v.cash_shift_id,v_amount,v_method,null,v.attendant_id,'Approved attendant sales submission '||v.id,gen_random_uuid());
        v_id:=(v_collection->>'id')::uuid;
        update public.kg_sales_collections set attendant_submission_id=v.id where id=v_id;
      else
        v_collection:=public.record_shift_sales_collection(p_station_id,v.reading_id,v.cash_shift_id,v_amount,v_method,null,v.attendant_id,'Approved attendant sales submission '||v.id,gen_random_uuid());
        v_id:=(v_collection->>'id')::uuid;
        update public.sales_collections set attendant_submission_id=v.id where id=v_id;
      end if;
    end loop;
  end if;
  update public.attendant_sales_submissions set status=case when p_approve then 'approved' else 'rejected' end,
    reviewed_by=p_reviewer,reviewed_at=now(),review_note=left(coalesce(p_note,''),1000)
   where id=v.id returning * into v;
  insert into public.audit_events(company_id,station_id,actor_user_id,action,entity_type,entity_id,metadata)
  select st.company_id,p_station_id,p_reviewer,
    case when p_approve then 'ATTENDANT_SALES_SUBMISSION_APPROVED' else 'ATTENDANT_SALES_SUBMISSION_REJECTED' end,
    'attendant_sales_submission',v.id,
    jsonb_build_object('attendantId',v.attendant_id,'expectedSales',v.expected_sales,'totalCollected',v.total_collected,
      'salesVariance',v.sales_variance,'note',left(coalesce(p_note,''),1000))
  from public.stations st where st.id=p_station_id;
  return to_jsonb(v);
end $$;
revoke all on function public.review_attendant_sales_submission(uuid,uuid,uuid,boolean,text) from public,anon,authenticated;
grant execute on function public.review_attendant_sales_submission(uuid,uuid,uuid,boolean,text) to service_role;

-- Do not close the cashier's financial shift while any attendant sales report remains unresolved.
create or replace function public.prevent_cash_shift_close_with_pending_attendant_sales()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
begin
  if old.status='open' and new.status='closed' and exists(
    select 1 from public.attendant_sales_submissions s
    where s.cash_shift_id=old.id and s.status in ('pending','rejected')
  ) then raise exception 'ATTENDANT_SALES_SUBMISSIONS_PENDING'; end if;
  if old.status='open' and new.status='closed' and exists(
    select 1 from public.nozzle_sessions s
    where s.cash_shift_id=old.id and s.status='completed' and s.attendance_record_id is not null
      and not exists(select 1 from public.attendant_sales_submissions sub
        where sub.nozzle_session_id=s.id and sub.status='approved')
  ) then raise exception 'ATTENDANT_SALES_SUBMISSION_REQUIRED'; end if;
  if old.status='open' and new.status='closed' and exists(
    select 1 from public.branch_accountability_transactions h
    where h.related_shift_id=old.id and h.from_user_id=old.cashier_user_id
      and h.transaction_type='cash_handover' and h.status in ('pending_acknowledgement','disputed')
  ) then raise exception 'CASH_HANDOVER_UNRESOLVED'; end if;
  return new;
end $$;
drop trigger if exists prevent_cash_shift_close_with_pending_attendant_sales on public.station_cash_shifts;
create trigger prevent_cash_shift_close_with_pending_attendant_sales
before update of status on public.station_cash_shifts
for each row execute function public.prevent_cash_shift_close_with_pending_attendant_sales();

notify pgrst, 'reload schema';
