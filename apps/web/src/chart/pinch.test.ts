import { describe, expect, it } from 'vitest';

import { pinchedSpan } from './pinch.ts';

const span = { from: 100, to: 200 };

describe('pinchedSpan', () => {
  it('moves the chart with two fingers that keep their distance', () => {
    // 400 px for 100 bars: 40 px to the right brings in ten older bars.
    expect(pinchedSpan(span, 400, [100, 200], [140, 240])).toEqual({ from: 90, to: 190 });
  });

  it('keeps the bar between the fingers where it is while they spread', () => {
    const next = pinchedSpan(span, 400, [150, 250], [100, 300]);
    expect(next.to - next.from).toBeCloseTo(50);
    expect(next.from + 0.5 * (next.to - next.from)).toBeCloseTo(150);
  });

  it('only moves with fingers above one another', () => {
    const next = pinchedSpan(span, 400, [200, 204], [210, 300]);
    expect(next.to - next.from).toBeCloseTo(100);
  });

  it('takes the fingers in either order', () => {
    expect(pinchedSpan(span, 400, [250, 150], [300, 100])).toEqual(pinchedSpan(span, 400, [150, 250], [100, 300]));
  });
});
