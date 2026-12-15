-- HySmart Station v2.30.1 corrective integration migration.
-- Align company-director authorization, secure stock adjustment RPCs, and enforce kg tank capacity.
create or replace function public.review_tank_delivery_gauge(p_review_id uuid,p_reviewer uuid,p_approve boolean,p_note text default null)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_review public.tank_delivery_gauge_reviews%rowtype; v_is_owner boolean;
begin
 select * into v_review from public.tank_delivery_gauge_reviews where id=p_review_id for update;
 if not found then raise exception 'DELIVERY_GAUGE_REVIEW_NOT_FOUND'; end if;
 select exists(select 1 from public.company_members where company_id=v_review.company_id and user_id=p_reviewer and status='active' and role in ('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR')) into v_is_owner;
 if not v_is_owner then raise exception 'COMPANY_OWNER_APPROVAL_REQUIRED'; end if;
 if v_review.status<>'pending' then raise exception 'DELIVERY_GAUGE_ALREADY_REVIEWED'; end if;
 if v_review.submitted_by=p_reviewer then raise exception 'SELF_APPROVAL_NOT_ALLOWED'; end if;
 if (not p_approve or abs(v_review.variance_units)>0.001) and length(trim(coalesce(p_note,'')))<5 then raise exception 'REVIEW_EXPLANATION_REQUIRED'; end if;
 update public.tank_delivery_gauge_reviews set status=case when p_approve then 'approved' else 'rejected' end,reviewed_by=p_reviewer,reviewed_at=now(),review_note=nullif(trim(p_note),'') where id=p_review_id returning * into v_review;
 return to_jsonb(v_review);
end $$;

create or replace function public.request_station_fuel_price_change(
 p_station_id uuid,p_product_id uuid,p_proposed_price numeric,p_reason text,p_submitted_by uuid
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_station public.stations%rowtype; v_product public.fuel_products%rowtype; v_price public.station_fuel_prices%rowtype; v_request public.fuel_price_change_requests%rowtype; v_authorized boolean;
begin
 if p_proposed_price is null or p_proposed_price<0 or length(trim(coalesce(p_reason,'')))<5 then raise exception 'INVALID_PRICE_REQUEST'; end if;
 select * into v_station from public.stations where id=p_station_id;
 if not found then raise exception 'STATION_NOT_FOUND'; end if;
 select * into v_product from public.fuel_products where id=p_product_id and company_id=v_station.company_id and status='active';
 if not found then raise exception 'FUEL_PRODUCT_NOT_FOUND'; end if;
 select exists(select 1 from public.company_members where company_id=v_station.company_id and user_id=p_submitted_by and status='active' and role in ('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR')) or exists(select 1 from public.station_members where station_id=p_station_id and user_id=p_submitted_by and role='STATION_MANAGER' and status='active') into v_authorized;
 if not v_authorized then raise exception 'MANAGER_OR_OWNER_REQUIRED'; end if;
 select * into v_price from public.station_fuel_prices where station_id=p_station_id and product_id=p_product_id for update;
 if not found then raise exception 'APPROVED_FUEL_PRICE_NOT_CONFIGURED'; end if;
 if round(p_proposed_price,2)=round(v_price.approved_price_per_unit,2) then raise exception 'PRICE_UNCHANGED'; end if;
 insert into public.fuel_price_change_requests(company_id,station_id,product_id,previous_price_per_unit,proposed_price_per_unit,unit_of_measure,reason,submitted_by)
 values(v_station.company_id,p_station_id,p_product_id,v_price.approved_price_per_unit,p_proposed_price,v_product.unit_of_measure,trim(p_reason),p_submitted_by) returning * into v_request;
 return to_jsonb(v_request);
exception when unique_violation then raise exception 'PRICE_CHANGE_ALREADY_PENDING';
end $$;

create or replace function public.review_station_fuel_price_change(p_request_id uuid,p_reviewer uuid,p_approve boolean,p_note text default null)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_req public.fuel_price_change_requests%rowtype; v_owner boolean;
begin
 select * into v_req from public.fuel_price_change_requests where id=p_request_id for update;
 if not found then raise exception 'PRICE_REQUEST_NOT_FOUND'; end if;
 select exists(select 1 from public.company_members where company_id=v_req.company_id and user_id=p_reviewer and status='active' and role in ('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR')) into v_owner;
 if not v_owner then raise exception 'COMPANY_OWNER_APPROVAL_REQUIRED'; end if;
 if v_req.status<>'pending' then raise exception 'PRICE_REQUEST_ALREADY_REVIEWED'; end if;
 if v_req.submitted_by=p_reviewer then raise exception 'SELF_APPROVAL_NOT_ALLOWED'; end if;
 if not p_approve and length(trim(coalesce(p_note,'')))<5 then raise exception 'REVIEW_EXPLANATION_REQUIRED'; end if;
 update public.fuel_price_change_requests set status=case when p_approve then 'approved' else 'rejected' end,reviewed_by=p_reviewer,reviewed_at=now(),review_note=nullif(trim(p_note),'') where id=p_request_id returning * into v_req;
 if p_approve then
   update public.station_fuel_prices set approved_price_per_unit=v_req.proposed_price_per_unit,effective_at=now(),updated_by=p_reviewer,updated_at=now()
   where station_id=v_req.station_id and product_id=v_req.product_id;
 end if;
 return to_jsonb(v_req);
end $$;

create or replace function public.review_stock_adjustment(p_request_id uuid,p_reviewer uuid,p_approve boolean,p_note text default null)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_req public.stock_adjustment_requests%rowtype; v_tank public.station_tanks%rowtype; v_book numeric(14,2); v_next numeric(14,2);
begin
 select * into v_req from public.stock_adjustment_requests where id=p_request_id for update;
 if not found then raise exception 'ADJUSTMENT_NOT_FOUND'; end if;
 if not exists(select 1 from public.stations s join public.company_members cm on cm.company_id=s.company_id where s.id=v_req.station_id and cm.user_id=p_reviewer and cm.status='active' and cm.role in ('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR')) then raise exception 'COMPANY_OWNER_APPROVAL_REQUIRED'; end if;
 if v_req.status<>'pending' then raise exception 'ADJUSTMENT_ALREADY_REVIEWED'; end if;
 if v_req.requested_by=p_reviewer then raise exception 'SELF_APPROVAL_NOT_ALLOWED'; end if;
 if not p_approve then update public.stock_adjustment_requests set status='rejected',reviewed_by=p_reviewer,reviewed_at=now(),review_note=left(coalesce(p_note,''),1000) where id=p_request_id returning * into v_req; return to_jsonb(v_req); end if;
 select * into v_tank from public.station_tanks where id=v_req.tank_id and station_id=v_req.station_id for update;
 if not found then raise exception 'TANK_NOT_FOUND'; end if;
 v_book:=public.calculate_tank_book_stock(v_tank.id);
 v_next:=v_book+v_req.quantity_delta_litres;
 if v_next<0 then raise exception 'ADJUSTMENT_NEGATIVE_STOCK'; end if;
 if v_next>v_tank.capacity_litres then raise exception 'ADJUSTMENT_EXCEEDS_CAPACITY'; end if;
 insert into public.tank_stock_movements(station_id,tank_id,movement_type,quantity_litres,adjustment_request_id,created_by)
 values(v_req.station_id,v_req.tank_id,case when v_req.quantity_delta_litres>0 then 'adjustment_in' else 'adjustment_out' end,abs(v_req.quantity_delta_litres),v_req.id,p_reviewer);
 update public.stock_adjustment_requests set status='approved',reviewed_by=p_reviewer,reviewed_at=now(),review_note=left(coalesce(p_note,''),1000) where id=p_request_id returning * into v_req;
 return to_jsonb(v_req);
end $$;

create or replace function public.review_kg_stock_adjustment(p_request_id uuid,p_reviewer uuid,p_approve boolean,p_note text default null)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_req public.kg_stock_adjustment_requests%rowtype; v_tank public.station_tanks%rowtype; v_book numeric(14,2); v_next numeric(14,2);
begin
 select * into v_req from public.kg_stock_adjustment_requests where id=p_request_id for update;
 if not found then raise exception 'KG_ADJUSTMENT_NOT_FOUND'; end if;
 if not exists(select 1 from public.stations s join public.company_members cm on cm.company_id=s.company_id where s.id=v_req.station_id and cm.user_id=p_reviewer and cm.status='active' and cm.role in ('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR')) then raise exception 'COMPANY_OWNER_APPROVAL_REQUIRED'; end if;
 if v_req.status<>'pending' then raise exception 'KG_ADJUSTMENT_ALREADY_REVIEWED'; end if;
 if v_req.requested_by=p_reviewer then raise exception 'SELF_APPROVAL_NOT_ALLOWED'; end if;
 select * into v_tank from public.station_tanks where id=v_req.tank_id and station_id=v_req.station_id and status='active' for update;
 if not found then raise exception 'TANK_NOT_FOUND'; end if;
 if v_tank.unit_of_measure is distinct from 'kg' then raise exception 'FUEL_UNIT_MISMATCH'; end if;
 if not p_approve then update public.kg_stock_adjustment_requests set status='rejected',reviewed_by=p_reviewer,reviewed_at=now(),review_note=left(coalesce(p_note,''),1000) where id=p_request_id returning * into v_req; return to_jsonb(v_req); end if;
 v_book:=public.calculate_station_tank_book_stock_units(v_tank.id);
 v_next:=v_book+v_req.quantity_delta_kg;
 if v_next<0 then raise exception 'ADJUSTMENT_NEGATIVE_STOCK'; end if;
 if v_next>v_tank.capacity_units then raise exception 'ADJUSTMENT_EXCEEDS_CAPACITY'; end if;
 insert into public.kg_tank_stock_movements(station_id,tank_id,movement_type,quantity_kg,adjustment_request_id,created_by)
 values(v_req.station_id,v_req.tank_id,case when v_req.quantity_delta_kg>0 then 'adjustment_in' else 'adjustment_out' end,abs(v_req.quantity_delta_kg),v_req.id,p_reviewer);
 update public.kg_stock_adjustment_requests set status='approved',reviewed_by=p_reviewer,reviewed_at=now(),review_note=left(coalesce(p_note,''),1000) where id=p_request_id returning * into v_req;
 return to_jsonb(v_req);
end $$;

-- Current owner/manager RPC definitions updated for first-class COMPANY_DIRECTOR membership.
create or replace function public.create_station_for_owner(
  p_actor_user_id uuid,
  p_company_id uuid,
  p_name text,
  p_address text
)
returns jsonb
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
  v_station public.stations%rowtype;
  v_sub public.company_subscriptions%rowtype;
  v_trial_ends_at timestamptz;
  v_trial_active boolean := false;
  v_count integer := 0;
  v_name text := trim(p_name);
  v_address text := trim(p_address);
begin
  if p_actor_user_id is null or not exists(
    select 1 from public.company_members
    where company_id=p_company_id and user_id=p_actor_user_id and status='active'
      and role in ('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR')
  ) then
    raise exception 'FORBIDDEN: only an active company owner or director can create branches';
  end if;
  if length(v_name)<2 or length(v_name)>120 or length(v_address)<2 or length(v_address)>240 then
    raise exception 'Invalid branch name or address';
  end if;

  select trial_ends_at into v_trial_ends_at
    from public.companies where id=p_company_id for update;
  if not found then raise exception 'COMPANY_NOT_FOUND: company workspace not found'; end if;
  v_trial_active := v_trial_ends_at is not null and v_trial_ends_at > now();

  if not v_trial_active then
    select * into v_sub from public.company_subscriptions where company_id=p_company_id for update;
    if not found or v_sub.status <> 'active' or v_sub.current_period_end is null or v_sub.current_period_end <= now() then
      raise exception 'SUBSCRIPTION_REQUIRED: the free trial has ended; activate a paid plan to create branches';
    end if;
    select count(*) into v_count from public.stations where company_id=p_company_id and status='active';
    if v_count >= v_sub.branch_limit then
      raise exception 'BRANCH_LIMIT_REACHED: upgrade your plan to add another branch';
    end if;
  end if;

  insert into public.stations(company_id,name,address,created_by)
    values(p_company_id,v_name,v_address,p_actor_user_id)
    returning * into v_station;
  insert into public.audit_events(company_id,station_id,actor_user_id,action,entity_type,entity_id,metadata)
    values(p_company_id,v_station.id,p_actor_user_id,'STATION_CREATED','station',v_station.id::text,
      jsonb_build_object('name',v_station.name,'trialCreation',v_trial_active,
        'plan',case when v_trial_active then 'trial' else v_sub.plan end,
        'actorRole',(select role from public.company_members where company_id=p_company_id and user_id=p_actor_user_id and status='active')));
  return jsonb_build_object('id',v_station.id,'company_id',v_station.company_id,'name',v_station.name,
    'address',v_station.address,'status',v_station.status,'created_at',v_station.created_at);
end
$$;

create or replace function public.create_station_invitation(
  p_actor_user_id uuid, p_station_id uuid, p_email text, p_role text, p_token_hash text
) returns jsonb
language plpgsql security definer set search_path=public,pg_temp as $$
declare
  v_station public.stations%rowtype;
  v_owner boolean := false;
  v_manager boolean := false;
  v_id uuid;
  v_expiry timestamptz;
begin
  if p_actor_user_id is null or not exists(select 1 from auth.users where id=p_actor_user_id) then
    raise exception 'Authenticated user not found';
  end if;
  if p_role not in ('STATION_MANAGER','ATTENDANT') then raise exception 'Invalid invitation role'; end if;
  if p_email is null or length(trim(p_email)) > 254 or trim(p_email) !~* '^[A-Z0-9.!#$%&''*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)+$' then
    raise exception 'A valid invitee email address is required';
  end if;
  select * into v_station from public.stations where id=p_station_id;
  if not found then raise exception 'Station not found'; end if;
  select exists(select 1 from public.company_members where company_id=v_station.company_id and user_id=p_actor_user_id and status='active' and role in ('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR')) into v_owner;
  select exists(select 1 from public.station_members where station_id=p_station_id and user_id=p_actor_user_id and status='active' and role='STATION_MANAGER') into v_manager;
  if p_role='STATION_MANAGER' and not v_owner then raise exception 'Only company owner/admin can invite a manager'; end if;
  if p_role='ATTENDANT' and not (v_owner or v_manager) then raise exception 'Only owner/admin or assigned manager can invite attendants'; end if;
  update public.station_invitations set status='revoked'
    where lower(email)=lower(trim(p_email)) and station_id=p_station_id and status='pending';
  insert into public.station_invitations(station_id,email,phone,role,token_hash,invited_by)
    values(p_station_id,lower(trim(p_email)),null,p_role,p_token_hash,p_actor_user_id)
    returning id, expires_at into v_id,v_expiry;
  insert into public.audit_events(company_id,station_id,actor_user_id,action,entity_type,entity_id,metadata)
    values(v_station.company_id,p_station_id,p_actor_user_id,'INVITATION_CREATED','station_invitation',v_id::text,jsonb_build_object('email',lower(trim(p_email)),'role',p_role));
  return jsonb_build_object('id',v_id,'status','pending','expiresAt',v_expiry);
end $$;

create or replace function public.get_company_dashboard_summary(p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_company_id uuid;
  v_result jsonb;
begin
  select cm.company_id into v_company_id
  from public.company_members cm
  where cm.user_id = p_user_id
    and cm.role in ('COMPANY_OWNER', 'COMPANY_ADMIN', 'COMPANY_DIRECTOR')
    and cm.status = 'active'
  order by cm.created_at asc
  limit 1;

  if v_company_id is null then
    raise exception 'COMPANY_LEADER_REQUIRED';
  end if;

  select jsonb_build_object(
    'companyId', v_company_id,
    'asOf', now(),
    'branches', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', s.id,
        'name', s.name,
        'address', s.address,
        'status', s.status,
        'managerCount', coalesce((select count(*) from public.station_members sm where sm.station_id=s.id and sm.role='STATION_MANAGER' and sm.status='active'),0),
        'attendantCount', coalesce((select count(*) from public.station_members sm where sm.station_id=s.id and sm.role='ATTENDANT' and sm.status='active'),0),
        'attendanceToday', coalesce((select count(*) from public.attendance_records ar where ar.station_id=s.id and ar.clock_in_at >= (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos') and ar.clock_in_at < (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos') + interval '1 day'),0),
        'openShifts', coalesce((select count(*) from public.attendance_records ar where ar.station_id=s.id and ar.clock_out_at is null),0),
        'salesToday', coalesce((select sum(nmr.expected_amount) from public.nozzle_meter_readings nmr where nmr.station_id=s.id and nmr.status='approved' and nmr.recorded_at >= (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos') and nmr.recorded_at < (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos') + interval '1 day'),0) + coalesce((select sum(kg.expected_amount) from public.kg_nozzle_meter_readings kg where kg.station_id=s.id and kg.status='approved' and kg.recorded_at >= (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos') and kg.recorded_at < (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos') + interval '1 day'),0),
        'salesAllTime', coalesce((select sum(nmr.expected_amount) from public.nozzle_meter_readings nmr where nmr.station_id=s.id and nmr.status='approved'),0) + coalesce((select sum(kg.expected_amount) from public.kg_nozzle_meter_readings kg where kg.station_id=s.id and kg.status='approved'),0),
        'kgSalesToday', coalesce((select sum(kg.expected_amount) from public.kg_nozzle_meter_readings kg where kg.station_id=s.id and kg.status='approved' and kg.recorded_at >= (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos') and kg.recorded_at < (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos') + interval '1 day'),0),
        'kgSalesAllTime', coalesce((select sum(kg.expected_amount) from public.kg_nozzle_meter_readings kg where kg.station_id=s.id and kg.status='approved'),0),
        'collectionsToday', coalesce((select sum(sc.amount) from public.sales_collections sc where sc.station_id=s.id and sc.collected_at >= (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos') and sc.collected_at < (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos') + interval '1 day'),0) + coalesce((select sum(kc.amount) from public.kg_sales_collections kc where kc.station_id=s.id and kc.collected_at >= (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos') and kc.collected_at < (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos') + interval '1 day'),0) - coalesce((select sum(rv.amount) from public.sales_collection_reversals rv where rv.station_id=s.id and rv.created_at >= (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos') and rv.created_at < (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos') + interval '1 day'),0) - coalesce((select sum(rv.amount) from public.kg_sales_collection_reversals rv where rv.station_id=s.id and rv.created_at >= (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos') and rv.created_at < (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos') + interval '1 day'),0),
        'kgCollectionsToday', coalesce((select sum(kc.amount - coalesce(rv.reversed_amount,0)) from public.kg_sales_collections kc left join (select collection_id,sum(amount) reversed_amount from public.kg_sales_collection_reversals group by collection_id) rv on rv.collection_id=kc.id where kc.station_id=s.id and kc.collected_at >= (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos') and kc.collected_at < (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos') + interval '1 day'),0),
        'collectionsReversedToday', coalesce((select sum(rv.amount) from public.sales_collection_reversals rv where rv.station_id=s.id and rv.created_at >= (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos') and rv.created_at < (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos') + interval '1 day'),0) + coalesce((select sum(rv.amount) from public.kg_sales_collection_reversals rv where rv.station_id=s.id and rv.created_at >= (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos') and rv.created_at < (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos') + interval '1 day'),0),
        'collectionsAllTime', coalesce((select sum(sc.amount - coalesce(rv.reversed_amount,0)) from public.sales_collections sc left join (select collection_id,sum(amount) as reversed_amount from public.sales_collection_reversals group by collection_id) rv on rv.collection_id=sc.id where sc.station_id=s.id),0) + coalesce((select sum(kc.amount - coalesce(rv.reversed_amount,0)) from public.kg_sales_collections kc left join (select collection_id,sum(amount) reversed_amount from public.kg_sales_collection_reversals group by collection_id) rv on rv.collection_id=kc.id where kc.station_id=s.id),0),
        'kgCollectionsAllTime', coalesce((select sum(kc.amount - coalesce(rv.reversed_amount,0)) from public.kg_sales_collections kc left join (select collection_id,sum(amount) reversed_amount from public.kg_sales_collection_reversals group by collection_id) rv on rv.collection_id=kc.id where kc.station_id=s.id),0),
        'collectionsReversedAllTime', coalesce((select sum(rv.amount) from public.sales_collection_reversals rv where rv.station_id=s.id),0) + coalesce((select sum(rv.amount) from public.kg_sales_collection_reversals rv where rv.station_id=s.id),0),
        'tankCount', coalesce((select count(*) from public.station_tanks st where st.station_id=s.id and st.status='active'),0),
        'pumpCount', coalesce((select count(*) from public.station_pumps sp where sp.station_id=s.id and sp.status='active'),0),
        'deliveryVolumeAllTime', coalesce((select sum(td.quantity_litres) from public.tank_deliveries td where td.station_id=s.id),0),
        'kgDeliveryVolumeAllTime', coalesce((select sum(td.quantity_units) from public.tank_deliveries td where td.station_id=s.id and td.unit_of_measure='kg'),0),
        'latestReconciliation', (select jsonb_build_object('date',sr.reconciled_at::date,'status',sr.status,'variance',sr.sales_variance) from public.station_shift_reconciliations sr where sr.station_id=s.id order by sr.reconciled_at desc limit 1)
      ) order by s.name)
      from public.stations s where s.company_id=v_company_id
    ), '[]'::jsonb)
  ) into v_result;

  return v_result;
end;
$$;

create or replace function public.remove_station_member(
  p_actor_user_id uuid,
  p_station_id uuid,
  p_target_user_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_station public.stations%rowtype;
  v_company_role text;
  v_company_status text;
  v_actor_role text;
  v_actor_status text;
  v_target public.station_members%rowtype;
  v_is_leader boolean := false;
  v_is_manager boolean := false;
begin
  if p_actor_user_id is null or p_target_user_id is null or p_station_id is null then
    raise exception 'INVALID_MEMBER_REMOVAL_REQUEST';
  end if;
  if p_actor_user_id = p_target_user_id then
    raise exception 'SELF_REMOVAL_NOT_ALLOWED';
  end if;

  select * into v_station
    from public.stations
    where id = p_station_id
    for share;
  if not found then raise exception 'STATION_NOT_FOUND'; end if;

  select role, status into v_company_role, v_company_status
    from public.company_members
    where company_id = v_station.company_id and user_id = p_actor_user_id
    for share;
  v_is_leader := coalesce(
    v_company_status = 'active' and v_company_role in ('COMPANY_OWNER', 'COMPANY_ADMIN', 'COMPANY_DIRECTOR'),
    false
  );

  select role, status into v_actor_role, v_actor_status
    from public.station_members
    where station_id = p_station_id and user_id = p_actor_user_id
    for share;
  v_is_manager := coalesce(
    v_actor_status = 'active' and v_actor_role = 'STATION_MANAGER',
    false
  );

  if not v_is_leader and not v_is_manager then
    raise exception 'FORBIDDEN';
  end if;

  select * into v_target
    from public.station_members
    where station_id = p_station_id and user_id = p_target_user_id
    for update;
  if not found or v_target.status <> 'active' then
    raise exception 'MEMBER_NOT_FOUND';
  end if;
  if v_target.role = 'STATION_MANAGER' and not v_is_leader then
    raise exception 'MANAGER_CANNOT_REMOVE_MANAGER';
  end if;
  if v_target.role = 'ATTENDANT' and not (v_is_leader or v_is_manager) then
    raise exception 'FORBIDDEN';
  end if;

  update public.station_members
    set status = 'removed', updated_at = now()
    where station_id = p_station_id and user_id = p_target_user_id and status = 'active'
    returning * into v_target;
  if not found then raise exception 'MEMBER_CHANGED'; end if;

  insert into public.audit_events(
    company_id, station_id, actor_user_id, action, entity_type, entity_id, metadata
  ) values (
    v_station.company_id, p_station_id, p_actor_user_id,
    'STATION_MEMBER_REMOVED', 'station_member', p_target_user_id::text,
    jsonb_build_object('role', v_target.role, 'status', v_target.status)
  );

  return jsonb_build_object(
    'station_id', v_target.station_id,
    'user_id', v_target.user_id,
    'role', v_target.role,
    'status', v_target.status,
    'updated_at', v_target.updated_at
  );
end;
$$;

create or replace function public.resubmit_tank_delivery_gauge(
 p_review_id uuid,p_submitted_by uuid,p_measured_stock_units numeric,p_measurement_method text,p_notes text default null
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_review public.tank_delivery_gauge_reviews%rowtype; v_delivery public.tank_deliveries%rowtype; v_tank public.station_tanks%rowtype; v_authorized boolean; v_expected numeric(16,3);
begin
 if p_measured_stock_units is null or p_measured_stock_units<0 then raise exception 'INVALID_MEASURED_STOCK'; end if;
 if p_measurement_method not in ('dip_stick','manual_estimate','electronic_gauge','weigh_scale') then raise exception 'INVALID_MEASUREMENT_METHOD'; end if;
 select * into v_review from public.tank_delivery_gauge_reviews where id=p_review_id for update;
 if not found then raise exception 'DELIVERY_GAUGE_REVIEW_NOT_FOUND'; end if;
 if v_review.status<>'rejected' then raise exception 'DELIVERY_GAUGE_NOT_REJECTED'; end if;
 select exists(select 1 from public.company_members where company_id=v_review.company_id and user_id=p_submitted_by and status='active' and role in ('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR')) or exists(select 1 from public.station_members where station_id=v_review.station_id and user_id=p_submitted_by and role='STATION_MANAGER' and status='active') into v_authorized;
 if not v_authorized then raise exception 'MANAGER_OR_OWNER_REQUIRED'; end if;
 select * into v_delivery from public.tank_deliveries where id=v_review.delivery_id and station_id=v_review.station_id;
 select * into v_tank from public.station_tanks where id=v_review.tank_id and station_id=v_review.station_id and status='active' for update;
 if not found or v_delivery.id is null then raise exception 'ACTIVE_TANK_NOT_FOUND'; end if;
 if p_measured_stock_units>v_tank.capacity_units then raise exception 'MEASURED_STOCK_EXCEEDS_CAPACITY'; end if;
 v_expected:=public.calculate_station_tank_book_stock_units(v_tank.id)+v_delivery.quantity_units;
 if v_expected>v_tank.capacity_units then raise exception 'TANK_CAPACITY_EXCEEDED'; end if;
 update public.tank_delivery_gauge_reviews set expected_stock_units=v_expected,measured_stock_units=p_measured_stock_units,measurement_method=p_measurement_method,status='pending',submitted_by=p_submitted_by,submitted_at=now(),reviewed_by=null,reviewed_at=null,review_note=null,submission_notes=nullif(trim(p_notes),'') where id=p_review_id returning * into v_review;
 return to_jsonb(v_review);
end $$;

-- COMPANY_DIRECTOR is a first-class company membership role, not merely a frontend label.
alter table public.company_members drop constraint if exists company_members_role_check;
alter table public.company_members add constraint company_members_role_check
  check (role in ('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR'));

-- This trigger enforces kg tank capacity for every insert path, not only the API RPC.
drop trigger if exists trg_guard_unit_aware_tank_delivery_capacity on public.tank_deliveries;
create trigger trg_guard_unit_aware_tank_delivery_capacity
before insert on public.tank_deliveries
for each row execute function public.guard_unit_aware_tank_delivery_capacity();

