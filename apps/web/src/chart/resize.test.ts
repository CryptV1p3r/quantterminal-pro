import { describe, expect, it } from 'vitest';

import { offsetAfterResize } from './resize.ts';

describe('free space right of the newest bar', () => {
  it('keeps its share of the chart', () => {
    // 59 bars of space in a chart 1,350 px wide would push every bar out of one 420 px wide.
    expect(offsetAfterResize(59, 1350, 420, 8)).toBeCloseTo(18.36, 2);
    expect(offsetAfterResize(18.355_555, 420, 1350, 8)).toBeCloseTo(59, 2);
  });

  it('is never less than the margin of the chart', () => {
    expect(offsetAfterResize(12, 1200, 300, 8)).toBe(8);
  });

  it('leaves the usual margin, a chart scrolled into its history and a hidden one alone', () => {
    expect(offsetAfterResize(8, 1200, 300, 8)).toBeNull();
    expect(offsetAfterResize(-200, 1200, 300, 8)).toBeNull();
    expect(offsetAfterResize(59, 0, 300, 8)).toBeNull();
    expect(offsetAfterResize(59, 1200, 0, 8)).toBeNull();
    expect(offsetAfterResize(59, 1200, 1200, 8)).toBeNull();
  });
});
