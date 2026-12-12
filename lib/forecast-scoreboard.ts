/**
 * One scoreboard for every forecast source against the Baan Ton Kluay station.
 *
 * Sources: Spire (raw snapshots, `weather_forecast_snapshot`) and ECMWF IFS
 * 0.25° (`model_forecast_lead`). Each is scored the same way, per lead day:
 *
 * - Lead day N for a valid hour = the newest forecast issued at least N×24 h
 *   before that hour (Spire), or Open-Meteo `_previous_dayN` (ECMWF).
 * - Per ICT day: forecast high and low, rain total, wet or dry (wet = 1 mm or
 *   more), against the station's high, low and daily rain counter.
 * - A day counts only when the station has a full day and the source covers
 *   at least 20 of its 24 hours.
 *
 * Splits: all days, northeast monsoon (Oct–Jan ICT), and heavy-rain days
 * (station 20 mm or more).
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { ECOWITT_LOCATION_ID, ictYmd, summarizeEcowittDay, type EcowittDaySample } from '@/lib/ecowitt-data';
import { ECMWF_LOCATION_ID, ECMWF_MODEL } from '@/lib/ecmwf-lead-ingest';

export const SCOREBOARD_WET_MM = 1;
export const SCOREBOARD_HEAVY_MM = 20;
export const SCOREBOARD_MIN_HOURS = 20;
export const SCOREBOARD_MIN_STATION_SAMPLES = 700;
const SPIRE_LOCATION_ID = 'samui_opf_hybrid';
const HOUR_MS = 3_600_000;
const PAGE = 1000;

/** One forecast value for one valid hour. `rainMm` is the rain in that hour. */
export type SourceHour = { validMs: number; tempC: number | null; rainMm: number | null };

export type DayForecast = { hiC: number | null; loC: number | null; rainMm: number | null; hours: number };
export type DayObservation = { hiC: number | null; loC: number | null; rainMm: number | null };

export type ScoreSplit = {
  days: number;
  hiMaeC: number | null;
  hiBiasC: number | null;
  loMaeC: number | null;
  loBiasC: number | null;
  rainMaeMm: number | null;
  rainBiasMm: number | null;
  wetDryAccuracyPct: number | null;
  hits: number;
  misses: number;
  falseAlarms: number;
  correctDry: number;
};

export type SourceLeadScore = {
  source: string;
  leadDay: number;
  all: ScoreSplit;
  monsoon: ScoreSplit;
  heavyRain: ScoreSplit;
};

export type Scoreboard = {
  from: string;
  to: string;
  timezone: 'Asia/Bangkok';
  stationDays: number;
  wetThresholdMm: number;
  heavyThresholdMm: number;
  credit: string;
  rows: SourceLeadScore[];
};

function round(v: number | null, digits = 2): number | null {
  if (v == null || !Number.isFinite(v)) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function mean(xs: number[]): number | null {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

/** ICT month 10, 11, 12 or 1. */
export function isMonsoonDay(ymd: string): boolean {
  const m = Number(ymd.slice(5, 7));
  return m >= 10 || m === 1;
}

/** Daily high, low and rain from hourly values, grouped by ICT day. */
export function dailyFromHours(hours: SourceHour[]): Map<string, DayForecast> {
  const byDay = new Map<string, SourceHour[]>();
  for (const h of hours) {
    const day = ictYmd(new Date(h.validMs));
    const list = byDay.get(day) ?? [];
    list.push(h);
    byDay.set(day, list);
  }
  const out = new Map<string, DayForecast>();
  for (const [day, list] of byDay) {
    const temps = list.map((h) => h.tempC).filter((v): v is number => v != null && Number.isFinite(v));
    const rains = list.map((h) => h.rainMm).filter((v): v is number => v != null && Number.isFinite(v));
    out.set(day, {
      hiC: temps.length ? Math.max(...temps) : null,
      loC: temps.length ? Math.min(...temps) : null,
      rainMm: rains.length === list.length ? rains.reduce((a, b) => a + b, 0) : null,
      hours: list.length,
    });
  }
  return out;
}

export function scoreSplit(
  pairs: { obs: DayObservation; fc: DayForecast }[],
  wetMm = SCOREBOARD_WET_MM,
): ScoreSplit {
  const hi: number[] = [];
  const lo: number[] = [];
  const rain: number[] = [];
  let hits = 0;
  let misses = 0;
  let falseAlarms = 0;
  let correctDry = 0;
  for (const { obs, fc } of pairs) {
    if (obs.hiC != null && fc.hiC != null) hi.push(fc.hiC - obs.hiC);
    if (obs.loC != null && fc.loC != null) lo.push(fc.loC - obs.loC);
    if (obs.rainMm != null && fc.rainMm != null) {
      rain.push(fc.rainMm - obs.rainMm);
      const ow = obs.rainMm >= wetMm;
      const fw = fc.rainMm >= wetMm;
      if (ow && fw) hits++;
      else if (ow) misses++;
      else if (fw) falseAlarms++;
      else correctDry++;
    }
  }
  const judged = hits + misses + falseAlarms + correctDry;
  return {
    days: pairs.length,
    hiMaeC: round(mean(hi.map(Math.abs))),
    hiBiasC: round(mean(hi)),
    loMaeC: round(mean(lo.map(Math.abs))),
    loBiasC: round(mean(lo)),
    rainMaeMm: round(mean(rain.map(Math.abs))),
    rainBiasMm: round(mean(rain)),
    wetDryAccuracyPct: judged ? round(((hits + correctDry) / judged) * 100, 1) : null,
    hits,
    misses,
    falseAlarms,
    correctDry,
  };
}

/** Score one source at one lead day against the station days. */
export function scoreSourceLead(
  source: string,
  leadDay: number,
  forecastDays: Map<string, DayForecast>,
  stationDays: Map<string, DayObservation>,
): SourceLeadScore {
  const pairs: { day: string; obs: DayObservation; fc: DayForecast }[] = [];
  for (const [day, obs] of stationDays) {
    const fc = forecastDays.get(day);
    if (!fc || fc.hours < SCOREBOARD_MIN_HOURS) continue;
    pairs.push({ day, obs, fc });
  }
  return {
    source,
    leadDay,
    all: scoreSplit(pairs),
    monsoon: scoreSplit(pairs.filter((p) => isMonsoonDay(p.day))),
    heavyRain: scoreSplit(pairs.filter((p) => p.obs.rainMm != null && p.obs.rainMm >= SCOREBOARD_HEAVY_MM)),
  };
}

export type SpireSnapshotRow = {
  issuance_time_utc: string;
  valid_time_utc: string;
  air_temperature_c: number | null;
  precipitation_rate: number | null;
};

/**
 * Spire hours at lead day N: for each valid hour, the newest issuance at least
 * N×24 h earlier. Rain in the hour = rate (mm/h) × the step to the next row of
 * the same issuance (1 h in the hourly range, 3 or 6 h further out; capped at 6).
 */
export function spireHoursAtLead(rows: SpireSnapshotRow[], leadDay: number): SourceHour[] {
  const byIssuance = new Map<number, { validMs: number; row: SpireSnapshotRow }[]>();
  for (const row of rows) {
    const iss = Date.parse(row.issuance_time_utc);
    const valid = Date.parse(row.valid_time_utc);
    if (!Number.isFinite(iss) || !Number.isFinite(valid)) continue;
    const list = byIssuance.get(iss) ?? [];
    list.push({ validMs: valid, row });
    byIssuance.set(iss, list);
  }
  // Expand each issuance to hourly values.
  const candidates = new Map<number, { issMs: number; hour: SourceHour }>();
  for (const [issMs, list] of byIssuance) {
    list.sort((a, b) => a.validMs - b.validMs);
    for (let i = 0; i < list.length; i++) {
      const cur = list[i]!;
      const nextMs = list[i + 1]?.validMs ?? cur.validMs + HOUR_MS;
      const stepH = Math.min(6, Math.max(1, Math.round((nextMs - cur.validMs) / HOUR_MS)));
      const rate = cur.row.precipitation_rate;
      for (let k = 0; k < stepH; k++) {
        const validMs = cur.validMs + k * HOUR_MS;
        if (validMs - issMs < leadDay * 24 * HOUR_MS) continue;
        const prev = candidates.get(validMs);
        if (prev && prev.issMs >= issMs) continue;
        candidates.set(validMs, {
          issMs,
          hour: {
            validMs,
            tempC: k === 0 ? cur.row.air_temperature_c : null,
            rainMm: rate == null || !Number.isFinite(rate) ? null : rate,
          },
        });
      }
    }
  }
  return [...candidates.values()].map((c) => c.hour).sort((a, b) => a.validMs - b.validMs);
}

export type ModelLeadDbRow = {
  valid_time_utc: string;
  lead_day: number;
  temperature_c: number | null;
  precipitation_mm: number | null;
};

export function modelHoursAtLead(rows: ModelLeadDbRow[], leadDay: number): SourceHour[] {
  return rows
    .filter((r) => r.lead_day === leadDay)
    .map((r) => ({ validMs: Date.parse(r.valid_time_utc), tempC: r.temperature_c, rainMm: r.precipitation_mm }))
    .filter((h) => Number.isFinite(h.validMs))
    .sort((a, b) => a.validMs - b.validMs);
}

async function fetchAll<T>(
  run: (a: number, b: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  const out: T[] = [];
  for (let offset = 0; offset < 1_000_000; offset += PAGE) {
    const { data, error } = await run(offset, offset + PAGE - 1);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
    if (!data || data.length < PAGE) break;
  }
  return out;
}

function ictDayStartIso(ymd: string): string {
  return new Date(`${ymd}T00:00:00+07:00`).toISOString();
}

function addDaysYmd(ymd: string, delta: number): string {
  return ictYmd(new Date(Date.parse(`${ymd}T12:00:00+07:00`) + delta * 86_400_000));
}

/** Build the scoreboard for ICT days [from, to] and lead days 1..maxLead. */
export async function buildScoreboard(
  sb: SupabaseClient,
  from: string,
  to: string,
  maxLead = 3,
): Promise<Scoreboard> {
  const startIso = ictDayStartIso(from);
  const endIso = ictDayStartIso(addDaysYmd(to, 1));
  const issuedFromIso = new Date(Date.parse(startIso) - (maxLead + 1) * 24 * HOUR_MS).toISOString();

  const [eco, spire, ecmwf] = await Promise.all([
    fetchAll<EcowittDaySample>((a, b) =>
      sb
        .from('ecowitt_observations')
        .select('observed_at,temperature_c,humidity_pct,wind_speed_ms,wind_gust_ms,rain_rate_mmh,rain_day_mm,solar_wm2,uv_index')
        .eq('location_id', ECOWITT_LOCATION_ID)
        .gte('observed_at', startIso)
        .lt('observed_at', endIso)
        .order('observed_at', { ascending: true })
        .range(a, b),
    ),
    fetchAll<SpireSnapshotRow>((a, b) =>
      sb
        .from('weather_forecast_snapshot')
        .select('issuance_time_utc,valid_time_utc,air_temperature_c,precipitation_rate')
        .eq('location_id', SPIRE_LOCATION_ID)
        .gte('valid_time_utc', startIso)
        .lt('valid_time_utc', endIso)
        .gte('issuance_time_utc', issuedFromIso)
        .order('valid_time_utc', { ascending: true })
        .range(a, b),
    ),
    fetchAll<ModelLeadDbRow>((a, b) =>
      sb
        .from('model_forecast_lead')
        .select('valid_time_utc,lead_day,temperature_c,precipitation_mm')
        .eq('location_id', ECMWF_LOCATION_ID)
        .eq('model', ECMWF_MODEL)
        .lte('lead_day', maxLead)
        .gte('valid_time_utc', startIso)
        .lt('valid_time_utc', endIso)
        .order('valid_time_utc', { ascending: true })
        .range(a, b),
    ),
  ]);

  const ecoByDay = new Map<string, EcowittDaySample[]>();
  for (const r of eco) {
    const day = ictYmd(new Date(r.observed_at));
    const list = ecoByDay.get(day) ?? [];
    list.push(r);
    ecoByDay.set(day, list);
  }
  const stationDays = new Map<string, DayObservation>();
  for (const [day, rows] of ecoByDay) {
    const s = summarizeEcowittDay(rows, day, ECOWITT_LOCATION_ID);
    if (s.sampleCount < SCOREBOARD_MIN_STATION_SAMPLES) continue;
    stationDays.set(day, { hiC: s.temperatureMaxC, loC: s.temperatureMinC, rainMm: s.rainDayMm });
  }

  const rows: SourceLeadScore[] = [];
  for (let lead = 1; lead <= maxLead; lead++) {
    rows.push(scoreSourceLead('Spire', lead, dailyFromHours(spireHoursAtLead(spire, lead)), stationDays));
    rows.push(scoreSourceLead('ECMWF IFS', lead, dailyFromHours(modelHoursAtLead(ecmwf, lead)), stationDays));
  }
  return {
    from,
    to,
    timezone: 'Asia/Bangkok',
    stationDays: stationDays.size,
    wetThresholdMm: SCOREBOARD_WET_MM,
    heavyThresholdMm: SCOREBOARD_HEAVY_MM,
    credit: 'ECMWF data: ECMWF open data (CC-BY-4.0) via Open-Meteo.',
    rows,
  };
}
