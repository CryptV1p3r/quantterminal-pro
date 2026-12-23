import { summarizeBars, type NormalizedBar } from '@quantterminal/sdk';
import type { LiveMarketInfo } from '@quantterminal/sdk/live';
import { describe, expect, it } from 'vitest';

import type { LiveTap } from '../live/store.ts';
import { DAY_MS, formatChangePct, formatQuote, formatSpread, performance, quoteOf, referenceClose, spanRange, type QuoteSource } from './quotes.ts';

const HOUR = 3_600_000;
const bar = (ts: number, close: number, high = close + 1, low = close - 1): NormalizedBar => ({
  symbol: 'BTCUSDT',
  venue: 'binance',
  asset_class: 'CRYPTO',
  timeframe: '1h',
  ts_open: ts,
  open: close,
  high,
  low,
  close,
  volume: 1,
  quote_volume: close,
  trades_count: 1,
});
const hourly = Array.from({ length: 49 }, (_, i) => bar(i * HOUR, 100 + i));
const noTap: LiveTap = { latest: () => null, subscribe: () => () => undefined };

describe('quotes', () => {
  it('measures the change against the close a day back', () => {
    // Newest bar opens at 48 h; the last bar opening at or before 24 h is the 24 h bar.
    expect(referenceClose(hourly)).toBe(124);
    expect(referenceClose(hourly.slice(0, 10))).toBeNull();
    const daily = [bar(0, 10), bar(DAY_MS, 12)];
    expect(referenceClose(daily)).toBe(10);
  });

  it('takes the range and the span the bars cover', () => {
    expect(spanRange(hourly, 365 * DAY_MS)).toEqual({ low: 99, high: 149, coveredMs: 48 * HOUR });
  });

  it('prefers live ticks for the price and the venue list for the reference', () => {
    const tick = bar(48 * HOUR, 160);
    const tap: LiveTap = { latest: (key) => (key === 'BTCUSDT@binance 1h' ? tick : null), subscribe: () => () => undefined };
    const market = { symbol: 'BTCUSDT', venue: 'binance', price: 150, changePct: 50 } as LiveMarketInfo;
    const source: QuoteSource = {
      tap,
      liveKeyOf: (i) => (i === 'BTCUSDT@binance' ? 'BTCUSDT@binance 1h' : null),
      barsOf: () => hourly,
      summaryOf: () => summarizeBars(hourly),
      marketOf: (i) => (i === 'BTCUSDT@binance' ? market : null),
      listedAt: () => 48 * HOUR,
    };
    const q = quoteOf(source, 'BTCUSDT@binance');
    expect(q.price).toBe(160);
    expect(q.change).toBeCloseTo(60, 9);
    expect(q.changePct).toBeCloseTo(60, 9);
    const lakeOnly: QuoteSource = { tap: noTap, liveKeyOf: () => null, barsOf: () => hourly, summaryOf: () => summarizeBars(hourly), marketOf: () => null, listedAt: () => null };
    expect(quoteOf(lakeOnly, 'X@y')).toEqual({ price: 148, change: 24, changePct: (24 / 124) * 100 });
    // The same quote while the bars are still in the lake.
    expect(quoteOf({ ...lakeOnly, barsOf: () => null }, 'X@y')).toEqual(quoteOf(lakeOnly, 'X@y'));
  });

  it('takes price and reference from the same time', () => {
    const market = { symbol: 'SOLUSDT', venue: 'binance', price: 200, changePct: -0.35 } as LiveMarketInfo;
    const at = (listedAt: number | null): QuoteSource => ({ tap: noTap, liveKeyOf: () => null, barsOf: () => hourly, summaryOf: () => summarizeBars(hourly), marketOf: () => market, listedAt: () => listedAt });
    // Bars saved up to 49 h, the market list fetched two days later: the list's price with the list's change.
    const later = quoteOf(at(97 * HOUR), 'SOLUSDT@binance');
    expect(later.price).toBe(200);
    expect(later.changePct).toBeCloseTo(-0.35, 9);
    // The list is a day older than the bars: price and reference are the bars'.
    expect(quoteOf(at(25 * HOUR), 'SOLUSDT@binance')).toEqual({ price: 148, change: 24, changePct: (24 / 124) * 100 });
    // Read from the lake's summary it is the same.
    expect(quoteOf({ ...at(25 * HOUR), barsOf: () => null }, 'SOLUSDT@binance').price).toBe(148);
    // A list without a price says nothing.
    expect(quoteOf({ ...at(97 * HOUR), marketOf: () => ({ ...market, price: null, changePct: null }) }, 'SOLUSDT@binance').price).toBe(148);
  });

  it('formats prices and changes for the tabs', () => {
    expect(formatQuote(45123.5)).toBe('45,123.50');
    expect(formatQuote(1.23456)).toBe('1.2346');
    expect(formatQuote(0.000123456)).toBe('0.00012346');
    expect(formatQuote(null)).toBe('—');
    expect([97_000.03 - 97_000.01, 0.00001, 2, 0.5].map(formatSpread)).toEqual(['0.02', '0.00001', '2', '0.5']);
    expect(formatChangePct(-0.4)).toBe('−0.40%');
    expect(formatChangePct(1.234)).toBe('+1.23%');
  });
});

describe('performance', () => {
  // Daily closes from 2025-01-01 to 2026-03-15: close = 100 + day index.
  const start = Date.UTC(2025, 0, 1);
  const days = Math.round((Date.UTC(2026, 2, 15) - start) / DAY_MS) + 1;
  const daily = Array.from({ length: days }, (_, i) => bar(start + i * DAY_MS, 100 + i));
  const closeOn = (y: number, m: number, d: number) => 100 + Math.round((Date.UTC(y, m, d) - start) / DAY_MS);

  it('measures each period from the close of the bar open at its start', () => {
    const price = 600;
    const p = performance(daily, price);
    expect(p['1W']).toBeCloseTo(price / closeOn(2026, 2, 8) - 1, 12);
    expect(p['1M']).toBeCloseTo(price / closeOn(2026, 1, 15) - 1, 12);
    expect(p['3M']).toBeCloseTo(price / closeOn(2025, 11, 15) - 1, 12);
    expect(p['6M']).toBeCloseTo(price / closeOn(2025, 8, 15) - 1, 12);
    expect(p['1Y']).toBeCloseTo(price / closeOn(2025, 2, 15) - 1, 12);
    // YTD runs from the last close of 2025.
    expect(p.YTD).toBeCloseTo(price / closeOn(2025, 11, 31) - 1, 12);
  });

  it('leaves periods the bars do not reach as null', () => {
    const recent = daily.slice(-40);
    const p = performance(recent, 500);
    expect(p['1W']).not.toBeNull();
    expect(p['1M']).not.toBeNull();
    expect(p['3M']).toBeNull();
    expect(p['1Y']).toBeNull();
    expect(p.YTD).toBeNull();
    expect(performance([], 1)['1W']).toBeNull();
    expect(performance(daily, null)['1W']).toBeNull();
  });
});
