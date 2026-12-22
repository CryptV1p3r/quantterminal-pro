import { describe, expect, it } from 'vitest';

import { constrain, finishPath, fixPoint, movePlacing, startPlacing } from './placing.ts';
import { anchorBounds, moveDrawing, positionAnchors, positionStats, ratiosOf, type Drawing } from './model.ts';
import { readProps, readStyle } from './stored.ts';

const a = (n: number) => ({ time: n, price: n });
const p = (n: number) => ({ x: n, y: n });

describe('placing a drawing', () => {
  it('fixes a point per click until the kind has all of its points', () => {
    let placing = startPlacing('channel', a(1), p(1));
    placing = movePlacing(placing, a(5), p(5));
    expect(placing.anchors).toEqual([a(1), a(5)]);
    let step = fixPoint(placing, a(6), p(6));
    expect(step.done).toBe(false);
    expect(step.placing.anchors).toEqual([a(1), a(6), a(6)]);
    placing = movePlacing(step.placing, a(9), p(9));
    step = fixPoint(placing, a(10), p(10));
    expect(step).toMatchObject({ done: true, placing: { anchors: [a(1), a(6), a(10)] } });
  });

  it('keeps taking points of a path until it is ended, dropping the repeat of a double click', () => {
    let placing = startPlacing('path', a(1), p(1));
    for (const n of [4, 8, 8]) placing = fixPoint(placing, a(n), p(n)).placing;
    expect(finishPath(placing)).toEqual([a(1), a(4), a(8)]);
  });

  it('follows the pointer with a brush, a point every few pixels', () => {
    let placing = startPlacing('brush', a(0), p(0));
    for (const n of [1, 2, 10, 20]) placing = movePlacing(placing, a(n), p(n));
    expect(placing.anchors).toEqual([a(0), a(10), a(20)]);
  });

  it('holds lines to the nearest 45 degrees with Shift', () => {
    expect(constrain({ x: 0, y: 0 }, { x: 100, y: 8 })).toMatchObject({ x: 100 });
    expect(constrain({ x: 0, y: 0 }, { x: 100, y: 8 }).y).toBeCloseTo(0);
    const diagonal = constrain({ x: 10, y: 10 }, { x: 60, y: 50 });
    expect(diagonal.x - 10).toBeCloseTo(diagonal.y - 10);
  });
});

describe('positions', () => {
  const long: Drawing = { id: 'l', kind: 'long_position', anchors: positionAnchors('long_position', { time: 0, price: 100 }, 5, 60), paneId: 'p0', instrument: 'X@v' };

  it('starts with a target twice as far as the stop', () => {
    expect(long.anchors.map((x) => x.price)).toEqual([100, 110, 95]);
    expect(positionAnchors('short_position', { time: 0, price: 100 }, 5, 60).map((x) => x.price)).toEqual([100, 90, 105]);
    expect(positionStats(long)).toMatchObject({ ratio: 2, qty: 20, loss: 100, gain: 200 });
  });

  it('keeps the target and the stop on their side of the entry, ending together', () => {
    const over = moveDrawing(long, 2, a(0), { time: 90, price: 104 });
    expect(over.anchors).toEqual([{ time: 0, price: 100 }, { time: 90, price: 110 }, { time: 90, price: 100 }]);
    // No division by a stop at the entry.
    expect(positionStats(over)).toMatchObject({ ratio: 0, qty: 0, gain: 0 });
    expect(moveDrawing(long, 1, a(0), { time: 60, price: 130 }).anchors[1]?.price).toBe(130);
  });
});

describe('stored looks and options', () => {
  it('keeps what a drawing can have and drops the rest', () => {
    expect(readStyle({ color: '#AABBCC', width: 3, dash: 'dotted', fill: 0.2, size: 14, z: 1 })).toEqual({ color: '#AABBCC', width: 3, dash: 'dotted', fill: 0.2, size: 14 });
    expect(readStyle({ color: 'red; background: url(x)', width: 9, dash: 'wavy', fill: 4, size: 900 })).toBeUndefined();
    expect(readStyle('blue')).toBeUndefined();
    expect(readProps('fib', { levels: '0 1', reverse: 'yes', extendRight: true })).toEqual({ levels: '0 1', extendRight: true });
    expect(readProps('vp_fixed', { rows: 5_000, area: 80 })).toEqual({ area: 80 });
    expect(readProps('hline', { rows: 10 })).toBeUndefined();
  });

  it('reads the levels someone typed, and the usual ones when there are none', () => {
    expect(ratiosOf({ kind: 'fib', props: { levels: '1; 0.5 0.5,abc -0.27' } })).toEqual([-0.27, 0.5, 1]);
    expect(ratiosOf({ kind: 'fib', props: { levels: 'none' } })).toHaveLength(7);
  });

  it('bounds the points a stored drawing may have', () => {
    expect(anchorBounds('trendline')).toEqual([2, 2]);
    expect(anchorBounds('long_position')).toEqual([3, 3]);
    expect(anchorBounds('path')[0]).toBe(2);
  });
});
