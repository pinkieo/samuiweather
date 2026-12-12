/**
 * Backfill ECMWF IFS lead-day forecasts into model_forecast_lead (migration 027).
 *
 * Usage: npx tsx scripts/ecmwf-backfill.ts [startDate] [endDate]
 * Defaults: 2026-08-01 through today (UTC dates). Idempotent.
 */
import { config } from 'dotenv';
import { resolve } from 'path';
import { getSupabaseAdmin } from '../lib/supabase-admin';
import { ingestEcmwfLeads } from '../lib/ecmwf-lead-ingest';

config({ path: resolve(process.cwd(), '.env') });
config({ path: resolve(process.cwd(), '.env.local'), override: true });

async function main() {
  const start = process.argv[2] ?? '2026-08-01';
  const end = process.argv[3] ?? new Date().toISOString().slice(0, 10);
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing');
  const res = await ingestEcmwfLeads(sb, { startDate: start, endDate: end });
  if (!res.ok) {
    console.error(res.error);
    process.exit(1);
  }
  console.log(`ECMWF backfill ${start}..${end}: ${res.rows} rows in ${res.windows} requests.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
