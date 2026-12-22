import type { NormalizedBar } from '@quantterminal/sdk';
import { describe, expect, it } from 'vitest';

import { shownBars } from '../workspace/shown.ts';
import { DEFAULT_SYNTHETIC, defaultStep, kagi, lineBreak, pointFigure, rangeBars, renko, roundStep, stepOf, synthesize } from './synthetic.ts';
import { PRICE_DRIVEN } from './types.ts';

const MINUTE = 60_000;
/** One-minute bars that open at the last close and trade 10 each. */
function closes(values: readonly number[]): NormalizedBar[] {
  return values.map((close, i) => {
    const open = values[i - 1] ?? close;
    return { symbol: 'X', venue: 'v', asset_class: 'CRYPTO', timeframe: '1m', ts_open: i * MINUTE, open, high: Math.max(open, close), low: Math.min(open, close), close, volume: 10, quote_volume: 10 * close, trades_count: 4 };
  });
}
const spans = (bars: readonly NormalizedBar[]) => bars.map((b) => [b.open, b.close]);

describe('price-driven bars', () => {
  it('lays a Renko brick for every full step, and turns after two', () => {
    const bars = renko(closes([100, 112, 131, 129, 119, 109]), 10);
    expect(spans(bars)).toEqual([[100, 110], [110, 120], [120, 130], [120, 110]]);
    // Three bricks of one bar share its volume and stand inside its minute, in order.
    expect(bars.map((b) => b.volume)).toEqual([20, 5, 5, 30]);
    expect(bars.map((b) => b.ts_open)).toEqual([MINUTE, 2 * MINUTE, 2 * MINUTE + 30_000, 5 * MINUTE]);
  });

  it('turns a line break only past the last three lines', () => {
    const rows = closes([10, 11, 12, 13, 12.5, 11.5, 9.5, 9]);
    expect(spans(lineBreak(rows, 3))).toEqual([[10, 11], [11, 12], [12, 13], [12, 9.5], [9.5, 9]]);
    // With one line a reversal has to break the last line only.
    expect(spans(lineBreak(rows, 1))).toEqual([[10, 11], [11, 12], [12, 13], [12, 11.5], [11.5, 9.5], [9.5, 9]]);
  });

  it('closes range bars once they span the range', () => {
    const bars = rangeBars(closes([100, 125, 101]), 10);
    expect(bars.slice(0, -1).every((b) => b.high - b.low === 10)).toBe(true);
    expect(spans(bars)).toEqual([[100, 110], [110, 120], [120, 115], [115, 105], [105, 101]]);
  });

  it('extends a Kagi line until the price comes back by the reversal', () => {
    expect(spans(kagi(closes([100, 104, 109, 107, 103, 98, 101, 104]), 5))).toEqual([[100, 109], [109, 98], [98, 104]]);
  });

  it('starts a point and figure column after a three-box reversal, one box in', () => {
    expect(spans(pointFigure(closes([100, 105, 103, 102, 99, 102]), 1, 3))).toEqual([[100, 105], [104, 99], [100, 102]]);
  });

  it('gives every bar a later time in whole seconds, whatever happens within one minute', () => {
    const wild = closes(Array.from({ length: 300 }, (_, i) => 100 + 40 * Math.sin(i / 7) + (i % 5) * 3));
    for (const type of PRICE_DRIVEN) {
      const { bars } = synthesize(type, wild, { ...DEFAULT_SYNTHETIC, step: 0.25 });
      expect(bars.length, type).toBeGreaterThan(10);
      expect(bars.every((b, i) => b.ts_open % 1000 === 0 && b.ts_open > (bars[i - 1]?.ts_open ?? -1)), type).toBe(true);
      expect(bars.every((b) => b.high >= Math.max(b.open, b.close) && b.low <= Math.min(b.open, b.close)), type).toBe(true);
      expect(bars.reduce((sum, b) => sum + b.volume, 0), type).toBeLessThanOrEqual(3000 + 1e-6);
    }
  });

  it('shows nothing for no bars, a flat market or a step that is not one', () => {
    for (const type of PRICE_DRIVEN) {
      expect(synthesize(type, []).bars).toEqual([]);
      expect(synthesize(type, closes([5, 5, 5, 5])).bars).toEqual([]);
    }
    expect(renko(closes([1, 2]), 0)).toEqual([]);
  });

  it('rounds the default step to 1, 2, 2.5 or 5 times a power of ten', () => {
    expect([437, 26, 0.0123, 7e-9, 1000].map(roundStep)).toEqual([250, 25, 0.01, 5e-9, 1000]);
    expect(roundStep(Number.NaN)).toBe(1);
    expect(defaultStep(closes([100, 103, 107, 104, 100]))).toBe(2.5);
  });
});

describe('a step too small for the series', () => {
  // 0.0001 suits a coin at 0.35; on one at 68,000 it would make millions of bricks and freeze the page.
  const rows = closes(Array.from({ length: 1000 }, (_, i) => 68_000 + 400 * Math.sin(i / 9) + (i % 3) * 50));

  it('is raised to one a page can draw', () => {
    for (const type of ['renko', 'range_bars'] as const) {
      const { step, bars } = synthesize(type, rows, { ...DEFAULT_SYNTHETIC, step: 0.0001 });
      expect(step, type).toBeGreaterThan(1);
      expect(bars.length, type).toBeGreaterThan(5_000);
      expect(bars.length, type).toBeLessThanOrEqual(20_001);
    }
  });

  it('is kept where it is large enough, or where it cannot multiply the bars', () => {
    expect(stepOf('renko', rows, { ...DEFAULT_SYNTHETIC, step: 25 })).toBe(25);
    expect(stepOf('range_bars', rows, { ...DEFAULT_SYNTHETIC, step: 25 })).toBe(25);
    expect(stepOf('kagi', rows, { ...DEFAULT_SYNTHETIC, step: 0.0001 })).toBe(0.0001);
    expect(synthesize('point_figure', rows, { ...DEFAULT_SYNTHETIC, step: 0.0001 }).bars.length).toBeLessThanOrEqual(1000);
  });
});

describe('what a pane shows', () => {
  const rows = closes([100, 112, 131, 119, 109]);
  it('is the series itself for bars of time, and the built bars otherwise', () => {
    expect(shownBars({ chartType: 'candles', synthetic: DEFAULT_SYNTHETIC }, rows, 'k')).toEqual({ key: 'k', bars: rows, step: null });
    const bricks = shownBars({ chartType: 'renko', synthetic: { ...DEFAULT_SYNTHETIC, step: 10 } }, rows, 'k');
    expect(bricks.step).toBe(10);
    expect(bricks.bars).toHaveLength(4);
    expect(bricks.key).not.toBe('k');
    // The same bars and options are built once.
    expect(shownBars({ chartType: 'renko', synthetic: { ...DEFAULT_SYNTHETIC, step: 10 } }, rows, 'k').bars).toBe(bricks.bars);
  });
});
