import { describe, expect, it } from 'vitest';

import { DayStarts, nextDay } from './dayBreaks.ts';

const at = (iso: string) => Date.parse(iso);
const text = (ms: number) => new Date(ms).toISOString().slice(0, 16);

describe('the start of the next day', () => {
  it('is midnight in the zone of the chart', () => {
    expect(text(nextDay(at('2026-12-19T14:35:20.500Z'), 'UTC'))).toBe('2026-12-20T00:00');
    expect(text(nextDay(at('2026-12-19T00:00:00Z'), 'UTC'))).toBe('2026-12-20T00:00');
    expect(text(nextDay(at('2026-12-19T14:35:00Z'), 'Asia/Tokyo'))).toBe('2026-12-19T15:00');
    expect(text(nextDay(at('2026-12-19T15:00:00Z'), 'Asia/Tokyo'))).toBe('2026-12-20T15:00');
    // Half an hour and a quarter off the full hour.
    expect(text(nextDay(at('2026-12-19T14:35:00Z'), 'Asia/Kolkata'))).toBe('2026-12-19T18:30');
    expect(text(nextDay(at('2026-12-19T14:35:00Z'), 'Asia/Kathmandu'))).toBe('2026-12-19T18:15');
  });

  it('knows days of 23 and 25 hours', () => {
    // New York: the clocks go forward on 8 March 2026 and back on 1 November.
    expect(text(nextDay(at('2026-03-08T05:00:00Z'), 'America/New_York'))).toBe('2026-03-09T04:00');
    expect(text(nextDay(at('2026-03-08T15:00:00Z'), 'America/New_York'))).toBe('2026-03-09T04:00');
    expect(text(nextDay(at('2026-11-01T04:00:00Z'), 'America/New_York'))).toBe('2026-11-02T05:00');
    expect(text(nextDay(at('2026-11-01T15:00:00Z'), 'America/New_York'))).toBe('2026-11-02T05:00');
    // Beirut changes its clocks at midnight, so 29 March begins at one o'clock.
    expect(text(nextDay(at('2026-03-28T12:00:00Z'), 'Asia/Beirut'))).toBe('2026-03-28T22:00');
  });
});

describe('the bars that begin a day', () => {
  const hours = (from: string, count: number, step = 1) => Array.from({ length: count }, (_, i) => at(from) + i * step * 3_600_000);

  it('finds them, also across a weekend without bars', () => {
    const days = new DayStarts();
    expect(days.of(hours('2026-12-18T20:00:00Z', 10), 'UTC')).toEqual([4]);
    // Friday evening, then Monday morning: one line, not three.
    expect(new DayStarts().of([at('2026-12-18T20:00:00Z'), at('2026-12-18T21:00:00Z'), at('2026-12-21T14:00:00Z'), at('2026-12-21T15:00:00Z')], 'UTC')).toEqual([2]);
    expect(new DayStarts().of([], 'UTC')).toEqual([]);
  });

  it('goes on from where it stopped, and starts again for other bars or another zone', () => {
    const days = new DayStarts();
    const times = hours('2026-12-18T20:00:00Z', 100);
    const whole = new DayStarts().of(times, 'UTC');
    expect(whole).toEqual([4, 28, 52, 76]);
    let grown: readonly number[] = [];
    for (let n = 1; n <= times.length; n += 1) grown = days.of(times.slice(0, n), 'UTC');
    expect(grown).toEqual(whole);
    // The same answer is the same list, so nothing is drawn again for it.
    expect(days.of(times, 'UTC')).toBe(grown);
    expect(days.of(times, 'Asia/Tokyo')).toEqual([19, 43, 67, 91]);
    // Older bars put in front.
    expect(days.of([...hours('2026-12-18T10:00:00Z', 10), ...times], 'Asia/Tokyo')).toEqual([5, 29, 53, 77, 101]);
    expect(days.of(times.slice(0, 10), 'UTC')).toEqual([4]);
  });
});
