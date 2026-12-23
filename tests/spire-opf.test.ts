import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { calculateBeachSunScore } from '../lib/beachSunScore';
import { isThunderyHour } from '../lib/daily-vacation-forecast';
import { flattenForDb } from '../lib/weather-ingest';
import { mapSpireForecastPointData, mapSpirePointRow } from '../lib/spire';
import {
  normalizeOpfForecastRows,
  normalizeOpfValues,
  storedRowsLookLikeOpf,
} from '../lib/spire-opf';
import {
  getSamuiSpireSource,
  parseSamuiSpireSource,
} from '../lib/spire-samui-source';
import {
  isStoreFresh,
  readOpfMemoryCache,
  rememberOpfForecast,
  resetOpfMemoryCache,
  storedForecastRowsToSpireRaw,
} from '../lib/spire-opf-cache';
import {
  dayAheadIssuanceCandidates,
  issuanceMatchesSource,
  spireBiasesForLiveSource,
  type V4TrailingBiases,
} from '../lib/v4-temperature-blend-math';

const ORIGINAL_SOURCE = process.env.SPIRE_SAMUI_SOURCE;

afterEach(() => {
  if (ORIGINAL_SOURCE === undefined) delete process.env.SPIRE_SAMUI_SOURCE;
  else process.env.SPIRE_SAMUI_SOURCE = ORIGINAL_SOURCE;
  resetOpfMemoryCache();
});

function opfHour(valid: string, extra: Record<string, unknown> = {}) {
  return {
    times: { valid_time: valid, issuance_time: '2026-12-23T05:00:00Z' },
    values: {
      air_temperature: 301.15,
      wind_speed: 4.2,
      relative_humidity: 78,
      total_cloud_cover: 40,
      ceiling: 1800,
      precipitation_amount_1hr: 0.4,
      probability_of_precipitation_1hr: 0.35,
      probability_of_thunderstorm: 0.12,
      ...extra,
    },
  };
}

describe('SPIRE_SAMUI_SOURCE rollback flag', () => {
  it('defaults to opf and rolls back only when set to standard', () => {
    assert.equal(parseSamuiSpireSource(undefined), 'opf');
    assert.equal(parseSamuiSpireSource(''), 'opf');
    assert.equal(parseSamuiSpireSource('OPF'), 'opf');
    assert.equal(parseSamuiSpireSource('standard'), 'standard');
    delete process.env.SPIRE_SAMUI_SOURCE;
    assert.equal(getSamuiSpireSource(), 'opf');
    process.env.SPIRE_SAMUI_SOURCE = 'standard';
    assert.equal(getSamuiSpireSource(), 'standard');
  });
});

describe('OPF parsing and field mapping', () => {
  it('maps ceiling to cloud_ceiling and hourly precip without inventing CAPE', () => {
    const values = normalizeOpfValues({
      ceiling: 950,
      precipitation_amount_1hr: 1.2,
      total_cloud_cover: 70,
    });
    assert.equal(values.cloud_ceiling, 950);
    assert.equal(values.ceiling, 950);
    assert.equal(values.precipitation_rate, 1.2);
    assert.equal(values.precip, 1.2);
    assert.equal(values.cape, undefined);
    assert.equal(values.low_cloud_cover, undefined);
    assert.equal(values.precipitable_water, undefined);
  });

  it('maps a parsed OPF hour onto the dashboard row', () => {
    const row = mapSpirePointRow(opfHour('2026-12-23T06:00:00Z'));
    assert.equal(row.cloudCeiling, 1800);
    assert.equal(row.precip, 0.4);
    assert.equal(row.precipRate, 0.4);
    assert.equal(row.pop, 35);
    assert.equal(row.thunderProb, 12);
    assert.equal(row.cape, null);
    assert.equal(row.pwat, null);
    assert.equal(row.spireCloudLow, null);
    assert.equal(row.spireCloudMid, null);
    assert.equal(row.spireCloudHigh, null);
  });

  it('keeps 361 hourly OPF rows', () => {
    const rows = Array.from({ length: 361 }, (_, i) =>
      opfHour(new Date(Date.parse('2026-12-23T05:00:00Z') + i * 3600_000).toISOString()),
    );
    const normalized = normalizeOpfForecastRows(rows);
    assert.equal(normalized.length, 361);
    const mapped = mapSpireForecastPointData({ data: normalized });
    assert.equal(mapped.length, 361);
    assert.equal(mapped[0]?.cloudCeiling, 1800);
    assert.equal(mapped[360]?.cape, null);
  });

  it('flattenForDb stores OPF ceiling and hourly rain without zero CAPE', () => {
    process.env.SPIRE_SAMUI_SOURCE = 'opf';
    const flat = flattenForDb(
      'samui_opf_hybrid',
      opfHour('2026-12-23T06:00:00Z'),
      'clear',
      false,
    );
    assert.ok(flat);
    assert.equal(flat.ceiling_m, 1800);
    assert.equal(flat.precipitation_rate, 0.4);
    assert.equal(flat.cape, null);
    assert.equal(flat.pwat, null);
    assert.equal(flat.low_cloud_cover, null);
    assert.equal(flat.probability_of_thunderstorm, 12);
  });
});

describe('missing CAPE and cloud layers', () => {
  it('does not treat missing CAPE as a calm zero in thunder wording', () => {
    const dry = {
      time: '2026-12-23T08:00:00.000Z',
      temp: 29,
      feelsLike: 31,
      windSpeed: 3,
      windGust: 4,
      windDir: 80,
      precip: 0,
      humidity: 70,
      precipRate: 0,
      uvIndex: 6,
      pm25: null,
      aqi: null,
      aqiStatus: null,
      cloudCover: 20,
      pop: 10,
      cape: null,
      thunderProb: 8,
    };
    assert.equal(isThunderyHour(dry), false);
    assert.equal(isThunderyHour({ ...dry, pop: 40, thunderProb: 35 }), true);
  });

  it('beach score skips CAPE/PWAT/low-cloud penalties when those fields are absent', () => {
    const withMissing = calculateBeachSunScore({
      time: '2026-12-23T08:00:00.000Z',
      temp: 30,
      feelsLike: 32,
      windSpeed: 3,
      windGust: 4,
      windDir: 90,
      precip: 0,
      humidity: 70,
      precipRate: 0,
      uvIndex: 5,
      pm25: null,
      aqi: null,
      aqiStatus: null,
      cloudCover: 25,
      pop: 10,
      cape: null,
      pwat: null,
      dcape: null,
      spireCloudLow: null,
      spireCloudMid: null,
      spireCloudHigh: null,
      cloudCeiling: 2000,
    });
    const inventedZeros = calculateBeachSunScore({
      time: '2026-12-23T08:00:00.000Z',
      temp: 30,
      feelsLike: 32,
      windSpeed: 3,
      windGust: 4,
      windDir: 90,
      precip: 0,
      humidity: 70,
      precipRate: 0,
      uvIndex: 5,
      pm25: null,
      aqi: null,
      aqiStatus: null,
      cloudCover: 25,
      pop: 10,
      cape: 2500,
      pwat: 60,
      dcape: 900,
      spireCloudLow: 80,
      cloudCeiling: 400,
    });
    assert.ok(withMissing.score > inventedZeros.score);
    assert.equal(withMissing.lowCloud, 0);
  });
});

describe('OPF cache helpers', () => {
  it('serves a memory hit inside the TTL and expires afterwards', () => {
    rememberOpfForecast([{ times: { valid_time: '2026-12-23T06:00:00Z' } }], '2026-12-23T05:00:00Z');
    const hit = readOpfMemoryCache(Date.now());
    assert.ok(hit);
    assert.equal(hit?.source, 'memory');
    const expired = readOpfMemoryCache(Date.now() + 21 * 60 * 1000);
    assert.equal(expired, null);
  });

  it('treats ingest-age stores as fresh inside 7 hours', () => {
    const now = Date.parse('2026-12-23T10:00:00Z');
    assert.equal(isStoreFresh('2026-12-23T06:00:00Z', now), true);
    assert.equal(isStoreFresh('2026-12-22T20:00:00Z', now), false);
  });

  it('rebuilds Spire-like rows from stored OPF ingest without filling CAPE', () => {
    const raw = storedForecastRowsToSpireRaw([
      {
        valid_time_utc: '2026-12-23T06:00:00Z',
        issuance_time_utc: '2026-12-23T05:00:00Z',
        updated_at: '2026-12-23T06:05:00Z',
        values_json: { ceiling: 1200, precipitation_amount_1hr: 0.2, air_temperature: 300 },
        air_temperature_c: 26.85,
        wind_speed_ms: 3,
        wind_gust_ms: 4,
        wind_direction_deg: 70,
        relative_humidity: 80,
        precipitation_rate: 0.2,
        total_cloud_cover: 30,
        low_cloud_cover: null,
        mid_cloud_cover: null,
        high_cloud_cover: null,
        ceiling_m: 1200,
        cape: null,
        pwat: null,
        cin: null,
        probability_of_precipitation_1hr: 20,
        probability_of_thunderstorm: 5,
        probability_of_fog: 0,
      },
    ]);
    const values = (raw[0] as { values: Record<string, unknown> }).values;
    assert.equal(values.cloud_ceiling, 1200);
    assert.equal(values.cape, undefined);
    assert.equal(
      storedRowsLookLikeOpf([
        { issuance_time_utc: '2026-12-23T05:00:00Z', values_json: { ceiling: 1200 } },
      ]),
      true,
    );
    assert.equal(
      storedRowsLookLikeOpf([
        {
          issuance_time_utc: '2026-12-23T12:00:00Z',
          values_json: { cloud_ceiling: 1200, cape: 400 },
        },
      ]),
      false,
    );
  });
});

describe('v4 blend OPF issuance and bias', () => {
  it('selects 05Z/17Z issuances for OPF and 00Z/12Z for standard', () => {
    assert.equal(issuanceMatchesSource('2026-12-23T05:00:00Z', 'opf'), true);
    assert.equal(issuanceMatchesSource('2026-12-22T17:00:00Z', 'opf'), true);
    assert.equal(issuanceMatchesSource('2026-12-23T12:00:00Z', 'opf'), false);
    assert.equal(issuanceMatchesSource('2026-12-23T12:00:00Z', 'standard'), true);
    const add = (ymd: string, delta: number) => {
      const ms = Date.parse(`${ymd}T12:00:00Z`) + delta * 86_400_000;
      return new Date(ms).toISOString().slice(0, 10);
    };
    const opf = dayAheadIssuanceCandidates('2026-12-23', 'opf', add);
    assert.ok(opf.some((iso) => iso.includes('T17:00:00')));
    assert.ok(opf.some((iso) => iso.includes('T05:00:00')));
  });

  it('does not apply Standard night-low bias to OPF before OPF samples exist', () => {
    const standard: V4TrailingBiases = {
      windowDays: 30,
      samplesUsed: 30,
      windowFrom: '2026-11-01',
      windowTo: '2026-11-30',
      spireHiBiasC: 0.4,
      spireLoBiasC: -1.2,
      ecmwfHiBiasC: 1,
      ecmwfLoBiasC: 0.5,
    };
    const emptyOpf: V4TrailingBiases = {
      ...standard,
      samplesUsed: 0,
      windowFrom: null,
      windowTo: null,
      spireHiBiasC: null,
      spireLoBiasC: null,
    };
    const picked = spireBiasesForLiveSource({
      source: 'opf',
      opfSamplesUsed: 0,
      standardBiases: standard,
      opfBiases: emptyOpf,
    });
    assert.equal(picked.spireLoBiasC, 0);
    assert.equal(picked.spireHiBiasC, 0);

    const trained = spireBiasesForLiveSource({
      source: 'opf',
      opfSamplesUsed: 12,
      standardBiases: standard,
      opfBiases: { ...standard, spireLoBiasC: -0.2, samplesUsed: 12 },
    });
    assert.equal(trained.spireLoBiasC, -0.2);
  });
});
