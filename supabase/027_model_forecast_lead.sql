-- Benchmark model forecasts stored by lead day, for scoring against Spire
-- and the Baan Ton Kluay station.
--
-- First model: ECMWF IFS 0.25° via the Open-Meteo previous-runs API.
-- lead_day N = the value from the run about N days before the valid hour
-- (Open-Meteo "<variable>_previous_dayN"); lead_day 0 = the newest run.
-- Rows are written by the 4× ingest (last few days) and by
-- scripts/ecmwf-backfill.ts (history). Upserts are idempotent.

create table if not exists public.model_forecast_lead (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  model text not null,
  location_id text not null,
  latitude double precision not null,
  longitude double precision not null,
  valid_time_utc timestamptz not null,
  lead_day smallint not null check (lead_day between 0 and 7),
  temperature_c double precision,
  precipitation_mm double precision,
  wind_speed_ms double precision,
  wind_gust_ms double precision,
  cloud_cover_pct double precision,
  relative_humidity_pct double precision,
  retrieved_at_utc timestamptz not null default now(),
  constraint model_forecast_lead_identity unique (model, location_id, valid_time_utc, lead_day)
);

create index if not exists model_forecast_lead_lookup_idx
  on public.model_forecast_lead (location_id, model, lead_day, valid_time_utc);

comment on table public.model_forecast_lead is
  'Benchmark model forecasts (ECMWF first) by lead day, for scoring against Spire and Ecowitt. Credit: ECMWF open data (CC-BY-4.0) via Open-Meteo.';

alter table public.model_forecast_lead enable row level security;
