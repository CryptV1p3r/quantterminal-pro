import type { NormalizedBar } from '@quantterminal/sdk';
import { describe, expect, it } from 'vitest';

import { hasRisen, priceDecimals, toCandles, toChartTime, toVolume } from './adapters.ts';

const bar = (ts_open: number, open: number, close: number): NormalizedBar => ({
  symbol: 'BTC-USDT',
  venue: 'binance',
  asset_class: 'CRYPTO',
  timeframe: '1m',
  ts_open,
  open,
  high: Math.max(open, close) + 1,
  low: Math.min(open, close) - 1,
  close,
  volume: 10,
  quote_volume: 1000,
  trades_count: 5,
});

describe('chart adapters', () => {
  it('converts epoch milliseconds to whole UTC seconds', () => {
    expect(toChartTime(1733702400000)).toBe(1733702400);
    expect(toChartTime(1733702400999)).toBe(1733702400);
  });

  it('maps bars to candles and direction-coloured volume', () => {
    const bars = [bar(60_000, 10, 12), bar(120_000, 12, 11)];
    expect(toCandles(bars)).toEqual([
      { time: 60, open: 10, high: 13, low: 9, close: 12 },
      { time: 120, open: 12, high: 13, low: 10, close: 11 },
    ]);
    expect(toVolume(bars, { up: 'u', down: 'd', by: 'open' }).map((v) => v.color)).toEqual(['u', 'd']);
  });

  it('colours by the close before when asked to', () => {
    // The second bar closes above its open and below the close before it, the third the other way round.
    const bars = [bar(60_000, 10, 12), bar(120_000, 10, 11), bar(180_000, 14, 13)];
    const colors = (by: 'open' | 'previous', before?: NormalizedBar) => toVolume(bars, { up: 'u', down: 'd', by }, before).map((v) => v.color);
    expect(colors('open')).toEqual(['u', 'u', 'd']);
    // The first has none before it and goes by its own open, unless the bar ahead of it is known.
    expect(colors('previous')).toEqual(['u', 'd', 'u']);
    expect(colors('previous', bar(0, 20, 20))).toEqual(['d', 'd', 'u']);
    const paint = (b: NormalizedBar, before: NormalizedBar | undefined) => {
      const color = hasRisen(b, before, 'previous') ? 'u' : 'd';
      return { color, borderColor: color, wickColor: color };
    };
    expect(toCandles(bars, paint).map((c) => c.color)).toEqual(['u', 'd', 'u']);
    expect(toCandles(bars, paint, bar(0, 20, 20)).map((c) => c.color)).toEqual(['d', 'd', 'u']);
  });
});

describe('price decimals', () => {
  const close = (value: number) => ({ close: value }) as NormalizedBar;
  it('follows the data but caps at about six significant digits', () => {
    expect(priceDecimals([close(97_123.45)])).toBe(2);
    expect(priceDecimals([close(1011.78206952)])).toBe(2);
    expect(priceDecimals([close(101.78206952)])).toBe(3);
    expect(priceDecimals([close(1.2345678)])).toBe(5);
    expect(priceDecimals([close(0.000123456789)])).toBe(8);
    expect(priceDecimals([close(6100)])).toBe(2);
  });
});
