-- HySmart Station v2.29.0: persistent ML run registry and management investigation feedback.
-- Apply after 0061 in staging, validate existing application flows, then schedule production rollout.

create table if not exists public.operational_ml_model_runs (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  station_id uuid not null references public.stations(id) on delete cascade,
  model_key text not null check (length(trim(model_key)) between 3 and 100),
  model_version text not null check (length(trim(model_version)) between 3 and 100),
  training_fingerprint text not null check (length(training_fingerprint) = 64),
  model_state jsonb not null default '{}'::jsonb check (jsonb_typeof(model_state) = 'object'),
  sample_count integer not null check (sample_count >= 30),
  sample_size integer not null check (sample_size >= 2),
  tree_count integer not null check (tree_count >= 1),
  threshold numeric(8,5) not null check (threshold > 0 and threshold < 1),
  training_started_at timestamptz,
  training_ended_at timestamptz,
  feature_schema jsonb not null default '[]'::jsonb check (jsonb_typeof(feature_schema) = 'array'),
  diagnostics jsonb not null default '{}'::jsonb check (jsonb_typeof(diagnostics) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (station_id, model_key)
);
create index if not exists operational_ml_model_runs_branch_latest_idx
  on public.operational_ml_model_runs(station_id, model_key, created_at desc);

create table if not exists public.operational_ml_feedback (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  station_id uuid not null references public.stations(id) on delete cascade,
  reconciliation_id uuid not null references public.station_shift_reconciliations(id) on delete cascade,
  model_key text not null default 'reconciliation_isolation_forest',
  outcome text not null check (outcome in (
    'normal_operation',
    'confirmed_discrepancy',
    'data_entry_error',
    'control_breach',
    'insufficient_evidence'
  )),
  note text check (note is null or length(note) <= 2000),
  reviewed_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  constraint operational_ml_feedback_reconciliation_fk
    foreign key (reconciliation_id)
    references public.station_shift_reconciliations(id)
    on delete cascade
);
create index if not exists operational_ml_feedback_branch_time_idx
  on public.operational_ml_feedback(station_id, created_at desc);
create index if not exists operational_ml_feedback_reconciliation_idx
  on public.operational_ml_feedback(reconciliation_id, created_at desc);

-- These records are accessed only through the authenticated API's service-role client.
-- End users cannot read, alter, or delete model internals or investigation history directly.
alter table public.operational_ml_model_runs enable row level security;
alter table public.operational_ml_feedback enable row level security;
revoke all on public.operational_ml_model_runs from anon, authenticated;
revoke all on public.operational_ml_feedback from anon, authenticated;
grant select, insert, update on public.operational_ml_model_runs to service_role;
grant select, insert on public.operational_ml_feedback to service_role;

comment on table public.operational_ml_model_runs is
  'Persistent branch-specific model state, registry and training diagnostics. The deterministic model is reused while its training fingerprint is unchanged and retrained when eligible history changes; model internals are not exposed to client roles.';
comment on table public.operational_ml_feedback is
  'Append-only management investigation outcomes used to exclude confirmed bad records from future anomaly-model training. Feedback is advisory and never changes operational balances or approvals.';


create or replace function public.record_operational_ml_feedback(
  p_company_id uuid,
  p_station_id uuid,
  p_reconciliation_id uuid,
  p_outcome text,
  p_note text,
  p_reviewed_by uuid
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_feedback public.operational_ml_feedback%rowtype;
begin
  if p_outcome not in ('normal_operation','confirmed_discrepancy','data_entry_error','control_breach','insufficient_evidence') then
    raise exception 'INVALID_ML_FEEDBACK_OUTCOME';
  end if;
  if p_outcome in ('confirmed_discrepancy','data_entry_error','control_breach') and length(trim(coalesce(p_note,''))) < 8 then
    raise exception 'ML_FEEDBACK_NOTE_REQUIRED';
  end if;
  if not exists (
    select 1 from public.station_shift_reconciliations r
    join public.stations s on s.id = r.station_id
    where r.id = p_reconciliation_id and r.station_id = p_station_id and s.company_id = p_company_id
  ) then
    raise exception 'ML_FEEDBACK_RECONCILIATION_NOT_FOUND';
  end if;
  insert into public.operational_ml_feedback(company_id,station_id,reconciliation_id,model_key,outcome,note,reviewed_by)
  values(p_company_id,p_station_id,p_reconciliation_id,'reconciliation_isolation_forest',p_outcome,nullif(trim(p_note),''),p_reviewed_by)
  returning * into v_feedback;
  insert into public.audit_events(company_id,station_id,actor_user_id,action,entity_type,entity_id,metadata)
  values(p_company_id,p_station_id,p_reviewed_by,'ML_INVESTIGATION_FEEDBACK_RECORDED','station_shift_reconciliation',p_reconciliation_id::text,
    jsonb_build_object('feedbackId',v_feedback.id,'outcome',p_outcome,'note',nullif(trim(p_note),''),'modelKey','reconciliation_isolation_forest'));
  return jsonb_build_object('id',v_feedback.id,'outcome',v_feedback.outcome,'created_at',v_feedback.created_at);
end;
$$;
revoke all on function public.record_operational_ml_feedback(uuid,uuid,uuid,text,text,uuid) from public, anon, authenticated;
grant execute on function public.record_operational_ml_feedback(uuid,uuid,uuid,text,text,uuid) to service_role;
