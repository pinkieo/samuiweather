import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { calibrationGate } from '../lib/samui-nowcast';
import {
  modelPopForDryWindow,
  rainInWindowMm,
  samplesFromLabelledRuns,
} from '../lib/samui-nowcast-calibration';

function rows(values: (number | null)[]) {
  return values.map((v, i) => ({
    observed_at: `2026-12-12T06:${String(i * 5).padStart(2, '0')}:00Z`,
    rain_day_mm: v,
  }));
}

describe('rainInWindowMm', () => {
  it('sums counter rises', () => {
    assert.equal(rainInWindowMm(rows([1, 1, 1.2, 1.5, 1.5, 2.0])), 1);
  });
  it('restarts the count after a counter reset', () => {
    assert.equal(rainInWindowMm(rows([5, 5.4, 0, 0.3, 0.3, 0.3])), 0.7);
  });
  it('is null with too few readings', () => {
    assert.equal(rainInWindowMm(rows([1, 1, null, 1])), null);
  });
});

describe('modelPopForDryWindow', () => {
  it('combines dry-called hours as the chance of any rain', () => {
    const p = modelPopForDryWindow([
      { calledDry: true, originalPopPct: 50 },
      { calledDry: true, originalPopPct: 50 },
      { calledDry: false, originalPopPct: 90 },
    ]);
    assert.equal(p, 75);
  });
  it('is null without percents', () => {
    assert.equal(modelPopForDryWindow([{ calledDry: true, originalPopPct: null }]), null);
  });
});

describe('samplesFromLabelledRuns', () => {
  it('feeds the Brier gate', () => {
    const labelled = Array.from({ length: 30 }, (_, i) => ({
      month: '2026-12',
      wind_bin: 'NE',
      model_pop_pct: 40,
      candidate_pop_pct: 0,
      observed_rain: i < 5,
    }));
    labelled.push({ month: '2026-12', wind_bin: 'NE', model_pop_pct: null as unknown as number, candidate_pop_pct: 0, observed_rain: true });
    const samples = samplesFromLabelledRuns(labelled);
    assert.equal(samples.length, 30);
    const gate = calibrationGate(samples, '2026-12', 'NE');
    // Model 0.4 vs 5/30 rain: Brier 0.2133; dry call 0: 0.1667, so the dry call wins.
    assert.equal(gate.allow, true);
  });
  it('maps an unknown wind bin to unknown', () => {
    const s = samplesFromLabelledRuns([
      { month: '2026-12', wind_bin: 'xx', model_pop_pct: 10, candidate_pop_pct: 0, observed_rain: false },
    ]);
    assert.equal(s[0]!.windBin, 'unknown');
  });
});
