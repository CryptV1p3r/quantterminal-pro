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
    expect(new Date(bucketStart(wednesday, 7 * 86_400_000, '1w')).toISOString()).toBe('2026-12-07T00:00:00.000Z');
    expect(canResample('1m', '1h')).toBe(true);
    expect(canResample('1h', '1d')).toBe(true);
    expect(canResample('1d', '1w')).toBe(true);
    expect(canResample('1h', '45m')).toBe(false);
    expect(canResample('2d', '1w')).toBe(false);
    expect(canResample('1d', '1M')).toBe(false);
    expect(() => resample(minuteBars(3, 0), '90s')).toThrow(/cannot build/);
    expect(resample([], '1h')).toEqual([]);
    const same = minuteBars(3, 0);
    expect(resample(same, '1m')).toEqual(same);
  });
});
