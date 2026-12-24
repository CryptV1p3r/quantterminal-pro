import { summarizeBars, type BarSeriesSummary, type NormalizedBar } from '@quantterminal/sdk';
import { describe, expect, it } from 'vitest';

import type { StoredSeries } from '../data/lakeSeries.ts';
import { groupSeries } from '../data/loadBars.ts';
import { SeriesCatalog } from './catalog.ts';

function bars(symbol: string, timeframe: string, count: number, stepMs: number): NormalizedBar[] {
  return Array.from({ length: count }, (_, i) => ({
    symbol,
    venue: 'binance',
    asset_class: 'CRYPTO' as const,
    timeframe,
    ts_open: Date.UTC(2026, 0, 5) + i * stepMs,
    open: 100 + i,
    high: 101 + i,
    low: 99 + i,
    close: 100.5 + i,
    volume: 10,
    quote_volume: 1000,
    trades_count: 5,
  }));
}

describe('series catalog', () => {
  const catalog = new SeriesCatalog(
    groupSeries([...bars('BTCUSDT', '1m', 180, 60_000), ...bars('BTCUSDT', '1h', 24, 3_600_000), ...bars('ETHUSDT', '5m', 12, 300_000)]),
  );

  it('lists instruments with their finest timeframe and every reachable timeframe', () => {
    expect(catalog.available).toEqual([
      { instrument: 'BTCUSDT@binance', timeframe: '1m' },
      { instrument: 'ETHUSDT@binance', timeframe: '5m' },
    ]);
    expect(catalog.timeframes('ETHUSDT@binance')).toEqual(['5m', '15m', '30m', '1h', '2h', '4h', '12h', '1d', '1w']);
    expect(catalog.timeframes('BTCUSDT@binance')[0]).toBe('1m');
  });

  it('names the nearest interval an instrument has bars for', () => {
    expect(catalog.nearest('BTCUSDT@binance', '15m')).toBe('15m');
    // Five-minute bars cannot show minutes: the next coarser interval it is.
    expect(catalog.nearest('ETHUSDT@binance', '1m')).toBe('5m');
    const daily = new SeriesCatalog(groupSeries(bars('BTCUSDT', '1d', 10, 86_400_000)));
    expect(daily.nearest('BTCUSDT@binance', '1m')).toBe('1d');
    expect(daily.nearest('BTCUSDT@binance', '1M')).toBe('1M');
    // Weeks cannot be cut into months: the longest it has.
    const weekly = new SeriesCatalog(groupSeries(bars('BTCUSDT', '1w', 10, 7 * 86_400_000)));
    expect(weekly.nearest('BTCUSDT@binance', '1M')).toBe('1w');
    expect(daily.nearest('ETHUSDT@binance', '1m')).toBeNull();
  });

  it('prefers native bars, otherwise resamples the coarsest series that fits, and caches', () => {
    const native = catalog.resolve('BTCUSDT@binance', '1h');
    expect(native?.resampledFrom).toBeNull();
    expect(native?.bars).toHaveLength(24);
    const fifteen = catalog.resolve('BTCUSDT@binance', '15m');
    expect(fifteen?.resampledFrom).toBe('1m');
    expect(fifteen?.bars).toHaveLength(12);
    expect(fifteen?.bars[0]?.volume).toBe(150);
    const fourHours = catalog.resolve('BTCUSDT@binance', '4h');
    expect(fourHours?.resampledFrom).toBe('1h');
    expect(catalog.resolve('BTCUSDT@binance', '15m')).toBe(fifteen);
    expect(catalog.resolve('ETHUSDT@binance', '1m')).toBeNull();
    expect(catalog.resolve(null, '1m')).toBeNull();
    expect(catalog.resolve('ETHUSDT@binance', null)?.key).toBe('ETHUSDT@binance 5m');
  });

  it('lists series of the lake before their bars are read and names the one to read', () => {
    const minutes = bars('BTCUSDT', '1m', 180, 60_000);
    const stored = (list: NormalizedBar[], inMemory: boolean): StoredSeries => {
      const summary = summarizeBars(list) as BarSeriesSummary;
      return { key: `${summary.symbol}@${summary.venue} ${summary.timeframe}`, summary, bars: inMemory ? list : null, error: null };
    };
    const hours = stored(bars('BTCUSDT', '1h', 24, 3_600_000), true);
    const lake = new SeriesCatalog([stored(minutes, false), hours, ...groupSeries(bars('ETHUSDT', '5m', 12, 300_000))]);
    expect(lake.available).toEqual(catalog.available);
    expect(lake.timeframes('BTCUSDT@binance')).toEqual(catalog.timeframes('BTCUSDT@binance'));
    // 15m needs the unread minutes; 4h comes from the hours, which are in memory.
    expect(lake.has('BTCUSDT@binance', '15m')).toBe(true);
    expect(lake.resolve('BTCUSDT@binance', '15m')).toBeNull();
    expect(lake.stored('BTCUSDT@binance', '15m')?.key).toBe('BTCUSDT@binance 1m');
    expect(lake.resolve('BTCUSDT@binance', '4h')?.bars).toHaveLength(6);
    expect(lake.stored('BTCUSDT@binance', '4h')).toBe(hours);
    // Without a timeframe: the finest series.
    expect(lake.summary('BTCUSDT@binance', null)).toMatchObject({ timeframe: '1m', bars: 180, lastClose: 279.5 });
    // Bars in memory are not the lake's to read, but are summarized the same way.
    expect(lake.stored('ETHUSDT@binance', null)).toBeNull();
    expect(lake.summary('ETHUSDT@binance', '1d')).toMatchObject({ timeframe: '5m', bars: 12 });
    expect(lake.has('ETHUSDT@binance', '1m')).toBe(false);
    expect(lake.summary('NOPE@binance', null)).toBeNull();
  });
});
