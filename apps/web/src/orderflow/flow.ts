/** The order flow analysis of a tape in the Rust core: what the worker runs and what it returns. */

import {
  absorption,
  bookSnapshots,
  classifyTrades,
  deltaBars,
  footprint,
  icebergs,
  prevailingQuotes,
  tradeProfile,
  type Absorption,
  type BookSnapshot,
  type DeltaBars,
  type Footprint,
  type FootprintConfig,
  type Iceberg,
  type PriceProfile,
} from '@quantterminal/quant-wasm';
import type { BookColumns, TradeColumns } from '@quantterminal/sdk';

import { snapshotTimes } from './model.ts';

export interface FlowTape {
  /** Whose tape it is, so an answer for another market is never shown. */
  market: string;
  trades: TradeColumns;
  book: BookColumns;
  tickSize: number;
}

export interface FlowConfig {
  timeframeMs: number;
  rowTicks: number;
  imbalance: FootprintConfig['imbalance'];
  ratio: number;
  minVolume: number;
  stacked: number;
  /** Aggressor sides from the feed, or by the Lee-Ready rule against the book. */
  sides: 'feed' | 'lee-ready';
}

export interface FlowAnalysis {
  fp: Footprint;
  delta: DeltaBars;
  profile: PriceProfile;
  ice: Iceberg[];
  absorbed: Absorption[];
  /** The sides used, when they are not the feed's, and how often the two agree. */
  side: Float64Array | null;
  agreement: number | null;
  /** Time the core took. */
  ms: number;
}

export interface FlowRequests {
  analyse: { args: { tape: FlowTape; config: FlowConfig }; result: FlowAnalysis };
  snapshots: { args: { tape: FlowTape }; result: BookSnapshot[] };
}

export function analyse({ trades: raw, book, tickSize }: FlowTape, config: FlowConfig): FlowAnalysis {
  const started = performance.now();
  const hasBook = book.tsMs.length > 0;
  let trades = raw;
  let side: Float64Array | null = null;
  let agreement: number | null = null;
  if (config.sides === 'lee-ready' && hasBook) {
    const quotes = prevailingQuotes(book, tickSize, raw.tsMs);
    side = Float64Array.from(classifyTrades(raw.price, { bid: quotes.bid.map((b) => b ?? Number.NaN), ask: quotes.ask.map((a) => a ?? Number.NaN) }).side);
    let agree = 0;
    for (let i = 0; i < side.length; i++) if (side[i] === raw.side[i]) agree++;
    agreement = side.length > 0 ? agree / side.length : null;
    trades = { ...raw, side };
  }
  const fp = footprint(trades, tickSize, {
    timeframe_ms: config.timeframeMs,
    row_ticks: config.rowTicks,
    imbalance: config.imbalance,
    imbalance_ratio: config.ratio,
    min_imbalance_volume: config.minVolume,
    stacked_rows: config.stacked,
  });
  return {
    fp,
    delta: deltaBars(trades, config.timeframeMs),
    profile: tradeProfile(trades, tickSize, config.rowTicks, 0.7),
    ice: hasBook ? icebergs(book, trades, tickSize) : [],
    absorbed: absorption(trades, tickSize),
    side,
    agreement,
    ms: performance.now() - started,
  };
}

/** The book every quarter second of a tape, for playing it back. */
export function snapshots({ trades, book, tickSize }: FlowTape): BookSnapshot[] {
  const first = book.tsMs[0];
  if (first === undefined) return [];
  const start = Math.min(trades.tsMs[0] ?? first, first);
  const end = trades.tsMs[trades.tsMs.length - 1] ?? start;
  return bookSnapshots(book, tickSize, snapshotTimes(start, end, 250), 40);
}
