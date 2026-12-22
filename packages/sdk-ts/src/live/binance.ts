/**
 * Binance spot market data without an API key: the market-data-only hosts
 * `wss://data-stream.binance.vision` (combined streams) and `https://data-api.binance.vision`
 * (REST). Neither serves user data, so nothing here can carry credentials.
 *
 * Streams (Binance Spot WebSocket Streams documentation):
 * - `<symbol>@aggTrade`: `{e,E,s,a,p,q,f,l,T,m,M}`; `m` = buyer is the maker, so the aggressor
 *   sold. `f..l` are the raw trade ids the aggregate covers.
 * - `<symbol>@trade`: `{e,E,s,t,p,q,T,m,M}`.
 * - `<symbol>@kline_<interval>`: `{e,E,s,k:{t,T,s,i,f,L,o,c,h,l,v,n,x,q,V,Q,B}}`, pushed every
 *   1 s for `1s` and every 2 s otherwise; `x` marks the closed bar, `f`/`L` the raw trade ids.
 * - `<symbol>@bookTicker`: `{u,s,b,B,a,A}` on every best bid/ask change.
 * - `<symbol>@depth@100ms`: `{e:"depthUpdate",E,s,U,u,b,a}`, the new size of every level that
 *   changed in the last 100 ms, over the update ids `U..u`. With a REST snapshot
 *   (`/api/v3/depth`, at most 5,000 levels a side) it gives the whole book (`book.ts`).
 * - `<symbol>@depth20@100ms`: `{lastUpdateId,bids,asks}`, top 20 levels every 100 ms (no symbol
 *   or time in the payload: the stream name gives the symbol, receive time the timestamp). Parsed,
 *   not subscribed: it hides everything below the 20th level.
 * - `serverShutdown`: `{e:"serverShutdown",E,T}` before maintenance (`!serverShutdown` on
 *   combined connections).
 * Combined frames are `{"stream":"<name>","data":<payload>}`; control answers are
 * `{"result":..,"id":..}` or `{"error":{"code":..,"msg":..},"id":..}`.
 *
 * Limits: 5 incoming messages per second per connection (pings, pongs and JSON control messages
 * all count), 1,024 streams per connection, 300 connection attempts per 5 minutes per IP, a
 * connection lives 24 hours, and the server pings every 20 s expecting a pong with the ping's
 * payload within a minute.
 */

import type { NormalizedBar } from '../primitives.ts';
import { finiteNumber, integer, LiveParseError, record, text, type BookLevel, type LiveDepth, type LiveEvent } from './types.ts';
import { supportsInterval } from './timeframes.ts';

export const BINANCE_WS_BASE = 'wss://data-stream.binance.vision:443';
export const BINANCE_REST_BASE = 'https://data-api.binance.vision';
export const BINANCE_MAX_STREAMS_PER_SOCKET = 1024;
/** Incoming messages per second the server accepts on one connection. */
export const BINANCE_MAX_INCOMING_PER_SECOND = 5;
/**
 * JSON control messages this client sends per second: one below the limit so the pong answering
 * a server ping always fits in the same second.
 */
export const BINANCE_CONTROL_PER_SECOND = BINANCE_MAX_INCOMING_PER_SECOND - 1;
export const BINANCE_CONNECTION_ATTEMPTS = { count: 300, windowMs: 5 * 60_000 } as const;
export const BINANCE_CONNECTION_LIFETIME_MS = 24 * 3_600_000;
export const BINANCE_PING_INTERVAL_MS = 20_000;
export const BINANCE_PONG_DEADLINE_MS = 60_000;
/** `/api/v3/klines` returns at most this many rows. */
export const BINANCE_KLINES_LIMIT = 1000;
/** Streams per SUBSCRIBE/UNSUBSCRIBE message. */
export const BINANCE_PARAMS_PER_MESSAGE = 200;

export type BinanceTradeStream = 'aggTrade' | 'trade';

export interface BinanceStreamOptions {
  /** Trade stream for per-trade candle updates; default `aggTrade`. */
  trades?: BinanceTradeStream;
  /** Kline intervals to reconcile bar boundaries. */
  timeframes: readonly string[];
  /** Best bid/ask on every change (default true). */
  bookTicker?: boolean;
  /** Every depth change, each 100 ms, for the order book (default false). */
  depth?: boolean;
}

const SYMBOL = /^[A-Z0-9]{2,20}$/;

export function isBinanceSymbol(symbol: string): boolean {
  return SYMBOL.test(symbol);
}

/** Stream names for one symbol, lowercase as the combined endpoint requires. */
export function binanceStreams(symbol: string, options: BinanceStreamOptions): string[] {
  if (!isBinanceSymbol(symbol)) throw new RangeError(`not a Binance symbol: ${JSON.stringify(symbol)}`);
  const s = symbol.toLowerCase();
  const streams = [`${s}@${options.trades ?? 'aggTrade'}`];
  if (options.bookTicker ?? true) streams.push(`${s}@bookTicker`);
  if (options.depth ?? false) streams.push(`${s}@depth@100ms`);
  for (const tf of options.timeframes) {
    if (!supportsInterval('binance', tf)) throw new RangeError(`Binance has no ${tf} klines`);
    streams.push(`${s}@kline_${tf}`);
  }
  return streams;
}

/** Combined stream URL; the streams are subscribed when the connection opens. */
export function binanceCombinedUrl(streams: readonly string[], base: string = BINANCE_WS_BASE): string {
  if (streams.length === 0) throw new RangeError('a combined stream URL needs at least one stream');
  if (streams.length > BINANCE_MAX_STREAMS_PER_SOCKET) throw new RangeError(`at most ${BINANCE_MAX_STREAMS_PER_SOCKET} streams per connection`);
  return `${base}/stream?streams=${streams.join('/')}`;
}

/** `SUBSCRIBE` / `UNSUBSCRIBE` / `LIST_SUBSCRIPTIONS` control message. */
export function binanceControl(method: 'SUBSCRIBE' | 'UNSUBSCRIBE' | 'LIST_SUBSCRIPTIONS', id: number, params: readonly string[] = []): string {
  return method === 'LIST_SUBSCRIPTIONS' ? JSON.stringify({ method, id }) : JSON.stringify({ method, params, id });
}

function levels(value: unknown, field: string): BookLevel[] {
  if (!Array.isArray(value)) throw new LiveParseError(`${field} is not an array`);
  return value.map((level, i) => {
    if (!Array.isArray(level) || level.length < 2) throw new LiveParseError(`${field}[${i}] is not a [price, quantity] pair`);
    return { price: finiteNumber(level[0], `${field}[${i}][0]`), size: finiteNumber(level[1], `${field}[${i}][1]`) };
  });
}

function symbolOfStream(stream: string): string {
  const at = stream.indexOf('@');
  return (at < 0 ? stream : stream.slice(0, at)).toUpperCase();
}

/** Parses one payload (unwrapped from the combined envelope). */
function parsePayload(stream: string | null, payload: Record<string, unknown>, recvMs: number, clockOffsetMs: number): LiveEvent[] {
  const e = payload.e;
  if (e === 'aggTrade' || e === 'trade') {
    const agg = e === 'aggTrade';
    const id = integer(agg ? payload.a : payload.t, agg ? 'a' : 't');
    const first = agg ? integer(payload.f, 'f') : id;
    const last = agg ? integer(payload.l, 'l') : id;
    if (last < first) throw new LiveParseError('aggTrade l is before f');
    if (typeof payload.m !== 'boolean') throw new LiveParseError('m is not a boolean');
    const size = finiteNumber(payload.q, 'q');
    if (size < 0) throw new LiveParseError('q is negative');
    return [
      {
        kind: 'trade',
        recvMs,
        trade: {
          venue: 'binance',
          symbol: text(payload.s, 's'),
          // Raw trade ids live in their own namespace so a lake never mixes them with aggregates.
          tradeId: agg ? String(id) : `t${id}`,
          firstSeq: first,
          lastSeq: last,
          count: last - first + 1,
          tsMs: integer(payload.T, 'T'),
          eventMs: integer(payload.E, 'E'),
          price: finiteNumber(payload.p, 'p'),
          size,
          side: payload.m ? 'SELL' : 'BUY',
        },
      },
    ];
  }
  if (e === 'kline') {
    const k = record(payload.k, 'k');
    if (typeof k.x !== 'boolean') throw new LiveParseError('k.x is not a boolean');
    return [
      {
        kind: 'kline',
        recvMs,
        kline: {
          venue: 'binance',
          symbol: text(k.s ?? payload.s, 'k.s'),
          timeframe: text(k.i, 'k.i'),
          openMs: integer(k.t, 'k.t'),
          closeMs: integer(k.T, 'k.T'),
          open: finiteNumber(k.o, 'k.o'),
          high: finiteNumber(k.h, 'k.h'),
          low: finiteNumber(k.l, 'k.l'),
          close: finiteNumber(k.c, 'k.c'),
          volume: finiteNumber(k.v, 'k.v'),
          quoteVolume: finiteNumber(k.q, 'k.q'),
          trades: integer(k.n, 'k.n'),
          final: k.x,
          // A bar without trades reports f = L = -1.
          firstSeq: integer(k.f, 'k.f'),
          lastSeq: integer(k.L, 'k.L'),
          eventMs: integer(payload.E, 'E'),
        },
      },
    ];
  }
  if (e === 'serverShutdown') {
    return [{ kind: 'shutdown', atMs: integer(payload.T ?? payload.E, 'T'), recvMs }];
  }
  if (e === undefined && 'u' in payload && 'b' in payload && 'a' in payload) {
    const bidSize = finiteNumber(payload.B, 'B');
    const askSize = finiteNumber(payload.A, 'A');
    return [
      {
        kind: 'top',
        recvMs,
        top: {
          venue: 'binance',
          symbol: text(payload.s, 's'),
          tsMs: recvMs + clockOffsetMs,
          seq: integer(payload.u, 'u'),
          bid: bidSize > 0 ? { price: finiteNumber(payload.b, 'b'), size: bidSize } : null,
          ask: askSize > 0 ? { price: finiteNumber(payload.a, 'a'), size: askSize } : null,
        },
      },
    ];
  }
  if (e === undefined && 'lastUpdateId' in payload) {
    if (stream === null) throw new LiveParseError('a partial depth payload needs its stream name for the symbol');
    return [
      {
        kind: 'depth',
        recvMs,
        depth: {
          venue: 'binance',
          symbol: symbolOfStream(stream),
          tsMs: recvMs + clockOffsetMs,
          seq: integer(payload.lastUpdateId, 'lastUpdateId'),
          bids: levels(payload.bids, 'bids'),
          asks: levels(payload.asks, 'asks'),
        },
      },
    ];
  }
  if (e === 'depthUpdate') {
    const firstSeq = integer(payload.U, 'U');
    const lastSeq = integer(payload.u, 'u');
    if (lastSeq < firstSeq) throw new LiveParseError('depthUpdate u is before U');
    return [
      {
        kind: 'diff',
        recvMs,
        diff: { venue: 'binance', symbol: text(payload.s, 's'), tsMs: integer(payload.E, 'E'), firstSeq, lastSeq, bids: levels(payload.b, 'b'), asks: levels(payload.a, 'a'), removed: null },
      },
    ];
  }
  throw new LiveParseError(`unknown Binance payload${stream === null ? '' : ` on ${stream}`}`);
}

/**
 * Parses one text frame from a combined (or raw) connection. `clockOffsetMs` (server minus
 * local clock) stamps payloads that carry no time.
 */
export function parseBinanceFrame(frame: string, recvMs: number, clockOffsetMs = 0): LiveEvent[] {
  let value: unknown;
  try {
    value = JSON.parse(frame);
  } catch {
    throw new LiveParseError('frame is not JSON');
  }
  const message = record(value, 'frame');
  if ('id' in message && ('result' in message || 'error' in message)) {
    const err = message.error === undefined || message.error === null ? null : record(message.error, 'error');
    return [
      {
        kind: 'control',
        recvMs,
        id: integer(message.id, 'id'),
        result: message.result ?? null,
        error: err === null ? null : { code: integer(err.code, 'error.code'), msg: String(err.msg ?? '') },
      },
    ];
  }
  if (typeof message.stream === 'string') {
    return parsePayload(message.stream, record(message.data, 'data'), recvMs, clockOffsetMs);
  }
  return parsePayload(null, message, recvMs, clockOffsetMs);
}

export interface KlinesQuery {
  symbol: string;
  interval: string;
  startTime?: number;
  endTime?: number;
  limit?: number;
}

export function binanceKlinesUrl(query: KlinesQuery, base: string = BINANCE_REST_BASE): string {
  if (!isBinanceSymbol(query.symbol)) throw new RangeError(`not a Binance symbol: ${JSON.stringify(query.symbol)}`);
  if (!supportsInterval('binance', query.interval)) throw new RangeError(`Binance has no ${query.interval} klines`);
  const limit = query.limit ?? BINANCE_KLINES_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > BINANCE_KLINES_LIMIT) throw new RangeError(`limit must be 1..${BINANCE_KLINES_LIMIT}`);
  const params = new URLSearchParams({ symbol: query.symbol, interval: query.interval, limit: String(limit) });
  if (query.startTime !== undefined) params.set('startTime', String(Math.trunc(query.startTime)));
  if (query.endTime !== undefined) params.set('endTime', String(Math.trunc(query.endTime)));
  return `${base}/api/v3/klines?${params.toString()}`;
}

/** Levels per side `/api/v3/depth` is asked for: request weight 250 of 6,000 a minute. */
export const BINANCE_DEPTH_LIMIT = 5000;

export function binanceDepthUrl(symbol: string, limit: number = BINANCE_DEPTH_LIMIT, base: string = BINANCE_REST_BASE): string {
  if (!isBinanceSymbol(symbol)) throw new RangeError(`not a Binance symbol: ${JSON.stringify(symbol)}`);
  if (!Number.isInteger(limit) || limit < 1 || limit > 5000) throw new RangeError('limit must be 1..5000');
  return `${base}/api/v3/depth?${new URLSearchParams({ symbol, limit: String(limit) }).toString()}`;
}

/** Parses a `/api/v3/depth` answer `{lastUpdateId,bids,asks}`; `tsMs` is when it was taken. */
export function parseBinanceDepth(body: unknown, symbol: string, tsMs: number): LiveDepth {
  const d = record(body, 'depth response');
  return { venue: 'binance', symbol, tsMs, seq: integer(d.lastUpdateId, 'lastUpdateId'), bids: levels(d.bids, 'bids'), asks: levels(d.asks, 'asks') };
}

export function binanceTimeUrl(base: string = BINANCE_REST_BASE): string {
  return `${base}/api/v3/time`;
}

/** A REST history page: bars oldest first; `forming` is the open of a bar that has not closed. */
export interface HistoryPage {
  bars: NormalizedBar[];
  forming: number | null;
}

/**
 * Parses `/api/v3/klines` rows `[openTime, open, high, low, close, volume, closeTime,
 * quoteVolume, trades, takerBuyBase, takerBuyQuote, ignore]`. The last row is still forming when
 * its close time is at or after `serverNowMs`.
 */
export function parseBinanceKlines(rows: unknown, symbol: string, interval: string, serverNowMs: number): HistoryPage {
  if (!Array.isArray(rows)) throw new LiveParseError('klines response is not an array');
  const bars: NormalizedBar[] = [];
  let forming: number | null = null;
  rows.forEach((row, i) => {
    if (!Array.isArray(row) || row.length < 9) throw new LiveParseError(`klines row ${i} has fewer than 9 fields`);
    const ts = integer(row[0], `row ${i} openTime`);
    const closeTime = integer(row[6], `row ${i} closeTime`);
    bars.push({
      symbol,
      venue: 'binance',
      asset_class: 'CRYPTO',
      timeframe: interval,
      ts_open: ts,
      open: finiteNumber(row[1], `row ${i} open`),
      high: finiteNumber(row[2], `row ${i} high`),
      low: finiteNumber(row[3], `row ${i} low`),
      close: finiteNumber(row[4], `row ${i} close`),
      volume: finiteNumber(row[5], `row ${i} volume`),
      quote_volume: finiteNumber(row[7], `row ${i} quoteVolume`),
      trades_count: integer(row[8], `row ${i} trades`),
    });
    if (i === rows.length - 1 && closeTime >= serverNowMs) forming = ts;
  });
  for (let i = 1; i < bars.length; i += 1) {
    if ((bars[i] as NormalizedBar).ts_open <= (bars[i - 1] as NormalizedBar).ts_open) throw new LiveParseError('klines rows are not in ascending open time');
  }
  return { bars, forming };
}

export function parseBinanceTime(body: unknown): number {
  return integer(record(body, 'time response').serverTime, 'serverTime');
}
