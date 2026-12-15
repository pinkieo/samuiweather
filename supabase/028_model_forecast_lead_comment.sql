-- Comment only: ECMWF lead-day rows are now read straight from ECMWF open data
-- (scripts/ecmwf_lead.py), not from Open-Meteo. Metadata change, no data touched.
comment on table public.model_forecast_lead is
  'Benchmark model forecasts (ECMWF IFS 0.25 deg first) by lead day, for scoring against Spire and Ecowitt. Read directly from ECMWF open data (CC-BY-4.0) by scripts/ecmwf_lead.py; native cell 9.5N 100.0E, no lapse correction.';
