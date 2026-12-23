/**
 * Spire Optimized Point field mapping for Koh Samui (`custom:PR_W1XNKK0`).
 *
 * OPF uses `ceiling` (not `cloud_ceiling`) and hourly `precipitation_amount_1hr`
 * (not cumulative `precipitation_amount`). CAPE, CIN, lifted index, precipitable
 * water, and low/mid/high cloud layers are omitted — those stay absent, never 0.
 */

export const OPF_SOURCE_PRODUCT = 'optimized_point';
export const STANDARD_SOURCE_PRODUCT =
  'standard_point_plus_optimized_point_probability_overlay';

export const OPF_TIME_BUNDLE = 'all';
export const OPF_DEFAULT_BUNDLES = 'basic';

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function pickFirstNumber(v: Record<string, unknown>, keys: string[]): number | null {
  for (const k of keys) {
    const x = v[k];
    if (isFiniteNumber(x)) return x;
  }
  return null;
}

/**
 * Copy OPF names onto the Standard Point keys the rest of the app already reads.
 * Missing convective / layer fields are left unset.
 */
export function normalizeOpfValues(
  values: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const src = values && typeof values === 'object' && !Array.isArray(values) ? values : {};
  const out: Record<string, unknown> = { ...src };

  const ceiling = pickFirstNumber(src, [
    'cloud_ceiling',
    'ceiling',
    'ceiling_height',
    'height_of_cloud_base_above_ground_level',
    'cloud_base_height',
  ]);
  if (ceiling != null) {
    out.cloud_ceiling = ceiling;
    if (out.ceiling == null) out.ceiling = ceiling;
  }

  const hourlyAmount = pickFirstNumber(src, ['precipitation_amount_1hr']);
  if (hourlyAmount != null) {
    out.precipitation_amount_1hr = hourlyAmount;
    if (!isFiniteNumber(out.precipitation_rate)) {
      out.precipitation_rate = hourlyAmount;
    }
    if (!isFiniteNumber(out.precipitation_amount)) {
      // Hourly amount is the OPF precip quantity for that step; do not invent a
      // running total under the Standard Point cumulative name.
      out.precip = hourlyAmount;
    }
  }

  return out;
}

export function normalizeOpfForecastRows(rows: unknown[]): unknown[] {
  if (!Array.isArray(rows)) return [];
  return rows.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry;
    const row = entry as { values?: unknown; times?: unknown };
    const values =
      row.values && typeof row.values === 'object' && !Array.isArray(row.values)
        ? normalizeOpfValues(row.values as Record<string, unknown>)
        : row.values;
    return { ...row, values };
  });
}

export function opfBundlesFromEnv(): string[] {
  const envB = process.env.SPIRE_OPF_BUNDLES?.trim();
  return [...new Set([envB, OPF_DEFAULT_BUNDLES, 'basic,thunderstorm'].filter(Boolean))] as string[];
}

/** Stored ingest rows look like OPF when issuance is 05Z/17Z or values carry `ceiling`. */
export function storedRowsLookLikeOpf(
  rows: Array<{
    issuance_time_utc?: string | null;
    values_json?: unknown;
  }>,
): boolean {
  if (!rows.length) return false;
  let opfHours = 0;
  let standardHours = 0;
  let ceilingHits = 0;
  for (const row of rows) {
    const iss = row.issuance_time_utc;
    if (typeof iss === 'string' && iss) {
      const hour = new Date(iss).getUTCHours();
      if (hour === 5 || hour === 17) opfHours += 1;
      if (hour === 0 || hour === 12) standardHours += 1;
    }
    const values = row.values_json;
    if (values && typeof values === 'object' && !Array.isArray(values)) {
      const v = values as Record<string, unknown>;
      if (isFiniteNumber(v.ceiling) && !isFiniteNumber(v.cloud_ceiling)) ceilingHits += 1;
      if (isFiniteNumber(v.precipitation_amount_1hr) && !isFiniteNumber(v.precipitation_amount)) {
        ceilingHits += 1;
      }
    }
  }
  if (ceilingHits > 0) return true;
  return opfHours > 0 && opfHours >= standardHours;
}
