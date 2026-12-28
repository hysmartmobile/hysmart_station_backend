-- Universal ATG integration foundation. Device readings are append-only telemetry;
-- they never update station_tanks, meter readings, deliveries, sales or financial ledgers.
create table if not exists public.atg_devices (
  id uuid primary key default gen_random_uuid(),
  station_id uuid not null references public.stations(id) on delete cascade,
  tank_id uuid not null,
  provider text not null check (provider in ('veeder_root','opw','franklin_fueling','incon','other')),
  model text not null default '',
  external_device_id text not null check (length(trim(external_device_id)) between 1 and 120),
  serial_number text not null default '',
  adapter_protocol text not null default 'hysmart_json_v1' check (adapter_protocol = 'hysmart_json_v1'),
  device_key_hash text not null unique,
  status text not null default 'active' check (status in ('active','disabled')),
  last_seen_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(station_id, external_device_id),
  foreign key(station_id, tank_id) references public.station_tanks(station_id, id) on delete cascade
);
create table if not exists public.atg_readings (
  id uuid primary key default gen_random_uuid(),
  device_id uuid not null references public.atg_devices(id) on delete cascade,
  station_id uuid not null references public.stations(id) on delete cascade,
  tank_id uuid not null,
  message_id text not null check (length(trim(message_id)) between 8 and 160),
  observed_at timestamptz not null,
  received_at timestamptz not null default now(),
  tank_level_units numeric(16,3) not null check (tank_level_units >= 0),
  unit_of_measure text not null check (unit_of_measure in ('litre','kg')),
  level_mm numeric(14,3) check (level_mm is null or level_mm >= 0),
  water_level_mm numeric(14,3) check (water_level_mm is null or water_level_mm >= 0),
  temperature_c numeric(8,3),
  ullage_units numeric(16,3) check (ullage_units is null or ullage_units >= 0),
  quality text not null default 'valid' check (quality in ('valid','suspect','invalid')),
  device_status text,
  raw_payload jsonb not null default '{}'::jsonb,
  unique(device_id, message_id),
  foreign key(station_id, tank_id) references public.station_tanks(station_id, id) on delete cascade
);
create index if not exists atg_devices_station_idx on public.atg_devices(station_id, status);
create index if not exists atg_readings_tank_time_idx on public.atg_readings(station_id, tank_id, observed_at desc);
create index if not exists atg_readings_device_time_idx on public.atg_readings(device_id, observed_at desc);
alter table public.atg_devices enable row level security;
alter table public.atg_readings enable row level security;
-- No client policies: all access is mediated by the server's service-role API,
-- which performs explicit branch membership checks. Device keys are never returned by reads.
