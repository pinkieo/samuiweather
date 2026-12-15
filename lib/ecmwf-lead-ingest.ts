/**
 * ECMWF IFS 0.25° forecasts by lead day, stored in `model_forecast_lead` (migration 027)
 * as a benchmark for Spire.
 *
 * The rows are NOT fetched by the Next.js app. They are written by
 * `scripts/ecmwf_lead.py`, which reads ECMWF open data (GRIB2, nearest 0.25° cell
 * 9.5N 100.0E, Google mirror of data.ecmwf.int) directly, with no Open-Meteo.
 * Run it once a day (`--recent 3 --upsert`) and for history
 * (`--start 2026-08-01`). See docs/weather-ingest.md.
 *
 * Lead day N = the value from the run about N days before the valid hour;
 * lead day 0 = the newest run. No lapse correction for height.
 *
 * Credit: ECMWF open data (CC-BY-4.0).
 */

export const ECMWF_PROVIDER = 'ecmwf-open-data';
export const ECMWF_MODEL = 'ecmwf_ifs025';
export const ECMWF_MAX_LEAD_DAY = 7;
export const ECMWF_LOCATION_ID = 'samui_center';
/** Native grid cell the values are read from (nearest to Samui). */
export const ECMWF_GRID_CELL = { lat: 9.5, lon: 100.0 } as const;
