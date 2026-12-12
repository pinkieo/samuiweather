import { NextRequest, NextResponse } from 'next/server';
import { parseIctDateYmd, yesterdayIctDate } from '@/lib/ecowitt-data';
import { buildScoreboard } from '@/lib/forecast-scoreboard';
import { getSupabaseAdmin } from '@/lib/supabase-admin';

export const dynamic = 'force-dynamic';
export const revalidate = 0;
export const maxDuration = 60;

const CACHE_MS = 30 * 60 * 1000;
const cache = new Map<string, { at: number; body: unknown }>();

function addIctDays(ymd: string, delta: number): string {
  const noon = new Date(`${ymd}T12:00:00+07:00`);
  return new Date(noon.getTime() + delta * 86400000).toLocaleDateString('en-CA', {
    timeZone: 'Asia/Bangkok',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
}

/**
 * Spire vs ECMWF vs the Baan Ton Kluay station, per lead day (1–3).
 * Defaults: last 30 ICT days through yesterday. At most 120 days per call.
 */
export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const to = parseIctDateYmd(url.searchParams.get('to')) ?? yesterdayIctDate();
  const from = parseIctDateYmd(url.searchParams.get('from')) ?? addIctDays(to, -29);
  if (from > to) return NextResponse.json({ error: 'from must be on or before to' }, { status: 400 });
  if (addIctDays(from, 120) < to) {
    return NextResponse.json({ error: 'At most 120 days per call' }, { status: 400 });
  }
  const key = `${from}|${to}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return NextResponse.json(hit.body);
  const sb = getSupabaseAdmin();
  if (!sb) return NextResponse.json({ error: 'Supabase is not configured' }, { status: 500 });
  try {
    const body = await buildScoreboard(sb, from, to);
    cache.set(key, { at: Date.now(), body });
    return NextResponse.json(body);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'scoreboard failed' }, { status: 500 });
  }
}
