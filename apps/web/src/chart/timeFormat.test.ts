import { TickMarkType, type UTCTimestamp } from 'lightweight-charts';
import { describe, expect, it } from 'vitest';

import { zonedFormatters } from './timeFormat.ts';

const at = (iso: string) => (Date.parse(iso) / 1000) as UTCTimestamp;

describe('zonedFormatters', () => {
  it('writes crosshair times in the zone without shifting the bar', () => {
    const utc = zonedFormatters('UTC');
    const ny = zonedFormatters('America/New_York');
    expect(utc.timeFormatter(at('2026-12-19T14:35:00Z'))).toBe("Sat 19 Dec '26  14:35");
    expect(ny.timeFormatter(at('2026-12-19T14:35:00Z'))).toBe("Sat 19 Dec '26  09:35");
  });

  it('labels a UTC day mark with its zone time when the zone day starts elsewhere', () => {
    const utc = zonedFormatters('UTC');
    const tokyo = zonedFormatters('Asia/Tokyo');
    const midnight = at('2026-12-19T00:00:00Z');
    expect(utc.tickMarkFormatter(midnight, TickMarkType.DayOfMonth, 'en')).toBe('19');
    expect(tokyo.tickMarkFormatter(midnight, TickMarkType.DayOfMonth, 'en')).toBe('09:00');
    expect(tokyo.tickMarkFormatter(at('2026-12-18T15:00:00Z'), TickMarkType.DayOfMonth, 'en')).toBe('19');
  });

  it('formats every tick mark type', () => {
    const f = zonedFormatters('Europe/Lisbon');
    const t = at('2026-07-01T08:30:15Z');
    expect(f.tickMarkFormatter(t, TickMarkType.Year, 'en')).toBe('2026');
    expect(f.tickMarkFormatter(t, TickMarkType.Month, 'en')).toBe('Jul');
    expect(f.tickMarkFormatter(t, TickMarkType.Time, 'en')).toBe('09:30');
    expect(f.tickMarkFormatter(t, TickMarkType.TimeWithSeconds, 'en')).toBe('09:30:15');
  });
});
