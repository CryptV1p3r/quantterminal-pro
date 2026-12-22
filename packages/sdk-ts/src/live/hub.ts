/**
 * The live feed of a workstation: one hub per page (or process) owning the venue connections,
 * a candle builder per (venue, symbol, timeframe) on screen, a book per market with a DOM
 * ladder, and the REST history around them.
 *
 * - `setWants` declares what is on screen; the hub subscribes the union of streams (trades,
 *   best bid/ask, klines per timeframe, depth where a book is wanted) and fetches the latest
 *   bars of every new series over REST.
 * - Trades tick the forming bars; klines reconcile and close them (`candles.ts`). Closed bars
 *   come out as `final` updates for the caller to persist.
 * - After a socket failure the hub fills the gap over REST from the newest closed bar of every
 *   series of that venue. Buckets that never got their closing kline (a close that fell between
 *   the backfill and the subscription, or a Hyperliquid bucket finalized on roll) are confirmed
 *   from REST too. A backfill or a fill that fails is asked for again with growing waits, from the
 *   oldest bar still owed, so one lost request never leaves a hole in the chart or the lake.
 * - Each trade comes out once: sockets that overlap during a rotation, and the recent trades
 *   Hyperliquid replays on every subscription, would otherwise count twice in the CVD.
 * - A market with a book on screen gets all of it: on Binance every depth change over a REST
 *   snapshot of 5,000 levels a side, taken again when an update is missing, after a reconnect and
 *   when the price nears the end of what the snapshot covered; on Hyperliquid the 20 levels of the
 *   `l2` diff stream, subscribed again when a diff does not fit. `book()` reads it at any moment.
 * - `loadOlder` pages backward through REST history when the chart scrolls past its first bar.
 * - `stitch` fills a hole between bars the caller already holds and the first REST page (cached
 *   lake bars from an earlier session end hours before the newest 1,000 bars start).
 * - Latency: Binance events carry their server time and the hub measures the server clock
 *   (`/api/v3/time`), so it reports the smoothed age of trade events on arrival; Hyperliquid
 *   publishes no server clock, so it reports the ping round trip.
 */

import { BinanceHistory, fillGap, HttpError, HyperliquidHistory, mergeBars, RateLimitedError, type HistorySource } from './backfill.ts';
import { binanceStreams, type BinanceTradeStream } from './binance.ts';
import { BookState, type LiveBookView } from './book.ts';
import { CandleBuilder, RecentIds, type BarUpdate } from './candles.ts';
import { backoffDelay, binanceProtocol, ConnectionPool, hyperliquidProtocol, systemTimers, type ConnectionState, type ConnectionStatus, type SocketFactory, type Timers, type VenueProtocol } from './connection.ts';
import { HYPERLIQUID_L2_LEVELS, hyperliquidStreams } from './hyperliquid.ts';
import { nextBucketOpen } from './timeframes.ts';
import { LIVE_VENUES, type BookLevel, type BookRow, type LiveEvent, type LiveTrade, type LiveVenue } from './types.ts';
import type { NormalizedBar } from '../primitives.ts';

export interface LiveWant {
  venue: LiveVenue;
  symbol: string;
  timeframes: readonly string[];
  /** Stream the order book (without it, only the best bid and ask). */
  book?: boolean;
}

export type HistoryReason = 'initial' | 'older' | 'gap' | 'confirm' | 'reset';

export interface HistoryUpdate {
  reason: HistoryReason;
  /** Oldest first; the bar opening at `forming` (if any) has not closed. */
  bars: NormalizedBar[];
  forming: number | null;
}

export interface LiveVenueStatus {
  venue: LiveVenue;
  state: ConnectionState;
  latencyMs: number | null;
  latencyKind: 'event-age' | 'rtt';
  connections: number;
  streams: number;
  reconnects: number;
  rotations: number;
  parseErrors: number;
  lastError: string | null;
  nextAttemptMs: number | null;
}

export interface LiveHubEvents {
  history?(key: string, update: HistoryUpdate): void;
  bars?(key: string, updates: BarUpdate[]): void;
  trades?(venue: LiveVenue, symbol: string, trades: LiveTrade[]): void;
  book?(venue: LiveVenue, symbol: string, rows: BookRow[], top: { bid: BookLevel | null; ask: BookLevel | null }): void;
  status?(status: LiveVenueStatus): void;
  error?(message: string): void;
}

export interface LiveHubOptions {
  sockets: SocketFactory;
  history?: Partial<Record<LiveVenue, HistorySource>>;
  protocols?: Partial<Record<LiveVenue, VenueProtocol>>;
  timers?: Timers;
  random?: () => number;
  binanceTrades?: BinanceTradeStream;
  /** Bars fetched when a series appears (default 1,000, the Binance page). */
  initialBars?: number;
  /** Pages a gap fill may take before it resets the series (default 20). */
  maxGapPages?: number;
  /** Delay before a bucket closed without its final candle is confirmed over REST (default 1.5 s). */
  confirmDelayMs?: number;
  backoffBaseMs?: number;
  backoffCapMs?: number;
}

/** How long the first connection waits for the server clock before it goes ahead without it. */
const CLOCK_SYNC_WAIT_MS = 5_000;
/** Waits before a failed backfill or gap fill is tried again: doubling, with jitter. */
const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 60_000;

/** A new book waits this long for its first depth change before it asks for the snapshot. */
const BOOK_FIRST_DIFF_MS = 1_500;
/**
 * A snapshot that did not meet the stream is asked for again after this, doubling: each costs 250 of
 * the 6,000 request weight Binance grants a minute. A book that broke within `BOOK_SETTLED_MS` of
 * loading waits the same way. A broken `l2` subscription is renewed at most every `BOOK_RENEW_MS`.
 */
const BOOK_RETRY_MS = 1_000;
const BOOK_SETTLED_MS = 10_000;
const BOOK_RENEW_MS = 5_000;
/** A book running out of known levels takes a new snapshot at most this often. */
const BOOK_EXTEND_MS = 30_000;

/** The venue refuses the request itself (an unknown symbol): asking again cannot help. */
function refused(error: unknown): boolean {
  return error instanceof HttpError && error.status >= 400 && error.status < 500 && error.status !== 408;
}

/** Series key, the same `symbol@venue timeframe` the web workspace uses. */
export function liveKey(venue: LiveVenue, symbol: string, timeframe: string): string {
  return `${symbol}@${venue} ${timeframe}`;
}

function marketKey(venue: LiveVenue, symbol: string): string {
  return `${venue}:${symbol}`;
}

const SEVERITY: Record<ConnectionState, number> = { stopped: 0, idle: 1, live: 2, connecting: 3, reconnecting: 4, offline: 5 };

interface Series {
  key: string;
  venue: LiveVenue;
  symbol: string;
  timeframe: string;
  builder: CandleBuilder;
  oldest: number | null;
  exhausted: boolean;
  initial: 'pending' | 'loading' | 'done';
  /** Bars to fetch again, from this open on: a gap after a reconnect or an unconfirmed close. */
  owed: { from: number; reason: 'gap' | 'confirm' } | null;
  filling: boolean;
  /** Requests failed in a row, and the timer of the next one. */
  failures: number;
  retry: unknown;
}

/** The book of one market and, while it is on screen, what keeps its depth in sequence. */
interface BookFeed {
  venue: LiveVenue;
  symbol: string;
  state: BookState;
  wanted: boolean;
  loading: boolean;
  /** When the depth was last loaded, and how often in a row that has failed since it last held. */
  loadedMs: number;
  failures: number;
  timer: unknown;
  /** The timer is a wait after a failure, which new messages must not cut short. */
  waiting: boolean;
}

export class LiveHub {
  private readonly events: LiveHubEvents;
  private readonly timers: Timers;
  private readonly sources: Record<LiveVenue, HistorySource>;
  private readonly pools: Record<LiveVenue, ConnectionPool>;
  private readonly binanceTrades: BinanceTradeStream;
  private readonly initialBars: number;
  private readonly maxGapPages: number;
  private readonly confirmDelayMs: number;
  private readonly random: () => number;
  private readonly series = new Map<string, Series>();
  private readonly books = new Map<string, BookFeed>();
  private readonly tradeIds = new Map<string, RecentIds>();
  private wants: LiveWant[] = [];
  /** Hyperliquid's book stream: `l2`, or the fast `l2Book` once the venue refused `l2`. */
  private hyperliquidBook: 'l2' | 'l2Book' = 'l2';
  private latency: Record<LiveVenue, number | null> = { binance: null, hyperliquid: null };
  private started = false;
  /** The first clock sync has finished (or timed out): REST windows and stream times use it. */
  private ready = false;
  private online = true;
  private clockTimer: unknown = null;

  constructor(options: LiveHubOptions, events: LiveHubEvents = {}) {
    this.events = events;
    this.timers = options.timers ?? systemTimers;
    this.binanceTrades = options.binanceTrades ?? 'aggTrade';
    this.initialBars = options.initialBars ?? 1000;
    this.maxGapPages = options.maxGapPages ?? 20;
    this.confirmDelayMs = options.confirmDelayMs ?? 1_500;
    this.random = options.random ?? Math.random;
    const binanceSource = options.history?.binance ?? new BinanceHistory();
    this.sources = { binance: binanceSource, hyperliquid: options.history?.hyperliquid ?? new HyperliquidHistory() };
    const protocols: Record<LiveVenue, VenueProtocol> = {
      binance: options.protocols?.binance ?? binanceProtocol({ clockOffsetMs: () => binanceSource.clockOffsetMs }),
      hyperliquid: options.protocols?.hyperliquid ?? hyperliquidProtocol(),
    };
    const connectionOptions = {
      timers: this.timers,
      ...(options.random === undefined ? {} : { random: options.random }),
      ...(options.backoffBaseMs === undefined ? {} : { backoffBaseMs: options.backoffBaseMs }),
      ...(options.backoffCapMs === undefined ? {} : { backoffCapMs: options.backoffCapMs }),
    };
    const pool = (venue: LiveVenue): ConnectionPool =>
      new ConnectionPool(
        protocols[venue],
        options.sockets,
        {
          event: (e) => this.onEvent(venue, e),
          status: () => this.emitStatus(venue),
          opened: (gap) => this.onOpened(venue, gap),
        },
        connectionOptions,
      );
    this.pools = { binance: pool('binance'), hyperliquid: pool('hyperliquid') };
  }

  /** What is on screen. Starts the feed on first call. */
  setWants(wants: readonly LiveWant[]): void {
    this.wants = wants.map((w) => ({ ...w, timeframes: [...new Set(w.timeframes)] }));
    const keep = new Set<string>();
    const keepBooks = new Set<string>();
    for (const w of this.wants) {
      for (const tf of w.timeframes) {
        const key = liveKey(w.venue, w.symbol, tf);
        keep.add(key);
        if (!this.series.has(key)) {
          this.series.set(key, {
            key,
            venue: w.venue,
            symbol: w.symbol,
            timeframe: tf,
            builder: new CandleBuilder({ venue: w.venue, symbol: w.symbol, timeframe: tf, finalizeOnRoll: w.venue === 'hyperliquid' }),
            oldest: null,
            exhausted: false,
            initial: 'pending',
            owed: null,
            filling: false,
            failures: 0,
            retry: null,
          });
        }
      }
      // Every market keeps a book: best bid/ask always streams, depth only where a ladder wants it.
      const mk = marketKey(w.venue, w.symbol);
      keepBooks.add(mk);
      if (!this.books.has(mk)) this.books.set(mk, { venue: w.venue, symbol: w.symbol, state: new BookState(w.venue, w.symbol), wanted: false, loading: false, loadedMs: -Infinity, failures: 0, timer: null, waiting: false });
      if (!this.tradeIds.has(mk)) this.tradeIds.set(mk, new RecentIds());
    }
    for (const [key, s] of [...this.series]) {
      if (keep.has(key)) continue;
      this.clearRetry(s);
      this.series.delete(key);
    }
    for (const [mk, feed] of [...this.books]) {
      const wanted = this.wants.some((w) => w.book === true && marketKey(w.venue, w.symbol) === mk);
      if (wanted !== feed.wanted) this.wantBook(feed, wanted);
      if (keepBooks.has(mk)) continue;
      this.books.delete(mk);
      this.tradeIds.delete(mk);
    }
    for (const venue of LIVE_VENUES) this.pools[venue].setStreams(this.streamsOf(venue));
    if (!this.started) this.start();
    else this.loadInitial();
  }

  private streamsOf(venue: LiveVenue): string[] {
    const streams = new Set<string>();
    const bySymbol = new Map<string, { timeframes: Set<string>; book: boolean }>();
    for (const w of this.wants) {
      if (w.venue !== venue) continue;
      const entry = bySymbol.get(w.symbol) ?? { timeframes: new Set<string>(), book: false };
      for (const tf of w.timeframes) entry.timeframes.add(tf);
      entry.book ||= w.book ?? false;
      bySymbol.set(w.symbol, entry);
    }
    for (const [symbol, { timeframes, book }] of bySymbol) {
      const list =
        venue === 'binance'
          ? binanceStreams(symbol, { trades: this.binanceTrades, timeframes: [...timeframes], bookTicker: true, depth: book })
          : hyperliquidStreams(symbol, { timeframes: [...timeframes], bbo: true, book: book && this.hyperliquidBook });
      for (const s of list) streams.add(s);
    }
    return [...streams];
  }

  /**
   * Measures the server clocks first, then connects and backfills: event times without a server
   * timestamp (Binance book tickers and depth) and the REST snapshot windows are on the server's
   * clock, so nothing is stamped before the offset is known (at most `CLOCK_SYNC_WAIT_MS`).
   */
  private start(): void {
    this.started = true;
    for (const venue of LIVE_VENUES) this.pools[venue].setNetwork(this.online);
    let waited: unknown = null;
    const go = () => {
      if (waited !== null) this.timers.clearTimeout(waited);
      waited = null;
      if (!this.started || this.ready) return;
      this.ready = true;
      for (const venue of LIVE_VENUES) this.pools[venue].start();
      this.loadInitial();
      for (const feed of this.books.values()) if (feed.wanted) this.firstSnapshot(feed);
    };
    waited = this.timers.setTimeout(go, CLOCK_SYNC_WAIT_MS);
    void this.syncClocks().finally(go);
  }

  private async syncClocks(): Promise<void> {
    for (const venue of LIVE_VENUES) {
      if (!this.wants.some((w) => w.venue === venue)) continue;
      try {
        await this.sources[venue].syncClock();
      } catch (error) {
        this.events.error?.(`${venue} clock: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (this.started) this.clockTimer = this.timers.setTimeout(() => void this.syncClocks(), 30 * 60_000);
  }

  stop(): void {
    this.started = false;
    this.ready = false;
    if (this.clockTimer !== null) this.timers.clearTimeout(this.clockTimer);
    this.clockTimer = null;
    for (const venue of LIVE_VENUES) this.pools[venue].stop();
    for (const s of this.series.values()) this.clearRetry(s);
    for (const feed of this.books.values()) this.wantBook(feed, false);
    this.series.clear();
    this.books.clear();
    this.tradeIds.clear();
    this.wants = [];
  }

  setNetwork(online: boolean): void {
    this.online = online;
    for (const venue of LIVE_VENUES) this.pools[venue].setNetwork(online);
    if (!online || !this.started) return;
    this.loadInitial();
    for (const s of this.series.values()) void this.fill(s);
  }

  venueStatus(venue: LiveVenue): LiveVenueStatus {
    const statuses: ConnectionStatus[] = this.pools[venue].statuses();
    let state: ConnectionState = this.started ? 'idle' : 'stopped';
    for (const s of statuses) if (SEVERITY[s.state] > SEVERITY[state]) state = s.state;
    const rtt = statuses.map((s) => s.rttMs).find((r) => r !== null) ?? null;
    return {
      venue,
      state,
      latencyMs: venue === 'binance' ? this.latency.binance : rtt,
      latencyKind: venue === 'binance' ? 'event-age' : 'rtt',
      connections: statuses.length,
      streams: statuses.reduce((n, s) => n + s.streams, 0),
      reconnects: statuses.reduce((n, s) => n + s.reconnects, 0),
      rotations: statuses.reduce((n, s) => n + s.rotations, 0),
      parseErrors: statuses.reduce((n, s) => n + s.parseErrors, 0),
      lastError: statuses.map((s) => s.lastError).find((e) => e !== null) ?? null,
      nextAttemptMs: statuses.map((s) => s.nextAttemptMs).find((t) => t !== null) ?? null,
    };
  }

  private emitStatus(venue: LiveVenue): void {
    this.events.status?.(this.venueStatus(venue));
  }

  /** The forming bar of a series, if one is open. */
  forming(key: string): NormalizedBar | null {
    return this.series.get(key)?.builder.forming() ?? null;
  }

  private async withRetry<T>(venue: LiveVenue, run: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await run();
      } catch (error) {
        if (!(error instanceof RateLimitedError) || attempt >= 2) throw error;
        this.events.error?.(`${venue}: ${error.message}`);
        await new Promise<void>((resolve) => this.timers.setTimeout(resolve, error.retryAfterMs));
      }
    }
  }

  private loadInitial(): void {
    if (!this.ready) return;
    for (const s of this.series.values()) {
      if (s.initial !== 'pending') continue;
      s.initial = 'loading';
      void this.initialFor(s);
    }
  }

  private async initialFor(s: Series): Promise<void> {
    try {
      const page = await this.withRetry(s.venue, () => this.sources[s.venue].latest(s.symbol, s.timeframe, this.initialBars));
      if (this.series.get(s.key) !== s) return;
      s.initial = 'done';
      s.failures = 0;
      this.clearRetry(s);
      s.oldest = page.bars[0]?.ts_open ?? null;
      s.exhausted = page.bars.length === 0;
      const updates = s.builder.applyHistory(page, page.window);
      this.events.history?.(s.key, { reason: 'initial', bars: page.bars, forming: page.forming });
      if (updates.length > 0) this.events.bars?.(s.key, updates);
    } catch (error) {
      s.initial = 'pending';
      this.events.error?.(`${s.key} history: ${error instanceof Error ? error.message : String(error)}`);
      if (!refused(error)) this.retryLater(s, () => this.loadInitial());
    }
  }

  /** Fetches the page before the oldest bar of a series; resolves to the bars added. */
  async loadOlder(key: string, beforeMs?: number): Promise<number> {
    const s = this.series.get(key);
    if (s === undefined || s.exhausted || s.oldest === null) return 0;
    // The caller may already hold older bars (a cached lake): page from the oldest of both.
    const before = beforeMs === undefined ? s.oldest : Math.min(s.oldest, beforeMs);
    const page = await this.withRetry(s.venue, () => this.sources[s.venue].before(s.symbol, s.timeframe, before));
    if (this.series.get(key) !== s) return 0;
    const bars = page.bars.filter((b) => b.ts_open < before);
    if (bars.length === 0) {
      s.exhausted = true;
      return 0;
    }
    s.oldest = (bars[0] as NormalizedBar).ts_open;
    this.events.history?.(key, { reason: 'older', bars, forming: null });
    return bars.length;
  }

  /**
   * Fetches the bars between two the caller holds, opening after `afterOpenMs` and before
   * `beforeOpenMs`, paging forward at most `maxGapPages` pages; resolves to the bars added. A
   * venue that no longer serves the range (Hyperliquid keeps its newest 5,000 candles per
   * interval) adds none, and the hole stays.
   */
  async stitch(key: string, afterOpenMs: number, beforeOpenMs: number): Promise<number> {
    const s = this.series.get(key);
    if (s === undefined || s.initial !== 'done' || beforeOpenMs <= afterOpenMs) return 0;
    const source = this.sources[s.venue];
    let added: NormalizedBar[] = [];
    let start = nextBucketOpen(s.timeframe, afterOpenMs);
    for (let pages = 0; pages < this.maxGapPages && start < beforeOpenMs; pages += 1) {
      const from = start;
      const page = await this.withRetry(s.venue, () => source.from(s.symbol, s.timeframe, from, source.pageLimit));
      if (this.series.get(key) !== s) return 0;
      added = mergeBars(
        added,
        page.bars.filter((b) => b.ts_open > afterOpenMs && b.ts_open < beforeOpenMs && b.ts_open !== page.forming),
      );
      const last = page.bars.at(-1);
      if (last === undefined || page.bars.length < source.pageLimit) break;
      start = nextBucketOpen(s.timeframe, last.ts_open);
    }
    if (added.length > 0) this.events.history?.(key, { reason: 'gap', bars: added, forming: null });
    return added.length;
  }

  // -- order books -------------------------------------------------------------------------------

  /** The book of a market on screen, to read at any moment (`null`: not on screen). */
  book(venue: LiveVenue, symbol: string): LiveBookView | null {
    return this.books.get(marketKey(venue, symbol))?.state ?? null;
  }

  private wantBook(feed: BookFeed, wanted: boolean): void {
    feed.wanted = wanted;
    feed.failures = 0;
    feed.loadedMs = -Infinity;
    if (feed.timer !== null) this.timers.clearTimeout(feed.timer);
    feed.timer = null;
    feed.waiting = false;
    // Without its stream the depth would grow old under a live best bid and ask.
    feed.state.clearDepth();
    if (wanted && this.ready) this.firstSnapshot(feed);
  }

  /** Binance: the snapshot follows the first depth change, or a short wait in a quiet market. */
  private firstSnapshot(feed: BookFeed): void {
    if (feed.venue !== 'binance') return;
    feed.state.expectSnapshot();
    this.loadBookIn(feed, BOOK_FIRST_DIFF_MS);
  }

  private loadBookIn(feed: BookFeed, wait: number): void {
    if (feed.timer !== null) this.timers.clearTimeout(feed.timer);
    feed.timer = this.timers.setTimeout(() => {
      feed.timer = null;
      feed.waiting = false;
      void this.loadBook(feed);
    }, wait);
  }

  /** Loads the depth again after a wait that grows with the failures in a row. */
  private retryBook(feed: BookFeed, baseMs: number): void {
    this.loadBookIn(feed, backoffDelay(feed.failures, baseMs, RETRY_CAP_MS, this.random));
    feed.waiting = true;
    feed.failures += 1;
  }

  private async loadBook(feed: BookFeed): Promise<void> {
    const source = this.sources[feed.venue];
    if (!feed.wanted || feed.loading || source.depth === undefined) return;
    if (feed.timer !== null) this.timers.clearTimeout(feed.timer);
    feed.timer = null;
    feed.waiting = false;
    feed.loading = true;
    feed.state.expectSnapshot();
    try {
      const { depth, limit } = await this.withRetry(feed.venue, () => (source.depth as NonNullable<HistorySource['depth']>)(feed.symbol));
      feed.loading = false;
      if (!feed.wanted) return;
      const { rows, need } = feed.state.applyDepth(depth, limit);
      if (need !== null) {
        this.retryBook(feed, BOOK_RETRY_MS);
        return;
      }
      feed.loadedMs = this.timers.now();
      this.emitBook(feed, rows);
    } catch (error) {
      feed.loading = false;
      if (!feed.wanted) return;
      this.events.error?.(`${feed.symbol}@${feed.venue} order book: ${error instanceof Error ? error.message : String(error)}`);
      if (!refused(error)) this.retryBook(feed, RETRY_BASE_MS);
    }
  }

  /** The depth broke its sequence, or never had one: load it again the way the venue offers. */
  private repairBook(feed: BookFeed): void {
    if (!feed.wanted || feed.loading || feed.waiting) return;
    const held = this.timers.now() - feed.loadedMs;
    if (feed.venue === 'binance') {
      if (held < BOOK_SETTLED_MS) {
        this.retryBook(feed, BOOK_RETRY_MS);
        return;
      }
      if (Number.isFinite(held)) feed.failures = 0;
      void this.loadBook(feed);
      return;
    }
    const all = this.streamsOf(feed.venue);
    const own = new Set(hyperliquidStreams(feed.symbol, { timeframes: [], bbo: false, book: this.hyperliquidBook }).slice(1));
    this.pools[feed.venue].setStreams(all.filter((s) => !own.has(s)));
    this.pools[feed.venue].setStreams(all);
    feed.waiting = true;
    feed.timer = this.timers.setTimeout(() => {
      feed.timer = null;
      feed.waiting = false;
    }, BOOK_RENEW_MS);
  }

  private emitBook(feed: BookFeed, rows: BookRow[]): void {
    if (rows.length > 0) this.events.book?.(feed.venue, feed.symbol, rows, feed.state.top());
  }

  private onOpened(venue: LiveVenue, gapSinceMs: number | null): void {
    this.loadInitial();
    if (gapSinceMs === null) return;
    // Changes were missed; a quiet market would not show it for a while.
    for (const feed of this.books.values()) if (feed.venue === venue && feed.wanted) void this.loadBook(feed);
    for (const s of this.series.values()) {
      if (s.venue !== venue || s.initial !== 'done') continue;
      this.owe(s, 'gap', s.builder.lastFinalOpen);
      void this.fill(s);
    }
  }

  /** Notes that the bars of a series from `from` on must be fetched again. */
  private owe(s: Series, reason: 'gap' | 'confirm', from: number | null): void {
    if (from === null) return;
    if (s.owed === null) s.owed = { from, reason };
    else s.owed = { from: Math.min(s.owed.from, from), reason: s.owed.reason === 'gap' ? 'gap' : reason };
  }

  /** Fetches what a series is owed; whatever becomes due meanwhile, or fails, is fetched after. */
  private async fill(s: Series): Promise<void> {
    if (s.filling || s.owed === null) return;
    this.clearRetry(s);
    const { from, reason } = s.owed;
    s.owed = null;
    s.filling = true;
    let failed: unknown = null;
    try {
      const source = this.sources[s.venue];
      const now = this.timers.now() + source.clockOffsetMs;
      const gap = await this.withRetry(s.venue, () => fillGap(source, s.symbol, s.timeframe, from, now, this.maxGapPages));
      if (this.series.get(s.key) !== s) return;
      s.failures = 0;
      const updates = s.builder.applyHistory({ bars: gap.bars, forming: gap.forming }, gap.window);
      if (gap.reset) s.oldest = gap.bars[0]?.ts_open ?? null;
      this.events.history?.(s.key, { reason: gap.reset ? 'reset' : reason, bars: gap.bars, forming: gap.forming });
      if (updates.length > 0) this.events.bars?.(s.key, updates);
    } catch (error) {
      failed = error;
      this.events.error?.(`${s.key} ${reason}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      s.filling = false;
    }
    if (this.series.get(s.key) !== s) return;
    if (failed !== null) {
      this.owe(s, reason, from);
      if (!refused(failed)) this.retryLater(s, () => void this.fill(s));
      return;
    }
    const due = s.owed as Series['owed'];
    if (due?.reason === 'gap') void this.fill(s);
    else if (due !== null) this.confirmLater(s);
  }

  private clearRetry(s: Series): void {
    if (s.retry !== null) this.timers.clearTimeout(s.retry);
    s.retry = null;
  }

  /** Runs `again` after a wait that grows with the failures in a row; at once when back online. */
  private retryLater(s: Series, again: () => void): void {
    if (this.series.get(s.key) !== s) return;
    this.clearRetry(s);
    const wait = backoffDelay(s.failures, RETRY_BASE_MS, RETRY_CAP_MS, this.random);
    s.failures += 1;
    s.retry = this.timers.setTimeout(() => {
      s.retry = null;
      if (this.online) again();
    }, wait);
  }

  /** Confirms the closes a venue never sent, once the venue had time to publish them. */
  private scheduleConfirm(s: Series): void {
    this.owe(s, 'confirm', s.builder.unconfirmed()[0] ?? s.builder.lastFinalOpen);
    if (!s.filling && s.retry === null) this.confirmLater(s);
  }

  private confirmLater(s: Series): void {
    s.retry = this.timers.setTimeout(() => {
      s.retry = null;
      void this.fill(s);
    }, this.confirmDelayMs);
  }

  private onEvent(venue: LiveVenue, event: LiveEvent): void {
    switch (event.kind) {
      case 'trade': {
        const t = event.trade;
        if (this.tradeIds.get(marketKey(venue, t.symbol))?.add(t.tradeId) !== true) return;
        if (venue === 'binance') {
          const age = event.recvMs + this.sources.binance.clockOffsetMs - t.eventMs;
          const prev = this.latency.binance;
          this.latency.binance = prev === null ? age : prev + 0.1 * (age - prev);
        }
        for (const s of this.series.values()) {
          if (s.venue !== venue || s.symbol !== t.symbol) continue;
          const updates = s.builder.onTrade(t);
          if (updates.length > 0) this.events.bars?.(s.key, updates);
        }
        this.events.trades?.(venue, t.symbol, [t]);
        return;
      }
      case 'kline': {
        const k = event.kline;
        const s = this.series.get(liveKey(venue, k.symbol, k.timeframe));
        if (s === undefined) return;
        const updates = s.builder.onKline(k);
        if (updates.length > 0) this.events.bars?.(s.key, updates);
        const rolled = venue === 'hyperliquid' && updates.some((u) => u.final);
        if (rolled || s.builder.unconfirmed().length > 0) this.scheduleConfirm(s);
        return;
      }
      case 'top': {
        const feed = this.books.get(marketKey(venue, event.top.symbol));
        if (feed !== undefined) this.emitBook(feed, feed.state.applyTop(event.top));
        return;
      }
      case 'depth': {
        const feed = this.books.get(marketKey(venue, event.depth.symbol));
        if (feed === undefined || !feed.wanted) return;
        this.emitBook(feed, feed.state.applyDepth(event.depth, event.depth.base === true ? HYPERLIQUID_L2_LEVELS : null).rows);
        return;
      }
      case 'diff': {
        const feed = this.books.get(marketKey(venue, event.diff.symbol));
        if (feed === undefined || !feed.wanted) return;
        const { rows, need } = feed.state.applyDiff(event.diff);
        this.emitBook(feed, rows);
        if (need !== null) this.repairBook(feed);
        else if (feed.state.thin && this.timers.now() - feed.loadedMs >= BOOK_EXTEND_MS) void this.loadBook(feed);
        return;
      }
      case 'subscription':
        // `l2` is newer than `l2Book`: a server without it still answers the older one.
        if (venue === 'hyperliquid' && !event.ok && this.hyperliquidBook === 'l2' && /"l2\\?"/.test(event.detail)) {
          this.hyperliquidBook = 'l2Book';
          this.pools.hyperliquid.setStreams(this.streamsOf('hyperliquid'));
        }
        return;
      default:
        return;
    }
  }
}
