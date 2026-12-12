import { NextRequest, NextResponse } from 'next/server';
import { runSamuiNowcastRefresh } from '@/lib/samui-nowcast-refresh';

export const dynamic = 'force-dynamic';
export const revalidate = 0;
export const maxDuration = 30;

/**
 * Radar nowcast every 30 minutes between Spire ingests. Not a Vercel Hobby cron.
 * cron-job.org: GET https://www.samuiweather.com/api/cron/nowcast?secret=
 * Reads raw Spire from weather_forecast_snapshot; never writes the snapshot.
 */
async function run(req: NextRequest) {
  const secret = req.nextUrl.searchParams.get('secret');
  const auth = req.headers.get('authorization');
  const token = secret || (auth?.startsWith('Bearer ') ? auth.slice(7) : '');
  if (!process.env.CRON_SECRET || token !== process.env.CRON_SECRET) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const result = await runSamuiNowcastRefresh();
    if (!result.ok) {
      return NextResponse.json({ ok: false, error: result.error }, { status: 502 });
    }
    return NextResponse.json({ ok: true, ...result.summary });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'nowcast failed';
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  return run(req);
}

export async function POST(req: NextRequest) {
  return run(req);
}
