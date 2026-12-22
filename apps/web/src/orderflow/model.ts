/**
 * Pure helpers of the order flow workspace: reading tick and book files, the tick size of a
 * tape, footprint bars as chart items, and the rows of the DOM ladder at a point in time.
 */

import type { Absorption, BookSnapshot, Footprint, Iceberg } from '@quantterminal/quant-wasm';
import type { BookLevel } from '@quantterminal/sdk/live';
import { decodeNormalizedTick, type BookUpdateRow, type NormalizedTick, type TradeColumns } from '@quantterminal/sdk';

/** Compact volume text: 0.125, 12.5, 830, 1.2k, 3.4M. */
export function formatSize(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e6) return `${(v / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (a >= 1e4) return `${(v / 1e3).toFixed(a >= 1e5 ? 0 : 1)}k`;
  if (a >= 100 || Number.isInteger(v)) return String(Math.round(v));
  return String(Number(v.toFixed(a >= 10 ? 1 : 3)));
}

/** Decimal places of a price as written (up to 10). */
function decimalsOf(x: number): number {
  for (let d = 0; d <= 10; d++) if (Math.abs(Math.round(x * 10 ** d) - x * 10 ** d) < 1e-7) return d;
  return 10;
}

/**
 * The tick size of a tape: the smallest step between distinct traded or quoted prices, rounded
 * to the prices' own decimals (0.1 for 97000.1 / 97000.3, 0.25 for 6000.25 / 6000.75).
 */
export function inferTickSize(prices: ArrayLike<number>): number | null {
  const distinct = Array.from(new Set(Array.from(prices).filter(Number.isFinite))).sort((a, b) => a - b);
  if (distinct.length < 2) return null;
  const decimals = Math.max(...distinct.slice(0, 2000).map(decimalsOf));
  const scale = 10 ** decimals;
  const units = distinct.map((p) => Math.round(p * scale));
  let g = 0;
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  for (let i = 1; i < units.length; i++) g = gcd(g, Math.abs((units[i] ?? 0) - (units[i - 1] ?? 0)));
  return g > 0 ? g / scale : null;
}

/** Rows a footprint bar should have to be read at a glance. */
const FOOTPRINT_ROWS = 24;

/**
 * Ticks per footprint row that give the bars of a tape about two dozen rows each, as 1, 2 or 5
 * times a power of ten: a Bitcoin minute spans thousands of one-cent ticks.
 */
export function rowTicksFor(trades: TradeColumns, tickSize: number, timeframeMs: number): number {
  const ranges: number[] = [];
  let bar = NaN;
  let high = -Infinity;
  let low = Infinity;
  for (let i = 0; i <= trades.tsMs.length; i++) {
    const next = i === trades.tsMs.length ? Infinity : Math.floor((trades.tsMs[i] ?? 0) / timeframeMs);
    if (next !== bar) {
      if (high >= low) ranges.push(high - low);
      [bar, high, low] = [next, -Infinity, Infinity];
    }
    const price = trades.price[i] ?? NaN;
    if (price > high) high = price;
    if (price < low) low = price;
  }
  ranges.sort((a, b) => a - b);
  const wanted = (ranges[ranges.length >> 1] ?? 0) / tickSize / FOOTPRINT_ROWS;
  for (let decade = 1; decade < 1e9; decade *= 10) for (const m of [1, 2, 5]) if (m * decade >= wanted) return m * decade;
  return 1;
}

export class TapeFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TapeFileError';
  }
}

const BOOK_COLUMNS = ['symbol', 'venue', 'ts_ns', 'seq', 'side', 'price', 'size', 'snapshot'] as const;

/** Book updates from JSON (an array of rows) or CSV with the `book_updates` columns. */
export function parseBookFile(name: string, text: string): BookUpdateRow[] {
  if (/\.json$/i.test(name) || text.trimStart().startsWith('[')) {
    const value: unknown = JSON.parse(text);
    if (!Array.isArray(value)) throw new TapeFileError(`${name}: expected a JSON array of book updates`);
    return value.map((row, i) => bookRow(row as Record<string, unknown>, i));
  }
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  const header = (lines[0] ?? '').split(',').map((h) => h.trim());
  const at = BOOK_COLUMNS.map((c) => header.indexOf(c));
  const missing = BOOK_COLUMNS.filter((_, i) => at[i] === -1);
  if (missing.length > 0) throw new TapeFileError(`${name}: missing columns ${missing.join(', ')}`);
  return lines.slice(1).map((line, i) => {
    const cells = line.split(',');
    const cell = (c: number) => (cells[at[c] ?? -1] ?? '').trim();
    return bookRow(
      {
        symbol: cell(0),
        venue: cell(1),
        ts_ns: cell(2),
        seq: Number(cell(3)),
        side: cell(4),
        price: Number(cell(5)),
        size: Number(cell(6)),
        snapshot: ['true', '1'].includes(cell(7).toLowerCase()) ? true : ['false', '0'].includes(cell(7).toLowerCase()) ? false : cell(7),
      },
      i,
    );
  });
}

function bookRow(row: Record<string, unknown>, i: number): BookUpdateRow {
  if (row === null || typeof row !== 'object') throw new TapeFileError(`book row ${i}: not an object`);
  const extra = Object.keys(row).filter((k) => !(BOOK_COLUMNS as readonly string[]).includes(k));
  if (extra.length > 0) throw new TapeFileError(`book row ${i}: unknown field ${extra[0]}`);
  const ts = row.ts_ns;
  if (typeof ts !== 'string' && typeof ts !== 'number' && typeof ts !== 'bigint') throw new TapeFileError(`book row ${i}: ts_ns is missing`);
  if (typeof ts === 'number' && !Number.isSafeInteger(ts)) throw new TapeFileError(`book row ${i}: ts_ns must be a decimal string (it exceeds 2^53)`);
  return {
    symbol: String(row.symbol),
    venue: String(row.venue),
    ts_ns: typeof ts === 'bigint' ? ts : String(ts),
    seq: Number(row.seq),
    side: row.side as 'BID' | 'ASK',
    price: Number(row.price),
    size: Number(row.size),
    snapshot: row.snapshot as boolean,
  };
}

/** Ticks from a JSON array of `NormalizedTick` rows (strictly decoded). */
export function parseTicksJson(name: string, text: string): NormalizedTick[] {
  const value: unknown = JSON.parse(text);
  if (!Array.isArray(value)) throw new TapeFileError(`${name}: expected a JSON array of NormalizedTick rows`);
  return value.map((row, i) => decodeNormalizedTick(row, `[${i}]`));
}

// -- footprint chart items -------------------------------------------------------------------------

/** One footprint bar as the chart's custom series takes it (time in seconds). */
export interface FootprintItem {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  delta: number;
  trades: number;
  rowSize: number;
  tickSize: number;
  prices: number[];
  bid: number[];
  ask: number[];
  buyImbalance: boolean[];
  sellImbalance: boolean[];
  poc: number | null;
  valueAreaHigh: number | null;
  valueAreaLow: number | null;
  /** Largest bid or ask cell of the bar (colour scale). */
  maxCell: number;
}

export function footprintItems(fp: Footprint): FootprintItem[] {
  return fp.bars.map((b) => ({
    time: b.ts_open_ms / 1000,
    open: b.open,
    high: b.high,
    low: b.low,
    close: b.close,
    volume: b.volume,
    delta: b.delta,
    trades: b.trades,
    rowSize: fp.row_size,
    tickSize: fp.tick_size,
    prices: b.prices,
    bid: b.bid,
    ask: b.ask,
    buyImbalance: b.buy_imbalance,
    sellImbalance: b.sell_imbalance,
    poc: b.poc,
    valueAreaHigh: b.value_area_high,
    valueAreaLow: b.value_area_low,
    maxCell: Math.max(0, ...b.bid, ...b.ask),
  }));
}

// -- DOM ladder ------------------------------------------------------------------------------------

/** Index of the last element `<= t` in sorted `xs` (-1 when none). */
export function lastAtOrBefore(xs: ArrayLike<number>, t: number): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((xs[mid] ?? Infinity) <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** Times at which to precompute book snapshots: every `stepMs` over the tape, at most `max`. */
export function snapshotTimes(startMs: number, endMs: number, stepMs: number, max = 6000): number[] {
  if (!(endMs >= startMs)) return [];
  const step = Math.max(stepMs, (endMs - startMs) / max);
  const out: number[] = [];
  for (let t = startMs; t <= endMs; t += step) out.push(Math.round(t));
  if (out[out.length - 1] !== endMs) out.push(endMs);
  return out;
}

export interface LadderRow {
  price: number;
  bid: number;
  ask: number;
  /** Volume sold into the bid (sell aggressors) at this price in the trade window. */
  sold: number;
  /** Volume bought from the ask (buy aggressors) at this price in the trade window. */
  bought: number;
  iceberg: Iceberg | null;
  absorption: Absorption | null;
  best: 'bid' | 'ask' | null;
  /** False beyond the levels the venue sends: an empty row there means unknown, not empty. */
  known: boolean;
}

export interface LadderView {
  rows: LadderRow[];
  bestBid: number | null;
  bestAsk: number | null;
  /** Price of the centre row. */
  centre: number;
  maxSize: number;
  maxTraded: number;
}

/** The row of a price at `step`: bids and sells round down, asks and buys up, as exchanges group a book. */
export function rowOf(price: number, step: number, side: 'bid' | 'ask'): number {
  return side === 'bid' ? Math.floor(price / step + 1e-6) : Math.ceil(price / step - 1e-6);
}

/** Decimals that print every multiple of `step`. */
export function stepDecimals(step: number): number {
  for (let d = 0; d <= 10; d++) if (Math.abs(Math.round(step * 10 ** d) - step * 10 ** d) < 1e-7) return d;
  return 10;
}

export interface LadderParts {
  /** Levels best first, at any price step not coarser than `step`. */
  bids: readonly BookLevel[];
  asks: readonly BookLevel[];
  best: { bid: number | null; ask: number | null };
  /** Traded volume by row (`rowOf`). */
  sold: ReadonlyMap<number, number>;
  bought: ReadonlyMap<number, number>;
  icebergs: readonly Iceberg[];
  absorptions: readonly Absorption[];
  /** Price per row. */
  step: number;
  /** Row in the middle, and how many to build around it. */
  centre: number;
  rows: number;
  /** Lowest bid and highest ask up to which every level is known (`null`: all of it). */
  reach?: { bid: number | null; ask: number | null };
}

/** The rows of a ladder, highest price first. */
export function ladderRows(parts: LadderParts): LadderView {
  const { step, best } = parts;
  const sum = (levels: readonly BookLevel[], side: 'bid' | 'ask') => {
    const out = new Map<number, number>();
    for (const l of levels) {
      const k = rowOf(l.price, step, side);
      out.set(k, (out.get(k) ?? 0) + l.size);
    }
    return out;
  };
  const bids = sum(parts.bids, 'bid');
  const asks = sum(parts.asks, 'ask');
  const ice = new Map(parts.icebergs.map((i) => [rowOf(i.price, step, i.side), i]));
  const absorbed = new Map(parts.absorptions.map((a) => [rowOf(a.price, step, a.side), a]));
  const bidRow = best.bid === null ? null : rowOf(best.bid, step, 'bid');
  const askRow = best.ask === null ? null : rowOf(best.ask, step, 'ask');
  const low = parts.reach?.bid == null ? -Infinity : rowOf(parts.reach.bid, step, 'ask');
  const high = parts.reach?.ask == null ? Infinity : rowOf(parts.reach.ask, step, 'bid');
  const out: LadderRow[] = [];
  let maxSize = 0;
  let maxTraded = 0;
  const top = parts.centre + Math.floor(parts.rows / 2);
  for (let k = top; k > top - parts.rows; k--) {
    const row: LadderRow = {
      price: Number((k * step).toFixed(10)),
      bid: bids.get(k) ?? 0,
      ask: asks.get(k) ?? 0,
      sold: parts.sold.get(k) ?? 0,
      bought: parts.bought.get(k) ?? 0,
      iceberg: ice.get(k) ?? null,
      absorption: absorbed.get(k) ?? null,
      best: k === bidRow ? 'bid' : k === askRow ? 'ask' : null,
      known: k >= low && k <= high,
    };
    maxSize = Math.max(maxSize, row.bid, row.ask);
    maxTraded = Math.max(maxTraded, row.sold, row.bought);
    out.push(row);
  }
  return { rows: out, bestBid: best.bid, bestAsk: best.ask, centre: Number((parts.centre * step).toFixed(10)), maxSize, maxTraded };
}

export interface LadderInput {
  snapshot: BookSnapshot | undefined;
  trades: TradeColumns;
  icebergs: readonly Iceberg[];
  absorptions: readonly Absorption[];
  /** Price per row. */
  step: number;
  timeMs: number;
  /** Trades of the last `windowMs` count as traded volume. */
  windowMs: number;
  rows: number;
  /** Rows to shift the ladder by (scrolling), from the mid price. */
  offset: number;
}

/**
 * The ladder of a stored tape at `timeMs`: resting size from the latest snapshot, traded volume per
 * price over the trade window, icebergs alive at that time and absorptions seen within the window.
 */
export function ladderView(input: LadderInput): LadderView {
  const { snapshot, trades, step, timeMs, windowMs, rows } = input;
  const best = { bid: snapshot?.bids[0]?.price ?? null, ask: snapshot?.asks[0]?.price ?? null };
  const lastTrade = lastAtOrBefore(trades.tsMs, timeMs);
  const mid = best.bid !== null && best.ask !== null ? (best.bid + best.ask) / 2 : (best.bid ?? best.ask ?? (lastTrade >= 0 ? (trades.price[lastTrade] ?? 0) : 0));
  const sold = new Map<number, number>();
  const bought = new Map<number, number>();
  for (let i = lastTrade; i >= 0 && (trades.tsMs[i] ?? -Infinity) > timeMs - windowMs; i--) addTraded(sold, bought, step, trades.price[i] ?? 0, trades.size[i] ?? 0, trades.side[i] ?? 0);
  return ladderRows({
    bids: snapshot?.bids ?? [],
    asks: snapshot?.asks ?? [],
    best,
    sold,
    bought,
    icebergs: icebergsAt(input.icebergs, timeMs),
    absorptions: absorptionsAt(input.absorptions, timeMs, windowMs),
    step,
    centre: Math.round(mid / step) + input.offset,
    rows,
  });
}

/** Adds a trade to the traded volume of its row: into the bid when sold, from the ask when bought. */
export function addTraded(sold: Map<number, number>, bought: Map<number, number>, step: number, price: number, size: number, side: number): void {
  const into = side > 0 ? bought : sold;
  const k = rowOf(price, step, side > 0 ? 'ask' : 'bid');
  into.set(k, (into.get(k) ?? 0) + size);
}

/** Icebergs still refilling at a time. */
export function icebergsAt(list: readonly Iceberg[], timeMs: number): Iceberg[] {
  return list.filter((i) => i.start_ts_ms <= timeMs && (i.end_ts_ms === null || i.end_ts_ms >= timeMs));
}

/** Absorptions seen in the `windowMs` before a time. */
export function absorptionsAt(list: readonly Absorption[], timeMs: number, windowMs: number): Absorption[] {
  return list.filter((a) => a.ts_ms <= timeMs && a.ts_ms > timeMs - windowMs);
}

/**
 * The row to centre a live ladder on: the one it has while the best bid and ask stay in the middle
 * half of its rows, so prices hold still under the eye, and the mid once they leave it.
 */
export function followCentre(current: number | null, midRow: number, rows: number): number {
  return current !== null && Math.abs(midRow - current) <= Math.floor(rows / 4) ? current : midRow;
}

/** Snapshots looked at for the price step that suits a stored tape. */
const STEP_SAMPLES = 40;

/**
 * The step at which most rows of a stored tape's ladder hold orders: the smallest of `steps` at
 * least as wide as the median gap between neighbouring levels near the price.
 */
export function storedStep(snapshots: readonly BookSnapshot[], steps: readonly number[]): number | null {
  const gaps: number[] = [];
  const every = Math.max(1, Math.floor(snapshots.length / STEP_SAMPLES));
  for (let i = 0; i < snapshots.length; i += every) {
    for (const side of [snapshots[i]?.bids ?? [], snapshots[i]?.asks ?? []]) {
      for (let k = 1; k < Math.min(16, side.length); k++) gaps.push(Math.abs((side[k]?.price ?? 0) - (side[k - 1]?.price ?? 0)));
    }
  }
  gaps.sort((a, b) => a - b);
  const usual = gaps[gaps.length >> 1];
  if (usual === undefined) return steps[0] ?? null;
  return steps.find((s) => s >= usual * (1 - 1e-9)) ?? steps[steps.length - 1] ?? null;
}

// -- order book ------------------------------------------------------------------------------------

export interface BookRowView {
  price: number;
  size: number;
  /** Size from the best price to this one. */
  total: number;
}

/** Levels with their running total, best first. */
export function cumulative(levels: readonly BookLevel[]): BookRowView[] {
  let total = 0;
  return levels.map((l) => {
    total += l.size;
    return { price: l.price, size: l.size, total };
  });
}

/** Decimals for a column of sizes, so they line up: fewer as the sizes grow. */
export function sizeDecimals(largest: number): number {
  return largest >= 10_000 ? 0 : largest >= 1_000 ? 1 : largest >= 100 ? 2 : largest >= 1 ? 3 : 5;
}
