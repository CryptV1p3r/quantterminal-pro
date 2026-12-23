import { TickMarkType, type UTCTimestamp } from 'lightweight-charts';
import { describe, expect, it } from 'vitest';

import { axisTimeLabel, zonedFormatters } from './timeFormat.ts';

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

  it('writes dates and hours the way the settings ask for', () => {
    const style = { dateFormat: 'yyyy-MM-dd', weekday: false, hours12: true } as const;
    const ny = zonedFormatters('America/New_York', style);
    expect(ny.timeFormatter(at('2026-12-19T19:35:00Z'))).toBe('2026-12-19  2:35 PM');
    expect(ny.tickMarkFormatter(at('2026-12-19T19:35:00Z'), TickMarkType.Time, 'en')).toBe('2:35 PM');
    expect(ny.tickMarkFormatter(at('2026-12-19T19:35:10Z'), TickMarkType.TimeWithSeconds, 'en')).toBe('2:35:10 PM');
    expect(axisTimeLabel(Date.parse('2026-12-19T19:35:00Z'), 'UTC', { ...style, weekday: true, hours12: false })).toBe('Sat 2026-12-19  19:35');
    // The same zone in the default style is another set of formatters.
    expect(zonedFormatters('America/New_York').timeFormatter(at('2026-12-19T19:35:00Z'))).toBe("Sat 19 Dec '26  14:35");
  });
});
