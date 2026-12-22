/**
 * The local order book of one live market, kept the way each venue asks for it.
 *
 * Two layers, never mixed:
 *
 * - The *depth* layer is what the venue's sequenced messages say and nothing else. On Binance a
 *   REST snapshot (`/api/v3/depth`) plus every `depthUpdate` after it, checked by update id: a
 *   missing id means the book is wrong, so it is dropped and taken again. On Hyperliquid the 20
 *   levels of the `l2` stream, whose diffs name removed levels by position in the previous book.
 * - The *top* layer is the newest best bid and ask (`bookTicker`, `bbo`), which arrive before the
 *   depth that contains them. While it is newer than the depth layer it covers it: the best levels
 *   read as quoted, and depth levels better than them, already traded away, are not shown. It is
 *   never written into the depth layer, so the next depth message still applies to the book the
 *   venue sent it for.
 *
 * What readers get is the two combined, never crossed: `top()`, `levels(n)`, and `grouped(step, n)`
 * for a ladder in price steps. The book also knows how far it can see (`reach`): a Binance snapshot
 * ends after 5,000 levels and Hyperliquid's after 20, and a price step that is only partly inside
 * that range is left out rather than shown with too little size.
 *
 * `apply…` return level-2 rows for the order flow core (`BookRow`, `book_updates`): the changes of
 * the best `rowDepth` levels, so a reconstruction from the rows always equals that window. Their
 * timestamps never go backwards, and two consecutive snapshots never share one (they would read as
 * a single snapshot).
 */

import type { BookLevel, BookRow, LiveDepth, LiveDepthDiff, LiveTopOfBook, LiveVenue } from './types.ts';

const MICROSECOND_MS = 1e-3;
/** Diffs kept while a snapshot is on its way (about 100 s of `@depth@100ms`). */
const MAX_BUFFERED = 1_000;

/** One side, best price first, in two parallel arrays searched by bisection. */
class Side {
  readonly prices: number[] = [];
  readonly sizes: number[] = [];
  /** 1 for asks (ascending), -1 for bids (descending). */
  private readonly sign: 1 | -1;

  constructor(sign: 1 | -1) {
    this.sign = sign;
  }

  get length(): number {
    return this.prices.length;
  }

  /** Index of the first level at `price` or worse. */
  at(price: number): number {
    let lo = 0;
    let hi = this.prices.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (((this.prices[mid] as number) - price) * this.sign < 0) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Sets the resting size at a price; 0 removes the level. Returns true for a new level. */
  set(price: number, size: number): boolean {
    const i = this.at(price);
    const found = this.prices[i] === price;
    if (size > 0) {
      if (found) this.sizes[i] = size;
      else {
        this.prices.splice(i, 0, price);
        this.sizes.splice(i, 0, size);
        return true;
      }
    } else if (found) {
      this.prices.splice(i, 1);
      this.sizes.splice(i, 1);
    }
    return false;
  }

  load(levels: readonly BookLevel[]): void {
    this.clear();
    const kept = levels.filter((l) => l.size > 0).sort((a, b) => (a.price - b.price) * this.sign);
    for (const l of kept) {
      this.prices.push(l.price);
      this.sizes.push(l.size);
    }
  }

  /** Removes the levels at these positions; false when one does not exist. */
  removeAt(positions: readonly number[]): boolean {
    if (positions.some((p) => !Number.isInteger(p) || p < 0 || p >= this.prices.length)) return false;
    for (const p of [...new Set(positions)].sort((a, b) => b - a)) {
      this.prices.splice(p, 1);
      this.sizes.splice(p, 1);
    }
    return true;
  }

  clear(): void {
    this.prices.length = 0;
    this.sizes.length = 0;
  }
}

function gcd(a: number, b: number): number {
  while (b !== 0) [a, b] = [b, a % b];
  return a;
}

/** The price grid of a market, learned from the prices it quotes: their greatest common step. */
class PriceGrid {
  private decimals = 0;
  private units = 0;

  add(price: number): void {
    let d = this.decimals;
    for (; d < 10; d += 1) {
      const scaled = price * 10 ** d;
      if (Math.abs(Math.round(scaled) - scaled) <= Math.abs(scaled) * 1e-10 + 1e-7) break;
    }
    if (d > this.decimals) {
      this.units *= 10 ** (d - this.decimals);
      this.decimals = d;
    }
    const n = Math.abs(Math.round(price * 10 ** this.decimals));
    if (n !== 0 && this.units !== 1) this.units = gcd(this.units, n);
  }

  get tick(): number | null {
    return this.units === 0 ? null : Number((this.units / 10 ** this.decimals).toFixed(this.decimals));
  }
}

/** Why an update could not be applied: the depth layer has to be loaded again. */
export type BookNeed = 'snapshot' | null;

export interface BookUpdate {
  /** Changes of the best `rowDepth` levels, for the tape and the lake. */
  rows: BookRow[];
  /**
   * `snapshot`: the depth layer is missing or broke its sequence. Binance needs a REST snapshot
   * (`expectSnapshot`, then `applyDepth`); Hyperliquid a new subscription, which starts with one.
   */
  need: BookNeed;
}

export interface GroupedBook {
  bids: BookLevel[];
  asks: BookLevel[];
}

export interface BookStateOptions {
  /** Levels per side the emitted rows cover (default 25). */
  rowDepth?: number;
}

/** What `BookState` offers a reader (a ladder painted every frame). */
export interface LiveBookView {
  /** Goes up with every change; compare it to skip a repaint. */
  readonly changes: number;
  /** The depth layer is loaded and in sequence. */
  readonly synced: boolean;
  /** Snapshots taken again after a broken sequence. */
  readonly resyncs: number;
  /** Time of the newest update applied, epoch ms (venue clock); 0 before the first. */
  readonly updatedMs: number;
  /** Price step of the market as quoted so far. */
  readonly tick: number | null;
  /** Levels held per side. */
  readonly depth: { bids: number; asks: number };
  top(): { bid: BookLevel | null; ask: BookLevel | null };
  levels(depth?: number): { bids: BookLevel[]; asks: BookLevel[] };
  grouped(step: number, count: number): GroupedBook;
  /** Lowest bid and highest ask up to which every level is known (`null`: the whole side is). */
  reach(): { bid: number | null; ask: number | null };
}

export class BookState implements LiveBookView {
  readonly venue: LiveVenue;
  readonly symbol: string;
  private readonly bids = new Side(-1);
  private readonly asks = new Side(1);
  private readonly grid = new PriceGrid();
  private readonly rowDepth: number;
  /** Update id (Binance) and time of the depth layer. */
  private seq: number | null = null;
  private ts = -Infinity;
  private phase: 'empty' | 'waiting' | 'synced' = 'empty';
  /** Diffs received since a snapshot was asked for, to replay onto it (`null`: none is due). */
  private buffer: LiveDepthDiff[] | null = null;
  private known: { bid: number | null; ask: number | null } = { bid: null, ask: null };
  /** Levels per side the venue sends at most (`null`: every level). */
  private limit: number | null = null;
  private quote: LiveTopOfBook | null = null;
  private version = 0;
  private broken = 0;
  /** The window the last rows described (`null`: none yet, the next rows describe all of it). */
  private shown: { bids: BookLevel[]; asks: BookLevel[] } | null = null;
  private rowSeq = 0;
  private lastTs = -Infinity;
  private lastWasSnapshot = false;

  constructor(venue: LiveVenue, symbol: string, options: BookStateOptions = {}) {
    this.venue = venue;
    this.symbol = symbol;
    this.rowDepth = options.rowDepth ?? 25;
  }

  // -- reading -----------------------------------------------------------------------------------

  get changes(): number {
    return this.version;
  }

  get synced(): boolean {
    return this.phase === 'synced';
  }

  get resyncs(): number {
    return this.broken;
  }

  get updatedMs(): number {
    const newest = Math.max(this.ts, this.quote?.tsMs ?? -Infinity);
    return Number.isFinite(newest) ? newest : 0;
  }

  get tick(): number | null {
    return this.grid.tick;
  }

  get depth(): { bids: number; asks: number } {
    return { bids: this.bids.length, asks: this.asks.length };
  }

  /** The price has moved near the end of the known depth: a new snapshot would reach further. */
  get thin(): boolean {
    const limit = this.limit;
    if (limit === null || this.seq === null || this.phase !== 'synced') return false;
    return (this.known.bid !== null && this.bids.length < limit / 5) || (this.known.ask !== null && this.asks.length < limit / 5);
  }

  /** The best bid and ask, while they are newer than the depth layer. */
  private covering(): LiveTopOfBook | null {
    const q = this.quote;
    if (q === null) return null;
    if (q.seq !== null && this.seq !== null) return q.seq > this.seq ? q : null;
    return q.tsMs > this.ts ? q : null;
  }

  /**
   * Calls `visit` for each level of a side, best first, until it returns false: the covering quote
   * first, then the depth levels behind it.
   */
  private walk(side: 'bid' | 'ask', visit: (price: number, size: number) => boolean): void {
    const q = this.covering();
    const own = side === 'bid' ? this.bids : this.asks;
    const quoted = side === 'bid' ? (q?.bid ?? null) : (q?.ask ?? null);
    let i = 0;
    if (quoted !== null) {
      if (quoted.size > 0 && !visit(quoted.price, quoted.size)) return;
      i = own.at(quoted.price);
      if (own.prices[i] === quoted.price) i += 1;
    }
    // Without a quote on this side, the other side's still rules out levels it has crossed.
    const other = side === 'bid' ? (q?.ask ?? null) : (q?.bid ?? null);
    if (other !== null) while (i < own.length && (side === 'bid' ? (own.prices[i] as number) >= other.price : (own.prices[i] as number) <= other.price)) i += 1;
    for (; i < own.length; i += 1) if (!visit(own.prices[i] as number, own.sizes[i] as number)) return;
  }

  private best(side: 'bid' | 'ask', count: number): BookLevel[] {
    const out: BookLevel[] = [];
    if (count <= 0) return out;
    this.walk(side, (price, size) => {
      out.push({ price, size });
      return out.length < count;
    });
    return out;
  }

  /** Current levels, best first. */
  levels(depth = 20): { bids: BookLevel[]; asks: BookLevel[] } {
    return { bids: this.best('bid', depth), asks: this.best('ask', depth) };
  }

  /** Best bid and ask now. */
  top(): { bid: BookLevel | null; ask: BookLevel | null } {
    return { bid: this.best('bid', 1)[0] ?? null, ask: this.best('ask', 1)[0] ?? null };
  }

  reach(): { bid: number | null; ask: number | null } {
    return { ...this.known };
  }

  /**
   * Resting size per price step, best first, at most `count` steps a side. Bids round down and
   * asks round up to a multiple of `step`, as exchanges group their books, so a step never shows
   * a better price than the orders in it. The step the known depth ends in is left out unless it
   * is the only one: its size would be too small.
   */
  grouped(step: number, count: number): GroupedBook {
    if (!(step > 0)) throw new RangeError('step must be positive');
    const decimals = Math.min(10, Math.max(0, Math.ceil(-Math.log10(step)) + 3));
    const side = (which: 'bid' | 'ask'): BookLevel[] => {
      const out: BookLevel[] = [];
      let at = Number.NaN;
      let ended = true;
      this.walk(which, (price, size) => {
        const k = which === 'bid' ? Math.floor(price / step + 1e-6) : Math.ceil(price / step - 1e-6);
        if (k !== at) {
          if (out.length === count) {
            ended = false;
            return false;
          }
          at = k;
          out.push({ price: Number((k * step).toFixed(decimals)), size: 0 });
        }
        (out[out.length - 1] as BookLevel).size += size;
        return true;
      });
      const bound = this.known[which];
      const last = out[out.length - 1];
      if (ended && bound !== null && last !== undefined && out.length > 1) {
        const whole = which === 'bid' ? last.price >= bound - step * 1e-6 : last.price <= bound + step * 1e-6;
        if (!whole) out.pop();
      }
      return out;
    };
    return { bids: side('bid'), asks: side('ask') };
  }

  // -- writing -----------------------------------------------------------------------------------

  /** A REST snapshot was asked for: diffs from now on are kept to replay onto it. */
  expectSnapshot(): void {
    this.buffer ??= [];
    if (this.phase === 'empty') this.phase = 'waiting';
  }

  /** Forgets the depth layer (its stream was dropped); the best bid and ask stay. */
  clearDepth(): void {
    this.bids.clear();
    this.asks.clear();
    this.seq = null;
    this.ts = -Infinity;
    this.phase = 'empty';
    this.buffer = null;
    this.known = { bid: null, ask: null };
    this.limit = null;
    this.shown = null;
    this.version += 1;
  }

  private stamp(tsMs: number, snapshot: boolean): number {
    let ts = Math.max(tsMs, this.lastTs);
    if (snapshot && this.lastWasSnapshot && ts <= this.lastTs) ts = this.lastTs + MICROSECOND_MS;
    this.lastTs = ts;
    this.lastWasSnapshot = snapshot;
    return ts;
  }

  /** The changes of the window since the last rows, or all of it as a snapshot. */
  private rows(tsMs: number, replace: boolean): BookRow[] {
    this.version += 1;
    const next = this.levels(this.rowDepth);
    if (next.bids.length + next.asks.length === 0) return [];
    const before = replace ? null : this.shown;
    const snapshot = before === null;
    this.shown = next;
    const changed: { side: 'BID' | 'ASK'; price: number; size: number }[] = [];
    if (before === null) {
      for (const l of next.bids) changed.push({ side: 'BID', ...l });
      for (const l of next.asks) changed.push({ side: 'ASK', ...l });
    } else {
      diffSide('BID', -1, before.bids, next.bids, changed);
      diffSide('ASK', 1, before.asks, next.asks, changed);
    }
    if (changed.length === 0) return [];
    const ts = this.stamp(tsMs, snapshot);
    return changed.map((c) => ({ tsMs: ts, seq: this.rowSeq++, side: c.side, price: c.price, size: c.size, snapshot }));
  }

  /**
   * Applies a depth snapshot. `limit` is the number of levels the venue was asked for: a side that
   * comes back full is known only down to its last level. Older snapshots than the book are
   * ignored, unless diffs count from this one (`base`) or it was expected: then it is brought up to
   * date with the buffered diffs, and `need` says when the two do not meet and another has to be
   * taken.
   */
  applyDepth(depth: LiveDepth, limit: number | null = null): BookUpdate {
    if (depth.venue !== this.venue || depth.symbol !== this.symbol) return { rows: [], need: null };
    const buffer = this.buffer;
    if ((buffer === null || depth.seq === null) && this.phase === 'synced' && depth.base !== true) {
      const stale = depth.seq !== null && this.seq !== null ? depth.seq <= this.seq : depth.tsMs <= this.ts;
      if (stale) return { rows: [], need: null };
    }
    if (!depth.bids.some((l) => l.size > 0) && !depth.asks.some((l) => l.size > 0)) return { rows: [], need: null };
    const pending = buffer === null || depth.seq === null ? [] : buffer.filter((d) => (d.lastSeq ?? 0) > (depth.seq as number));
    const first = pending[0];
    if (first !== undefined && first.firstSeq !== null && first.firstSeq > (depth.seq as number) + 1) {
      // Taken before the stream started: the updates in between are lost.
      return { rows: [], need: 'snapshot' };
    }
    const replacing = this.phase === 'synced' && buffer !== null;
    this.bids.load(depth.bids);
    this.asks.load(depth.asks);
    for (const p of this.bids.prices) this.grid.add(p);
    for (const p of this.asks.prices) this.grid.add(p);
    this.limit = limit;
    this.bound();
    this.seq = depth.seq;
    this.ts = depth.tsMs;
    this.phase = 'synced';
    this.buffer = null;
    for (const [i, d] of pending.entries()) {
      if (!this.merge(d)) {
        this.phase = 'waiting';
        this.buffer = pending.slice(i);
        this.broken += 1;
        return { rows: [], need: 'snapshot' };
      }
    }
    // A snapshot that only reaches further changes nothing the rows describe.
    return { rows: this.rows(this.ts, !replacing), need: null };
  }

  /** A side with as many levels as the venue sends ends at its last one; the rest is unknown. */
  private bound(): void {
    const end = (side: Side) => (this.limit !== null && side.length >= this.limit ? (side.prices[side.length - 1] ?? null) : null);
    this.known = { bid: end(this.bids), ask: end(this.asks) };
  }

  /** Writes one diff into the depth layer; false when it does not follow it. */
  private merge(diff: LiveDepthDiff): boolean {
    if (diff.firstSeq !== null && this.seq !== null && diff.firstSeq > this.seq + 1) return false;
    if (diff.removed !== null && !(this.bids.removeAt(diff.removed.bids) && this.asks.removeAt(diff.removed.asks))) return false;
    for (const l of diff.bids) {
      // Beyond the snapshot only some levels are known; a few of them would read as a thin book.
      if (this.known.bid !== null && l.price < this.known.bid && diff.removed === null) continue;
      if (this.bids.set(l.price, l.size)) this.grid.add(l.price);
    }
    for (const l of diff.asks) {
      if (this.known.ask !== null && l.price > this.known.ask && diff.removed === null) continue;
      if (this.asks.set(l.price, l.size)) this.grid.add(l.price);
    }
    // A stream of a fixed number of levels moves its own end along with the price.
    if (diff.removed !== null) this.bound();
    if (diff.lastSeq !== null) this.seq = diff.lastSeq;
    this.ts = Math.max(this.ts, diff.tsMs);
    const bid = this.bids.prices[0];
    const ask = this.asks.prices[0];
    return bid === undefined || ask === undefined || bid < ask;
  }

  /** Applies a depth diff; `need` is `snapshot` until one is loaded and whenever the sequence breaks. */
  applyDiff(diff: LiveDepthDiff): BookUpdate {
    if (diff.venue !== this.venue || diff.symbol !== this.symbol) return { rows: [], need: null };
    if (this.buffer !== null) {
      this.buffer.push(diff);
      if (this.buffer.length > MAX_BUFFERED) this.buffer.shift();
    }
    if (this.phase !== 'synced') return { rows: [], need: 'snapshot' };
    const stale = diff.lastSeq !== null && this.seq !== null ? diff.lastSeq <= this.seq : diff.tsMs <= this.ts;
    if (stale) return { rows: [], need: null };
    if (!this.merge(diff)) {
      this.phase = 'waiting';
      this.broken += 1;
      if (diff.removed === null) this.buffer ??= [diff];
      return { rows: [], need: 'snapshot' };
    }
    return { rows: this.rows(diff.tsMs, false), need: null };
  }

  /** Applies a best bid/ask update; returns its rows (none when stale or unchanged). */
  applyTop(top: LiveTopOfBook): BookRow[] {
    if (top.venue !== this.venue || top.symbol !== this.symbol) return [];
    const last = this.quote;
    if (top.seq !== null) {
      if (this.seq !== null && top.seq <= this.seq) return [];
      if (last !== null && last.seq !== null && top.seq <= last.seq) return [];
    } else if (top.tsMs < this.ts || (last !== null && top.tsMs < last.tsMs)) {
      return [];
    }
    this.quote = top;
    if (top.bid !== null) this.grid.add(top.bid.price);
    if (top.ask !== null) this.grid.add(top.ask.price);
    return this.rows(top.tsMs, false);
  }
}

/** The levels of `next` that differ from `before` (size 0 for those gone), both best first. */
function diffSide(side: 'BID' | 'ASK', sign: 1 | -1, before: readonly BookLevel[], next: readonly BookLevel[], out: { side: 'BID' | 'ASK'; price: number; size: number }[]): void {
  let i = 0;
  let j = 0;
  while (i < before.length || j < next.length) {
    const a = before[i];
    const b = next[j];
    const order = a === undefined ? 1 : b === undefined ? -1 : (a.price - b.price) * sign;
    if (order < 0) {
      out.push({ side, price: (a as BookLevel).price, size: 0 });
      i += 1;
    } else if (order > 0) {
      out.push({ side, price: (b as BookLevel).price, size: (b as BookLevel).size });
      j += 1;
    } else {
      if ((a as BookLevel).size !== (b as BookLevel).size) out.push({ side, price: (b as BookLevel).price, size: (b as BookLevel).size });
      i += 1;
      j += 1;
    }
  }
}

/** Multiples of the tick a book is usually grouped by. */
const MULTIPLES = [1, 2, 5] as const;

/**
 * Price steps to group a book by: 1, 2, 5, 10, 20, 50… ticks, up to the largest that still leaves
 * eight steps within `span` (how far from the price the book is known).
 */
export function bookSteps(tick: number, span: number): number[] {
  if (!(tick > 0)) return [];
  const decimals = Math.min(10, Math.max(0, Math.ceil(-Math.log10(tick)) + 3));
  const steps = [tick];
  for (let decade = 1; decade <= 1e9; decade *= 10) {
    for (const m of MULTIPLES) {
      const step = Number((tick * m * decade).toFixed(decimals));
      if (step <= tick) continue;
      if (step * 8 > span) return steps;
      steps.push(step);
    }
  }
  return steps;
}

/**
 * The step that suits a book: the smallest of `steps` at least as wide as the usual gap between
 * neighbouring levels near the price (the median over the best 15 of each side), so most rows of
 * a ladder hold orders.
 */
export function naturalStep(book: LiveBookView, steps: readonly number[]): number | null {
  const { bids, asks } = book.levels(16);
  const gaps: number[] = [];
  for (const side of [bids, asks]) for (let i = 1; i < side.length; i += 1) gaps.push(Math.abs((side[i] as BookLevel).price - (side[i - 1] as BookLevel).price));
  if (gaps.length === 0 || steps.length === 0) return steps[0] ?? null;
  gaps.sort((a, b) => a - b);
  const usual = gaps[gaps.length >> 1] as number;
  return steps.find((s) => s >= usual * (1 - 1e-9)) ?? (steps[steps.length - 1] as number);
}
