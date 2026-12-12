/**
 * Observed-rain feed for the nowcast Brier gate.
 *
 * Each "clear" nowcast run calls the next 2 hours dry (candidate 0%). Once
 * those 2 hours have passed, the run is labelled with what the Baan Ton Kluay
 * Ecowitt gauge measured in that window. Labelled runs become
 * `CalibrationSample`s: model percent (Spire, combined over the dry hours),
 * candidate percent (0), observed rain yes/no, UTC month and 700 hPa wind bin.
 * `calibrationGate` in `lib/samui-nowcast.ts` then decides whether the dry
 * call may be published.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { ECOWITT_LOCATION_ID } from '@/lib/ecowitt-data';
import {
  SAMUI_NOWCAST_DRY_LEAD_HOURS,
  type CalibrationSample,
  type NowcastHour,
  type WindBin,
} from '@/lib/samui-nowcast';

/** Rain at or above this amount in the window counts as a rain event (one gauge tip is 0.1–0.3 mm). */
export const SAMUI_NOWCAST_OBSERVED_RAIN_MM = 0.2;
/** Wait this long after the 2-hour window before labelling, so late station uploads are in. */
export const SAMUI_NOWCAST_LABEL_DELAY_SEC = 30 * 60;
/** At most this many runs are labelled per call, to keep the cron call short. */
export const SAMUI_NOWCAST_LABEL_BATCH = 12;
/** A window needs at least this many station readings to be labelled. */
export const SAMUI_NOWCAST_MIN_STATION_READINGS = 6;

const WIND_BINS: readonly WindBin[] = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW', 'unknown'];

export type StationRainRow = { observed_at: string; rain_day_mm: number | null };

/**
 * Rain that fell between the first and last reading, from the station's daily counter.
 * A drop in the counter (midnight or a late reset) starts a new count from the new value.
 * Null when there are too few readings to say.
 */
export function rainInWindowMm(rows: StationRainRow[]): number | null {
  const ordered = rows
    .filter((r) => typeof r.rain_day_mm === 'number' && Number.isFinite(r.rain_day_mm))
    .sort((a, b) => a.observed_at.localeCompare(b.observed_at)) as { observed_at: string; rain_day_mm: number }[];
  if (ordered.length < SAMUI_NOWCAST_MIN_STATION_READINGS) return null;
  let sum = 0;
  for (let i = 1; i < ordered.length; i++) {
    const prev = ordered[i - 1]!.rain_day_mm;
    const cur = ordered[i]!.rain_day_mm;
    sum += cur >= prev ? cur - prev : cur;
  }
  return Math.round(sum * 100) / 100;
}

/**
 * Spire's chance of any rain over the dry-call hours: 1 - Π(1 - p).
 * Null when no dry-called hour carries a percent.
 */
export function modelPopForDryWindow(hours: Pick<NowcastHour, 'calledDry' | 'originalPopPct'>[]): number | null {
  const ps = hours
    .filter((h) => h.calledDry && typeof h.originalPopPct === 'number' && Number.isFinite(h.originalPopPct))
    .map((h) => Math.min(100, Math.max(0, h.originalPopPct as number)) / 100);
  if (!ps.length) return null;
  const dry = ps.reduce((acc, p) => acc * (1 - p), 1);
  return Math.round((1 - dry) * 1000) / 10;
}

export type LabelledRunRow = {
  month: string | null;
  wind_bin: string | null;
  model_pop_pct: number | null;
  candidate_pop_pct: number | null;
  observed_rain: boolean | null;
};

/** Labelled runs to gate samples. Rows missing any field are skipped. */
export function samplesFromLabelledRuns(rows: LabelledRunRow[]): CalibrationSample[] {
  const out: CalibrationSample[] = [];
  for (const r of rows) {
    if (!r.month || r.observed_rain == null) continue;
    if (typeof r.model_pop_pct !== 'number' || typeof r.candidate_pop_pct !== 'number') continue;
    const windBin = (WIND_BINS as readonly string[]).includes(r.wind_bin ?? '')
      ? (r.wind_bin as WindBin)
      : 'unknown';
    out.push({
      month: r.month,
      windBin,
      modelPopPct: r.model_pop_pct,
      candidatePopPct: r.candidate_pop_pct,
      observedRain: r.observed_rain,
    });
  }
  return out;
}

type ProvenanceLike = {
  hours?: NowcastHour[];
  calibration?: { month?: string; windBin?: string };
};

/**
 * Label finished "clear" runs with the gauge's rain over their 2-hour dry window.
 * Needs the columns from `supabase/026_samui_nowcast_labels.sql`; logs and returns 0 without them.
 */
export async function labelFinishedNowcastRuns(
  sb: SupabaseClient,
  locationId: string,
  nowUnix: number,
): Promise<number> {
  const windowSec = SAMUI_NOWCAST_DRY_LEAD_HOURS * 3600;
  const cutoff = new Date((nowUnix - windowSec - SAMUI_NOWCAST_LABEL_DELAY_SEC) * 1000).toISOString();
  const { data: runs, error } = await sb
    .from('samui_nowcast_run')
    .select('id,ran_at_utc,provenance')
    .eq('location_id', locationId)
    .eq('state', 'clear')
    .is('labeled_at_utc', null)
    .lte('ran_at_utc', cutoff)
    .order('ran_at_utc', { ascending: false })
    .limit(SAMUI_NOWCAST_LABEL_BATCH);
  if (error) {
    console.warn(`[samui-nowcast] labelling skipped (${error.message}). Apply supabase/026_samui_nowcast_labels.sql.`);
    return 0;
  }
  let labelled = 0;
  for (const run of runs ?? []) {
    const startMs = Date.parse(String(run.ran_at_utc));
    if (!Number.isFinite(startMs)) continue;
    const prov = (run.provenance ?? {}) as ProvenanceLike;
    const modelPop = modelPopForDryWindow(prov.hours ?? []);
    const { data: station, error: stErr } = await sb
      .from('ecowitt_observations')
      .select('observed_at,rain_day_mm')
      .eq('location_id', ECOWITT_LOCATION_ID)
      .gte('observed_at', new Date(startMs).toISOString())
      .lt('observed_at', new Date(startMs + windowSec * 1000).toISOString())
      .order('observed_at', { ascending: true })
      .limit(1000);
    if (stErr) continue;
    const rainMm = rainInWindowMm((station ?? []) as StationRainRow[]);
    const usable = rainMm != null && modelPop != null;
    const { error: upErr } = await sb
      .from('samui_nowcast_run')
      .update({
        labeled_at_utc: new Date(nowUnix * 1000).toISOString(),
        month: prov.calibration?.month ?? null,
        wind_bin: prov.calibration?.windBin ?? null,
        model_pop_pct: usable ? modelPop : null,
        candidate_pop_pct: usable ? 0 : null,
        observed_rain_mm: rainMm,
        observed_rain: usable ? rainMm! >= SAMUI_NOWCAST_OBSERVED_RAIN_MM : null,
      })
      .eq('id', run.id);
    if (!upErr) labelled++;
  }
  return labelled;
}

/** Labelled samples for one UTC month (the gate filters by month and wind bin). */
export async function loadCalibrationSamples(
  sb: SupabaseClient,
  locationId: string,
  month: string,
): Promise<CalibrationSample[]> {
  const { data, error } = await sb
    .from('samui_nowcast_run')
    .select('month,wind_bin,model_pop_pct,candidate_pop_pct,observed_rain')
    .eq('location_id', locationId)
    .eq('month', month)
    .not('observed_rain', 'is', null)
    .limit(5000);
  if (error || !data) return [];
  return samplesFromLabelledRuns(data as LabelledRunRow[]);
}
