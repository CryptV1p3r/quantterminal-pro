import { describe, expect, it } from 'vitest';

import { barEnd, byDuration, monthsOf, spanOf } from './barSpan.ts';

const at = (iso: string) => Date.parse(iso);

describe('how long bars last', () => {
  it('ends months by the calendar', () => {
    expect(barEnd(at('2028-02-01T00:00:00Z'), '1M')).toBe(at('2028-03-01T00:00:00Z'));
    expect(barEnd(at('2026-10-01T00:00:00Z'), '3M')).toBe(at('2027-01-01T00:00:00Z'));
    expect(barEnd(at('2026-01-01T00:00:00Z'), '12M')).toBe(at('2027-01-01T00:00:00Z'));
    expect(barEnd(at('2026-12-07T00:00:00Z'), '1w')).toBe(at('2026-12-14T00:00:00Z'));
    expect(barEnd(60_000, '5m')).toBe(360_000);
  });

  it('tells the month from the minute', () => {
    expect([monthsOf('3M'), monthsOf('3m'), monthsOf('M'), monthsOf('0M')]).toEqual([3, null, null, null]);
    expect(spanOf('1M')).toBeGreaterThan(spanOf('4w'));
    expect(spanOf('1M')).toBeLessThan(spanOf('31d'));
  });

  it('sorts the shorter first, months among themselves too', () => {
    expect(['12M', '1w', '3M', '1m', '1M', '45s', '4h', '6M'].sort(byDuration)).toEqual(['45s', '1m', '4h', '1w', '1M', '3M', '6M', '12M']);
  });
});
