/**
 * Live data into the canonical shapes: trades as `NormalizedTick`s, book rows as `book_updates`
 * rows, and a rolling tape of both as the column arrays the order flow core takes
 * (`TradeColumns`, `BookColumns`).
 */

import type { NormalizedTick } from '../primitives.ts';
import type { BookColumns, BookUpdateRow, TradeColumns } from '../orderflow/orderflow.ts';
import type { BookLevel, BookRow, LiveTrade, LiveVenue } from './types.ts';

export function tradeToTick(trade: LiveTrade): NormalizedTick {
  return {
    symbol: trade.symbol,
    venue: trade.venue,
    ts_ns: BigInt(trade.tsMs) * 1_000_000n,
    price: trade.price,
    size: trade.size,
    aggressor_side: trade.side,
    trade_id: trade.tradeId,
  };
}

/**
 * Milliseconds to epoch ns. The fraction is rounded to whole microseconds: the book state only
 * adds microsecond offsets, and a double near 1.7e12 ms resolves about a quarter microsecond.
 */
export function msToNs(tsMs: number): bigint {
  const whole = Math.floor(tsMs);
  return BigInt(whole) * 1_000_000n + BigInt(Math.round((tsMs - whole) * 1_000)) * 1_000n;
}

export function bookRowToUpdate(venue: LiveVenue, symbol: string, row: BookRow): BookUpdateRow {
  return { symbol, venue, ts_ns: msToNs(row.tsMs), seq: row.seq, side: row.side, price: row.price, size: row.size, snapshot: row.snapshot };
}

class Ring {
  private data: Float64Array;
  private start = 0;
  length = 0;

  constructor(capacity: number) {
    this.data = new Float64Array(capacity);
  }

  push(value: number, capacity: number): void {
    if (this.length < capacity) {
      if (this.length === this.data.length) {
        const grown = new Float64Array(Math.min(capacity, this.data.length * 2));
        grown.set(this.toArray());
        this.data = grown;
        this.start = 0;
      }
      this.data[(this.start + this.length) % this.data.length] = value;
      this.length += 1;
    } else {
      this.data[(this.start + this.length) % this.data.length] = value;
      this.start = (this.start + 1) % this.data.length;
    }
  }

  shift(count: number): void {
    const n = Math.min(count, this.length);
    this.start = (this.start + n) % this.data.length;
    this.length -= n;
  }

  at(i: number): number {
    return this.data[(this.start + i) % this.data.length] as number;
  }

  /** Writes every value, oldest first, into `out` from `offset` on. */
  copyTo(out: Float64Array, offset: number): void {
    const first = Math.min(this.length, this.data.length - this.start);
    out.set(this.data.subarray(this.start, this.start + first), offset);
    out.set(this.data.subarray(0, this.length - first), offset + first);
  }

  toArray(): Float64Array {
    const out = new Float64Array(this.length);
    this.copyTo(out, 0);
    return out;
  }
}

export interface LiveTapeOptions {
  /** Keep this much history, ms (default 10 minutes). */
  windowMs?: number;
  /** Hard cap on trades kept (default 200,000). */
  maxTrades?: number;
  /** Hard cap on book rows kept (default 400,000). */
  maxBookRows?: number;
}

/**
 * Rolling trades and book rows of one market. The first book rows kept are always a full
 * snapshot: when old rows age out, the tape re-seeds the book with a snapshot of the levels at
 * the cut, so a reconstruction from the window starts from the right book.
 */
export class LiveTape {
  private readonly windowMs: number;
  private readonly maxTrades: number;
  private readonly maxBookRows: number;
  private readonly trades = { tsMs: new Ring(1024), price: new Ring(1024), size: new Ring(1024), side: new Ring(1024) };
  private readonly book = { tsMs: new Ring(1024), side: new Ring(1024), price: new Ring(1024), size: new Ring(1024), snapshot: new Ring(1024) };
  private readonly levels = { bid: new Map<number, number>(), ask: new Map<number, number>() };
  private seed: { tsMs: number; bids: BookLevel[]; asks: BookLevel[] } | null = null;
  private seedLevels = { bid: new Map<number, number>(), ask: new Map<number, number>() };
  private version = 0;

  constructor(options: LiveTapeOptions = {}) {
    this.windowMs = options.windowMs ?? 10 * 60_000;
    this.maxTrades = options.maxTrades ?? 200_000;
    this.maxBookRows = options.maxBookRows ?? 400_000;
  }

  /** Increases on every change (cheap change detection for renderers). */
  get changes(): number {
    return this.version;
  }

  get tradeCount(): number {
    return this.trades.tsMs.length;
  }

  get bookRowCount(): number {
    return this.book.tsMs.length;
  }

  addTrade(trade: LiveTrade): void {
    const t = this.trades;
    t.tsMs.push(trade.tsMs, this.maxTrades);
    t.price.push(trade.price, this.maxTrades);
    t.size.push(trade.size, this.maxTrades);
    t.side.push(trade.side === 'BUY' ? 1 : -1, this.maxTrades);
    this.version += 1;
    this.trim(trade.tsMs);
  }

  addBook(rows: readonly BookRow[]): void {
    if (rows.length === 0) return;
    const b = this.book;
    let lastTs = -Infinity;
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i] as BookRow;
      const startsSnapshot = r.snapshot && (i === 0 || !(rows[i - 1] as BookRow).snapshot || (rows[i - 1] as BookRow).tsMs !== r.tsMs);
      if (startsSnapshot) {
        this.levels.bid.clear();
        this.levels.ask.clear();
      }
      const side = r.side === 'BID' ? this.levels.bid : this.levels.ask;
      if (r.size > 0) side.set(r.price, r.size);
      else side.delete(r.price);
      b.tsMs.push(r.tsMs, this.maxBookRows);
      b.side.push(r.side === 'BID' ? 1 : -1, this.maxBookRows);
      b.price.push(r.price, this.maxBookRows);
      b.size.push(r.size, this.maxBookRows);
      b.snapshot.push(r.snapshot ? 1 : 0, this.maxBookRows);
      lastTs = r.tsMs;
    }
    this.version += 1;
    this.trim(lastTs);
  }

  private trim(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    const t = this.trades;
    let n = 0;
    while (n < t.tsMs.length && t.tsMs.at(n) < cutoff) n += 1;
    if (n > 0) for (const ring of Object.values(t)) ring.shift(n);
    const b = this.book;
    let m = 0;
    while (m < b.tsMs.length && b.tsMs.at(m) < cutoff) m += 1;
    if (m > 0) {
      // Replay the dropped rows onto the seed so the book at the cut stays known.
      const levels = this.seed === null ? { bid: new Map<number, number>(), ask: new Map<number, number>() } : this.seedLevels;
      for (let i = 0; i < m; i += 1) {
        const startsSnapshot = b.snapshot.at(i) === 1 && (i === 0 || b.snapshot.at(i - 1) !== 1 || b.tsMs.at(i - 1) !== b.tsMs.at(i));
        if (startsSnapshot) {
          levels.bid.clear();
          levels.ask.clear();
        }
        const side = b.side.at(i) === 1 ? levels.bid : levels.ask;
        if (b.size.at(i) > 0) side.set(b.price.at(i), b.size.at(i));
        else side.delete(b.price.at(i));
      }
      const cutTs = b.tsMs.at(m - 1);
      for (const ring of Object.values(b)) ring.shift(m);
      this.seedLevels = levels;
      this.seed = {
        tsMs: cutTs,
        bids: [...levels.bid.entries()].map(([price, size]) => ({ price, size })),
        asks: [...levels.ask.entries()].map(([price, size]) => ({ price, size })),
      };
    }
  }

  /** Visits the trades after `sinceMs`, newest first (`side`: 1 bought, -1 sold), until `visit` returns false. */
  recentTrades(sinceMs: number, visit: (tsMs: number, price: number, size: number, side: number) => boolean | void): void {
    const t = this.trades;
    for (let i = t.tsMs.length - 1; i >= 0 && t.tsMs.at(i) > sinceMs; i -= 1) if (visit(t.tsMs.at(i), t.price.at(i), t.size.at(i), t.side.at(i)) === false) return;
  }

  tradeColumns(): TradeColumns {
    return { tsMs: this.trades.tsMs.toArray(), price: this.trades.price.toArray(), size: this.trades.size.toArray(), side: this.trades.side.toArray() };
  }

  /** Book rows in the window, led by a snapshot of the book at the cut when rows aged out. */
  bookColumns(): BookColumns {
    const seed = this.seed;
    const seedRows = seed === null ? 0 : seed.bids.length + seed.asks.length;
    const n = this.book.tsMs.length + seedRows;
    const out: BookColumns = { tsMs: new Float64Array(n), side: new Float64Array(n), price: new Float64Array(n), size: new Float64Array(n), snapshot: new Float64Array(n) };
    let i = 0;
    if (seed !== null) {
      for (const [levels, side] of [
        [seed.bids, 1],
        [seed.asks, -1],
      ] as const) {
        for (const l of levels) {
          out.tsMs[i] = seed.tsMs;
          out.side[i] = side;
          out.price[i] = l.price;
          out.size[i] = l.size;
          out.snapshot[i] = 1;
          i += 1;
        }
      }
    }
    for (const key of ['tsMs', 'side', 'price', 'size', 'snapshot'] as const) this.book[key].copyTo(out[key] as Float64Array, i);
    return out;
  }

  /** Current levels from everything received, best first. */
  currentLevels(depth = 20): { bids: BookLevel[]; asks: BookLevel[] } {
    const bids = [...this.levels.bid.entries()].sort((a, b) => b[0] - a[0]).slice(0, depth).map(([price, size]) => ({ price, size }));
    const asks = [...this.levels.ask.entries()].sort((a, b) => a[0] - b[0]).slice(0, depth).map(([price, size]) => ({ price, size }));
    return { bids, asks };
  }
}
