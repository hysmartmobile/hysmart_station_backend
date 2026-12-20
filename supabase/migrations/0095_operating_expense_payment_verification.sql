-- HySmart Station v2.45.22: independently verify payment of approved branch expenses.
-- Apply after 0094. Existing approved and pending expenses begin as unpaid.

alter table public.operating_expenses
  add column if not exists payment_status text not null default 'unpaid',
  add column if not exists paid_by uuid references auth.users(id),
  add column if not exists paid_at timestamptz,
  add column if not exists payment_method text,
  add column if not exists payment_reference text;

do $$ begin
  if not exists (select 1 from pg_constraint where conname='operating_expenses_payment_status_check') then
    alter table public.operating_expenses add constraint operating_expenses_payment_status_check
      check (payment_status in ('unpaid','paid'));
  end if;
  if not exists (select 1 from pg_constraint where conname='operating_expenses_payment_method_check') then
    alter table public.operating_expenses add constraint operating_expenses_payment_method_check
      check (payment_method is null or payment_method in ('cash','bank_transfer','pos','other'));
  end if;
  if not exists (select 1 from pg_constraint where conname='operating_expenses_payment_integrity') then
    alter table public.operating_expenses add constraint operating_expenses_payment_integrity check (
      (payment_status='unpaid' and paid_by is null and paid_at is null and payment_method is null and payment_reference is null)
      or (payment_status='paid' and status='approved' and paid_by is not null and paid_at is not null
          and payment_method is not null and length(trim(coalesce(payment_reference,''))) >= 3)
    );
  end if;
end $$;

create or replace function public.guard_operating_expense_change()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
begin
  if row(new.company_id,new.station_id,new.category,new.description,new.amount,new.incurred_on,new.reference,new.requested_by,new.requested_at)
     is distinct from
     row(old.company_id,old.station_id,old.category,old.description,old.amount,old.incurred_on,old.reference,old.requested_by,old.requested_at) then
    raise exception 'OPERATING_EXPENSE_SUBMISSION_IMMUTABLE';
  end if;

  if old.status='pending' then
    if new.status not in ('approved','rejected') or new.reviewed_by is null or new.reviewed_at is null or new.reviewed_by=old.requested_by then
      raise exception 'INVALID_OPERATING_EXPENSE_REVIEW';
    end if;
    if row(new.payment_status,new.paid_by,new.paid_at,new.payment_method,new.payment_reference)
       is distinct from row(old.payment_status,old.paid_by,old.paid_at,old.payment_method,old.payment_reference) then
      raise exception 'EXPENSE_PAYMENT_REQUIRES_APPROVED_STATE';
    end if;
  else
    if row(new.status,new.reviewed_by,new.reviewed_at,new.review_note)
       is distinct from row(old.status,old.reviewed_by,old.reviewed_at,old.review_note) then
      raise exception 'OPERATING_EXPENSE_ALREADY_REVIEWED';
    end if;
    if old.payment_status='paid' then
      if row(new.payment_status,new.paid_by,new.paid_at,new.payment_method,new.payment_reference)
         is distinct from row(old.payment_status,old.paid_by,old.paid_at,old.payment_method,old.payment_reference) then
        raise exception 'OPERATING_EXPENSE_ALREADY_PAID';
      end if;
    elsif new.payment_status='paid' then
      if old.status<>'approved' or new.paid_by is null or new.paid_at is null or new.payment_method is null
         or length(trim(coalesce(new.payment_reference,'')))<3 or new.paid_by=old.requested_by then
        raise exception 'EXPENSE_PAYMENT_EVIDENCE_REQUIRED';
      end if;
    else
      raise exception 'INVALID_EXPENSE_PAYMENT_TRANSITION';
    end if;
  end if;
  return new;
end $$;

create or replace function public.audit_operating_expense_change()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
begin
  if tg_op='INSERT' then
    insert into public.audit_events(company_id,station_id,actor_user_id,action,entity_type,entity_id,metadata)
    values(new.company_id,new.station_id,new.requested_by,'OPERATING_EXPENSE_SUBMITTED','operating_expense',new.id,
      jsonb_build_object('category',new.category,'amount',new.amount,'incurredOn',new.incurred_on,'reference',new.reference,'status',new.status));
  elsif new.status is distinct from old.status then
    insert into public.audit_events(company_id,station_id,actor_user_id,action,entity_type,entity_id,metadata)
    values(new.company_id,new.station_id,new.reviewed_by,case when new.status='approved' then 'OPERATING_EXPENSE_APPROVED' else 'OPERATING_EXPENSE_REJECTED' end,'operating_expense',new.id,
      jsonb_build_object('category',new.category,'amount',new.amount,'incurredOn',new.incurred_on,'reference',new.reference,'status',new.status,'reviewNote',new.review_note));
  elsif new.payment_status is distinct from old.payment_status then
    insert into public.audit_events(company_id,station_id,actor_user_id,action,entity_type,entity_id,metadata)
    values(new.company_id,new.station_id,new.paid_by,'OPERATING_EXPENSE_MARKED_PAID','operating_expense',new.id,
      jsonb_build_object('amount',new.amount,'paymentMethod',new.payment_method,'paymentReference',new.payment_reference));
  end if;
  return new;
end $$;
