import type { IndicatorSeries } from '@quantterminal/quant-wasm';
import type { NormalizedBar } from '@quantterminal/sdk';
import { describe, expect, it } from 'vitest';

import type { Drawing } from '../drawings/model.ts';
import { closedIndex, holds, lookAtBars, type BarLook, type ClauseValues } from './onBars.ts';
import type { Clause, Condition, DrawingRef, IndicatorRef, PriceAlert } from './priceAlerts.ts';
import { drawnLevels, question, valuesOf, type ValueSource } from './values.ts';

const MINUTE = 60_000;
const barsOf = (closes: readonly number[]): NormalizedBar[] =>
  closes.map((close, i) => ({ symbol: 'BTCUSDT', venue: 'binance', asset_class: 'CRYPTO', timeframe: '1m', ts_open: i * MINUTE, open: close, high: close, low: close, close, volume: 1, quote_volume: close, trades_count: 1 }));

const clause = (condition: Condition, more: Partial<Clause> = {}): Clause => ({ source: null, condition, against: null, price: 100, price2: null, percent: null, ...more });
const alert = (condition: Condition, more: Partial<PriceAlert> = {}): PriceAlert => ({
  id: 'a',
  instrument: 'BTCUSDT@binance',
  ...clause(condition),
  more: [],
  timeframe: '1m',
  atClose: true,
  message: '',
  once: false,
  sound: false,
  active: true,
  createdAt: 0,
  expiresAt: null,
  firedAt: null,
  firedPrice: null,
  fires: 0,
  ...more,
});
const rsi: IndicatorRef = { kind: 'indicator', id: 'rsi', params: { length: 14 }, output: 'value', name: 'RSI 14' };
const line: Drawing = { id: 'd1', kind: 'trendline', anchors: [{ time: 0, price: 100 }, { time: 2 * MINUTE, price: 104 }], paneId: 'p', instrument: 'BTCUSDT@binance' };
const drawn: DrawingRef = { kind: 'drawing', drawing: 'd1', line: 'line', line2: null, log: false, name: 'the trend line' };

/** `rsi` is `values`; `ahead` is drawn two bars into the future. */
const source = (values: readonly number[] | null, drawings: readonly Drawing[] = [line]): ValueSource => ({
  drawing: (id) => drawings.find((d) => d.id === id) ?? null,
  outputs: ({ output }): IndicatorSeries[] | null => (values === null ? null : [{ name: output, offset: output === 'ahead' ? 2 : output === 'behind' ? -2 : 0, values: Float64Array.from(values) }]),
});

/** Feeds the closes one bar at a time and gives the bars an alert fired on. */
function firedOn(a: PriceAlert, closes: readonly number[], from: number, values: ValueSource = source(null)): number[] {
  const bars = barsOf(closes);
  const at = [a, ...a.more].map((c) => valuesOf(c, bars, values)).filter((v): v is ClauseValues => v !== null);
  let seen: BarLook | null = null;
  const out: number[] = [];
  for (let i = from; i < bars.length; i += 1) {
    const result = lookAtBars(a, bars.map((b) => b.ts_open), at, i, seen);
    seen = result?.look ?? seen;
    if (result?.firedAt != null) out.push(result.firedAt);
  }
  return out;
}

describe('conditions at a bar', () => {
  const values = (a: number[], b: number[], b2: number[] | null = null): ClauseValues => ({ a: (i) => a[i] ?? Number.NaN, b: (i) => b[i] ?? Number.NaN, b2: b2 === null ? null : (i) => b2[i] ?? Number.NaN });

  it('crosses when it was not past the line a bar before', () => {
    const v = values([1, 2, 3, 2], [2, 2, 2, 2.5]);
    expect([1, 2, 3].map((i) => holds(clause('crossing_up'), v, i))).toEqual([false, true, false]);
    expect([1, 2, 3].map((i) => holds(clause('crossing_down'), v, i))).toEqual([false, false, true]);
    expect([1, 2, 3].map((i) => holds(clause('crossing'), v, i))).toEqual([false, true, true]);
  });

  it('enters and leaves an area whichever edge comes first', () => {
    const v = values([1, 5, 11, 12], [10, 10, 10, 10], [2, 2, 2, 2]);
    expect([1, 2, 3].map((i) => holds(clause('entering'), v, i))).toEqual([true, false, false]);
    expect([1, 2, 3].map((i) => holds(clause('leaving'), v, i))).toEqual([false, true, false]);
  });

  it('is never true without a value on both sides', () => {
    const v = values([Number.NaN, 5, 5], [1, Number.NaN, 1]);
    for (const c of ['above', 'below', 'crossing', 'entering', 'rising'] as const) expect([0, 1].map((i) => holds(clause(c, { percent: 1 }), v, i)), c).toEqual([false, false]);
    expect(holds(clause('above'), v, 2)).toBe(true);
    expect(holds(clause('crossing_up'), v, 2)).toBe(false);
  });
});

describe('alerts on bars', () => {
  it('fire on every crossing after they were made', () => {
    expect(firedOn(alert('crossing_up'), [99, 101, 99, 101, 102, 99, 103], 1)).toEqual([3, 6]);
  });

  it('fire at once when the price is where they say, and again only after it left', () => {
    expect(firedOn(alert('above'), [101, 102, 103, 99, 104, 105], 1)).toEqual([1, 4]);
    // One that has fired already does not go off again because the page was opened.
    expect(firedOn(alert('above', { fires: 1 }), [101, 102, 103, 99, 104, 105], 1)).toEqual([4]);
  });

  it('need every condition at the same bar', () => {
    const both = alert('crossing_up', { more: [clause('below', { source: rsi, price: 30 })] });
    const closes = [99, 101, 99, 101, 99, 101];
    expect(firedOn(both, closes, 1, source([50, 50, 50, 50, 25, 25]))).toEqual([5]);
    // Conditions without an event fire when the last of them comes true.
    const states = alert('above', { more: [clause('below', { source: rsi, price: 30 })] });
    expect(firedOn(states, [99, 101, 102, 103, 104, 105], 1, source([50, 50, 50, 25, 25, 25]))).toEqual([3]);
  });

  it('miss no bar when several came in at once, and none twice', () => {
    const a = alert('crossing_up');
    const bars = barsOf([99, 99, 101, 102, 103]);
    const values = [valuesOf(a, bars, source(null))].filter((v) => v !== null);
    const times = bars.map((b) => b.ts_open);
    const first = lookAtBars(a, times, values, 1, null);
    const second = lookAtBars(a, times, values, 4, first?.look ?? null);
    expect(second).toEqual({ look: { ts: 4 * MINUTE, held: false, fired: 2 * MINUTE }, firedAt: 2 });
    expect(lookAtBars(a, times, values, 4, second?.look ?? null)?.firedAt).toBeNull();
    // Bars read anew from the lake may end earlier for a moment.
    expect(lookAtBars(a, times, values, 0, second?.look ?? null)).toEqual({ look: second?.look, firedAt: null });
  });

  it('fire once a bar while it forms', () => {
    const a = alert('crossing_up', { atClose: false });
    let seen: BarLook | null = null;
    const fires = [100, 101, 99, 101, 102].map((close) => {
      const bars = barsOf([99, close]);
      const values = [valuesOf(a, bars, source(null))].filter((v) => v !== null);
      const result = lookAtBars(a, bars.map((b) => b.ts_open), values, 1, seen);
      seen = result?.look ?? null;
      return result?.firedAt ?? null;
    });
    expect(fires).toEqual([null, 1, null, null, null]);
  });

  it('do not take a crossing under way for a new one', () => {
    expect(firedOn(alert('crossing_up', { atClose: false }), [99, 101], 1)).toEqual([]);
  });
});

it('a bar has closed when the next one is there, or a little after its time', () => {
  const bars = barsOf([1, 2, 3]);
  expect(closedIndex(bars, 2 * MINUTE + 5_000)).toBe(1);
  expect(closedIndex(bars, 3 * MINUTE + 1_000)).toBe(1);
  expect(closedIndex(bars, 3 * MINUTE + 2_000)).toBe(2);
  expect(closedIndex([], 0)).toBe(-1);
});

describe('values', () => {
  const bars = barsOf([100, 100, 105, 105]);

  it('follow a drawing bar by bar', () => {
    const c = clause('crossing_up', { against: drawn });
    const v = valuesOf(c, bars, source(null));
    expect([0, 1, 2, 3].map((i) => v?.b(i))).toEqual([100, 102, 104, 106]);
    expect(firedOn(alert('crossing_up', { against: drawn }), [100, 100, 105, 105], 1)).toEqual([2]);
    expect(drawnLevels(c, bars, source(null))).toEqual({ price: 106, price2: null });
    expect(valuesOf(c, bars, source(null, []))).toBeNull();
    expect(drawnLevels(c, bars, source(null, []))).toBeNull();
  });

  it('read an indicator where the chart draws it, and never from the future', () => {
    const at = (output: string) => valuesOf(clause('above', { source: { ...rsi, output } }), bars, source([1, 2, 3, 4]));
    expect([1, 2, 3].map((i) => at('value')?.a(i))).toEqual([2, 3, 4]);
    expect([1, 2, 3].map((i) => at('ahead')?.a(i))).toEqual([Number.NaN, 1, 2]);
    expect([1, 2, 3].map((i) => at('behind')?.a(i))).toEqual([2, 3, 4]);
    expect(valuesOf(clause('above', { source: rsi }), bars, source(null))).toBeNull();
  });

  it('change what an alert asks when its drawing moves', () => {
    const a = alert('crossing', { against: drawn });
    const asked = question(a, source(null).drawing);
    expect(question({ ...a, message: 'Hello', fires: 3 }, source(null).drawing)).toBe(asked);
    expect(question(a, source(null, [{ ...line, anchors: [line.anchors[0]!, { time: 2 * MINUTE, price: 105 }] }]).drawing)).not.toBe(asked);
    expect(question(a, source(null, [{ ...line, style: { width: 3 } }]).drawing)).toBe(asked);
  });
});
