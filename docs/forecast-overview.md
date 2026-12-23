# 4× daily Spire OPF overview

Status: CANONICAL
Document version: 4.0
Last updated: 2026-12-23
Last verified: NOT VERIFIED
Owner: ProSeadure

Locked weather overview for Koh Samui: four ICT issuances per day, compared to the Baan Ton Kluay Ecowitt station.

## Cadence (Asia/Bangkok)

| Slot | Label | Window scored |
|---|---|---|
| 00:00 | Night / overnight | 00:00–06:00 |
| 06:00 | Morning lock | 06:00–12:00 |
| 12:00 | Midday update | 12:00–18:00 |
| 18:00 | Evening update | 18:00–00:00 |

Each slot **locks** one Spire issuance already stored in `weather_forecast_snapshot`. With `SPIRE_SAMUI_SOURCE=opf` (default) that issuance is Optimized Point (`custom:PR_W1XNKK0`, 05Z/17Z). With `standard` it is Standard Point plus the OPF probability overlay. The lock does not replace the snapshot table.

## Reads / locks

- Dashboard card **Today's 4 checks** (weather drawer) and page `GET /overview`
- `GET /api/forecast/overview` — today's four slots + accuracy vs prior locks (`?date=YYYY-MM-DD`)
- `POST /api/forecast/overview` — lock current+previous, or `?date=&slot=0600` for one slot
- `GET|POST /api/cron/overview-lock?secret=` — same lock, cron-job.org / LENOVOX13

Do **not** add this to Vercel Hobby crons (sub-daily). Production: cron-job.org
calls `/api/cron/overview-lock` at 00:10 / 06:10 / 12:10 / 18:10 ICT, five
minutes after forecast ingest. See `docs/weather-ingest.md`. LENOVOX13
`weather-hourly.cmd` may still lock after a manual ingest.

## Scoring

- Window = slot start → next slot (6 h ICT).
- Temp: station mean vs issuance mean (Optimized Point when `SPIRE_SAMUI_SOURCE=opf`, otherwise Standard Point).
- Rain: station rain from the daily counter (`rainCounterDelta` → `rainDayTotalMm` in `lib/ecowitt-data.ts`) + max rate vs **uncalibrated** sum of Spire hourly rain rate and OPF chance of rain. No wet/dry yes-no. The station total is the sum of counter increases. A drop counts as a reset. A drop in the first two hours after 00:00 ICT is the late daily reset: readings before that drop are ignored, so the previous day's total is not carried into the new day. Do not use max counter minus the first reading.
- Thunder / fog: OPF probabilities; station does not observe thunder.

## Store

- Hourly provenance: `weather_forecast_snapshot` (migration `021`)
- Slot lock: **`daily_forecast_slot_lock`** (migration `023`) — unique `(location_id, slot_date_ict, slot)`. First lock freezes `forecast_json` (temps/wind + OPF POP/thunder/fog). A second lock of the same slot does not duplicate; it may only write `verification_json`.
- Pointer table `weather_overview_lock` (`022`) is superseded; `023` copies it if present.

## Product rules

- Spire is the branded forecast. Default Samui source is full Optimized Point (temps, wind, rain chance, thunder, fog, 15-day hourly). `SPIRE_SAMUI_SOURCE=standard` restores Standard Point temps/wind with the OPF probability overlay.
- Ecowitt is ground truth. Never overwrite observations with the model.
- Accuracy logs **raw** numbers: temp error, station rain from the daily counter (sum of increases, late-reset safe), station `rainRateMaxMmh`, forecast hourly-rate sum, mean/max chance of rain. **No invented wet/dry yes-no.**
- Thunder is forecast-only; the backyard station does not observe it.
- Known skill (show, do not hide): temperature is usually close; rain is over-called on dry days and millimetres are often about double the station.
- The guest still `/board/today` may shift displayed temperatures by recent hour-of-day bias. This overview stays on the raw issuance. See `docs/daily-forecast-board.md`.

If `023` is not applied yet, the overview still reads `weather_forecast_snapshot` and may skip persisting the lock row.
