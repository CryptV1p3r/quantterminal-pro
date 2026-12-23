/**
 * Quotes for the tab strip, the watchlist and the symbol inspector, from what the workstation
 * already has: live ticks for a streaming series, the venue's 24 h market list for a live
 * market, and the lake for everything else: a series' bars when they are in memory, or what the
 * lake reported about it. Nothing here fetches.
 */

import { timeframeDurationMs, type BarSeriesSummary, type NormalizedBar } from '@quantterminal/sdk';
import type { LiveMarketInfo } from '@quantterminal/sdk/live';
import { createContext, useContext, useEffect, useState } from 'react';

import type { LiveTap } from '../live/store.ts';

export const DAY_MS = 86_400_000;

/** The last price and the change over 24 hours (or since the previous daily bar). */
export interface Quote {
  price: number | null;
  change: number | null;
  changePct: number | null;
}

export const NO_QUOTE: Quote = { price: null, change: null, changePct: null };

/** Where quotes come from: provided once by the workstation. */
export interface QuoteSource {
  tap: LiveTap;
  /** A streaming series of `symbol@venue`, such as `BTCUSDT@binance 1m`. */
  liveKeyOf(instrument: string): string | null;
  /** The finest loaded bars of `symbol@venue`. */
  barsOf(instrument: string): readonly NormalizedBar[] | null;
  /** What the finest series of `symbol@venue` covers, its bars loaded or not. */
  summaryOf(instrument: string): BarSeriesSummary | null;
  /** The venue's 24 h market row of a live market. */
  marketOf(instrument: string): LiveMarketInfo | null;
  /** When the market list of a venue was fetched, epoch ms. */
  listedAt(venue: string): number | null;
}

const EMPTY_TAP: LiveTap = { latest: () => null, subscribe: () => () => undefined };
export const QuoteContext = createContext<QuoteSource>({ tap: EMPTY_TAP, liveKeyOf: () => null, barsOf: () => null, summaryOf: () => null, marketOf: () => null, listedAt: () => null });

/** Index of the last bar opening at or before `time` (bars sorted by `ts_open`), or -1. */
function lastAtOrBefore(bars: readonly NormalizedBar[], time: number): number {
  let lo = 0;
  let hi = bars.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((bars[mid]?.ts_open ?? Number.POSITIVE_INFINITY) <= time) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/**
 * The close 24 hours before the newest bar: the close of the last bar that opened at least a
 * day before it (the previous bar on daily and longer timeframes). `null` when the bars span
 * less than that.
 */
export function referenceClose(bars: readonly NormalizedBar[], newest: NormalizedBar | null = bars.at(-1) ?? null): number | null {
  if (newest === null || bars.length === 0) return null;
  const at = lastAtOrBefore(bars, newest.ts_open - DAY_MS);
  if (at < 0) return null;
  const bar = bars[at];
  // On daily bars the bar a day back is the previous one, which is the reference.
  return bar === undefined || bar.ts_open === newest.ts_open ? null : bar.close;
}

/** Low and high over `spanMs` up to the newest bar, and the span the bars actually cover. */
export function spanRange(bars: readonly NormalizedBar[], spanMs: number): { low: number; high: number; coveredMs: number } | null {
  const newest = bars.at(-1);
  if (newest === undefined) return null;
  let low = Number.POSITIVE_INFINITY;
  let high = Number.NEGATIVE_INFINITY;
  let first = newest.ts_open;
  for (let i = bars.length - 1; i >= 0; i -= 1) {
    const bar = bars[i];
    if (bar === undefined || bar.ts_open < newest.ts_open - spanMs) break;
    low = Math.min(low, bar.low);
    high = Math.max(high, bar.high);
    first = bar.ts_open;
  }
  return { low, high, coveredMs: newest.ts_open - first };
}

export const PERFORMANCE_PERIODS = ['1W', '1M', '3M', '6M', 'YTD', '1Y'] as const;
export type PerformancePeriod = (typeof PERFORMANCE_PERIODS)[number];

/** Where a period starts, counted back from `ms` in UTC calendar terms. */
function periodStart(period: PerformancePeriod, ms: number): number {
  const d = new Date(ms);
  switch (period) {
    case '1W':
      return ms - 7 * DAY_MS;
    case 'YTD':
      return Date.UTC(d.getUTCFullYear(), 0, 1);
    default: {
      const months = period === '1M' ? 1 : period === '3M' ? 3 : period === '6M' ? 6 : 12;
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - months, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes());
    }
  }
}

/**
 * Change over each period: `price / reference − 1`, where the reference is the close of the
 * bar open at the period's start (counted back from the newest bar), and for YTD the last close
 * before 1 January UTC. `null` where the bars do not reach back to the start.
 */
export function performance(bars: readonly NormalizedBar[], price: number | null): Record<PerformancePeriod, number | null> {
  const out = { '1W': null, '1M': null, '3M': null, '6M': null, YTD: null, '1Y': null } as Record<PerformancePeriod, number | null>;
  const newest = bars.at(-1);
  if (newest === undefined || price === null) return out;
  for (const period of PERFORMANCE_PERIODS) {
    const start = periodStart(period, newest.ts_open);
    const i = lastAtOrBefore(bars, period === 'YTD' ? start - 1 : start);
    const reference = i < 0 ? null : bars[i]?.close;
    if (reference !== undefined && reference !== null && reference !== 0) out[period] = price / reference - 1;
  }
  return out;
}

/** A market list this much older than a price no longer says what the price was a day before. */
const LIST_STALE_MS = 30 * 60_000;

const closesAt = (openMs: number, timeframe: string): number => openMs + (timeframeDurationMs(timeframe) ?? 0);

/**
 * The quote of `instrument`: a live tick, or the newer of the venue's market list and the stored
 * bars. Price and 24 h reference come from the same time, so an old bar is never compared with
 * today's market.
 */
export function quoteOf(source: QuoteSource, instrument: string): Quote {
  const key = source.liveKeyOf(instrument);
  const tick = key === null ? null : source.tap.latest(key);
  const market = source.marketOf(instrument);
  const bars = source.barsOf(instrument);
  const summary = bars === null ? source.summaryOf(instrument) : null;
  const newest = bars?.at(-1) ?? null;
  const storedAt = newest !== null ? closesAt(newest.ts_open, newest.timeframe) : summary !== null ? closesAt(summary.lastMs, summary.timeframe) : null;
  const listedAt = market === null || market.price === null ? null : source.listedAt(market.venue);
  const listed = tick === null && listedAt !== null && (storedAt === null || listedAt >= storedAt);
  const price = tick?.close ?? (listed ? market?.price : null) ?? newest?.close ?? summary?.lastClose ?? market?.price ?? null;
  const at = tick !== null ? tick.ts_open : listed ? listedAt : storedAt;
  // The close a day back: the market list's when it is of the same time, else the lake's.
  const fromList = market !== null && market.price !== null && market.changePct !== null && market.changePct > -100 ? market.price / (1 + market.changePct / 100) : null;
  const fromBars = bars === null ? (summary?.day.referenceClose ?? null) : referenceClose(bars, tick !== null && (newest?.ts_open ?? 0) <= tick.ts_open ? tick : newest);
  const sameTime = listed || at === null || (listedAt !== null && at - listedAt < LIST_STALE_MS);
  const reference = sameTime ? (fromList ?? fromBars) : (fromBars ?? fromList);
  if (price === null || reference === null || reference === 0) return { price, change: null, changePct: null };
  return { price, change: price - reference, changePct: ((price - reference) / Math.abs(reference)) * 100 };
}

/** Quote changes are shown at most this often. */
const QUOTE_REFRESH_MS = 250;

/** A quote that follows live ticks (at most four times a second). */
export function useQuote(instrument: string | null): Quote {
  const source = useContext(QuoteContext);
  const [quote, setQuote] = useState<Quote>(() => (instrument === null ? NO_QUOTE : quoteOf(source, instrument)));
  useEffect(() => {
    if (instrument === null) {
      setQuote(NO_QUOTE);
      return undefined;
    }
    setQuote(quoteOf(source, instrument));
    const key = source.liveKeyOf(instrument);
    if (key === null) return undefined;
    let timer = 0;
    const unsubscribe = source.tap.subscribe(key, () => {
      if (timer !== 0) return;
      timer = window.setTimeout(() => {
        timer = 0;
        setQuote(quoteOf(source, instrument));
      }, QUOTE_REFRESH_MS);
    });
    return () => {
      unsubscribe();
      window.clearTimeout(timer);
    };
  }, [source, instrument]);
  return quote;
}

/** `12,345.67` with as many decimals as the price needs (at least two, at most eight). */
export function formatQuote(price: number | null, decimals?: number): string {
  if (price === null || !Number.isFinite(price)) return '—';
  const d = decimals ?? quoteDecimals(price);
  return price.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}

/** The distance between bid and ask, `0.01` or `0.00001`, without the zeros a price is padded with. */
export function formatSpread(spread: number): string {
  return formatQuote(spread).replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1');
}

/** Decimals {@link formatQuote} writes `price` with. */
export function quoteDecimals(price: number): number {
  const abs = Math.abs(price);
  return abs >= 1000 ? 2 : abs >= 1 ? Math.min(4, Math.max(2, fractionDigits(price))) : abs >= 0.01 ? 5 : 8;
}

/** `+12.30` / `−0.0042`: a price change with the decimals of the price it changed. */
export function formatChange(change: number | null, price: number | null): string {
  if (change === null || !Number.isFinite(change)) return '';
  const d = price === null || !Number.isFinite(price) ? undefined : quoteDecimals(price);
  return `${change > 0 ? '+' : change < 0 ? '−' : ''}${formatQuote(Math.abs(change), d)}`;
}

function fractionDigits(value: number): number {
  const text = String(value);
  const dot = text.indexOf('.');
  return dot < 0 || text.includes('e') ? 0 : text.length - dot - 1;
}

/** `+1.23%`, `−0.40%` with a real minus sign. */
export function formatChangePct(pct: number | null): string {
  if (pct === null || !Number.isFinite(pct)) return '';
  const sign = pct > 0 ? '+' : pct < 0 ? '−' : '';
  return `${sign}${Math.abs(pct).toFixed(2)}%`;
}

/** Tailwind text colour of a change. */
export const toneOf = (value: number | null): string => (value === null || value === 0 ? 'text-ink-muted' : value > 0 ? 'text-up' : 'text-down');
