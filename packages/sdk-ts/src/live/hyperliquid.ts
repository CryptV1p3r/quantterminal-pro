/**
 * Hyperliquid perpetuals market data without an API key (`wss://api.hyperliquid.xyz/ws` and
 * `POST https://api.hyperliquid.xyz/info`).
 *
 * Subscriptions (`{"method":"subscribe","subscription":{...}}`, acknowledged on channel
 * `subscriptionResponse`):
 * - `{type:"trades",coin}` → channel `trades`, `WsTrade[]` `{coin,side,px,sz,hash,time,tid,users}`;
 *   `side` is the aggressor: `"B"` bought, `"A"` sold.
 * - `{type:"bbo",coin}` → channel `bbo`, `{coin,time,bbo:[bid|null, ask|null]}`.
 * - `{type:"l2Book",coin,fast?}` → channel `l2Book`, `{coin,time,levels:[bids,asks]}` with levels
 *   `{px,sz,n}`; `fast: true` pushes the top 5 levels every 0.5 s instead of 20 levels every few
 *   seconds.
 * - `{type:"candle",coin,interval}` → channel `candle`, `{t,T,s,i,o,c,h,l,v,n}`.
 * The server closes a connection it has sent nothing to for 60 s; `{"method":"ping"}` is answered
 * with `{"channel":"pong"}`. Per IP: 10 connections, 30 new connections a minute, 1,000
 * subscriptions, 2,000 messages sent a minute.
 *
 * Coins of builder-deployed (HIP-3) perp dexes are `dex:COIN` (`xyz:SP500`, the S&P 500 perp
 * of Trade[XYZ]) and stream exactly like the first dex's coins.
 *
 * Candles carry no quote volume and no trade sequence. REST bars estimate quote volume as
 * volume × (high + low + close) / 3 (the typical price); bars built from live trades sum
 * price × size exactly.
 */

import type { NormalizedBar } from '../primitives.ts';
import type { HistoryPage } from './binance.ts';
import { supportsInterval } from './timeframes.ts';
import { finiteNumber, integer, LiveParseError, record, text, type BookLevel, type LiveEvent, type LiveKline } from './types.ts';

export const HYPERLIQUID_WS_URL = 'wss://api.hyperliquid.xyz/ws';
export const HYPERLIQUID_INFO_URL = 'https://api.hyperliquid.xyz/info';
export const HYPERLIQUID_PING = '{"method":"ping"}';
/** Ping well inside the 60 s idle disconnect. */
export const HYPERLIQUID_PING_INTERVAL_MS = 50_000;
export const HYPERLIQUID_IDLE_TIMEOUT_MS = 60_000;
export const HYPERLIQUID_MAX_SUBSCRIPTIONS = 1000;
export const HYPERLIQUID_CONNECTION_ATTEMPTS = { count: 30, windowMs: 60_000 } as const;
/** Messages this client sends: 30 a second and 1,900 a minute, under the 2,000 a minute limit. */
export const HYPERLIQUID_CONTROL_LIMITS = [
  { count: 30, windowMs: 1_000 },
  { count: 1_900, windowMs: 60_000 },
] as const;
/** `candleSnapshot` page size this client requests. */
export const HYPERLIQUID_CANDLES_PAGE = 1000;
/** Only the most recent 5,000 candles of a series are available. */
export const HYPERLIQUID_CANDLES_AVAILABLE = 5000;

export type HyperliquidSubscription =
  | { type: 'trades'; coin: string }
  | { type: 'bbo'; coin: string }
  | { type: 'l2Book'; coin: string; fast?: boolean }
  | { type: 'candle'; coin: string; interval: string };

export interface HyperliquidStreamOptions {
  timeframes: readonly string[];
  /** Best bid/ask (default true). */
  bbo?: boolean;
  /** Level-2 book for the DOM ladder (default false). */
  book?: boolean;
  /** `fast: true` on `l2Book` (default true). */
  fast?: boolean;
}

/**
 * A perp as Hyperliquid names it: `BTC` or `kPEPE` on the first perp dex, `dex:COIN` on a
 * builder-deployed (HIP-3) dex (`xyz:SP500`, `xyz:XYZ100`), case-sensitive. The same name
 * works in every subscription and in `candleSnapshot`.
 */
const COIN = /^(?:[a-z0-9]{1,16}:)?[A-Za-z0-9]{1,20}$/;

export function isHyperliquidCoin(coin: string): boolean {
  return COIN.test(coin);
}

/** Subscription keys for one coin (canonical JSON, used as stream ids by the connection). */
export function hyperliquidStreams(coin: string, options: HyperliquidStreamOptions): string[] {
  if (!isHyperliquidCoin(coin)) throw new RangeError(`not a Hyperliquid coin: ${JSON.stringify(coin)}`);
  const subs: HyperliquidSubscription[] = [{ type: 'trades', coin }];
  if (options.bbo ?? true) subs.push({ type: 'bbo', coin });
  if (options.book ?? false) subs.push(options.fast ?? true ? { type: 'l2Book', coin, fast: true } : { type: 'l2Book', coin });
  for (const interval of options.timeframes) {
    if (!supportsInterval('hyperliquid', interval)) throw new RangeError(`Hyperliquid has no ${interval} candles`);
    subs.push({ type: 'candle', coin, interval });
  }
  return subs.map((s) => JSON.stringify(s));
}

export function hyperliquidSubscribe(stream: string, method: 'subscribe' | 'unsubscribe' = 'subscribe'): string {
  return JSON.stringify({ method, subscription: JSON.parse(stream) as HyperliquidSubscription });
}

function level(value: unknown, field: string): BookLevel {
  const l = record(value, field);
  return { price: finiteNumber(l.px, `${field}.px`), size: finiteNumber(l.sz, `${field}.sz`) };
}

function levels(value: unknown, field: string): BookLevel[] {
  if (!Array.isArray(value)) throw new LiveParseError(`${field} is not an array`);
  return value.map((l, i) => level(l, `${field}[${i}]`));
}

/** Parses one candle object (WebSocket push or `candleSnapshot` row). */
export function parseHyperliquidCandle(value: unknown, eventMs: number): LiveKline {
  const c = record(value, 'candle');
  return {
    venue: 'hyperliquid',
    symbol: text(c.s, 'candle.s'),
    timeframe: text(c.i, 'candle.i'),
    openMs: integer(c.t, 'candle.t'),
    closeMs: integer(c.T, 'candle.T'),
    open: finiteNumber(c.o, 'candle.o'),
    high: finiteNumber(c.h, 'candle.h'),
    low: finiteNumber(c.l, 'candle.l'),
    close: finiteNumber(c.c, 'candle.c'),
    volume: finiteNumber(c.v, 'candle.v'),
    quoteVolume: null,
    trades: integer(c.n, 'candle.n'),
    final: false,
    firstSeq: null,
    lastSeq: null,
    eventMs,
  };
}

export function parseHyperliquidFrame(frame: string, recvMs: number): LiveEvent[] {
  let value: unknown;
  try {
    value = JSON.parse(frame);
  } catch {
    throw new LiveParseError('frame is not JSON');
  }
  const message = record(value, 'frame');
  const channel = message.channel;
  const data = message.data;
  switch (channel) {
    case 'pong':
      return [{ kind: 'pong', recvMs }];
    case 'subscriptionResponse':
      return [{ kind: 'subscription', ok: true, detail: JSON.stringify(data ?? null), recvMs }];
    case 'error':
      return [{ kind: 'subscription', ok: false, detail: typeof data === 'string' ? data : JSON.stringify(data ?? null), recvMs }];
    case 'trades': {
      if (!Array.isArray(data)) throw new LiveParseError('trades data is not an array');
      return data.map((raw, i) => {
        const t = record(raw, `trades[${i}]`);
        const side = t.side;
        if (side !== 'B' && side !== 'A') throw new LiveParseError(`trades[${i}].side is not B or A`);
        const size = finiteNumber(t.sz, `trades[${i}].sz`);
        if (size < 0) throw new LiveParseError(`trades[${i}].sz is negative`);
        const time = integer(t.time, `trades[${i}].time`);
        return {
          kind: 'trade' as const,
          recvMs,
          trade: {
            venue: 'hyperliquid' as const,
            symbol: text(t.coin, `trades[${i}].coin`),
            tradeId: String(integer(t.tid, `trades[${i}].tid`)),
            firstSeq: null,
            lastSeq: null,
            count: 1,
            tsMs: time,
            eventMs: time,
            price: finiteNumber(t.px, `trades[${i}].px`),
            size,
            side: side === 'B' ? ('BUY' as const) : ('SELL' as const),
          },
        };
      });
    }
    case 'bbo': {
      const d = record(data, 'bbo data');
      const pair = d.bbo;
      if (!Array.isArray(pair) || pair.length !== 2) throw new LiveParseError('bbo is not a [bid, ask] pair');
      return [
        {
          kind: 'top',
          recvMs,
          top: {
            venue: 'hyperliquid',
            symbol: text(d.coin, 'bbo.coin'),
            tsMs: integer(d.time, 'bbo.time'),
            seq: null,
            bid: pair[0] === null ? null : level(pair[0], 'bbo[0]'),
            ask: pair[1] === null ? null : level(pair[1], 'bbo[1]'),
          },
        },
      ];
    }
    case 'l2Book': {
      const d = record(data, 'l2Book data');
      const sides = d.levels;
      if (!Array.isArray(sides) || sides.length !== 2) throw new LiveParseError('l2Book levels is not [bids, asks]');
      return [
        {
          kind: 'depth',
          recvMs,
          depth: { venue: 'hyperliquid', symbol: text(d.coin, 'l2Book.coin'), tsMs: integer(d.time, 'l2Book.time'), seq: null, bids: levels(sides[0], 'bids'), asks: levels(sides[1], 'asks') },
        },
      ];
    }
    case 'candle': {
      const rows = Array.isArray(data) ? data : [data];
      return rows.map((row) => ({ kind: 'kline' as const, recvMs, kline: parseHyperliquidCandle(row, recvMs) }));
    }
    default:
      throw new LiveParseError(`unknown Hyperliquid channel ${JSON.stringify(channel)}`);
  }
}

export function hyperliquidCandleRequest(coin: string, interval: string, startTime: number, endTime: number): { type: 'candleSnapshot'; req: { coin: string; interval: string; startTime: number; endTime: number } } {
  if (!isHyperliquidCoin(coin)) throw new RangeError(`not a Hyperliquid coin: ${JSON.stringify(coin)}`);
  if (!supportsInterval('hyperliquid', interval)) throw new RangeError(`Hyperliquid has no ${interval} candles`);
  return { type: 'candleSnapshot', req: { coin, interval, startTime: Math.trunc(startTime), endTime: Math.trunc(endTime) } };
}

/** Converts `candleSnapshot` rows to bars, oldest first; the last is forming if it has not closed by `nowMs`. */
export function parseHyperliquidCandles(rows: unknown, coin: string, interval: string, nowMs: number): HistoryPage {
  if (!Array.isArray(rows)) throw new LiveParseError('candleSnapshot response is not an array');
  const byOpen = new Map<number, NormalizedBar>();
  let lastClose = -Infinity;
  let lastOpen = -Infinity;
  rows.forEach((row) => {
    const k = parseHyperliquidCandle(row, nowMs);
    if (k.timeframe !== interval) throw new LiveParseError(`candle interval ${k.timeframe} is not ${interval}`);
    byOpen.set(k.openMs, {
      symbol: coin,
      venue: 'hyperliquid',
      asset_class: 'CRYPTO',
      timeframe: interval,
      ts_open: k.openMs,
      open: k.open,
      high: k.high,
      low: k.low,
      close: k.close,
      volume: k.volume,
      quote_volume: (k.volume * (k.high + k.low + k.close)) / 3,
      trades_count: k.trades,
    });
    if (k.openMs > lastOpen) {
      lastOpen = k.openMs;
      lastClose = k.closeMs;
    }
  });
  const bars = [...byOpen.values()].sort((a, b) => a.ts_open - b.ts_open);
  return { bars, forming: bars.length > 0 && lastClose >= nowMs ? lastOpen : null };
}
