import type { NormalizedBar } from '@quantterminal/sdk';
import { describe, expect, it } from 'vitest';

import { bucketStart, canResample, resample } from './resample.ts';

function minuteBars(count: number, startMs: number): NormalizedBar[] {
  return Array.from({ length: count }, (_, i) => ({
    symbol: 'BTC-USDT',
    venue: 'binance',
    asset_class: 'CRYPTO' as const,
    timeframe: '1m',
    ts_open: startMs + i * 60_000,
    open: 100 + i,
    high: 101 + i,
    low: 99 + i,
    close: 100.5 + i,
    volume: 1,
    quote_volume: 100 + i,
    trades_count: 2,
    ...(i % 2 === 0 ? { open_interest: 1000 + i } : {}),
  }));
}

describe('resample', () => {
  it('aggregates OHLCV into aligned buckets', () => {
    const start = Date.UTC(2026, 0, 5, 9, 58); // 09:58, two minutes before a 5m boundary
    const five = resample(minuteBars(12, start), '5m');
    expect(five.map((b) => new Date(b.ts_open).toISOString())).toEqual([
      '2026-01-05T09:55:00.000Z',
      '2026-01-05T10:00:00.000Z',
      '2026-01-05T10:05:00.000Z',
    ]);
    expect(five[0]).toMatchObject({ open: 100, high: 102, low: 99, close: 101.5, volume: 2, trades_count: 4, timeframe: '5m' });
    expect(five[1]).toMatchObject({ open: 102, high: 107, low: 101, close: 106.5, volume: 5, quote_volume: 102 + 103 + 104 + 105 + 106 });
    // The last bar of the bucket that has open interest wins.
    expect(five[1]?.open_interest).toBe(1006);
    expect(five[2]?.volume).toBe(5);
  });

  it('aligns weeks to Monday and refuses impossible conversions', () => {
    const wednesday = Date.UTC(2026, 11, 9, 13);
    expect(new Date(bucketStart(wednesday, '1w')).toISOString()).toBe('2026-12-07T00:00:00.000Z');
    expect(canResample('1m', '1h')).toBe(true);
    expect(canResample('1h', '1d')).toBe(true);
    expect(canResample('1d', '1w')).toBe(true);
    expect(canResample('1h', '45m')).toBe(false);
    expect(canResample('2d', '1w')).toBe(false);
    expect(() => resample(minuteBars(3, 0), '90s')).toThrow(/cannot build/);
    expect(resample([], '1h')).toEqual([]);
    const same = minuteBars(3, 0);
    expect(resample(same, '1m')).toEqual(same);
  });

  it('builds months, quarters and years by the calendar', () => {
    const start = (iso: string, tf: string) => new Date(bucketStart(Date.parse(iso), tf)).toISOString().slice(0, 10);
    expect(start('2026-12-24T13:00:00Z', '1M')).toBe('2026-12-01');
    expect(start('2026-12-24T13:00:00Z', '3M')).toBe('2026-10-01');
    expect(start('2026-05-31T23:59:59Z', '6M')).toBe('2026-01-01');
    expect(start('2026-12-31T23:59:59Z', '12M')).toBe('2026-01-01');
    expect(start('1969-12-31T00:00:00Z', '1M')).toBe('1969-12-01');
    expect([canResample('1d', '1M'), canResample('1h', '3M'), canResample('1M', '12M'), canResample('3M', '6M')]).toEqual([true, true, true, true]);
    expect([canResample('1w', '1M'), canResample('3d', '1M'), canResample('3M', '1M'), canResample('1M', '4w'), canResample('5M', '12M')]).toEqual([false, false, false, false, false]);

    const days = minuteBars(100, 0).map((b, i) => ({ ...b, timeframe: '1d', ts_open: Date.UTC(2027, 11, 1 + i) }));
    const months = resample(days, '1M');
    // December, January, the 29 days of February 2028, and what is left of March.
    expect(months.map((b) => [new Date(b.ts_open).toISOString().slice(0, 10), b.volume])).toEqual([['2027-12-01', 31], ['2028-01-01', 31], ['2028-02-01', 29], ['2028-03-01', 9]]);
    expect(resample(months, '3M').map((b) => [new Date(b.ts_open).toISOString().slice(0, 10), b.volume, b.open, b.close])).toEqual([['2027-10-01', 31, 100, 130.5], ['2028-01-01', 69, 131, 199.5]]);
  });
});
