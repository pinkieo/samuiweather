import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { NowcastDecision } from '../lib/samui-nowcast';
import { nowcastInputsFromRows, publishedPopOverrides } from '../lib/samui-nowcast-refresh';

const T0 = Date.parse('2026-12-12T06:00:00Z');

describe('nowcastInputsFromRows', () => {
  it('maps percents and picks the values_json nearest to now', () => {
    const rows = [
      { valid_time_utc: '2026-12-12T05:00:00Z', probability_of_precipitation_1hr: 40, values_json: { tag: 'a' } },
      { valid_time_utc: '2026-12-12T06:00:00Z', probability_of_precipitation_1hr: 55, values_json: { tag: 'b' } },
      { valid_time_utc: '2026-12-12T07:00:00Z', probability_of_precipitation_1hr: null, values_json: null },
    ];
    const out = nowcastInputsFromRows(rows, T0 + 10 * 60 * 1000);
    assert.deepEqual(
      out.hours.map((h) => h.popPct),
      [40, 55, null],
    );
    assert.equal(out.hours[1]!.validTimeUnix, T0 / 1000);
    assert.deepEqual(out.nearestValues, { tag: 'b' });
  });

  it('ignores array values_json', () => {
    const out = nowcastInputsFromRows(
      [{ valid_time_utc: '2026-12-12T06:00:00Z', probability_of_precipitation_1hr: 10, values_json: [1] }],
      T0,
    );
    assert.equal(out.nearestValues, null);
  });
});

function decision(publishLowering: boolean): NowcastDecision {
  return {
    publishLowering,
    hours: [
      { validTimeUnix: 1, originalPopPct: 60, publishedPopPct: 20 },
      { validTimeUnix: 2, originalPopPct: 30, publishedPopPct: 30 },
      { validTimeUnix: 3, originalPopPct: null, publishedPopPct: null },
    ],
  } as unknown as NowcastDecision;
}

describe('publishedPopOverrides', () => {
  it('is empty while publishing is not allowed', () => {
    assert.equal(publishedPopOverrides(decision(false)).size, 0);
  });

  it('keeps only hours whose published percent differs', () => {
    const out = publishedPopOverrides(decision(true));
    assert.deepEqual([...out.entries()], [[1, 20]]);
  });
});
