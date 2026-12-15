import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ECMWF_GRID_CELL,
  ECMWF_LOCATION_ID,
  ECMWF_MAX_LEAD_DAY,
  ECMWF_MODEL,
  ECMWF_PROVIDER,
} from '../lib/ecmwf-lead-ingest';
import {
  dailyFromHours,
  isMonsoonDay,
  modelHoursAtLead,
  scoreSourceLead,
  scoreSplit,
  spireHoursAtLead,
  type DayObservation,
} from '../lib/forecast-scoreboard';

describe('ECMWF lead rows', () => {
  it('keeps the identity the python ingest and the scoreboard share', () => {
    assert.equal(ECMWF_MODEL, 'ecmwf_ifs025');
    assert.equal(ECMWF_LOCATION_ID, 'samui_center');
    assert.equal(ECMWF_PROVIDER, 'ecmwf-open-data');
    assert.equal(ECMWF_MAX_LEAD_DAY, 7);
    assert.deepEqual(ECMWF_GRID_CELL, { lat: 9.5, lon: 100 });
  });
});

describe('scoreboard', () => {
  const day0 = Date.parse('2026-12-01T00:00:00+07:00');
  const H = 3_600_000;

  it('picks the newest Spire issuance at least N days before each hour', () => {
    const rows = [];
    // Old run 2 days before, new run 12 h before; both hourly for the day.
    for (const [iss, temp] of [
      [day0 - 48 * H, 30],
      [day0 - 12 * H, 31],
    ] as const) {
      for (let h = 0; h < 24; h++) {
        rows.push({
          issuance_time_utc: new Date(iss).toISOString(),
          valid_time_utc: new Date(day0 + h * H).toISOString(),
          air_temperature_c: temp,
          precipitation_rate: 0.5,
        });
      }
    }
    // The 12 h run is only 24 h+ ahead from 12:00 on, so the old run fills 00:00–11:00.
    const lead1Hours = spireHoursAtLead(rows, 1);
    assert.equal(lead1Hours.filter((h) => h.tempC === 30).length, 12);
    assert.equal(lead1Hours.filter((h) => h.tempC === 31).length, 12);
    const lead0 = dailyFromHours(spireHoursAtLead(rows, 0)).get('2026-12-01')!;
    assert.equal(lead0.hiC, 31);
    assert.equal(lead0.rainMm, 12);
    assert.equal(lead0.hours, 24);
  });

  it('spreads a 3-hourly Spire rate over its step', () => {
    const rows = [0, 3, 6].map((h) => ({
      issuance_time_utc: new Date(day0 - 72 * H).toISOString(),
      valid_time_utc: new Date(day0 + h * H).toISOString(),
      air_temperature_c: 28,
      precipitation_rate: 1,
    }));
    const hours = spireHoursAtLead(rows, 1);
    assert.equal(hours.length, 7); // 0-2, 3-5, 6
    assert.equal(hours.reduce((a, h) => a + (h.rainMm ?? 0), 0), 7);
  });

  it('scores high, low, rain and wet/dry', () => {
    const s = scoreSplit([
      { obs: { hiC: 32, loC: 25, rainMm: 0 }, fc: { hiC: 33, loC: 26, rainMm: 2, hours: 24 } },
      { obs: { hiC: 30, loC: 24, rainMm: 30 }, fc: { hiC: 29, loC: 24, rainMm: 10, hours: 24 } },
    ]);
    assert.equal(s.hiMaeC, 1);
    assert.equal(s.hiBiasC, 0);
    assert.equal(s.rainMaeMm, 11);
    assert.equal(s.falseAlarms, 1);
    assert.equal(s.hits, 1);
    assert.equal(s.wetDryAccuracyPct, 50);
  });

  it('skips days the source covers poorly and splits monsoon and heavy rain', () => {
    const station = new Map<string, DayObservation>([
      ['2026-09-01', { hiC: 32, loC: 25, rainMm: 0 }],
      ['2026-12-01', { hiC: 30, loC: 24, rainMm: 25 }],
      ['2026-12-02', { hiC: 30, loC: 24, rainMm: 1 }],
    ]);
    const fc = new Map([
      ['2026-09-01', { hiC: 32, loC: 25, rainMm: 0, hours: 24 }],
      ['2026-12-01', { hiC: 30, loC: 24, rainMm: 5, hours: 24 }],
      ['2026-12-02', { hiC: 30, loC: 24, rainMm: 1, hours: 10 }],
    ]);
    const r = scoreSourceLead('X', 1, fc, station);
    assert.equal(r.all.days, 2);
    assert.equal(r.monsoon.days, 1);
    assert.equal(r.heavyRain.days, 1);
    assert.equal(r.heavyRain.rainMaeMm, 20);
    assert.ok(isMonsoonDay('2027-01-10'));
    assert.ok(!isMonsoonDay('2026-09-10'));
  });

  it('reads model rows for one lead day', () => {
    const hours = modelHoursAtLead(
      [
        { valid_time_utc: '2026-12-01T00:00:00Z', lead_day: 1, temperature_c: 27, precipitation_mm: 0 },
        { valid_time_utc: '2026-12-01T00:00:00Z', lead_day: 2, temperature_c: 28, precipitation_mm: 0 },
      ],
      2,
    );
    assert.equal(hours.length, 1);
    assert.equal(hours[0]!.tempC, 28);
  });
});
