/**
 * The native addon must produce the reference values (the same fixtures the Rust, WASM and
 * Python tests use) and agree with the WebAssembly build on every catalog indicator.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import * as wasm from '@quantterminal/quant-wasm';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  canonicalDdl,
  computeIndicator,
  cumulativeVolumeDelta,
  findIndicator,
  indicatorCatalog,
  validatePrimitiveJson,
  volumeProfile,
  type BarArrays,
  type IndicatorParams,
  type IndicatorSeries,
  type ParamSpec,
} from '../src/index.ts';

const root = new URL('../../../', import.meta.url);
const read = (path: string): string => readFileSync(fileURLToPath(new URL(path, root)), 'utf8');

interface Ohlcv {
  ts_open: number[];
  open: number[];
  high: number[];
  low: number[];
  close: number[];
  volume: number[];
}

interface Case {
  id: string;
  params: IndicatorParams;
  outputs: Record<string, (number | null)[]>;
}

interface CaseFile {
  cases: Case[];
  volume_profiles?: Record<string, { row_volumes: number[]; poc_row: number; value_area_low_row: number; value_area_high_row: number }>;
}

const data = JSON.parse(read('fixtures/indicators/ohlcv.json')) as Ohlcv;
const bars: BarArrays = {
  open: data.open,
  high: data.high,
  low: data.low,
  close: data.close,
  volume: data.volume,
  tsOpenMs: data.ts_open,
};

function mismatches(label: string, actual: Float64Array, expected: (number | null)[]): string[] {
  if (actual.length !== expected.length) return [`${label}: length ${actual.length} != ${expected.length}`];
  const out: string[] = [];
  expected.forEach((e, i) => {
    const a = actual[i] ?? Number.NaN;
    const ok =
      e === null ? Number.isNaN(a) : !Number.isNaN(a) && Math.abs(a - e) <= 1e-9 * Math.max(1, Math.abs(e));
    if (!ok && out.length < 3) out.push(`${label}[${i}]: got ${a}, reference ${e}`);
  });
  return out;
}

function runFile(name: string, input: BarArrays = bars): CaseFile {
  const file = JSON.parse(read(`fixtures/indicators/${name}`)) as CaseFile;
  const problems: string[] = [];
  for (const c of file.cases) {
    // Two-series statistics are native library functions, not catalog indicators.
    if (c.id === 'beta' || c.id === 'correl') continue;
    const label = `${c.id} ${JSON.stringify(c.params)}`;
    const series = computeIndicator(c.id, c.params, input);
    expect(series.map((s) => s.name).sort()).toEqual(Object.keys(c.outputs).sort());
    for (const s of series) {
      expect(s.values).toBeInstanceOf(Float64Array);
      problems.push(...mismatches(`${label}.${s.name}`, s.values, c.outputs[s.name] ?? []));
    }
  }
  expect(problems).toEqual([]);
  return file;
}

/** Largest difference between two runs in units in the last place (NaN must match NaN). */
function maxUlps(a: IndicatorSeries[], b: IndicatorSeries[]): number {
  let worst = 0;
  a.forEach((series, k) => {
    const other = b[k]?.values ?? new Float64Array();
    expect(other.length).toBe(series.values.length);
    series.values.forEach((x, i) => {
      const y = other[i] ?? Number.NaN;
      if (Number.isNaN(x) || Number.isNaN(y)) {
        expect([Number.isNaN(x), Number.isNaN(y)]).toEqual([true, true]);
        return;
      }
      const ulp = Math.max(Number.EPSILON * Math.max(Math.abs(x), Math.abs(y)), Number.MIN_VALUE);
      worst = Math.max(worst, Math.abs(x - y) / ulp);
    });
  });
  return worst;
}

/** A non-default value for every parameter, inside its range. */
function nonDefault(param: ParamSpec): number | string {
  if (param.type === 'choice') return param.options.at(-1) ?? param.default;
  const bumped = param.type === 'int' ? param.default + 1 : param.default * 1.5 + 0.1;
  return Math.min(param.max, Math.max(param.min, bumped));
}

beforeAll(() => {
  wasm.loadQuantCoreSync(readFileSync(fileURLToPath(new URL('../../quant-wasm/pkg/quant_core_bg.wasm', import.meta.url))));
});

describe('quant-core native addon', () => {
  it('exposes the same catalog as the WebAssembly build', () => {
    const catalog = indicatorCatalog();
    expect(catalog.length).toBeGreaterThanOrEqual(59);
    expect(new Set(catalog.map((s) => s.id)).size).toBe(catalog.length);
    expect(catalog).toEqual(wasm.indicatorCatalog());
    expect(findIndicator('bbands')?.outputs).toEqual(['upper', 'middle', 'lower']);
  });

  it('reproduces the TA-Lib references', () => {
    expect(runFile('talib.json').cases.length).toBeGreaterThan(70);
  });

  it('reproduces the TA-Lib candlestick patterns on their own gappy candles', () => {
    const c = JSON.parse(read('fixtures/indicators/candles.json')) as Ohlcv;
    const candles: BarArrays = {
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume,
      tsOpenMs: c.ts_open,
    };
    const file = runFile('candles.json', candles);
    expect(new Set(file.cases.map((k) => k.id)).size).toBe(11);
  });

  it('reproduces the definitional references', () => {
    const file = runFile('definitional.json');
    const profile = volumeProfile(data.high, data.low, data.volume, 24, 0.7);
    const expected = file.volume_profiles?.['rows_24_va_70'];
    expect(expected).toBeDefined();
    expect(profile.poc_row).toBe(expected?.poc_row);
    expect([profile.value_area_low_row, profile.value_area_high_row]).toEqual([
      expected?.value_area_low_row,
      expected?.value_area_high_row,
    ]);
    expect(mismatches('profile', Float64Array.from(profile.row_volumes), expected?.row_volumes ?? [])).toEqual([]);
  });

  it('matches the WebAssembly build on every indicator, default and non-default parameters', () => {
    const report: Record<string, number> = {};
    for (const spec of indicatorCatalog()) {
      const variants: IndicatorParams[] = [{}, Object.fromEntries(spec.params.map((p) => [p.name, nonDefault(p)]))];
      for (const params of variants) {
        const native = computeIndicator(spec.id, params, bars);
        const browser = wasm.computeIndicator(spec.id, params, bars);
        expect(native.map((s) => [s.name, s.offset])).toEqual(browser.map((s) => [s.name, s.offset]));
        report[`${spec.id} ${JSON.stringify(params)}`] = maxUlps(native, browser);
      }
    }
    // Native and WASM differ only where the platform math library rounds a transcendental
    // function (exp, ln, atan) differently in the last bit: on Linux x86-64, 166 of 173 runs
    // are bit-identical and the rest (fisher, choppiness, alma, linearreg_angle) within 3 ulps.
    const far = Object.entries(report).filter(([, ulps]) => ulps > 16);
    expect(far).toEqual([]);
  });

  it('reports drawing offsets', () => {
    const ichimoku = computeIndicator('ichimoku', { displacement: 30 }, bars);
    expect(ichimoku.map((s) => [s.name, s.offset])).toEqual([
      ['conversion', 0],
      ['base', 0],
      ['span_a', 29],
      ['span_b', 29],
      ['lagging', -29],
    ]);
  });

  it('rejects bad requests with readable errors', () => {
    expect(() => computeIndicator('nope', {}, bars)).toThrow(/unknown indicator `nope`/);
    expect(() => computeIndicator('rsi', { period: 0 }, bars)).toThrow(/period/);
    expect(() => computeIndicator('rsi', { length: 14 }, bars)).toThrow(/no parameter `length`/);
    expect(() => computeIndicator('sma', {}, { ...bars, close: [1, Number.NaN] })).toThrow();
    const { tsOpenMs: _unused, ...withoutTime } = bars;
    expect(() => computeIndicator('vwap', {}, withoutTime)).toThrow(/ts_open/);
    expect(() => computeIndicator('vwap', {}, { ...bars, tsOpenMs: data.ts_open.map((t) => t + 0.5) })).toThrow(
      /not an integer/,
    );
    expect(() => volumeProfile(data.high, data.low, data.volume, 0)).toThrow(/rows/);
  });

  it('accumulates volume delta', () => {
    expect(Array.from(cumulativeVolumeDelta([2, -1.5, 0.5, -3]))).toEqual([2, 0.5, 1, -2]);
  });

  it('runs the Rust primitive validator and DDL', () => {
    const bar = {
      symbol: 'BTC-USD',
      venue: 'coinbase',
      asset_class: 'CRYPTO',
      timeframe: '1m',
      ts_open: 1_733_011_200_000,
      open: 100,
      high: 99,
      low: 98,
      close: 99.5,
      volume: 1,
      quote_volume: 100,
      trades_count: 3,
    };
    expect(validatePrimitiveJson('NormalizedBar', JSON.stringify(bar))).toEqual([{ code: 'HIGH_BELOW_BODY', field: 'high' }]);
    expect(() => validatePrimitiveJson('nope', '{}')).toThrow(/nope/);
    expect(canonicalDdl()).toBe(wasm.canonicalDdl());
  });
});
