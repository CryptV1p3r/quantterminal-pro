import type { NormalizedBar } from '@quantterminal/sdk';
import { describe, expect, it } from 'vitest';

import { ANCHOR_COUNT, DRAWING_KINDS, positionAnchors, type Anchor, type Drawing } from './model.ts';
import { anchoredVwap, extendLine, hitTest, placeDrawing, regressionOf, visibleHandles, type PlacedDrawing, type Shape, type ShapeWorld } from './shapes.ts';

const MINUTE = 60_000;
const bars: NormalizedBar[] = Array.from({ length: 101 }, (_, i) => ({
  symbol: 'X',
  venue: 'v',
  asset_class: 'CRYPTO',
  timeframe: '1m',
  ts_open: i * MINUTE,
  open: 100 + i,
  high: 102 + i,
  low: 99 + i,
  close: 101 + i,
  volume: 10,
  quote_volume: 1000,
  trades_count: 5,
}));

/** Ten pixels a minute and one a unit of price, on a chart 1,000 by 400 whose bottom is 0. */
const world: ShapeWorld = {
  width: 1000,
  height: 400,
  x: (time) => (time / MINUTE) * 10,
  xAt: (index) => index * 10,
  y: (price) => 400 - price,
  price: (value) => value.toFixed(2),
  measure: (text, size) => text.length * size * 0.6,
  bars,
  barTimes: bars.map((b) => b.ts_open),
  visible: [0, 100],
  profile: (_, rows) => ({ bottom: 100, top: 200, row_volumes: Array.from({ length: rows }, (_v, i) => i + 1), poc_row: rows - 1, value_area_low_row: 1, value_area_high_row: rows - 1 }),
};

const at = (minute: number, price: number): Anchor => ({ time: minute * MINUTE, price });
const make = (kind: Drawing['kind'], anchors: Anchor[], more: Partial<Drawing> = {}): Drawing => ({ id: kind, kind, anchors, paneId: 'p0', instrument: 'X@v', ...more });
const place = (drawing: Drawing): PlacedDrawing => {
  const placed = placeDrawing(drawing, world);
  if (placed === null) throw new Error(`${drawing.kind} was not placed`);
  return placed;
};
const lines = (placed: PlacedDrawing) => placed.shapes.filter((s): s is Extract<Shape, { type: 'line' }> => s.type === 'line');
const texts = (placed: PlacedDrawing) => placed.shapes.flatMap((s) => (s.type === 'text' ? [s.text] : []));

/** Points for any kind: a rising and falling path, or the three points of a position. */
function points(kind: Drawing['kind']): Anchor[] {
  if (kind === 'long_position' || kind === 'short_position') return positionAnchors(kind, at(20, 150), 20, 40 * MINUTE);
  const count = ANCHOR_COUNT[kind];
  return Array.from({ length: typeof count === 'number' ? count : 4 }, (_, i) => at(20 + i * 10, i % 2 === 0 ? 120 + i * 5 : 180 - i * 3));
}

describe('shapes', () => {
  it('draws every tool with finite coordinates, and every one can be clicked and hidden', () => {
    for (const kind of DRAWING_KINDS) {
      const placed = place(make(kind, points(kind), { text: 'Note' }));
      expect(placed.shapes.length, kind).toBeGreaterThan(0);
      for (const shape of placed.shapes) {
        const flat = 'points' in shape ? shape.points.flatMap((p) => [p.x, p.y]) : [shape.x, shape.y];
        expect(flat.every(Number.isFinite), kind).toBe(true);
      }
      // A step of half the tolerance finds anything a pointer can reach.
      let reached = false;
      for (let x = 0; x <= 1000 && !reached; x += 3) for (let y = 0; y <= 400 && !reached; y += 3) reached = hitTest([placed], { x, y }, null)?.id === kind;
      expect(reached, `${kind} can be selected`).toBe(true);
    }
  });

  it('extends lines through both points in the direction of time, however they were drawn', () => {
    const [left, right] = [{ x: 100, y: 100 }, { x: 200, y: 200 }];
    const far = extendLine(left, right, false, true);
    expect(far[0]).toEqual(left);
    expect(far[1].x).toBeGreaterThan(10_000);
    expect(far[1].x).toBeCloseTo(far[1].y);
    // Drawn from right to left, "right" is still later.
    const back = extendLine(right, left, false, true);
    expect(back[0].x).toBeGreaterThan(10_000);
    expect(back[1]).toEqual(left);
    expect(extendLine(left, left, true, true)).toEqual([left, left]);
  });

  it('fits a regression channel to the closes', () => {
    const fit = regressionOf(bars, 10, 30);
    expect(fit?.start).toBeCloseTo(111);
    expect(fit?.end).toBeCloseTo(131);
    expect(fit?.deviation).toBeCloseTo(0);
    expect(regressionOf(bars, 5, 5)).toBeNull();
    const zigzag = [1, 3, 1, 3].map((close, i) => ({ ...(bars[i] as NormalizedBar), close }));
    // Slope 0.4 from 1.4: residuals -0.4, 1.2, -1.2, 0.4.
    expect(regressionOf(zigzag, 0, 3)?.start).toBeCloseTo(1.4);
    expect(regressionOf(zigzag, 0, 3)?.deviation).toBeCloseTo(Math.sqrt((0.16 + 1.44 + 1.44 + 0.16) / 4));
  });

  it('anchors a VWAP at one bar and weighs by volume', () => {
    const two = [bars[0], { ...(bars[0] as NormalizedBar), high: 202, low: 199, close: 201, volume: 30 }] as NormalizedBar[];
    const typical = [(102 + 99 + 101) / 3, (202 + 199 + 201) / 3] as const;
    const { value, deviation } = anchoredVwap(two, 0);
    expect(value[0]).toBeCloseTo(typical[0]);
    expect(value[1]).toBeCloseTo((typical[0] * 10 + typical[1] * 30) / 40);
    // Two values 100 apart with weights 1:3.
    expect(deviation[1]).toBeCloseTo(100 * Math.sqrt(0.25 * 0.75));
    expect(anchoredVwap(two, 1).value).toHaveLength(1);
    const placed = place(make('avwap', [at(50.4, 0)]));
    expect(placed.handles[0]).toEqual({ x: 500, y: 400 - (152 + 149 + 151) / 3 });
  });

  it('draws the Fibonacci levels asked for, and names them with their prices', () => {
    const fib = place(make('fib', [at(10, 100), at(30, 200)], { props: { levels: '0 0.5, 1.618' } }));
    expect(texts(fib)).toEqual(['0 (200.00)', '0.5 (150.00)', '1.618 (38.20)']);
    const reversed = place(make('fib', [at(10, 100), at(30, 200)], { props: { levels: '0 0.25', reverse: true, prices: false } }));
    expect(texts(reversed)).toEqual(['0', '0.25']);
    expect(lines(reversed).slice(0, 2).map((l) => l.points[0]?.y)).toEqual([300, 275]);
    // An extension projects the first leg from the third point.
    expect(texts(place(make('fib_ext', [at(10, 100), at(30, 200), at(40, 150)], { props: { levels: '1 1.618' } })))).toEqual(['1 (250.00)', '1.618 (311.80)']);
  });

  it('measures what a planned trade risks and could make', () => {
    const text = texts(place(make('long_position', [at(20, 100), at(40, 130), at(40, 90)], { props: { account: 20_000, risk: 2 } }))).join('\n');
    // 2 % of 20,000 is 400; 400 over a stop 10 away is 40 units, worth 1,200 at the target.
    expect(text).toContain('Target 130.00 (30.00%), gain 1,200');
    expect(text).toContain('Stop 90.00 (10.00%), loss 400');
    expect(text).toContain('Quantity 40, reward to risk 3.00');
  });

  it('labels ranges with the change, bars, time and volume', () => {
    expect(texts(place(make('price_range', [at(20, 100), at(40, 90)])))).toEqual(['−10.00 (−10.00%)']);
    expect(texts(place(make('date_price_range', [at(20, 100), at(80, 125)])))).toEqual(['+25.00 (+25.00%)', '60 bars, 1h', 'Volume 600']);
  });

  it('retraces the legs of harmonic patterns', () => {
    const placed = place(make('abcd', [at(10, 100), at(20, 200), at(30, 150), at(40, 230)]));
    expect(texts(placed)).toEqual(['0.500', '1.600', 'A', 'B', 'C', 'D']);
  });

  it('shows the points so far while a drawing is being placed, and nothing it cannot place', () => {
    const half = place(make('xabcd', [at(10, 100), at(20, 200)]));
    expect(half.shapes).toHaveLength(1);
    expect(lines(half)[0]?.points).toHaveLength(2);
    expect(placeDrawing(make('hline', []), world)).toBeNull();
    expect(placeDrawing(make('hline', [at(0, Number.NaN)]), world)).toBeNull();
  });
});

describe('hit testing', () => {
  const trend = place(make('trendline', [at(10, 300), at(50, 300)]));
  const level = place(make('hline', [at(10, 300)]));
  const boxed = place(make('rectangle', [at(60, 200), at(80, 100)]));

  it('hits lines within a few pixels, and the topmost drawing first', () => {
    expect(hitTest([trend], { x: 300, y: 105 }, null)).toEqual({ id: 'trendline', anchor: null });
    expect(hitTest([trend], { x: 300, y: 120 }, null)).toBeNull();
    expect(hitTest([trend], { x: 700, y: 100 }, null)).toBeNull();
    expect(hitTest([trend, level], { x: 300, y: 100 }, null)?.id).toBe('hline');
    expect(hitTest([level, trend], { x: 300, y: 100 }, null)?.id).toBe('trendline');
  });

  it('gives the handles of the selected drawing only, even under another drawing', () => {
    expect(hitTest([trend, level], { x: 500, y: 100 }, 'trendline')).toEqual({ id: 'trendline', anchor: 1 });
    expect(hitTest([trend, level], { x: 500, y: 100 }, null)).toEqual({ id: 'hline', anchor: null });
  });

  it('gives a finger the nearest of two handles it covers', () => {
    const narrow = place(make('trendline', [at(10, 300), at(12, 300)]));
    const finger = (x: number) => hitTest([narrow], { x, y: 100 }, 'trendline', undefined, 22);
    expect(finger(104)?.anchor).toBe(0);
    expect(finger(116)?.anchor).toBe(1);
  });

  it('selects filled shapes from the inside, and strokes as a whole', () => {
    expect(hitTest([boxed], { x: 700, y: 250 }, null)?.id).toBe('rectangle');
    expect(hitTest([boxed], { x: 900, y: 250 }, null)).toBeNull();
    const stroke = place(make('brush', [at(10, 100), at(20, 150), at(30, 100)]));
    expect(visibleHandles(stroke)).toHaveLength(2);
    expect(hitTest([stroke], { x: 200, y: 250 }, 'brush')).toEqual({ id: 'brush', anchor: null });
  });
});
