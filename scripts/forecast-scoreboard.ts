/**
 * Print the Spire vs ECMWF vs station scoreboard.
 *
 * Usage: npx tsx scripts/forecast-scoreboard.ts [from] [to] [--json out.json]
 * Dates are ICT days. Defaults: 2026-08-07 through yesterday.
 */
import { config } from 'dotenv';
import { resolve } from 'path';
import { writeFileSync } from 'fs';
import { getSupabaseAdmin } from '../lib/supabase-admin';
import { yesterdayIctDate } from '../lib/ecowitt-data';
import { buildScoreboard, type ScoreSplit } from '../lib/forecast-scoreboard';

config({ path: resolve(process.cwd(), '.env') });
config({ path: resolve(process.cwd(), '.env.local'), override: true });

function fmt(s: ScoreSplit): string {
  const f = (v: number | null) => (v == null ? '   -' : v.toFixed(2).padStart(6));
  return `${String(s.days).padStart(4)} d | hi MAE ${f(s.hiMaeC)} bias ${f(s.hiBiasC)} | lo MAE ${f(s.loMaeC)} bias ${f(s.loBiasC)} | rain MAE ${f(s.rainMaeMm)} bias ${f(s.rainBiasMm)} | wet/dry ${s.wetDryAccuracyPct ?? '-'}% (hit ${s.hits}, miss ${s.misses}, false ${s.falseAlarms})`;
}

async function main() {
  const args = process.argv.slice(2);
  const jsonIdx = args.indexOf('--json');
  const jsonOut = jsonIdx >= 0 ? args[jsonIdx + 1] : null;
  const pos = args.filter((a, i) => !a.startsWith('--') && i !== jsonIdx + 1);
  const from = pos[0] ?? '2026-08-07';
  const to = pos[1] ?? yesterdayIctDate();
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing');
  const board = await buildScoreboard(sb, from, to);
  console.log(`Scoreboard ${board.from}..${board.to} ICT, ${board.stationDays} full station days. Wet = ${board.wetThresholdMm} mm+, heavy = ${board.heavyThresholdMm} mm+.`);
  for (const split of ['all', 'monsoon', 'heavyRain'] as const) {
    console.log(`\n== ${split}`);
    for (const r of board.rows) console.log(`${r.source.padEnd(10)} lead ${r.leadDay} | ${fmt(r[split])}`);
  }
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(board, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
