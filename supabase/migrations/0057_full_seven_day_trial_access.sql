-- HySmart Station: make the seven-day evaluation a genuine full-workspace trial.
-- Trial time starts when the company workspace is created (not when the auth user signed up).
-- During an active trial, company owners/directors may create branches without paid-plan limits.
-- After trial expiry, operational APIs remain gated by subscriptionAccess and branch creation
-- requires an active paid subscription. Existing company and operational records are untouched.


-- Repair only recently created workspaces whose stored trial was shortened by the
-- legacy auth-user-created-at calculation. Do not restart old expired trials or
-- shorten any intentionally extended trial window.
update public.companies
set trial_started_at = created_at,
    trial_ends_at = created_at + interval '7 days'
where created_at + interval '7 days' > now()
  and (trial_ends_at is null or trial_ends_at < created_at + interval '7 days');

create or replace function public.bootstrap_company_owner(
  p_user_id uuid,
  p_company_name text,
  p_company_currency text
)
returns jsonb
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
  v_company_id uuid;
  v_name text := trim(p_company_name);
  v_created_at timestamptz := now();
  v_trial_ends_at timestamptz;
  v_currency text := upper(trim(coalesce(p_company_currency,'NGN')));
begin
  if p_user_id is null or not exists(select 1 from auth.users where id=p_user_id) then
    raise exception 'Authenticated user not found';
  end if;
  if length(v_name)<2 or length(v_name)>160 then
    raise exception 'Company name must contain 2–160 characters';
  end if;
  if v_currency not in ('NGN','USD','CAD','GHS','KES','ZAR','GBP','EUR','AUD','INR','PKR','UGX','TZS','RWF','XOF','XAF','AED') then
    raise exception 'Unsupported company currency';
  end if;
  if exists(select 1 from public.company_members where user_id=p_user_id and status='active') then
    raise exception 'User already belongs to an active company';
  end if;

  v_trial_ends_at := v_created_at + interval '7 days';
  insert into public.companies(name,created_by,trial_started_at,trial_ends_at,currency)
    values(v_name,p_user_id,v_created_at,v_trial_ends_at,v_currency)
    returning id into v_company_id;
  insert into public.company_members(company_id,user_id,role,status)
    values(v_company_id,p_user_id,'COMPANY_OWNER','active');
  insert into public.audit_events(company_id,actor_user_id,action,entity_type,entity_id,metadata)
    values(v_company_id,p_user_id,'COMPANY_CREATED','company',v_company_id::text,
      jsonb_build_object('name',v_name,'currency',v_currency,'trialStartedAt',v_created_at,'trialEndsAt',v_trial_ends_at));
  return jsonb_build_object('companyId',v_company_id,'name',v_name,'currency',v_currency,
    'role','COMPANY_OWNER','trialStartedAt',v_created_at,'trialEndsAt',v_trial_ends_at);
end
$$;
revoke all on function public.bootstrap_company_owner(uuid,text,text) from public,anon,authenticated;
grant execute on function public.bootstrap_company_owner(uuid,text,text) to service_role;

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
      and role in ('COMPANY_OWNER','COMPANY_ADMIN')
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
revoke all on function public.create_station_for_owner(uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.create_station_for_owner(uuid,uuid,text,text) to service_role;
