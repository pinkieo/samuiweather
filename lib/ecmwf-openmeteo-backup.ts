/**
 * BACKUP ONLY. ECMWF IFS 0.25° lead-day forecasts from the Open-Meteo
 * previous-runs API, stored in `model_forecast_lead` next to the direct ECMWF rows.
 *
 * The primary source is ECMWF open data read directly by
 * `scripts/ecmwf_lead.py` (model `ecmwf_ifs025`, provider `ecmwf-open-data`). These rows use
 * their own model value (`ecmwf_ifs025_openmeteo`, provider `open-meteo`), so the unique
 * key (model, location, valid hour, lead day) never collides with the direct
 * rows, and the scoreboard (which reads only `ecmwf_ifs025`) never mixes them.
 * If ECMWF open data fails, these rows are the fallback to look at.
 *
 * Stored raw: no `elevation` parameter is sent, so Open-Meteo applies its own
 * lapse correction of temperature to its 419 m DEM height (about -2.2 °C
 * against the native model cell the direct rows use; humidity is not
 * corrected). For each valid hour, `<variable>_previous_dayN` is the value from
 * the run about N days earlier; lead day 0 is the newest run. Only valid
 * hours in the past are stored.
 *
 * Credit: ECMWF open data (CC-BY-4.0) via Open-Meteo.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { SAMUI_CENTER } from '@/lib/spire';
import { ECMWF_LOCATION_ID, ECMWF_MAX_LEAD_DAY } from '@/lib/ecmwf-lead-ingest';

export const OPENMETEO_BACKUP_PROVIDER = 'open-meteo';
export const OPENMETEO_BACKUP_MODEL = 'ecmwf_ifs025_openmeteo';
const OPENMETEO_MODEL_PARAM = 'ecmwf_ifs025';
const PREVIOUS_RUNS_URL = 'https://previous-runs-api.open-meteo.com/v1/forecast';

/** Open-Meteo variable → column. */
const VARIABLES = {
  temperature_2m: 'temperature_c',
  precipitation: 'precipitation_mm',
  wind_speed_10m: 'wind_speed_ms',
  wind_gusts_10m: 'wind_gust_ms',
  cloud_cover: 'cloud_cover_pct',
  relative_humidity_2m: 'relative_humidity_pct',
} as const;

type Column = (typeof VARIABLES)[keyof typeof VARIABLES];

export type OpenMeteoLeadRow = {
  provider: string;
  model: string;
  location_id: string;
  latitude: number;
  longitude: number;
  valid_time_utc: string;
  lead_day: number;
  retrieved_at_utc: string;
} & Record<Column, number | null>;

function variableName(base: string, leadDay: number): string {
  return leadDay === 0 ? base : `${base}_previous_day${leadDay}`;
}

export function buildPreviousRunsUrl(args: {
  lat: number;
  lon: number;
  startDate: string;
  endDate: string;
  maxLeadDay?: number;
}): string {
  const maxLead = args.maxLeadDay ?? ECMWF_MAX_LEAD_DAY;
  const hourly: string[] = [];
  for (const base of Object.keys(VARIABLES)) {
    for (let d = 0; d <= maxLead; d++) hourly.push(variableName(base, d));
  }
  const q = new URLSearchParams({
    latitude: String(args.lat),
    longitude: String(args.lon),
    hourly: hourly.join(','),
    models: OPENMETEO_MODEL_PARAM,
    timezone: 'GMT',
    wind_speed_unit: 'ms',
    start_date: args.startDate,
    end_date: args.endDate,
  });
  return `${PREVIOUS_RUNS_URL}?${q.toString()}`;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Open-Meteo GMT time "2026-12-01T05:00" → ISO UTC. */
function gmtToIso(t: string): string | null {
  const ms = Date.parse(t.endsWith('Z') ? t : `${t}Z`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * One row per (valid hour, lead day) that has at least one value.
 * Hours at or after `nowMs` are skipped (not final yet).
 */
export function parsePreviousRuns(
  payload: unknown,
  opts: { locationId: string; lat: number; lon: number; nowMs: number; retrievedAtIso: string; maxLeadDay?: number },
): OpenMeteoLeadRow[] {
  const maxLead = opts.maxLeadDay ?? ECMWF_MAX_LEAD_DAY;
  const hourly = (payload as { hourly?: Record<string, unknown> } | null)?.hourly;
  const times = Array.isArray(hourly?.time) ? (hourly!.time as unknown[]) : [];
  const rows: OpenMeteoLeadRow[] = [];
  for (let i = 0; i < times.length; i++) {
    const iso = typeof times[i] === 'string' ? gmtToIso(times[i] as string) : null;
    if (!iso || Date.parse(iso) >= opts.nowMs) continue;
    for (let d = 0; d <= maxLead; d++) {
      const values = {} as Record<Column, number | null>;
      let any = false;
      for (const [base, column] of Object.entries(VARIABLES) as [string, Column][]) {
        const series = hourly?.[variableName(base, d)];
        const v = Array.isArray(series) ? num(series[i]) : null;
        values[column] = v;
        if (v != null) any = true;
      }
      if (!any) continue;
      rows.push({
        provider: OPENMETEO_BACKUP_PROVIDER,
        model: OPENMETEO_BACKUP_MODEL,
        location_id: opts.locationId,
        latitude: opts.lat,
        longitude: opts.lon,
        valid_time_utc: iso,
        lead_day: d,
        retrieved_at_utc: opts.retrievedAtIso,
        ...values,
      });
    }
  }
  return rows;
}

function addDaysYmd(ymd: string, delta: number): string {
  const ms = Date.parse(`${ymd}T00:00:00Z`) + delta * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

/** Split [start, end] into windows of at most `days` days. */
export function dateWindows(startDate: string, endDate: string, days = 31): [string, string][] {
  const out: [string, string][] = [];
  let s = startDate;
  while (s <= endDate) {
    const e = addDaysYmd(s, days - 1);
    out.push([s, e < endDate ? e : endDate]);
    s = addDaysYmd(s, days);
  }
  return out;
}

export type OpenMeteoBackupResult = { ok: true; rows: number; windows: number } | { ok: false; error: string };

/** Fetch and upsert the Open-Meteo backup rows for UTC dates [startDate, endDate]. */
export async function ingestOpenMeteoBackup(
  sb: SupabaseClient,
  args: { startDate: string; endDate: string; signal?: AbortSignal; nowMs?: number },
): Promise<OpenMeteoBackupResult> {
  const lat = SAMUI_CENTER.lat;
  const lon = SAMUI_CENTER.lon;
  const nowMs = args.nowMs ?? Date.now();
  let total = 0;
  const windows = dateWindows(args.startDate, args.endDate);
  for (const [s, e] of windows) {
    const res = await fetch(buildPreviousRunsUrl({ lat, lon, startDate: s, endDate: e }), {
      cache: 'no-store',
      signal: args.signal,
      headers: { 'User-Agent': 'SamuiWeatherDashboard/1.0' },
    });
    if (!res.ok) return { ok: false, error: `Open-Meteo previous-runs HTTP ${res.status} for ${s}..${e}` };
    const rows = parsePreviousRuns(await res.json(), {
      locationId: ECMWF_LOCATION_ID,
      lat,
      lon,
      nowMs,
      retrievedAtIso: new Date(nowMs).toISOString(),
    });
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await sb
        .from('model_forecast_lead')
        .upsert(rows.slice(i, i + 500), { onConflict: 'model,location_id,valid_time_utc,lead_day' });
      if (error) return { ok: false, error: `model_forecast_lead upsert: ${error.message}` };
    }
    total += rows.length;
  }
  return { ok: true, rows: total, windows: windows.length };
}

/** The last `days` UTC days through today: what the 4× ingest refreshes (backup rows). */
export function recentWindow(nowMs: number, days = 3): { startDate: string; endDate: string } {
  const end = new Date(nowMs).toISOString().slice(0, 10);
  return { startDate: addDaysYmd(end, -(days - 1)), endDate: end };
}
