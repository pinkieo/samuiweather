/**
 * Shared cache for Koh Samui Optimized Point.
 *
 * Optimized Point is limited to 200 calls/day. Live routes must not hit Spire
 * on every request. Prefer:
 *   1. in-process memory (TTL)
 *   2. Supabase `weather_forecast` from the 4× daily ingest, when it is OPF
 *   3. one live OPF fetch, then remember it
 *
 * Ingest itself always fetches live (`bypassCache`).
 */

import { getSupabaseAdmin } from '@/lib/supabase-admin';
import { normalizeOpfForecastRows, storedRowsLookLikeOpf } from '@/lib/spire-opf';

export const OPF_MEMORY_CACHE_TTL_MS = 20 * 60 * 1000;
/** Same window as ingest stale (~7 h): missed a 4× daily cycle. */
export const OPF_STORE_FRESH_MINUTES = 7 * 60;

export type OpfCacheHit = {
  rows: unknown[];
  issuanceTimeUtc: string | null;
  source: 'memory' | 'supabase';
};

type MemoryEntry = {
  expiresAt: number;
  rows: unknown[];
  issuanceTimeUtc: string | null;
};

let memoryCache: MemoryEntry | null = null;

export function resetOpfMemoryCache(): void {
  memoryCache = null;
}

export function rememberOpfForecast(rows: unknown[], issuanceTimeUtc: string | null): void {
  if (!Array.isArray(rows) || rows.length === 0) return;
  memoryCache = {
    expiresAt: Date.now() + OPF_MEMORY_CACHE_TTL_MS,
    rows,
    issuanceTimeUtc,
  };
}

export function readOpfMemoryCache(nowMs: number = Date.now()): OpfCacheHit | null {
  if (!memoryCache || nowMs >= memoryCache.expiresAt) return null;
  return {
    rows: memoryCache.rows,
    issuanceTimeUtc: memoryCache.issuanceTimeUtc,
    source: 'memory',
  };
}

export function isStoreFresh(
  updatedAtIso: string | null | undefined,
  nowMs: number = Date.now(),
  freshMinutes: number = OPF_STORE_FRESH_MINUTES,
): boolean {
  if (!updatedAtIso) return false;
  const ageM = (nowMs - Date.parse(updatedAtIso)) / 60000;
  return Number.isFinite(ageM) && ageM >= 0 && ageM < freshMinutes;
}

type StoredForecastRow = {
  valid_time_utc: string;
  issuance_time_utc: string | null;
  updated_at: string | null;
  values_json: Record<string, unknown> | null;
  air_temperature_c: number | null;
  wind_speed_ms: number | null;
  wind_gust_ms: number | null;
  wind_direction_deg: number | null;
  relative_humidity: number | null;
  precipitation_rate: number | null;
  total_cloud_cover: number | null;
  low_cloud_cover: number | null;
  mid_cloud_cover: number | null;
  high_cloud_cover: number | null;
  ceiling_m: number | null;
  cape: number | null;
  pwat: number | null;
  cin: number | null;
  probability_of_precipitation_1hr: number | null;
  probability_of_thunderstorm: number | null;
  probability_of_fog: number | null;
};

function cToK(c: number | null): number | undefined {
  if (c == null || !Number.isFinite(c)) return undefined;
  return c + 273.15;
}

function valuesFromStored(row: StoredForecastRow): Record<string, unknown> {
  if (row.values_json && typeof row.values_json === 'object' && !Array.isArray(row.values_json)) {
    return { ...row.values_json };
  }
  const values: Record<string, unknown> = {};
  const airK = cToK(row.air_temperature_c);
  if (airK != null) values.air_temperature = airK;
  if (row.wind_speed_ms != null) values.wind_speed = row.wind_speed_ms;
  if (row.wind_gust_ms != null) values.wind_gust = row.wind_gust_ms;
  if (row.wind_direction_deg != null) values.wind_direction = row.wind_direction_deg;
  if (row.relative_humidity != null) values.relative_humidity = row.relative_humidity;
  if (row.precipitation_rate != null) values.precipitation_rate = row.precipitation_rate;
  if (row.total_cloud_cover != null) values.total_cloud_cover = row.total_cloud_cover;
  if (row.low_cloud_cover != null) values.low_cloud_cover = row.low_cloud_cover;
  if (row.mid_cloud_cover != null) values.mid_cloud_cover = row.mid_cloud_cover;
  if (row.high_cloud_cover != null) values.high_cloud_cover = row.high_cloud_cover;
  if (row.ceiling_m != null) {
    values.ceiling = row.ceiling_m;
    values.cloud_ceiling = row.ceiling_m;
  }
  if (row.cape != null) values.cape = row.cape;
  if (row.pwat != null) values.precipitable_water = row.pwat;
  if (row.cin != null) values.convective_inhibition = row.cin;
  if (row.probability_of_precipitation_1hr != null) {
    values.probability_of_precipitation_1hr = row.probability_of_precipitation_1hr;
  }
  if (row.probability_of_thunderstorm != null) {
    values.probability_of_thunderstorm = row.probability_of_thunderstorm;
  }
  if (row.probability_of_fog != null) values.probability_of_fog = row.probability_of_fog;
  return values;
}

export function storedForecastRowsToSpireRaw(rows: StoredForecastRow[]): unknown[] {
  return normalizeOpfForecastRows(
    rows.map((row) => ({
      times: {
        valid_time: row.valid_time_utc,
        issuance_time: row.issuance_time_utc ?? undefined,
      },
      values: valuesFromStored(row),
    })),
  );
}

export async function readOpfSupabaseCache(
  nowMs: number = Date.now(),
): Promise<OpfCacheHit | null> {
  const sb = getSupabaseAdmin();
  if (!sb) return null;
  const locationId = process.env.WEATHER_LOCATION_ID?.trim() || 'samui_opf_hybrid';
  const { data, error } = await sb
    .from('weather_forecast')
    .select(
      'valid_time_utc,issuance_time_utc,updated_at,values_json,air_temperature_c,wind_speed_ms,wind_gust_ms,wind_direction_deg,relative_humidity,precipitation_rate,total_cloud_cover,low_cloud_cover,mid_cloud_cover,high_cloud_cover,ceiling_m,cape,pwat,cin,probability_of_precipitation_1hr,probability_of_thunderstorm,probability_of_fog',
    )
    .eq('location_id', locationId)
    .order('valid_time_utc', { ascending: true })
    .limit(400);
  if (error || !data?.length) return null;
  const rows = data as StoredForecastRow[];
  const updatedAt = rows[0]?.updated_at ? String(rows[0].updated_at) : null;
  if (!isStoreFresh(updatedAt, nowMs)) return null;
  if (!storedRowsLookLikeOpf(rows)) return null;
  const raw = storedForecastRowsToSpireRaw(rows);
  if (!raw.length) return null;
  const issuance =
    rows.find((r) => r.issuance_time_utc)?.issuance_time_utc ??
    null;
  return {
    rows: raw,
    issuanceTimeUtc: issuance ? String(issuance) : null,
    source: 'supabase',
  };
}

export async function loadCachedSamuiOpfForecast(
  nowMs: number = Date.now(),
): Promise<OpfCacheHit | null> {
  const mem = readOpfMemoryCache(nowMs);
  if (mem) return mem;
  const stored = await readOpfSupabaseCache(nowMs);
  if (stored) {
    rememberOpfForecast(stored.rows, stored.issuanceTimeUtc);
    return stored;
  }
  return null;
}
