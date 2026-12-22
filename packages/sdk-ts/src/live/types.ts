/**
 * Shared shapes of the live market data feed: what the venue parsers produce and what the
 * candle builder, the book state and the hub consume. Venue payloads never leave the parsers.
 */

/** Venues with keyless public market data. Lowercase slugs, as stored in the lake. */
export type LiveVenue = 'binance' | 'hyperliquid';

export const LIVE_VENUES: readonly LiveVenue[] = ['binance', 'hyperliquid'];

/**
 * One print. On Binance an aggregate trade (one taker order at one price, raw trade ids
 * `firstSeq..lastSeq`) or a raw trade (`firstSeq = lastSeq = t`); on Hyperliquid one fill.
 */
export interface LiveTrade {
  venue: LiveVenue;
  /** Canonical symbol: `BTCUSDT` on Binance, the coin (`BTC`) on Hyperliquid. */
  symbol: string;
  /** Venue id as text; the tick's primary key in the lake. */
  tradeId: string;
  /**
   * Raw trade ids covered, used to reconcile with kline snapshots (Binance kline `f`/`L`).
   * `null` where the venue's candles carry no trade sequence (Hyperliquid).
   */
  firstSeq: number | null;
  lastSeq: number | null;
  /** Number of raw trades in the print (aggregate trades cover several). */
  count: number;
  /** Trade time, epoch ms. */
  tsMs: number;
  /** Event time on the venue, epoch ms. */
  eventMs: number;
  price: number;
  size: number;
  /** Aggressor (taker) side. */
  side: 'BUY' | 'SELL';
}

/** A venue candle: a Binance kline event or a Hyperliquid candle push. */
export interface LiveKline {
  venue: LiveVenue;
  symbol: string;
  timeframe: string;
  openMs: number;
  closeMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** Quote volume; `null` where the venue does not report it (Hyperliquid). */
  quoteVolume: number | null;
  trades: number;
  /** The venue declared the bar closed (Binance `x`). Hyperliquid candles never say so. */
  final: boolean;
  /** Raw trade ids the snapshot covers (Binance `f`/`L`; `null` on Hyperliquid). */
  firstSeq: number | null;
  lastSeq: number | null;
  /** Event time, epoch ms (Binance `E`; receive time on Hyperliquid). */
  eventMs: number;
}

export interface BookLevel {
  price: number;
  size: number;
}

/** Best bid and ask (Binance `bookTicker`, Hyperliquid `bbo`). */
export interface LiveTopOfBook {
  venue: LiveVenue;
  symbol: string;
  tsMs: number;
  /** Order book update id (Binance `u`); `null` on Hyperliquid, which orders by `tsMs`. */
  seq: number | null;
  bid: BookLevel | null;
  ask: BookLevel | null;
}

/** A snapshot of the book (Binance `/api/v3/depth` and `depth20`, Hyperliquid `l2` and `l2Book`). */
export interface LiveDepth {
  venue: LiveVenue;
  symbol: string;
  tsMs: number;
  /** Order book update id (Binance `lastUpdateId`); `null` on Hyperliquid. */
  seq: number | null;
  /** Best first. */
  bids: BookLevel[];
  asks: BookLevel[];
  /** The first message of a diff stream (Hyperliquid `l2`): the diffs after it count from it. */
  base?: true;
}

/** Changes of the book since the message before (Binance `depthUpdate`, Hyperliquid `l2`). */
export interface LiveDepthDiff {
  venue: LiveVenue;
  symbol: string;
  tsMs: number;
  /** First and last order book update id covered (Binance `U`, `u`); `null` on Hyperliquid. */
  firstSeq: number | null;
  lastSeq: number | null;
  /** The resting size now of every level that changed; 0 removes it. */
  bids: BookLevel[];
  asks: BookLevel[];
  /**
   * Hyperliquid: positions, best first, in the book before this message of the levels that are
   * gone; they are removed before `bids` and `asks` are set. `null` on Binance.
   */
  removed: { bids: number[]; asks: number[] } | null;
}

export type LiveEvent =
  | { kind: 'trade'; trade: LiveTrade; recvMs: number }
  | { kind: 'kline'; kline: LiveKline; recvMs: number }
  | { kind: 'top'; top: LiveTopOfBook; recvMs: number }
  | { kind: 'depth'; depth: LiveDepth; recvMs: number }
  | { kind: 'diff'; diff: LiveDepthDiff; recvMs: number }
  /** The venue will close the connection at `atMs` (Binance `serverShutdown`). */
  | { kind: 'shutdown'; atMs: number; recvMs: number }
  /** Answer to a control message (Binance `{"result":..,"id":..}` or an error). */
  | { kind: 'control'; id: number; result: unknown; error: { code: number; msg: string } | null; recvMs: number }
  /** Application-level pong (Hyperliquid `{"channel":"pong"}`). */
  | { kind: 'pong'; recvMs: number }
  /** A subscription was acknowledged or refused. */
  | { kind: 'subscription'; ok: boolean; detail: string; recvMs: number };

/** Thrown for a frame that does not match the venue's documented shape. */
export class LiveParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LiveParseError';
  }
}

/** One level-2 row as the order flow core and `OrderFlowStore.ingestBook` take it. */
export interface BookRow {
  tsMs: number;
  /** Order within the feed. */
  seq: number;
  side: 'BID' | 'ASK';
  price: number;
  /** Resting size after the update; 0 removes the level. */
  size: number;
  /** Rows sharing `tsMs` with `snapshot = true` replace the book. */
  snapshot: boolean;
}

export function finiteNumber(value: unknown, field: string): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  if (!Number.isFinite(n)) throw new LiveParseError(`${field} is not a finite number: ${JSON.stringify(value)}`);
  return n;
}

export function integer(value: unknown, field: string): number {
  const n = finiteNumber(value, field);
  if (!Number.isSafeInteger(n)) throw new LiveParseError(`${field} is not a safe integer: ${JSON.stringify(value)}`);
  return n;
}

export function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new LiveParseError(`${field} is not an object`);
  return value as Record<string, unknown>;
}

export function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value === '') throw new LiveParseError(`${field} is not a non-empty string`);
  return value;
}
