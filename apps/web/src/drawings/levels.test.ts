import type { NormalizedBar } from '@quantterminal/sdk';
import { describe, expect, it } from 'vitest';

import { drawnKey, levelAt, linesOfDrawing, zoneOfDrawing, type LevelWorld } from './levels.ts';
import { ANCHOR_COUNT, DRAWING_KINDS, TimeIndex, distanceToSegment, positionAnchors, type Anchor, type Drawing, type PropValue } from './model.ts';
import { placeDrawing, type ShapeWorld } from './shapes.ts';

const MINUTE = 60_000;
/** Minute bars with a night after bar 40 in which nothing traded. */
const NIGHT = 600;
const minuteOf = (i: number) => (i <= 40 ? i : i + NIGHT);
const bars: NormalizedBar[] = Array.from({ length: 101 }, (_, i) => {
  const close = 100 + i + 6 * Math.sin(i / 3);
  return { symbol: 'X', venue: 'v', asset_class: 'CRYPTO', timeframe: '1m', ts_open: minuteOf(i) * MINUTE, open: close - 1, high: close + 2, low: close - 3, close, volume: 10 + (i % 7), quote_volume: 1000, trades_count: 5 };
});
const barTimes = bars.map((b) => b.ts_open);
const index = new TimeIndex(barTimes, MINUTE);
const levels = (log = false): LevelWorld => ({ bars, barTimes, index, log });

const HEIGHT = 1000;
const yOf = (price: number, log: boolean) => (log ? HEIGHT - 150 * Math.log(price) : HEIGHT - 3 * price);
const chart = (log: boolean): ShapeWorld => ({
  width: 1000,
  height: HEIGHT,
  x: (time) => (index.toLogical(time) ?? 0) * 10,
  xAt: (i) => i * 10,
  y: (price) => yOf(price, log),
  price: (value) => value.toFixed(2),
  measure: (text, size) => text.length * size * 0.6,
  bars,
  barTimes,
  visible: [0, 100],
  profile: null,
});

const at = (bar: number, price: number): Anchor => ({ time: minuteOf(bar) * MINUTE, price });
const make = (kind: Drawing['kind'], anchors: Anchor[], props?: Record<string, PropValue>): Drawing => ({ id: kind, kind, anchors, paneId: 'p0', instrument: 'X@v', ...(props === undefined ? {} : { props }) });
function points(kind: Drawing['kind']): Anchor[] {
  if (kind === 'long_position' || kind === 'short_position') return positionAnchors(kind, at(20, 150), 20, minuteOf(60) * MINUTE);
  const count = ANCHOR_COUNT[kind];
  return Array.from({ length: typeof count === 'number' ? count : 4 }, (_, i) => at(20 + i * 10, i % 2 === 0 ? 120 + i * 5 : 180 - i * 3));
}

/** Whether something drawn passes through `(x, y)`, edges of filled areas included. */
function isDrawn(drawing: Drawing, log: boolean, x: number, y: number): boolean {
  const shapes = placeDrawing(drawing, chart(log))?.shapes ?? [];
  return shapes.some((shape) => {
    if (shape.type !== 'line' && shape.type !== 'polygon') return false;
    const ends = shape.type === 'polygon' ? [...shape.points, shape.points[0]!] : shape.points;
    return ends.some((p, i) => i > 0 && distanceToSegment({ x, y }, ends[i - 1]!, p) < 1e-6);
  });
}

describe('levels of drawings', () => {
  const variants: [Drawing['kind'], Record<string, PropValue>][] = [
    ...DRAWING_KINDS.map((kind): [Drawing['kind'], Record<string, PropValue>] => [kind, {}]),
    ['trendline', { extendLeft: true, extendRight: true }],
    ['channel', { extendLeft: true, extendRight: true }],
    ['regression', { deviations: 1.5, extendRight: true }],
    ['pitchfork', { variant: 'Schiff' }],
    ['pitchfork', { variant: 'Modified Schiff' }],
    ['fib', { reverse: true, levels: '0.5 0.705' }],
    ['rectangle', { middle: true }],
    ['avwap', { bands: true, deviations: 2 }],
  ];

  it.each([false, true])('are where the chart draws them (logarithmic: %s)', (log) => {
    let checked = 0;
    for (const [kind, props] of variants) {
      // A label marks its price without a line.
      if (kind === 'price_label') continue;
      const drawing = make(kind, points(kind), props);
      for (const { id, name } of linesOfDrawing(drawing)) {
        // Two bars every one of the kinds is drawn at; a pitchfork's arms begin at its last point.
        for (const bar of kind === 'pitchfork' ? [45, 48] : kind === 'fib_ext' ? [31, 38] : [21, 27]) {
          const price = levelAt(drawing, id, barTimes[bar]!, levels(log));
          expect(price, `${name} at ${bar}`).not.toBeNull();
          expect(isDrawn(drawing, log, bar * 10, yOf(price ?? 0, log)), `${name} at ${bar}: ${price}`).toBe(true);
          checked += 1;
        }
      }
    }
    expect(checked).toBeGreaterThan(80);
  });

  it('counts bars, not time, across a night', () => {
    const line = make('trendline', [at(30, 100), at(50, 120)]);
    expect(levelAt(line, 'line', barTimes[40]!, levels())).toBeCloseTo(110, 9);
    expect(levelAt(line, 'line', barTimes[41]!, levels())).toBeCloseTo(111, 9);
  });

  it('follows a line past its end and not before its start', () => {
    const line = make('trendline', [at(30, 100), at(50, 120)]);
    expect(levelAt(line, 'line', barTimes[100]!, levels())).toBeCloseTo(170, 9);
    expect(levelAt(line, 'line', barTimes[29]!, levels())).toBeNull();
    expect(levelAt({ ...line, props: { extendLeft: true } }, 'line', barTimes[29]!, levels())).toBeCloseTo(99, 9);
    expect(levelAt(make('ray', [at(30, 100), at(50, 120)]), 'line', barTimes[20]!, levels())).toBeNull();
    expect(levelAt(make('extended', [at(30, 100), at(50, 120)]), 'line', barTimes[20]!, levels())).toBeCloseTo(90, 9);
    expect(levelAt(make('hray', [at(30, 100)]), 'line', barTimes[20]!, levels())).toBeNull();
  });

  it('is straight on a logarithmic scale where the chart has one', () => {
    const line = make('trendline', [at(20, 100), at(40, 400)]);
    expect(levelAt(line, 'line', barTimes[30]!, levels(true))).toBeCloseTo(200, 9);
    expect(levelAt(line, 'line', barTimes[30]!, levels(false))).toBeCloseTo(250, 9);
    // Prices below zero have no logarithm.
    expect(levelAt(make('trendline', [at(20, -10), at(40, 10)]), 'line', barTimes[30]!, levels(true))).toBeCloseTo(0, 9);
  });

  it('has no price for a line that stands upright', () => {
    expect(levelAt(make('trendline', [at(30, 100), at(30, 120)]), 'line', barTimes[40]!, levels())).toBeNull();
  });

  it('keeps the upper line above, whichever way the channel was drawn', () => {
    for (const third of [130, 90]) {
      const channel = make('channel', [at(20, 100), at(40, 120), at(20, third)]);
      const [low, high] = zoneOfDrawing(channel) ?? ['', ''];
      const [below, above] = [low, high].map((id) => levelAt(channel, id, barTimes[30]!, levels()) ?? 0);
      expect([below, above]).toEqual(third === 130 ? [110, 140] : [100, 110]);
    }
  });

  it('names zones and leaves out what has no level', () => {
    expect(zoneOfDrawing(make('rectangle', points('rectangle')))).toEqual(['bottom', 'top']);
    expect(zoneOfDrawing(make('trendline', points('trendline')))).toBeNull();
    expect(zoneOfDrawing(make('avwap', points('avwap')))).toBeNull();
    for (const kind of ['vline', 'fib_time', 'cyclic', 'brush', 'ellipse', 'note', 'elliott_impulse'] as const) expect(linesOfDrawing(make(kind, points(kind))), kind).toEqual([]);
    expect(linesOfDrawing(make('fib', points('fib'))).map((l) => l.name)).toContain('Fibonacci retracement, 0.618');
  });

  it('has another key once the drawing was moved', () => {
    const line = make('trendline', [at(30, 100), at(50, 120)]);
    expect(drawnKey({ ...line, props: {} })).toBe(drawnKey(line));
    expect(drawnKey(make('trendline', [at(30, 100), at(50, 121)]))).not.toBe(drawnKey(line));
  });
});
