/**
 * Tick-to-candle aggregation with bar-close reconciliation.
 *
 * The forming bar ticks on every trade, while venue candles (Binance klines every 1–2 s,
 * Hyperliquid candle pushes) stay the authority:
 *
 * - The latest candle snapshot of a bucket is the bar's *base*. Trades are layered on top of it
 *   only when the snapshot cannot contain them. On Binance the kline reports the last raw trade id
 *   it covers (`L`): a trade whose ids are all above `L` adds price, volume and count; one at or
 *   below `L` is already inside; an aggregate trade straddling `L` moves high, low and close
 *   (its price is the same for every fill) but adds no volume, so nothing is counted twice. The
 *   next kline re-bases the bar and drops the trades it now covers.
 * - Before the first kline of a bucket the base may be the REST bar fetched at backfill. Its
 *   snapshot time is bracketed by the request's send and receive times on the server clock:
 *   trades before the bracket are inside it, trades after it are added in full, and trades
 *   within it move only the prices.
 * - A bucket with no snapshot at all is built from its trades alone (exact: nothing overlaps).
 * - Binance finalizes a bar with the kline flagged closed (`x`), whose values replace the
 *   forming ones. Hyperliquid candles have no closed flag and no trade sequence: with
 *   `finalizeOnRoll` a bucket is finalized from its latest state when a candle of a later bucket
 *   arrives, and the hub confirms it from REST. Between two Hyperliquid candle pushes the
 *   forming volume is the last push plus the trades received since (prices exact, volume
 *   provisional until the next push).
 *
 * Buckets are found by stepping from an official open (`timeframes.ts`); trades that arrive
 * before any official open is known wait in a bounded buffer. Trade ids are de-duplicated (two
 * sockets overlap while a connection rotates).
 */

import type { NormalizedBar } from '../primitives.ts';
import type { HistoryPage } from './binance.ts';
import { bucketOpenFrom } from './timeframes.ts';
import type { LiveKline, LiveTrade, LiveVenue } from './types.ts';

export interface BarUpdate {
  bar: NormalizedBar;
  /** The bar has closed; persist it. A later final update for the same open corrects it. */
  final: boolean;
}

export interface CandleBuilderOptions {
  venue: LiveVenue;
  symbol: string;
  timeframe: string;
  /** Finalize a bucket when a candle of a later bucket arrives (venues without a closed flag). */
  finalizeOnRoll?: boolean;
  /** Recent trade ids remembered for de-duplication (default 8,192). */
  dedupeWindow?: number;
  /** Trades held while no official bar open is known (default 20,000). */
  bufferLimit?: number;
}

/** Server-clock bracket of a REST snapshot: sent at or after `fromMs`, answered by `toMs`. */
export interface SnapshotWindow {
  fromMs: number;
  toMs: number;
}

type Base =
  | { kind: 'kline'; open: number; high: number; low: number; close: number; volume: number; quote: number | null; trades: number; lastSeq: number | null; eventMs: number }
  | { kind: 'rest'; open: number; high: number; low: number; close: number; volume: number; quote: number; trades: number; window: SnapshotWindow };

type Mode = 'full' | 'price' | 'extremes' | 'skip';

interface Agg {
  open: number | null;
  high: number;
  low: number;
  close: number | null;
  closeKey: number;
  closeSeq: number;
  volume: number;
  quote: number;
  trades: number;
}

interface Bucket {
  openMs: number;
  base: Base | null;
  /** Trades received since the base, kept to re-evaluate them when the base changes. */
  pending: LiveTrade[];
  agg: Agg;
}

function emptyAgg(): Agg {
  return { open: null, high: -Infinity, low: Infinity, close: null, closeKey: -Infinity, closeSeq: -Infinity, volume: 0, quote: 0, trades: 0 };
}

function modeFor(trade: LiveTrade, base: Base | null): Mode {
  if (base === null) return 'full';
  if (base.kind === 'kline') {
    if (base.lastSeq === null || trade.lastSeq === null) return 'full';
    if (trade.lastSeq <= base.lastSeq) return 'skip';
    if (trade.firstSeq !== null && trade.firstSeq <= base.lastSeq) return 'price';
    return 'full';
  }
  if (trade.tsMs < base.window.fromMs) return 'skip';
  if (trade.tsMs > base.window.toMs) return 'full';
  return 'price';
}

function apply(agg: Agg, trade: LiveTrade, mode: Mode): void {
  if (mode === 'skip') return;
  if (agg.open === null && mode === 'full') agg.open = trade.price;
  agg.high = Math.max(agg.high, trade.price);
  agg.low = Math.min(agg.low, trade.price);
  if (mode === 'extremes') return;
  const seq = trade.lastSeq ?? -Infinity;
  if (trade.tsMs > agg.closeKey || (trade.tsMs === agg.closeKey && seq >= agg.closeSeq)) {
    agg.close = trade.price;
    agg.closeKey = trade.tsMs;
    agg.closeSeq = seq;
  }
  if (mode === 'full') {
    agg.volume += trade.size;
    agg.quote += trade.price * trade.size;
    agg.trades += trade.count;
  }
}

/** The newest `capacity` ids seen, to drop a trade that arrives twice. */
export class RecentIds {
  private readonly capacity: number;
  private readonly seen = new Set<string>();
  private readonly order: string[] = [];
  private head = 0;

  constructor(capacity = 8192) {
    this.capacity = capacity;
  }

  /** Remembers `id`; false when it was already here. */
  add(id: string): boolean {
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    if (this.order.length < this.capacity) {
      this.order.push(id);
    } else {
      this.seen.delete(this.order[this.head] as string);
      this.order[this.head] = id;
      this.head = (this.head + 1) % this.capacity;
    }
    return true;
  }
}

export class CandleBuilder {
  readonly venue: LiveVenue;
  readonly symbol: string;
  readonly timeframe: string;
  private readonly finalizeOnRoll: boolean;
  private readonly bufferLimit: number;
  private anchor: number | null = null;
  private lastFinal: number | null = null;
  private readonly buckets = new Map<number, Bucket>();
  private readonly seen: RecentIds;
  private buffer: LiveTrade[] = [];
  /** Trades dropped because the buffer was full before any bar open was known. */
  droppedTrades = 0;

  constructor(options: CandleBuilderOptions) {
    this.venue = options.venue;
    this.symbol = options.symbol;
    this.timeframe = options.timeframe;
    this.finalizeOnRoll = options.finalizeOnRoll ?? false;
    this.seen = new RecentIds(options.dedupeWindow);
    this.bufferLimit = options.bufferLimit ?? 20_000;
  }

  /** Open of the newest closed bar, or `null` before any is known. */
  get lastFinalOpen(): number | null {
    return this.lastFinal;
  }

  /** Opens of buckets older than the newest closed bar that never got their closing candle. */
  unconfirmed(): number[] {
    const last = this.lastFinal;
    if (last === null) return [];
    return [...this.buckets.keys()].filter((open) => open < last).sort((a, b) => a - b);
  }

  /** Opens of buckets still forming or closing, oldest first. */
  openBuckets(): number[] {
    return [...this.buckets.keys()].sort((a, b) => a - b);
  }

  /** The forming bar of the newest bucket, if any. */
  forming(): NormalizedBar | null {
    const open = this.openBuckets().at(-1);
    if (open === undefined) return null;
    return this.barOf(this.buckets.get(open) as Bucket);
  }

  private bucket(openMs: number): Bucket {
    let b = this.buckets.get(openMs);
    if (b === undefined) {
      b = { openMs, base: null, pending: [], agg: emptyAgg() };
      this.buckets.set(openMs, b);
    }
    return b;
  }

  private rebase(b: Bucket, base: Base | null): void {
    b.base = base;
    if (base !== null && base.kind === 'kline') {
      b.pending = base.lastSeq === null ? [] : b.pending.filter((t) => t.lastSeq === null || t.lastSeq > (base.lastSeq as number));
    }
    b.agg = emptyAgg();
    for (const t of b.pending) apply(b.agg, t, modeFor(t, base));
  }

  private barOf(b: Bucket): NormalizedBar | null {
    const { base, agg } = b;
    let open: number;
    let high: number;
    let low: number;
    let close: number;
    let volume: number;
    let quote: number;
    let trades: number;
    if (base !== null) {
      open = base.open;
      high = Math.max(base.high, agg.high);
      low = Math.min(base.low, agg.low);
      close = agg.close ?? base.close;
      volume = base.volume + agg.volume;
      // Hyperliquid candles have no quote volume: estimate the candle part at its typical price.
      const baseQuote = base.quote ?? (base.volume * (base.high + base.low + base.close)) / 3;
      quote = baseQuote + agg.quote;
      trades = base.trades + agg.trades;
    } else {
      if (agg.open === null || agg.close === null) return null;
      open = agg.open;
      high = agg.high;
      low = agg.low;
      close = agg.close;
      volume = agg.volume;
      quote = agg.quote;
      trades = agg.trades;
    }
    high = Math.max(high, open, close);
    low = Math.min(low, open, close);
    return {
      symbol: this.symbol,
      venue: this.venue,
      asset_class: 'CRYPTO',
      timeframe: this.timeframe,
      ts_open: b.openMs,
      open,
      high,
      low,
      close,
      volume,
      quote_volume: quote,
      trades_count: trades,
    };
  }

  private update(b: Bucket, final: boolean): BarUpdate[] {
    const bar = this.barOf(b);
    return bar === null ? [] : [{ bar, final }];
  }

  private finalize(b: Bucket, bar: NormalizedBar | null): BarUpdate[] {
    this.buckets.delete(b.openMs);
    if (this.lastFinal === null || b.openMs > this.lastFinal) this.lastFinal = b.openMs;
    return bar === null ? [] : [{ bar, final: true }];
  }

  private setAnchor(openMs: number): BarUpdate[] {
    if (this.anchor !== null) return [];
    this.anchor = openMs;
    const held = this.buffer;
    this.buffer = [];
    const out: BarUpdate[] = [];
    for (const t of held) out.push(...this.placeTrade(t));
    return out;
  }

  /** One trade; returns the bars it changed. */
  onTrade(trade: LiveTrade): BarUpdate[] {
    if (trade.venue !== this.venue || trade.symbol !== this.symbol) return [];
    if (!this.seen.add(trade.tradeId)) return [];
    if (this.anchor === null) {
      if (this.buffer.length < this.bufferLimit) this.buffer.push(trade);
      else this.droppedTrades += 1;
      return [];
    }
    return this.placeTrade(trade);
  }

  private placeTrade(trade: LiveTrade): BarUpdate[] {
    const open = bucketOpenFrom(this.timeframe, this.anchor as number, trade.tsMs);
    if (this.lastFinal !== null && open <= this.lastFinal) return [];
    const b = this.bucket(open);
    b.pending.push(trade);
    apply(b.agg, trade, modeFor(trade, b.base));
    return this.update(b, false);
  }

  /** One venue candle; returns the bars it changed or closed. */
  onKline(k: LiveKline): BarUpdate[] {
    if (k.venue !== this.venue || k.symbol !== this.symbol || k.timeframe !== this.timeframe) return [];
    const out = this.setAnchor(k.openMs);
    if (this.lastFinal !== null && k.openMs <= this.lastFinal) return out;
    if (this.finalizeOnRoll) {
      for (const open of this.openBuckets()) {
        if (open >= k.openMs) break;
        const older = this.buckets.get(open) as Bucket;
        out.push(...this.finalize(older, this.barOf(older)));
      }
    }
    const b = this.bucket(k.openMs);
    const base: Base = { kind: 'kline', open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, quote: k.quoteVolume, trades: k.trades, lastSeq: k.lastSeq, eventMs: k.eventMs };
    if (k.final) {
      const bar: NormalizedBar = {
        symbol: this.symbol,
        venue: this.venue,
        asset_class: 'CRYPTO',
        timeframe: this.timeframe,
        ts_open: k.openMs,
        open: k.open,
        high: k.high,
        low: k.low,
        close: k.close,
        volume: k.volume,
        quote_volume: k.quoteVolume ?? (k.volume * (k.high + k.low + k.close)) / 3,
        trades_count: k.trades,
      };
      out.push(...this.finalize(b, bar));
      return out;
    }
    const current = b.base;
    if (current !== null && current.kind === 'kline') {
      const stale = current.lastSeq !== null && k.lastSeq !== null ? k.lastSeq < current.lastSeq : k.eventMs < current.eventMs;
      if (stale) return out;
    }
    this.rebase(b, base);
    out.push(...this.update(b, false));
    return out;
  }

  /**
   * REST history (initial backfill, gap fill, close confirmation). Closed bars are final and
   * replace any forming state of their buckets; a forming bar becomes the base of its bucket
   * unless a kline already gave a fresher one. Returns the forming bar's update, if any; the
   * caller persists the closed bars itself.
   */
  applyHistory(page: HistoryPage, window: SnapshotWindow): BarUpdate[] {
    const out: BarUpdate[] = [];
    const closed = page.bars.filter((bar) => bar.ts_open !== page.forming);
    const first = page.bars[0];
    if (first !== undefined) out.push(...this.setAnchor(first.ts_open));
    for (const bar of closed) {
      if (this.lastFinal === null || bar.ts_open > this.lastFinal) this.lastFinal = bar.ts_open;
    }
    const last = this.lastFinal;
    if (last !== null) {
      for (const open of [...this.buckets.keys()]) if (open <= last) this.buckets.delete(open);
    }
    if (page.forming !== null) {
      const bar = page.bars.find((x) => x.ts_open === page.forming);
      if (bar !== undefined && (last === null || bar.ts_open > last)) {
        const b = this.bucket(bar.ts_open);
        if (b.base === null || b.base.kind === 'rest') {
          this.rebase(b, { kind: 'rest', open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume, quote: bar.quote_volume, trades: bar.trades_count, window });
        }
        out.push(...this.update(b, false));
      }
    }
    return out;
  }
}
