-- HySmart Station v2.30.0: Cash Flow & Price Intelligence.
-- Additive only: no existing operational or accounting tables are replaced.
create table if not exists public.station_price_intelligence_settings (
  station_id uuid primary key references public.stations(id) on delete cascade,
  company_id uuid not null references public.companies(id) on delete cascade,
  monthly_overhead numeric(16,2) check (monthly_overhead is null or monthly_overhead >= 0),
  overhead_per_litre_override numeric(14,4) check (overhead_per_litre_override is null or overhead_per_litre_override >= 0),
  target_margin numeric(7,5) not null default 0.04 check (target_margin >= 0 and target_margin < 0.50),
  updated_by uuid references auth.users(id), updated_at timestamptz not null default now()
);
create table if not exists public.price_intelligence_supplier_terms (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references public.companies(id) on delete cascade,
  supplier_name text not null check(length(trim(supplier_name)) between 2 and 160), lead_time_days integer not null default 3 check(lead_time_days between 0 and 90),
  created_by uuid not null references auth.users(id), updated_at timestamptz not null default now(), unique(company_id,supplier_name)
);
create table if not exists public.price_intelligence_replacement_costs (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references public.companies(id) on delete cascade,
  product_id uuid not null references public.fuel_products(id) on delete cascade, replacement_cost_per_litre numeric(14,2) not null check(replacement_cost_per_litre >= 0),
  effective_date date not null default current_date, entered_by uuid not null references auth.users(id), created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique(company_id,product_id,effective_date)
);
create index if not exists price_intelligence_replacement_latest_idx on public.price_intelligence_replacement_costs(company_id,product_id,effective_date desc);
create table if not exists public.price_intelligence_competitors (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references public.companies(id) on delete cascade,
  name text not null check(length(trim(name)) between 2 and 160), location text not null check(length(trim(location)) between 2 and 240),
  created_by uuid not null references auth.users(id), created_at timestamptz not null default now(), unique(company_id,name,location)
);
create table if not exists public.price_intelligence_competitor_prices (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references public.companies(id) on delete cascade,
  station_id uuid not null references public.stations(id) on delete cascade, competitor_id uuid not null references public.price_intelligence_competitors(id) on delete cascade,
  product_id uuid not null references public.fuel_products(id) on delete cascade, price_per_litre numeric(14,2) not null check(price_per_litre >= 0),
  observed_at timestamptz not null default now(), entered_by uuid not null references auth.users(id), latitude numeric(10,7), longitude numeric(10,7), notes text,
  created_at timestamptz not null default now()
);
create index if not exists price_intelligence_competitor_observed_idx on public.price_intelligence_competitor_prices(company_id,station_id,observed_at desc);
create table if not exists public.price_intelligence_commitments (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references public.companies(id) on delete cascade,
  station_id uuid not null references public.stations(id) on delete cascade, product_id uuid not null references public.fuel_products(id) on delete cascade,
  supplier_name text not null check(length(trim(supplier_name)) between 2 and 160), order_reference text not null check(length(trim(order_reference)) between 2 and 120),
  quantity_units numeric(16,3) not null check(quantity_units > 0), expected_arrival date, status text not null default 'open' check(status in ('open','in_transit','received','cancelled')),
  created_by uuid not null references auth.users(id), created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique(company_id,order_reference)
);
create index if not exists price_intelligence_commitments_station_idx on public.price_intelligence_commitments(station_id,status);
create table if not exists public.price_intelligence_daily_snapshots (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references public.companies(id) on delete cascade,
  station_id uuid not null references public.stations(id) on delete cascade, product_id uuid not null references public.fuel_products(id) on delete cascade,
  snapshot_date date not null default current_date, stock_units numeric(16,3), landed_cost numeric(14,4), replacement_cost numeric(14,4),
  break_even_price numeric(14,4), current_price numeric(14,4), inventory_cover_days numeric(12,3), exposure numeric(16,2), recommendation text,
  data_quality text not null, calculation jsonb not null default '{}'::jsonb, created_at timestamptz not null default now(),
  unique(station_id,product_id,snapshot_date)
);
create index if not exists price_intelligence_snapshots_company_date_idx on public.price_intelligence_daily_snapshots(company_id,snapshot_date desc);
create table if not exists public.price_intelligence_alerts (
  id uuid primary key default gen_random_uuid(), company_id uuid not null references public.companies(id) on delete cascade,
  station_id uuid references public.stations(id) on delete cascade, product_id uuid references public.fuel_products(id) on delete cascade,
  alert_type text not null, state_key text not null, severity text not null check(severity in ('info','warning','critical')),
  title text not null, explanation text not null, status text not null default 'open' check(status in ('open','resolved')),
  first_seen_at timestamptz not null default now(), last_seen_at timestamptz not null default now(), resolved_at timestamptz,
  resolved_by uuid references auth.users(id), resolution_reason text check(resolution_reason is null or resolution_reason in ('reviewed','condition_cleared')), resolution_note text,
  unique(company_id,state_key)
);
create index if not exists price_intelligence_alerts_open_idx on public.price_intelligence_alerts(company_id,status,last_seen_at desc);
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['station_price_intelligence_settings','price_intelligence_supplier_terms','price_intelligence_replacement_costs','price_intelligence_competitors','price_intelligence_competitor_prices','price_intelligence_commitments','price_intelligence_daily_snapshots','price_intelligence_alerts'] LOOP
  EXECUTE format('alter table public.%I enable row level security',t);
 END LOOP;
END $$;
-- Access is intentionally through the authenticated API, which performs company/branch role checks.
REVOKE ALL ON TABLE public.station_price_intelligence_settings, public.price_intelligence_supplier_terms,
 public.price_intelligence_replacement_costs, public.price_intelligence_competitors,
 public.price_intelligence_competitor_prices, public.price_intelligence_commitments,
 public.price_intelligence_daily_snapshots, public.price_intelligence_alerts FROM anon, authenticated;
GRANT ALL ON TABLE public.station_price_intelligence_settings, public.price_intelligence_supplier_terms,
 public.price_intelligence_replacement_costs, public.price_intelligence_competitors,
 public.price_intelligence_competitor_prices, public.price_intelligence_commitments,
 public.price_intelligence_daily_snapshots, public.price_intelligence_alerts TO service_role;
