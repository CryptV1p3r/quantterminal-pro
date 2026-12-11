/**
 * Pure helpers of the order flow workspace: reading tick and book files, the tick size of a
 * tape, footprint bars as chart items, and the rows of the DOM ladder at a point in time.
 */

import type { Absorption, BookSnapshot, Footprint, Iceberg } from '@quantterminal/quant-wasm';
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

export interface LadderInput {
  snapshot: BookSnapshot | undefined;
  trades: TradeColumns;
  icebergs: readonly Iceberg[];
  absorptions: readonly Absorption[];
  tickSize: number;
  timeMs: number;
  /** Trades of the last `windowMs` count as traded volume. */
  windowMs: number;
  rows: number;
  /** Rows to shift the ladder by (scrolling), from the mid price. */
  offset: number;
}

const tickOf = (price: number, tick: number) => Math.round(price / tick);

/**
 * The ladder at `timeMs`: resting size from the latest snapshot, traded volume per price over the
 * trade window, icebergs alive at that time and absorptions seen within the window.
 */
export function ladderView(input: LadderInput): LadderView {
  const { snapshot, trades, tickSize: tick, timeMs, windowMs, rows } = input;
  const bestBid = snapshot?.bids[0]?.price ?? null;
  const bestAsk = snapshot?.asks[0]?.price ?? null;
  const lastTrade = lastAtOrBefore(trades.tsMs, timeMs);
  const mid =
    bestBid !== null && bestAsk !== null ? (bestBid + bestAsk) / 2 : (bestBid ?? bestAsk ?? (lastTrade >= 0 ? (trades.price[lastTrade] ?? 0) : 0));
  const centreTick = Math.round(mid / tick) + input.offset;
  const top = centreTick + Math.floor(rows / 2);
  const bids = new Map((snapshot?.bids ?? []).map((l) => [tickOf(l.price, tick), l.size]));
  const asks = new Map((snapshot?.asks ?? []).map((l) => [tickOf(l.price, tick), l.size]));
  const sold = new Map<number, number>();
  const bought = new Map<number, number>();
  for (let i = lastTrade; i >= 0 && (trades.tsMs[i] ?? -Infinity) > timeMs - windowMs; i--) {
    const k = tickOf(trades.price[i] ?? 0, tick);
    const into = (trades.side[i] ?? 0) > 0 ? bought : sold;
    into.set(k, (into.get(k) ?? 0) + (trades.size[i] ?? 0));
  }
  const ice = new Map<number, Iceberg>();
  for (const i of input.icebergs) {
    if (i.start_ts_ms <= timeMs && (i.end_ts_ms === null || i.end_ts_ms >= timeMs)) ice.set(tickOf(i.price, tick), i);
  }
  const absorbed = new Map<number, Absorption>();
  for (const a of input.absorptions) {
    if (a.ts_ms <= timeMs && a.ts_ms > timeMs - windowMs) absorbed.set(tickOf(a.price, tick), a);
  }
  const out: LadderRow[] = [];
  let maxSize = 0;
  let maxTraded = 0;
  for (let k = top; k > top - rows; k--) {
    const row: LadderRow = {
      price: Number((k * tick).toFixed(10)),
      bid: bids.get(k) ?? 0,
      ask: asks.get(k) ?? 0,
      sold: sold.get(k) ?? 0,
      bought: bought.get(k) ?? 0,
      iceberg: ice.get(k) ?? null,
      absorption: absorbed.get(k) ?? null,
    };
    maxSize = Math.max(maxSize, row.bid, row.ask);
    maxTraded = Math.max(maxTraded, row.sold, row.bought);
    out.push(row);
  }
  return { rows: out, bestBid, bestAsk, centre: Number((centreTick * tick).toFixed(10)), maxSize, maxTraded };
}
