import { describe, expect, it } from 'vitest';

import {
  TimeIndex,
  dateRangeStats,
  distanceToSegment,
  fibLevels,
  formatDuration,
  hitTest,
  moveDrawing,
  priceRangeStats,
  type Drawing,
  type Placed,
} from './model.ts';

const drawing = (id: string, kind: Drawing['kind']): Drawing => ({ id, kind, anchors: [], paneId: 'p0', instrument: 'X@v' });

describe('drawing figures', () => {
  it('places Fibonacci levels from the end of the move back to its start', () => {
    const levels = fibLevels({ time: 0, price: 100 }, { time: 1, price: 200 });
    const expected = [200, 176.4, 161.8, 150, 138.2, 121.4, 100];
    expect(levels).toHaveLength(expected.length);
    levels.forEach((l, i) => expect(l.price).toBeCloseTo(expected[i] as number, 10));
  });

  it('measures price and date ranges', () => {
    expect(priceRangeStats({ time: 0, price: 50 }, { time: 1, price: 55 })).toEqual({ change: 5, percent: 0.1 });
    const times = [0, 60_000, 120_000, 180_000];
    expect(dateRangeStats({ time: 180_000, price: 1 }, { time: 0, price: 1 }, times)).toEqual({ bars: 3, ms: 180_000 });
    expect(formatDuration(90_061_000)).toBe('1d 1h');
    expect(formatDuration(150_000)).toBe('2m 30s');
    expect(formatDuration(0)).toBe('0s');
  });
});

describe('hit testing', () => {
  it('measures distance to a segment', () => {
    expect(distanceToSegment({ x: 5, y: 5 }, { x: 0, y: 0 }, { x: 10, y: 0 })).toBe(5);
    expect(distanceToSegment({ x: 20, y: 0 }, { x: 0, y: 0 }, { x: 10, y: 0 })).toBe(10);
    expect(distanceToSegment({ x: 3, y: 4 }, { x: 0, y: 0 }, { x: 0, y: 0 })).toBe(5);
  });

  it('finds the topmost shape and anchor handles of the selected one', () => {
    const placed: Placed[] = [
      { drawing: drawing('t', 'trendline'), points: [{ x: 0, y: 0 }, { x: 100, y: 100 }] },
      { drawing: drawing('h', 'hline'), points: [{ x: 50, y: 52 }] },
      { drawing: drawing('f', 'fib'), points: [{ x: 200, y: 0 }, { x: 300, y: 100 }], levels: [0, 50, 100] },
      { drawing: drawing('r', 'price_range'), points: [{ x: 400, y: 10 }, { x: 450, y: 60 }] },
      { drawing: drawing('n', 'note'), points: [{ x: 600, y: 20 }], box: { x: 600, y: 20, width: 40, height: 16 } },
      { drawing: drawing('v', 'vline'), points: [{ x: 700, y: 0 }] },
    ];
    expect(hitTest(placed, { x: 50, y: 50 }, null)).toEqual({ id: 'h', anchor: null });
    expect(hitTest(placed, { x: 20, y: 22 }, null)).toEqual({ id: 't', anchor: null });
    expect(hitTest(placed, { x: 20, y: 22 }, 't')).toEqual({ id: 't', anchor: null });
    expect(hitTest(placed, { x: 99, y: 101 }, 't')).toEqual({ id: 't', anchor: 1 });
    expect(hitTest(placed, { x: 250, y: 49 }, null)).toEqual({ id: 'f', anchor: null });
    expect(hitTest(placed, { x: 250, y: 25 }, null)).toBeNull();
    expect(hitTest(placed, { x: 420, y: 30 }, null)).toEqual({ id: 'r', anchor: null });
    expect(hitTest(placed, { x: 610, y: 30 }, null)).toEqual({ id: 'n', anchor: null });
    expect(hitTest(placed, { x: 703, y: 300 }, null)).toEqual({ id: 'v', anchor: null });
  });

  it('moves whole drawings or single anchors', () => {
    const d: Drawing = { ...drawing('t', 'trendline'), anchors: [{ time: 0, price: 1 }, { time: 10, price: 2 }] };
    expect(moveDrawing(d, null, { time: 5, price: 1 }, { time: 0, price: 0 }).anchors).toEqual([
      { time: 5, price: 2 },
      { time: 15, price: 3 },
    ]);
    expect(moveDrawing(d, 1, { time: 0, price: 0 }, { time: 20, price: 9 }).anchors[1]).toEqual({ time: 20, price: 9 });
  });
});

describe('time index', () => {
  const index = new TimeIndex([1000, 2000, 4000], 1000);
  it('interpolates between bars and extrapolates past both ends', () => {
    expect(index.toLogical(2000)).toBe(1);
    expect(index.toLogical(3000)).toBe(1.5);
    expect(index.toLogical(6000)).toBe(4);
    expect(index.toLogical(0)).toBe(-1);
    expect(index.toTime(1.5)).toBe(3000);
    expect(index.toTime(4)).toBe(6000);
    expect(index.toTime(-1)).toBe(0);
    for (const t of [500, 1000, 1700, 3999, 9000]) expect(index.toTime(index.toLogical(t) as number)).toBeCloseTo(t);
    expect(new TimeIndex([], 1).toLogical(5)).toBeNull();
  });
});
