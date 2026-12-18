/**
 * Live order book state from top-of-book and partial depth snapshots, emitted as the level-2
 * rows the order flow core reconstructs (`BookRow`, `book_updates`).
 *
 * - A depth snapshot (Binance `depth20@100ms`, Hyperliquid `l2Book`) replaces the book: its rows
 *   share one timestamp and carry `snapshot = true`.
 * - A best bid/ask update (Binance `bookTicker`, Hyperliquid `bbo`) sets the best level of each
 *   side and removes the levels better than it, which can no longer exist; these rows are
 *   incremental.
 * - Updates are ordered by the venue's book update id where it has one (Binance `u` and
 *   `lastUpdateId`): an update older than the book is ignored, and a snapshot older than the
 *   latest best bid/ask gets that best bid/ask re-applied after it. Hyperliquid orders by time.
 * - Timestamps never go backwards, and two consecutive snapshots never share one (they would
 *   read as a single snapshot), so a later group is moved a microsecond past the previous one.
 */

import type { BookLevel, BookRow, LiveDepth, LiveTopOfBook, LiveVenue } from './types.ts';

const MICROSECOND_MS = 1e-3;

export class BookState {
  readonly venue: LiveVenue;
  readonly symbol: string;
  private readonly bids = new Map<number, number>();
  private readonly asks = new Map<number, number>();
  private bookSeq: number | null = null;
  private bookTs = -Infinity;
  private lastTop: LiveTopOfBook | null = null;
  private lastTs = -Infinity;
  private lastWasSnapshot = false;
  private rowSeq = 0;

  constructor(venue: LiveVenue, symbol: string) {
    this.venue = venue;
    this.symbol = symbol;
  }

  private stamp(tsMs: number, snapshot: boolean): number {
    let ts = Math.max(tsMs, this.lastTs);
    if (snapshot && this.lastWasSnapshot && ts <= this.lastTs) ts = this.lastTs + MICROSECOND_MS;
    this.lastTs = ts;
    this.lastWasSnapshot = snapshot;
    return ts;
  }

  private row(tsMs: number, side: 'BID' | 'ASK', price: number, size: number, snapshot: boolean): BookRow {
    return { tsMs, seq: this.rowSeq++, side, price, size, snapshot };
  }

  /** Applies a depth snapshot; returns its rows (plus a re-applied newer best bid/ask). */
  applyDepth(depth: LiveDepth): BookRow[] {
    if (depth.venue !== this.venue || depth.symbol !== this.symbol) return [];
    if (depth.seq !== null && this.bookSeq !== null ? depth.seq <= this.bookSeq : depth.tsMs <= this.bookTs) return [];
    const levels = depth.bids.length + depth.asks.length;
    if (levels === 0) return [];
    const top = this.lastTop;
    this.bids.clear();
    this.asks.clear();
    const ts = this.stamp(depth.tsMs, true);
    const rows: BookRow[] = [];
    for (const l of depth.bids) {
      if (l.size > 0) {
        this.bids.set(l.price, l.size);
        rows.push(this.row(ts, 'BID', l.price, l.size, true));
      }
    }
    for (const l of depth.asks) {
      if (l.size > 0) {
        this.asks.set(l.price, l.size);
        rows.push(this.row(ts, 'ASK', l.price, l.size, true));
      }
    }
    if (rows.length === 0) {
      // Every level had size 0: nothing to load, and the cleared book stays empty.
      this.lastWasSnapshot = false;
    }
    this.bookSeq = depth.seq;
    this.bookTs = depth.tsMs;
    if (top !== null && top.seq !== null && depth.seq !== null && top.seq > depth.seq) {
      rows.push(...this.topRows(top, Math.max(top.tsMs, depth.tsMs)));
    }
    return rows;
  }

  private topRows(top: LiveTopOfBook, tsMs: number): BookRow[] {
    const ts = this.stamp(tsMs, false);
    const rows: BookRow[] = [];
    if (top.bid !== null) {
      const best = top.bid.price;
      for (const price of [...this.bids.keys()]) {
        if (price > best) {
          this.bids.delete(price);
          rows.push(this.row(ts, 'BID', price, 0, false));
        }
      }
      if (this.bids.get(best) !== top.bid.size) {
        this.bids.set(best, top.bid.size);
        rows.push(this.row(ts, 'BID', best, top.bid.size, false));
      }
      for (const price of [...this.asks.keys()]) {
        if (price <= best) {
          this.asks.delete(price);
          rows.push(this.row(ts, 'ASK', price, 0, false));
        }
      }
    }
    if (top.ask !== null) {
      const best = top.ask.price;
      for (const price of [...this.asks.keys()]) {
        if (price < best) {
          this.asks.delete(price);
          rows.push(this.row(ts, 'ASK', price, 0, false));
        }
      }
      if (this.asks.get(best) !== top.ask.size) {
        this.asks.set(best, top.ask.size);
        rows.push(this.row(ts, 'ASK', best, top.ask.size, false));
      }
      for (const price of [...this.bids.keys()]) {
        if (price >= best) {
          this.bids.delete(price);
          rows.push(this.row(ts, 'BID', price, 0, false));
        }
      }
    }
    return rows;
  }

  /** Applies a best bid/ask update; returns its rows (empty when stale or unchanged). */
  applyTop(top: LiveTopOfBook): BookRow[] {
    if (top.venue !== this.venue || top.symbol !== this.symbol) return [];
    const last = this.lastTop;
    if (top.seq !== null) {
      if (this.bookSeq !== null && top.seq <= this.bookSeq) return [];
      if (last !== null && last.seq !== null && top.seq <= last.seq) return [];
    } else if (top.tsMs < this.bookTs || (last !== null && top.tsMs < last.tsMs)) {
      return [];
    }
    this.lastTop = top;
    return this.topRows(top, top.tsMs);
  }

  /** Current levels, best first. */
  levels(depth = 20): { bids: BookLevel[]; asks: BookLevel[] } {
    const bids = [...this.bids.entries()].sort((a, b) => b[0] - a[0]).slice(0, depth).map(([price, size]) => ({ price, size }));
    const asks = [...this.asks.entries()].sort((a, b) => a[0] - b[0]).slice(0, depth).map(([price, size]) => ({ price, size }));
    return { bids, asks };
  }

  /** Best bid and ask now. */
  top(): { bid: BookLevel | null; ask: BookLevel | null } {
    const { bids, asks } = this.levels(1);
    return { bid: bids[0] ?? null, ask: asks[0] ?? null };
  }
}
