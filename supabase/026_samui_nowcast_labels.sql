-- Observed-rain labels on nowcast runs: the feed for the nowcast Brier gate.
--
-- A "clear" run calls the next 2 hours dry. After that window (plus 30 min),
-- /api/cron/nowcast labels the run with the Baan Ton Kluay gauge's rain in
-- the window. The gate in lib/samui-nowcast.ts compares Spire's percent with
-- the dry call (0%) on these labelled runs, per UTC month and 700 hPa wind bin.
-- Additive and idempotent. Run after 025_samui_nowcast.sql.

alter table public.samui_nowcast_run
  add column if not exists labeled_at_utc timestamptz null,
  add column if not exists month text null,
  add column if not exists wind_bin text null,
  add column if not exists model_pop_pct double precision null,
  add column if not exists candidate_pop_pct double precision null,
  add column if not exists observed_rain_mm double precision null,
  add column if not exists observed_rain boolean null;

create index if not exists samui_nowcast_run_unlabelled_idx
  on public.samui_nowcast_run (location_id, ran_at_utc desc)
  where labeled_at_utc is null and state = 'clear';

create index if not exists samui_nowcast_run_gate_idx
  on public.samui_nowcast_run (location_id, month, wind_bin)
  where observed_rain is not null;

comment on column public.samui_nowcast_run.observed_rain is
  'Gauge rain >= 0.2 mm in the 2-hour dry window after ran_at_utc. Null until labelled or when the window had too few readings.';
