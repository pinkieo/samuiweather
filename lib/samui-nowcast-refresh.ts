/**
 * Radar nowcast between Spire ingests (every 30 minutes from cron-job.org).
 *
 * The 4× ICT Spire ingest still runs the nowcast once after it writes rows.
 * This refresh runs the same rules on the latest radar in between, so a
 * "dry for 2 hours" call or an ETA window is never more than 30 minutes old.
 *
 * Model percents come from `weather_forecast_snapshot` (the newest Spire
 * issuance), never from `weather_forecast`, because a published nowcast may
 * have lowered the percent there. The snapshot is raw Spire and is never
 * written here.
 */

import { getSupabaseAdmin } from '@/lib/supabase-admin';
import { SAMUI_CENTER } from '@/lib/spire';
import type { NowcastDecision } from '@/lib/samui-nowcast';
import { runSamuiNowcastAfterIngest } from '@/lib/samui-nowcast-run';
import { labelFinishedNowcastRuns } from '@/lib/samui-nowcast-calibration';

export type NowcastSourceRow = {
  valid_time_utc: string;
  probability_of_precipitation_1hr: number | null;
  values_json: unknown;
};

export type NowcastInputs = {
  hours: { validTimeUnix: number; popPct: number | null }[];
  nearestValues: Record<string, unknown> | null;
};

/** Hours for the nowcast plus the values_json of the row nearest to now (steering wind lives there). */
export function nowcastInputsFromRows(rows: NowcastSourceRow[], nowMs: number): NowcastInputs {
  let nearestValues: Record<string, unknown> | null = null;
  let nearestDt = Infinity;
  const hours = rows.map((row) => {
    const validMs = Date.parse(String(row.valid_time_utc));
    const dt = Math.abs(validMs - nowMs);
    if (Number.isFinite(dt) && dt < nearestDt) {
      nearestDt = dt;
      const values = row.values_json;
      nearestValues =
        values && typeof values === 'object' && !Array.isArray(values)
          ? (values as Record<string, unknown>)
          : null;
    }
    return {
      validTimeUnix: Number.isFinite(validMs) ? Math.floor(validMs / 1000) : 0,
      popPct:
        typeof row.probability_of_precipitation_1hr === 'number'
          ? row.probability_of_precipitation_1hr
          : null,
    };
  });
  return { hours, nearestValues };
}

/**
 * Published percents that differ from the model, keyed by valid time in unix seconds.
 * Empty unless the decision is allowed to publish (flag on and Brier gate passed).
 */
export function publishedPopOverrides(decision: NowcastDecision): Map<number, number> {
  const out = new Map<number, number>();
  if (!decision.publishLowering) return out;
  for (const hour of decision.hours) {
    if (hour.publishedPopPct == null || hour.publishedPopPct === hour.originalPopPct) continue;
    out.set(hour.validTimeUnix, hour.publishedPopPct);
  }
  return out;
}

export type NowcastRefreshSummary = {
  location_id: string;
  issuance_time_utc: string | null;
  hours_considered: number;
  state: string;
  reason: string;
  radar_time_utc: string | null;
  eta_source: string | null;
  eta_earliest_min: number | null;
  eta_latest_min: number | null;
  publish_lowering: boolean;
  published_hours: number;
  /** Finished clear runs labelled with gauge rain this call (Brier gate feed). */
  runs_labelled: number;
};

/** Look back 1 h and ahead 8 h: covers the 0–6 h rules with margin. */
const WINDOW_BACK_MS = 60 * 60 * 1000;
const WINDOW_AHEAD_MS = 8 * 60 * 60 * 1000;

export async function runSamuiNowcastRefresh(opts?: {
  nowMs?: number;
}): Promise<{ ok: true; summary: NowcastRefreshSummary } | { ok: false; error: string }> {
  const sb = getSupabaseAdmin();
  if (!sb) return { ok: false, error: 'Supabase is not configured.' };
  const nowMs = opts?.nowMs ?? Date.now();
  const locationId = process.env.WEATHER_LOCATION_ID?.trim() || 'samui_opf_hybrid';
  const lat = Number(process.env.SAMUI_LAT || SAMUI_CENTER.lat) || SAMUI_CENTER.lat;
  const lon = Number(process.env.SAMUI_LON || SAMUI_CENTER.lon) || SAMUI_CENTER.lon;

  // Label finished dry calls first, so this run's gate sees them.
  const runsLabelled = await labelFinishedNowcastRuns(sb, locationId, Math.floor(nowMs / 1000)).catch(() => 0);

  const { data: latest, error: latestErr } = await sb
    .from('weather_forecast_snapshot')
    .select('issuance_time_utc')
    .eq('location_id', locationId)
    .order('issuance_time_utc', { ascending: false })
    .limit(1);
  if (latestErr) return { ok: false, error: `latest issuance: ${latestErr.message}` };
  const issuance = latest?.[0]?.issuance_time_utc ? String(latest[0].issuance_time_utc) : null;
  if (!issuance) return { ok: false, error: 'No Spire snapshot to nowcast against.' };

  const { data: rows, error: rowsErr } = await sb
    .from('weather_forecast_snapshot')
    .select('valid_time_utc,probability_of_precipitation_1hr,values_json')
    .eq('location_id', locationId)
    .eq('issuance_time_utc', issuance)
    .gte('valid_time_utc', new Date(nowMs - WINDOW_BACK_MS).toISOString())
    .lte('valid_time_utc', new Date(nowMs + WINDOW_AHEAD_MS).toISOString())
    .order('valid_time_utc', { ascending: true });
  if (rowsErr) return { ok: false, error: `snapshot rows: ${rowsErr.message}` };

  const inputs = nowcastInputsFromRows((rows ?? []) as NowcastSourceRow[], nowMs);
  const decision = await runSamuiNowcastAfterIngest({
    nowUnix: Math.floor(nowMs / 1000),
    locationId,
    lat,
    lon,
    hours: inputs.hours,
    spireValues: inputs.nearestValues,
  });

  const overrides = publishedPopOverrides(decision);
  for (const [validTimeUnix, pct] of overrides) {
    const { error } = await sb
      .from('weather_forecast')
      .update({ probability_of_precipitation_1hr: pct })
      .eq('location_id', locationId)
      .eq('valid_time_utc', new Date(validTimeUnix * 1000).toISOString());
    if (error) console.warn(`[samui-nowcast] published percent not written (${error.message}).`);
  }

  return {
    ok: true,
    summary: {
      location_id: locationId,
      issuance_time_utc: issuance,
      hours_considered: inputs.hours.length,
      state: decision.state,
      reason: decision.reason,
      radar_time_utc: decision.radarTimeUnix
        ? new Date(decision.radarTimeUnix * 1000).toISOString()
        : null,
      eta_source: decision.eta?.source ?? null,
      eta_earliest_min: decision.eta?.earliestMin ?? null,
      eta_latest_min: decision.eta?.latestMin ?? null,
      publish_lowering: decision.publishLowering,
      published_hours: overrides.size,
      runs_labelled: runsLabelled,
    },
  };
}
