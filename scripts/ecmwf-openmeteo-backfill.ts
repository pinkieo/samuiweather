/**
 * BACKUP: backfill the Open-Meteo copy of ECMWF IFS lead-day forecasts into
 * model_forecast_lead as model 'ecmwf_ifs025_openmeteo' (provider 'open-meteo').
 * The primary ECMWF rows come from scripts/ecmwf_lead.py and are not touched.
 *
 * Usage: npx tsx scripts/ecmwf-openmeteo-backfill.ts [startDate] [endDate]
 * Defaults: 2026-08-01 through today (UTC dates). Idempotent.
 */
import { config } from 'dotenv';
import { resolve } from 'path';
import { getSupabaseAdmin } from '../lib/supabase-admin';
import { ingestOpenMeteoBackup } from '../lib/ecmwf-openmeteo-backup';

config({ path: resolve(process.cwd(), '.env') });
config({ path: resolve(process.cwd(), '.env.local'), override: true });

async function main() {
  const start = process.argv[2] ?? '2026-08-01';
  const end = process.argv[3] ?? new Date().toISOString().slice(0, 10);
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing');
  const res = await ingestOpenMeteoBackup(sb, { startDate: start, endDate: end });
  if (!res.ok) {
    console.error(res.error);
    process.exit(1);
  }
  console.log(`Open-Meteo backup ${start}..${end}: ${res.rows} rows in ${res.windows} requests.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
