/**
 * REST history for the live feed: the initial backfill of the latest bars, older pages when the
 * chart scrolls past its first bar, and gap fills after a reconnect, merged without duplicates.
 *
 * Binance: `GET https://data-api.binance.vision/api/v3/klines` (1,000 rows a page; `endTime`
 * alone returns the newest rows up to it, `startTime` alone the oldest from it), and
 * `GET /api/v3/time` for the server clock. HTTP 429 and 418 carry `Retry-After` (seconds).
 * Hyperliquid: `POST https://api.hyperliquid.xyz/info` `candleSnapshot` over a time range (only
 * the newest 5,000 candles of a series exist); it has no time endpoint, so its snapshot windows
 * are widened by `HYPERLIQUID_CLOCK_SLACK_MS` for the local clock's error.
 */

import type { NormalizedBar } from '../primitives.ts';
import {
  BINANCE_DEPTH_LIMIT,
  BINANCE_KLINES_LIMIT,
  BINANCE_REST_BASE,
  binanceDepthUrl,
  binanceKlinesUrl,
  binanceTimeUrl,
  parseBinanceDepth,
  parseBinanceKlines,
  parseBinanceTime,
  type HistoryPage,
} from './binance.ts';
import type { SnapshotWindow } from './candles.ts';
import { HYPERLIQUID_CANDLES_PAGE, HYPERLIQUID_INFO_URL, hyperliquidCandleRequest, parseHyperliquidCandles } from './hyperliquid.ts';
import { bucketMs, bucketsBetween, nextBucketOpen } from './timeframes.ts';
import type { LiveDepth, LiveVenue } from './types.ts';

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<FetchResponseLike>;

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

/** The venue asked us to slow down (HTTP 429, or 418 after an IP ban). */
export class RateLimitedError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs: number,
  ) {
    super(`rate limited (HTTP ${status}); retry after ${Math.ceil(retryAfterMs / 1000)} s`);
    this.name = 'RateLimitedError';
  }
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
  ) {
    super(`HTTP ${status} from ${url}`);
    this.name = 'HttpError';
  }
}

/** A history page with the server-clock bracket of the moment it was taken. */
export interface TimedPage extends HistoryPage {
  window: SnapshotWindow;
}

export interface HistorySource {
  readonly venue: LiveVenue;
  /** Bars per request. */
  readonly pageLimit: number;
  /** Estimated server minus local clock, ms. */
  readonly clockOffsetMs: number;
  /** Measures the server clock where the venue offers it. */
  syncClock(): Promise<void>;
  /** The newest `limit` bars; the last may be forming. */
  latest(symbol: string, timeframe: string, limit?: number): Promise<TimedPage>;
  /** The newest `limit` bars opening before `beforeOpenMs`. */
  before(symbol: string, timeframe: string, beforeOpenMs: number, limit?: number): Promise<TimedPage>;
  /** The oldest `limit` bars opening at or after `fromOpenMs`. */
  from(symbol: string, timeframe: string, fromOpenMs: number, limit?: number): Promise<TimedPage>;
  /** A snapshot of the order book, for venues whose stream sends only changes (Binance). */
  depth?(symbol: string): Promise<{ depth: LiveDepth; limit: number }>;
}

function retryAfterMs(response: FetchResponseLike): number {
  const header = response.headers.get('Retry-After');
  const seconds = header === null ? Number.NaN : Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 60_000;
}

/** A request without an answer for this long failed (`fetch` itself waits for minutes). */
export const REQUEST_TIMEOUT_MS = 20_000;

export async function readJson(fetcher: FetchLike, url: string, init?: Parameters<FetchLike>[1]): Promise<unknown> {
  const response = await fetcher(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...init });
  if (response.status === 429 || response.status === 418) throw new RateLimitedError(response.status, retryAfterMs(response));
  if (!response.ok) throw new HttpError(response.status, url);
  return response.json();
}

export interface SourceOptions {
  fetch?: FetchLike;
  clock?: Clock;
  base?: string;
}

function defaultFetch(): FetchLike {
  const f = (globalThis as { fetch?: FetchLike }).fetch;
  if (f === undefined) throw new Error('no fetch available; pass one in the options');
  return f.bind(globalThis);
}

/** `/api/v3/time` requests per clock measurement (weight 1 each). */
export const CLOCK_SAMPLES = 4;

export class BinanceHistory implements HistorySource {
  readonly venue = 'binance' as const;
  readonly pageLimit = BINANCE_KLINES_LIMIT;
  clockOffsetMs = 0;
  /** Half the round trip of the clock measurement: the offset's error bound. */
  clockErrorMs = 1_000;
  private readonly fetcher: FetchLike;
  private readonly clock: Clock;
  private readonly base: string;

  constructor(options: SourceOptions = {}) {
    this.fetcher = options.fetch ?? defaultFetch();
    this.clock = options.clock ?? systemClock;
    this.base = options.base ?? BINANCE_REST_BASE;
  }

  /**
   * Asks `/api/v3/time` CLOCK_SAMPLES times in a row and keeps the sample with the shortest round
   * trip (as NTP does). The first request of a session also pays DNS, TCP and TLS set-up before
   * the server stamps its time, so on its own it puts the midpoint too early and overstates the
   * offset by up to half the handshake: trade ages on the Live pill read 300 ms high from Lisbon.
   */
  async syncClock(): Promise<void> {
    let best: { offset: number; half: number } | null = null;
    for (let i = 0; i < CLOCK_SAMPLES; i += 1) {
      const sent = this.clock.now();
      const serverTime = parseBinanceTime(await readJson(this.fetcher, binanceTimeUrl(this.base)));
      const half = (this.clock.now() - sent) / 2;
      if (best === null || half < best.half) best = { offset: serverTime - (sent + half), half };
    }
    if (best === null) return;
    this.clockOffsetMs = best.offset;
    this.clockErrorMs = best.half;
  }

  private async page(symbol: string, interval: string, query: { startTime?: number; endTime?: number; limit: number }): Promise<TimedPage> {
    const url = binanceKlinesUrl({ symbol, interval, ...query }, this.base);
    const sent = this.clock.now();
    const rows = await readJson(this.fetcher, url);
    const received = this.clock.now();
    const window = { fromMs: sent + this.clockOffsetMs - this.clockErrorMs, toMs: received + this.clockOffsetMs + this.clockErrorMs };
    return { ...parseBinanceKlines(rows, symbol, interval, received + this.clockOffsetMs), window };
  }

  latest(symbol: string, timeframe: string, limit = this.pageLimit): Promise<TimedPage> {
    return this.page(symbol, timeframe, { limit });
  }

  before(symbol: string, timeframe: string, beforeOpenMs: number, limit = this.pageLimit): Promise<TimedPage> {
    return this.page(symbol, timeframe, { endTime: beforeOpenMs - 1, limit });
  }

  from(symbol: string, timeframe: string, fromOpenMs: number, limit = this.pageLimit): Promise<TimedPage> {
    return this.page(symbol, timeframe, { startTime: fromOpenMs, limit });
  }

  async depth(symbol: string): Promise<{ depth: LiveDepth; limit: number }> {
    // Stamped when asked for, never later than the updates that follow it.
    const sent = this.clock.now() + this.clockOffsetMs;
    const body = await readJson(this.fetcher, binanceDepthUrl(symbol, BINANCE_DEPTH_LIMIT, this.base));
    return { depth: parseBinanceDepth(body, symbol, sent), limit: BINANCE_DEPTH_LIMIT };
  }
}

/** Local clock error assumed for Hyperliquid snapshot windows (it publishes no server time). */
export const HYPERLIQUID_CLOCK_SLACK_MS = 2_000;

export class HyperliquidHistory implements HistorySource {
  readonly venue = 'hyperliquid' as const;
  readonly pageLimit = HYPERLIQUID_CANDLES_PAGE;
  readonly clockOffsetMs = 0;
  private readonly fetcher: FetchLike;
  private readonly clock: Clock;
  private readonly url: string;

  constructor(options: SourceOptions = {}) {
    this.fetcher = options.fetch ?? defaultFetch();
    this.clock = options.clock ?? systemClock;
    this.url = options.base ?? HYPERLIQUID_INFO_URL;
  }

  async syncClock(): Promise<void> {
    // Hyperliquid publishes no server time; windows carry HYPERLIQUID_CLOCK_SLACK_MS instead.
  }

  private span(timeframe: string, bars: number): number {
    return (bucketMs(timeframe) ?? 31 * 86_400_000) * bars;
  }

  private async range(coin: string, interval: string, startTime: number, endTime: number): Promise<TimedPage> {
    const sent = this.clock.now();
    const body = JSON.stringify(hyperliquidCandleRequest(coin, interval, startTime, endTime));
    const rows = await readJson(this.fetcher, this.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    const received = this.clock.now();
    const page = parseHyperliquidCandles(rows, coin, interval, received);
    return { ...page, window: { fromMs: sent - HYPERLIQUID_CLOCK_SLACK_MS, toMs: received + HYPERLIQUID_CLOCK_SLACK_MS } };
  }

  async latest(symbol: string, timeframe: string, limit = this.pageLimit): Promise<TimedPage> {
    const now = this.clock.now();
    const page = await this.range(symbol, timeframe, now - this.span(timeframe, limit), now);
    return { ...page, bars: page.bars.slice(-limit) };
  }

  async before(symbol: string, timeframe: string, beforeOpenMs: number, limit = this.pageLimit): Promise<TimedPage> {
    const end = beforeOpenMs - 1;
    const page = await this.range(symbol, timeframe, end - this.span(timeframe, limit), end);
    const bars = page.bars.filter((b) => b.ts_open < beforeOpenMs).slice(-limit);
    return { bars, forming: null, window: page.window };
  }

  async from(symbol: string, timeframe: string, fromOpenMs: number, limit = this.pageLimit): Promise<TimedPage> {
    const page = await this.range(symbol, timeframe, fromOpenMs, fromOpenMs + this.span(timeframe, limit) - 1);
    const bars = page.bars.filter((b) => b.ts_open >= fromOpenMs).slice(0, limit);
    return { bars, forming: bars.some((b) => b.ts_open === page.forming) ? page.forming : null, window: page.window };
  }
}

/** Sorted, de-duplicated union of two bar series of one market; `incoming` wins on equal opens. */
export function mergeBars(existing: readonly NormalizedBar[], incoming: readonly NormalizedBar[]): NormalizedBar[] {
  if (incoming.length === 0) return [...existing];
  if (existing.length === 0) return dedupeSorted(incoming);
  const sortedIn = dedupeSorted(incoming);
  const firstIn = sortedIn[0] as NormalizedBar;
  const lastIn = sortedIn[sortedIn.length - 1] as NormalizedBar;
  const firstEx = existing[0] as NormalizedBar;
  const lastEx = existing[existing.length - 1] as NormalizedBar;
  if (firstIn.ts_open > lastEx.ts_open) return [...existing, ...sortedIn];
  if (lastIn.ts_open < firstEx.ts_open) return [...sortedIn, ...existing];
  const byOpen = new Map<number, NormalizedBar>();
  for (const b of existing) byOpen.set(b.ts_open, b);
  for (const b of sortedIn) byOpen.set(b.ts_open, b);
  return [...byOpen.values()].sort((a, b) => a.ts_open - b.ts_open);
}

/** Missing buckets between two bars a series holds: none exist strictly between the two opens. */
export interface BarHole {
  /** Open of the bar before the hole. */
  afterOpenMs: number;
  /** Open of the bar after it. */
  beforeOpenMs: number;
  /** Buckets missing. */
  missing: number;
}

/**
 * The newest hole in a sorted series: two neighbouring bars more than one bucket apart. Crypto
 * venues trade around the clock, so a hole means bars the series never fetched, such as cached
 * lake bars that end hours before the first REST page starts.
 */
export function newestHole(bars: readonly NormalizedBar[], timeframe: string): BarHole | null {
  for (let i = bars.length - 1; i > 0; i -= 1) {
    const before = (bars[i] as NormalizedBar).ts_open;
    const after = (bars[i - 1] as NormalizedBar).ts_open;
    const next = nextBucketOpen(timeframe, after);
    if (before > next) return { afterOpenMs: after, beforeOpenMs: before, missing: bucketsBetween(timeframe, next, before) };
  }
  return null;
}

function dedupeSorted(bars: readonly NormalizedBar[]): NormalizedBar[] {
  const byOpen = new Map<number, NormalizedBar>();
  for (const b of bars) byOpen.set(b.ts_open, b);
  return [...byOpen.values()].sort((a, b) => a.ts_open - b.ts_open);
}

export interface GapFill {
  /** Closed and forming bars from `fromOpenMs` on, oldest first. */
  bars: NormalizedBar[];
  forming: number | null;
  window: SnapshotWindow;
  /**
   * The gap was longer than `maxPages` pages: `bars` holds the newest page only, and the series
   * before it should be dropped from memory (the lake keeps it).
   */
  reset: boolean;
  requests: number;
}

/**
 * Fills the bars from `fromOpenMs` (normally the newest closed bar, refreshed too) up to now,
 * page by page. A gap longer than `maxPages` pages fetches only the newest page and reports
 * `reset`.
 */
export async function fillGap(source: HistorySource, symbol: string, timeframe: string, fromOpenMs: number, nowServerMs: number, maxPages = 20): Promise<GapFill> {
  const missing = bucketsBetween(timeframe, fromOpenMs, nowServerMs) + 1;
  if (missing > maxPages * source.pageLimit) {
    const page = await source.latest(symbol, timeframe);
    return { bars: page.bars, forming: page.forming, window: page.window, reset: true, requests: 1 };
  }
  let bars: NormalizedBar[] = [];
  let forming: number | null = null;
  let window: SnapshotWindow = { fromMs: nowServerMs, toMs: nowServerMs };
  let start = fromOpenMs;
  let requests = 0;
  for (let i = 0; i < maxPages; i += 1) {
    const page = await source.from(symbol, timeframe, start, source.pageLimit);
    requests += 1;
    bars = mergeBars(bars, page.bars);
    window = page.window;
    forming = page.forming;
    const last = page.bars.at(-1);
    if (last === undefined || page.forming !== null || page.bars.length < source.pageLimit) break;
    start = nextBucketOpen(timeframe, last.ts_open);
    if (start > nowServerMs) break;
  }
  return { bars, forming, window, reset: false, requests };
}
