import { describe, expect, it } from 'vitest';

import { randomStart, startAfterBar, startAtDate } from './start.ts';

const bars = [100, 200, 300, 500, 600].map((ts_open) => ({ ts_open }));

describe('where a replay starts', () => {
  it('keeps the clicked bar on the chart and plays the one after it', () => {
    expect(startAfterBar(bars, 200)).toBe(2);
    expect(startAfterBar(bars, 299)).toBe(2);
    expect(startAfterBar(bars, 420)).toBe(3);
  });

  it('plays the first bar that opens at a date or later', () => {
    expect(startAtDate(bars, 300)).toBe(2);
    expect(startAtDate(bars, 301)).toBe(3);
  });

  it('always leaves a bar to show and a bar to play', () => {
    expect(startAfterBar(bars, 0)).toBe(1);
    expect(startAfterBar(bars, 9_999)).toBe(4);
    expect(startAtDate(bars, 0)).toBe(1);
    expect(startAtDate(bars, 9_999)).toBe(4);
    expect(startAfterBar(bars.slice(0, 2), 100)).toBe(1);
  });

  it('picks a random start with room on both sides', () => {
    expect(randomStart(1000, 0)).toBe(100);
    expect(randomStart(1000, 0.999_999)).toBe(899);
    for (const count of [2, 3, 5, 40]) {
      for (const r of [0, 0.5, 0.999_999]) {
        const at = randomStart(count, r);
        expect(at).toBeGreaterThanOrEqual(1);
        expect(at).toBeLessThanOrEqual(count - 1);
      }
    }
  });
});
