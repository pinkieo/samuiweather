# Spire forecast ingest (4× daily)

Status: CANONICAL
Document version: 9.0
Last updated: 2026-12-12
Last verified: NOT VERIFIED
Owner: ProSeadure

Production clock for `weather_forecast` / `weather_forecast_snapshot`. Spire
issues a 6-hour cycle with **hourly timesteps** already inside it. Samui
fetches that cycle **four times per day**, not every clock hour.

Do **not** add this to `vercel.json`. Vercel Hobby cannot schedule sub-daily
crons. Same pattern as Ecowitt: [cron-job.org](https://cron-job.org) calls a
deployed route.

## Cadence (Asia/Bangkok)

| ICT | Job | URL |
|---|---|---|
| 00:05, 06:05, 12:05, 18:05 | Ingest | `GET /api/cron/weather-ingest?secret=` |
| 00:10, 06:10, 12:10, 18:10 | Overview lock | `GET /api/cron/overview-lock?secret=` |
| Every 30 minutes (:05, :35) | Radar nowcast | `GET /api/cron/nowcast?secret=` |

Skip a second ingest if `weather_forecast.updated_at` is younger than 180
minutes. `?force=1` bypasses the skip.

GitHub Actions **Weather hourly ingest** is not the clock. `schedule` is
removed; `workflow_dispatch` remains for a manual emergency run.

LENOVOX13 `weather-hourly.cmd` / `npm run weather:ingest -- --force` is
manual catch-up only. Do not rely on the laptop sleeping.

## Why not hourly

Each Spire issuance already contains hourly (then 3-hourly / 6-hourly)
rows for the horizon. Re-fetching every hour mostly re-stamped
`updated_at` on the same cycle. The 90-minute badge was written as if
Spire updated hourly; for this contract **ingest age is stale after ~7
hours** (missed a cycle). Missing a **current-hour row** is still 90
minutes (hour coverage).

## Endpoint

```
GET https://www.samuiweather.com/api/cron/weather-ingest?secret=<CRON_SECRET>
```

Success: `{ "ok": true, "skipped": false, "row_count": 113, "updated_at": "…" }`
or `{ "ok": true, "skipped": true, "reason": "fresh" }`.

## cron-job.org

1. Console: [console.cron-job.org](https://console.cron-job.org) → **Create cronjob**
2. Title: `Samui weather ingest`
3. URL: as above
4. Schedule: hours `0,6,12,18`, minute `5`, timezone `Asia/Bangkok`
5. Method GET, timeout 30 s, save responses
6. Second job `Samui overview lock` at minute `10` of the same hours

Or:

```bash
npm run weather:cronjob-setup
```

Needs `CRON_SECRET` and `CRONJOB_ORG_API_KEY` in `.env.local`.

The setup script updates an existing job’s schedule. A job that already
exists is not left on its old hours. The morning board stays on the
previous run when the live cron only fires at 00:05 and 12:05 ICT,
because 06:05 and 18:05 never write a snapshot. Both the ingest job and
the overview-lock job must use hours `0,6,12,18` in `Asia/Bangkok`.

## Verify

```
curl https://www.samuiweather.com/api/weather/status
```

`freshness.stale` should be false within ~7 hours of the last ingest.
`ingest.covers_current_hour` should be true.

## UV index

`weather_forecast.uv_index` (also `weather_history` and
`weather_forecast_snapshot`) is null unless that valid hour has an
index. Spire’s subscribed point bundles have no UV field. When the
point payload does include `uv_index`, `ultraviolet_index`, `UV_index`,
or `surface_uv_index`, that number is stored. Otherwise the HTTP ingest
asks OpenUV `/forecast` once and writes the index only for the matching
UTC hour. A gap stays null. It is not filled with zero, and a
neighbouring hour is not copied across.

The manual Python ingest stores a Spire index when present and leaves
an existing `uv_index` untouched when Spire sent none. The HTTP ingest
is the writer for OpenUV hours.

Schema: `supabase/024_weather_forecast_uv_index.sql`.

## Broadcast

Tourist TV is **three** films, one hour after the daytime cycles: 07:00,
13:00, 19:00 ICT. The 00:00 ingest is not a show (overnight lock / optional
night summary). No 11:00 film — that hour has no new issuance.
See `docs/sammi-broadcast.md`.

## Radar nowcast (after a successful ingest)

The cron route does not choose a UTC hour. cron-job.org fires at 00:05,
06:05, 12:05 and 18:05 in `Asia/Bangkok` (ICT, UTC+7). The handler runs
when it is called and skips a second Spire pull when
`weather_forecast.updated_at` is younger than 180 minutes. Stored keys
are UTC instants (`valid_time_utc`, `issuance_time_utc`, `updated_at`)
plus a display label `valid_time_ict`.

Hourly rain chance is not computed in this app. Spire’s point forecast
and the optimized-point overlay supply
`probability_of_precipitation_1hr`. `flattenForDb` stores that percent
on `weather_forecast` and `weather_forecast_snapshot`. The view
`sammi_forecast.kans_regen_pct_sammi` is derived from that column.

After the rows are built, `runSamuiNowcastAfterIngest` fetches
RainViewer `weather-maps.json` and unsmoothed Universal Blue tiles
(color scheme 2, `0_0`) for Koh Samui (9.5127 N, 100.0137 E). dBZ comes
only from RainViewer’s published palette. A pixel that is not an exact
palette color is not given a reflectivity.

Between ingests, `GET /api/cron/nowcast` runs the same rules every 30
minutes, to keep load on the free public RainViewer feed low. RainViewer
is an internal check on Spire here, not a radar picture for guests (`lib/samui-nowcast-refresh.ts`). It reads the model percents and
steering wind from the newest Spire issuance in
`weather_forecast_snapshot`, never from `weather_forecast`, because a
published nowcast may have lowered the percent there. It never writes the
snapshot. When publishing is allowed it updates
`weather_forecast.probability_of_precipitation_1hr` for the affected
hours only. Each run reads the last 7 RainViewer frames (about 60
minutes), so one missing tile still leaves a tracked span of 30 minutes
or more.

`weather_forecast_snapshot` is raw Spire. The ingest builds the snapshot
before any nowcast change, and a published percent goes to
`weather_forecast` only. Scoring Spire against the station reads the
snapshot, so the nowcast never leaks into the benchmark.

Brier gate feed (`lib/samui-nowcast-calibration.ts`, migration
`026_samui_nowcast_labels.sql`): each nowcast call first labels up to 12
finished "clear" runs whose 2-hour dry window ended at least 30 minutes
ago. The label is the Baan Ton Kluay gauge's rain in that window, from
the daily counter (a counter drop starts a new count). Rain of 0.2 mm or
more is a rain event. A window with fewer than 6 readings is marked
labelled with no outcome. The model percent for a run is Spire's chance
of any rain over its dry-called hours, 1 − Π(1 − p); the candidate is
0%. Every nowcast loads the labelled runs of the current UTC month and
passes them to `calibrationGate`, which still needs 30 runs and 5 rain
events for that month and 700 hPa wind bin, and a lower Brier score
than Spire, before a dry call may be published. The publish flag stays
off until the owner turns it on.

Rules in `lib/samui-nowcast.ts`:

- A scan older than 20 minutes is skipped. The model percents stay.
- Clear radar (fresh scan, no ≥20 dBZ echo in the 700 hPa upstream
  radius or the 30 km ring, no new cell within 50 km, no growth) may
  call the next 2 hours dry. Hours from 2 h to 6 h keep the model
  percent and a “shower can still form” flag. Hours at 6 h and beyond
  are left as the model, including afternoon island convection.
- The dry-call number is not published unless
  `NOWCAST_PUBLISH_CALIBRATED_LOWERING=1` and the Brier score beats the
  raw model for that month and wind bin, with at least 30 issuances and
  5 rain events. The flag is off. Do not set it in production until a
  replay shows that skill.
- ETA is a window from a 9-member ensemble, never one clock time.
  Tracked motion needs 3 genuine past frames spanning at least 30
  minutes. Otherwise the fallback is 700 hPa wind, then the 850–500 hPa
  vector mean. If only one of 850 or 500 hPa is present, that level is
  used and named. Ecowitt wind is not steering. It can only mark a gust
  front (gust at least 5 m/s above the sustained wind) or a 2°C
  temperature drop. A northeast monsoon surge on the steering wind
  (from 22.5–67.5° at 12 m/s or more), a new or growing cell within
  50 km, or that station signature is “developing” and has no ETA.
- If radar or the wind the rule needs is missing, the model percent is
  unchanged and the reason is stored.

Steering wind is Open-Meteo, not Spire. During ingest the route requests
`wind_speed_700hPa`, `wind_direction_700hPa`, `wind_speed_850hPa`,
`wind_direction_850hPa`, `wind_speed_500hPa`, and
`wind_direction_500hPa` at 9.56 N, 100.03 E with `wind_speed_unit=kmh`
and `timezone=GMT`. Speed is stored in km/h and direction in degrees
on `values_json.open_meteo_steering`, with `source` `open-meteo` and
`fetched_at_utc`. The nowcast converts km/h to m/s. 700 hPa is the
steering wind. The snapshot `source_composition` records the same
block. A failed response, a unit other than km/h, or an hour Open-Meteo
did not return is stored as `error: "wind missing"` with no invented
speed. The model rain percent is left as Spire.

Provenance (radar time, cells, ETA source, original vs published
percent) is written to `samui_nowcast_run` when
`supabase/025_samui_nowcast.sql` has been applied. Until then the ingest
still logs the decision and returns it on the cron JSON. The cron
response is not a substitute for that table.

Cell summaries, not image bytes, go to `samui_radar_archive`, one row
per frame (unique on location, frame time and kind; repeats from
overlapping runs are ignored). Nothing in
this repo, Vercel cron, or the cron-job.org setup scripts deleted radar
frames at 30 days. RainViewer itself only serves about 2 hours. The new
purge keeps 180 days, long enough for one Northeast-monsoon season
(about October through February) plus margin, and it will not accept a
shorter window. Do not apply migration 025 to production or create the cron-job.org
nowcast job (`npm run weather:cronjob-setup`) without the owner's go. Do
not change the production cron or env to turn the publish flag on.

## ECMWF benchmark and scoreboard

ECMWF IFS 0.25° is stored by lead day in `model_forecast_lead` (migration
`027_model_forecast_lead.sql`) as a benchmark for Spire. The Next.js ingest does not write the primary
rows, and Open-Meteo is not the primary source (see the backup below). The primary rows come from
`scripts/ecmwf_lead.py`, which reads ECMWF open data (HRES "oper", GRIB2) directly
from the Google mirror `storage.googleapis.com/ecmwf-open-data` (byte-identical
to data.ecmwf.int; AWS `ecmwf-forecasts` is only a fallback because it often answers
503 SlowDown). Only the 7 messages per step that are needed are downloaded
(byte ranges from the `.index` file) and only the value of the nearest 0.25° cell
(9.5N 100.0E, stored on every row) is kept. Needs `pip install -r requirements-ecmwf-lead.txt`.

- Daily job (idempotent upsert, last 3 UTC days, ~1 GB download, ~1 min):
  `python3 scripts/ecmwf_lead.py --recent 3 --upsert` with `SUPABASE_URL` and
  `SUPABASE_SERVICE_ROLE_KEY` in the environment.
- History: `python3 scripts/ecmwf_lead.py --start 2026-08-01 --out-dir rows` (one
  `rows-YYYY-MM-DD.jsonl` per day, resumable) and/or `--upsert`.
- Lead day N for valid hour T = run floor6(T − 24N h) at its native steps
  (3-hourly to 144 h, 6-hourly to 360 h), interpolated to the hour
  (Catmull-Rom, gusts linear). Lead days 6 and 7 use the 00z/12z run
  floor12(T − 24N h). Rain is the accumulation difference per native block
  in mm/h, held over the hour ending T. Wind is the speed from u and v,
  RH comes from 2 m temperature and dew point (Magnus), cloud cover is tcc.
- **No lapse correction.** Values are the native cell (about 76 m), not
  corrected to a height. Open-Meteo corrected temperature to 419 m
  (about −2.2 °C against this cell) but not humidity; we store the cell
  as the model gives it so temperature and RH stay consistent. Compared
  with Open-Meteo `ecmwf_ifs025` on its grid cell (elevation off) the values
  match to rounding at the native steps (see the PR for numbers).
- Gust (10fg) is not published at steps 93–144 h and is zero at step 0:
  stored as NULL there, never as 0.
- Cloud cover and RH are clamped to 0–100 and wind and rain to ≥ 0
  (the cubic can overshoot).

### Open-Meteo backup copy

In case ECMWF open data fails, the Open-Meteo previous-runs API (same
ECMWF IFS 0.25°, `models=ecmwf_ifs025`) is also stored in `model_forecast_lead`, as its own
model value so it never collides with the direct rows (unique key is
model, location, hour, lead day):

| | model | provider |
|---|---|---|
| primary (direct, `scripts/ecmwf_lead.py`) | `ecmwf_ifs025` | `ecmwf-open-data` |
| backup (Open-Meteo) | `ecmwf_ifs025_openmeteo` | `open-meteo` |

The scoreboard reads only `ecmwf_ifs025`; the two are never mixed. The backup is
written by the 4× Spire ingest (last 3 UTC days, `lib/ecmwf-openmeteo-backup.ts`; its
result is `ecmwf_openmeteo_backup` on the cron JSON and never fails the Spire
ingest) and for history by `npx tsx scripts/ecmwf-openmeteo-backfill.ts 2026-08-01`
(idempotent). Lead day N is Open-Meteo's `<variable>_previous_dayN`; lead day 0 is the
newest run.

**Stored raw, with Open-Meteo's own lapse correction.** No `elevation` is sent,
so Open-Meteo corrects temperature to its 419 m height: about −2.2 °C
against the native cell used by the direct rows (humidity, wind, cloud and
rain are not corrected). Compare the two sources only with that in mind.
Credit: ECMWF open data (CC-BY-4.0) via Open-Meteo.

ECMWF is a benchmark only. It does not change any forecast number shown
on the dashboard, the board or Sammi. Credit: ECMWF open data
(CC-BY-4.0).

`GET /api/forecast/scoreboard?from=&to=` (ICT days, default last 30, at
most 120) and `npx tsx scripts/forecast-scoreboard.ts [from] [to]` score
Spire and ECMWF the same way against Baan Ton Kluay
(`lib/forecast-scoreboard.ts`), for lead days 1 to 3:

- Spire lead day N for a valid hour is the newest raw snapshot issued at
  least N×24 h before it. Rain in an hour is `precipitation_rate` times
  the step to the next row of that issuance (capped at 6 h), the same
  unit assumption as `/api/forecast/accuracy`.
- Per ICT day: high, low, rain total, wet or dry (wet = 1 mm or more).
  A day counts when the station has 700+ readings and the source covers
  20+ of its hours.
- Splits: all days, northeast monsoon (October to January), heavy-rain
  days (station 20 mm or more).
