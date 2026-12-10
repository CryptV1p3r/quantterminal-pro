/**
 * The dYdX indexer's data, parsed.
 *
 * The indexer sends decimals as strings and ids as strings; these parsers turn REST responses
 * and websocket messages into typed values once, so the gateway never handles raw JSON.
 */

export type Side = 'BUY' | 'SELL';

export type IndexerOrderStatus =
  | 'OPEN'
  | 'FILLED'
  | 'CANCELED'
  | 'BEST_EFFORT_CANCELED'
  | 'UNTRIGGERED'
  | 'BEST_EFFORT_OPENED';

const ORDER_STATUSES: ReadonlySet<string> = new Set([
  'OPEN',
  'FILLED',
  'CANCELED',
  'BEST_EFFORT_CANCELED',
  'UNTRIGGERED',
  'BEST_EFFORT_OPENED',
]);

export interface MarketInfo {
  ticker: string;
  clobPairId: number;
  /** ACTIVE, PAUSED, CANCEL_ONLY, POST_ONLY, INITIALIZING, FINAL_SETTLEMENT. */
  status: string;
  oraclePrice: number;
  tickSize: number;
  stepSize: number;
  atomicResolution: number;
  stepBaseQuantums: number;
  quantumConversionExponent: number;
  subticksPerTick: number;
  initialMarginFraction: number;
}

export interface BookLevel {
  price: number;
  size: number;
}

export interface OrderBook {
  /** Best (highest) first. */
  bids: BookLevel[];
  /** Best (lowest) first. */
  asks: BookLevel[];
}

export interface IndexerOrder {
  /** The indexer's id (a UUID derived from subaccount, client id, CLOB pair and flags). */
  id: string;
  clientId: number;
  clobPairId: number;
  orderFlags: number;
  ticker: string;
  side: Side;
  size: number;
  totalFilled: number;
  price: number;
  type: string;
  status: IndexerOrderStatus;
  triggerPrice: number | null;
  goodTilBlock: number | null;
  createdAtHeight: number | null;
  /** Epoch milliseconds. */
  updatedAt: number | null;
  removalReason: string | null;
}

export interface IndexerFill {
  id: string;
  orderId: string | null;
  ticker: string;
  side: Side;
  size: number;
  price: number;
  /** Quote currency; negative for a maker rebate. */
  fee: number;
  liquidity: 'MAKER' | 'TAKER';
  /** Epoch milliseconds. */
  createdAt: number;
  createdAtHeight: number;
}

export interface IndexerPosition {
  ticker: string;
  /** Signed: negative for a short. */
  size: number;
  entryPrice: number;
  realizedPnl: number;
  unrealizedPnl: number;
  netFunding: number;
}

export interface Candle {
  /** Epoch milliseconds. */
  startedAt: number;
  open: number;
  high: number;
  low: number;
  close: number;
  baseVolume: number;
  usdVolume: number;
  trades: number;
}

export interface FeeRates {
  maker: number;
  taker: number;
}

export interface OraclePrice {
  ticker: string;
  price: number;
  /** Epoch milliseconds. */
  ts: number;
}

/** A message on the indexer websocket. */
export interface StreamMessage {
  type: string;
  channel?: string;
  id?: string;
  contents?: unknown;
  message?: string;
}

export class ParseError extends Error {
  override name = 'ParseError';
}

type Raw = Record<string, unknown>;

function record(value: unknown, what: string): Raw {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ParseError(`${what} is not an object`);
  }
  return value as Raw;
}

function array(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new ParseError(`${what} is not a list`);
  return value;
}

function text(raw: Raw, key: string): string {
  const value = raw[key];
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  throw new ParseError(`${key} is missing`);
}

function number(raw: Raw, key: string): number {
  const value = raw[key];
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof parsed !== 'number' || !Number.isFinite(parsed)) {
    throw new ParseError(`${key} is not a number`);
  }
  return parsed;
}

function optionalNumber(raw: Raw, key: string): number | null {
  const value = raw[key];
  if (value === undefined || value === null || value === '') return null;
  return number(raw, key);
}

function time(raw: Raw, key: string): number {
  const value = raw[key];
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) throw new ParseError(`${key} is not a time`);
  return ms;
}

function side(raw: Raw): Side {
  const value = text(raw, 'side');
  if (value !== 'BUY' && value !== 'SELL') throw new ParseError(`unknown side ${value}`);
  return value;
}

export function parseMarket(raw: unknown): MarketInfo {
  const m = record(raw, 'market');
  return {
    ticker: text(m, 'ticker'),
    clobPairId: number(m, 'clobPairId'),
    status: typeof m['status'] === 'string' ? m['status'] : 'ACTIVE',
    oraclePrice: optionalNumber(m, 'oraclePrice') ?? 0,
    tickSize: number(m, 'tickSize'),
    stepSize: number(m, 'stepSize'),
    atomicResolution: number(m, 'atomicResolution'),
    stepBaseQuantums: number(m, 'stepBaseQuantums'),
    quantumConversionExponent: number(m, 'quantumConversionExponent'),
    subticksPerTick: number(m, 'subticksPerTick'),
    initialMarginFraction: optionalNumber(m, 'initialMarginFraction') ?? 0,
  };
}

/** `GET /v4/perpetualMarkets` → markets by ticker. */
export function parseMarkets(raw: unknown): Map<string, MarketInfo> {
  const markets = record(record(raw, 'response')['markets'], 'markets');
  const out = new Map<string, MarketInfo>();
  for (const value of Object.values(markets)) {
    const market = parseMarket(value);
    out.set(market.ticker, market);
  }
  return out;
}

function levels(value: unknown, what: string): BookLevel[] {
  return array(value ?? [], what).map((level) => {
    if (Array.isArray(level)) {
      return { price: Number(level[0]), size: Number(level[1]) };
    }
    const l = record(level, what);
    return { price: number(l, 'price'), size: number(l, 'size') };
  });
}

/** `GET /v4/orderbooks/perpetualMarket/{ticker}`. */
export function parseOrderBook(raw: unknown): OrderBook {
  const book = record(raw, 'orderbook');
  const bids = levels(book['bids'], 'bids').filter((l) => l.size > 0);
  const asks = levels(book['asks'], 'asks').filter((l) => l.size > 0);
  bids.sort((a, b) => b.price - a.price);
  asks.sort((a, b) => a.price - b.price);
  return { bids, asks };
}

export function parseOrder(raw: unknown): IndexerOrder {
  const o = record(raw, 'order');
  const status = text(o, 'status');
  if (!ORDER_STATUSES.has(status)) throw new ParseError(`unknown order status ${status}`);
  return {
    id: text(o, 'id'),
    clientId: number(o, 'clientId'),
    clobPairId: number(o, 'clobPairId'),
    orderFlags: number(o, 'orderFlags'),
    ticker: typeof o['ticker'] === 'string' ? o['ticker'] : '',
    side: side(o),
    size: number(o, 'size'),
    totalFilled: optionalNumber(o, 'totalFilled') ?? 0,
    price: number(o, 'price'),
    type: typeof o['type'] === 'string' ? o['type'] : 'LIMIT',
    status: status as IndexerOrderStatus,
    triggerPrice: optionalNumber(o, 'triggerPrice'),
    goodTilBlock: optionalNumber(o, 'goodTilBlock'),
    createdAtHeight: optionalNumber(o, 'createdAtHeight'),
    updatedAt: typeof o['updatedAt'] === 'string' ? time(o, 'updatedAt') : null,
    removalReason: typeof o['removalReason'] === 'string' ? o['removalReason'] : null,
  };
}

export function parseOrders(raw: unknown): IndexerOrder[] {
  return array(raw, 'orders').map(parseOrder);
}

export function parseFill(raw: unknown): IndexerFill {
  const f = record(raw, 'fill');
  const liquidity = text(f, 'liquidity');
  const ticker = typeof f['market'] === 'string' ? f['market'] : text(f, 'ticker');
  return {
    id: text(f, 'id'),
    orderId: typeof f['orderId'] === 'string' ? f['orderId'] : null,
    ticker,
    side: side(f),
    size: number(f, 'size'),
    price: number(f, 'price'),
    fee: optionalNumber(f, 'fee') ?? 0,
    liquidity: liquidity === 'MAKER' ? 'MAKER' : 'TAKER',
    createdAt: time(f, 'createdAt'),
    createdAtHeight: number(f, 'createdAtHeight'),
  };
}

/** `GET /v4/fills` → fills, newest first. */
export function parseFills(raw: unknown): IndexerFill[] {
  return array(record(raw, 'response')['fills'], 'fills').map(parseFill);
}

/** `GET /v4/perpetualPositions`. */
export function parsePositions(raw: unknown): IndexerPosition[] {
  return array(record(raw, 'response')['positions'], 'positions').map((value) => {
    const p = record(value, 'position');
    let size = number(p, 'size');
    // Older indexers report an unsigned size with a side.
    if (p['side'] === 'SHORT' && size > 0) size = -size;
    return {
      ticker: text(p, 'market'),
      size,
      entryPrice: number(p, 'entryPrice'),
      realizedPnl: optionalNumber(p, 'realizedPnl') ?? 0,
      unrealizedPnl: optionalNumber(p, 'unrealizedPnl') ?? 0,
      netFunding: optionalNumber(p, 'netFunding') ?? 0,
    };
  });
}

/** `GET /v4/candles/perpetualMarkets/{ticker}` → candles, newest first. */
export function parseCandles(raw: unknown): Candle[] {
  return array(record(raw, 'response')['candles'], 'candles').map((value) => {
    const c = record(value, 'candle');
    return {
      startedAt: time(c, 'startedAt'),
      open: number(c, 'open'),
      high: number(c, 'high'),
      low: number(c, 'low'),
      close: number(c, 'close'),
      baseVolume: number(c, 'baseTokenVolume'),
      usdVolume: number(c, 'usdVolume'),
      trades: number(c, 'trades'),
    };
  });
}

/** Oracle prices in a `v4_markets` message: `{oraclePrices: {...}}` updates or the initial
 * `{markets: {...}}` snapshot. */
export function parseOraclePrices(contents: unknown, now: number): OraclePrice[] {
  const c = record(contents, 'contents');
  const out: OraclePrice[] = [];
  const updates = c['oraclePrices'];
  if (updates !== undefined) {
    for (const [ticker, value] of Object.entries(record(updates, 'oraclePrices'))) {
      const p = record(value, 'oraclePrice');
      const ts = typeof p['effectiveAt'] === 'string' ? Date.parse(p['effectiveAt']) : NaN;
      out.push({ ticker, price: number(p, 'oraclePrice'), ts: Number.isFinite(ts) ? ts : now });
    }
  }
  const markets = c['markets'];
  if (markets !== undefined) {
    for (const [ticker, value] of Object.entries(record(markets, 'markets'))) {
      const price = optionalNumber(record(value, 'market'), 'oraclePrice');
      if (price !== null) out.push({ ticker, price, ts: now });
    }
  }
  return out;
}

/** Orders and fills in a `v4_subaccounts` message (initial snapshot or update). */
export function parseSubaccountContents(contents: unknown): {
  orders: IndexerOrder[];
  fills: IndexerFill[];
} {
  const c = record(contents, 'contents');
  const orders = c['orders'] === undefined ? [] : parseOrders(c['orders']);
  const fills = c['fills'] === undefined ? [] : array(c['fills'], 'fills').map(parseFill);
  return { orders, fills };
}

export function parseStreamMessage(data: string): StreamMessage {
  const m = record(JSON.parse(data), 'message');
  const type = m['type'];
  if (typeof type !== 'string') throw new ParseError('message has no type');
  const out: StreamMessage = { type };
  if (typeof m['channel'] === 'string') out.channel = m['channel'];
  if (typeof m['id'] === 'string') out.id = m['id'];
  if ('contents' in m) out.contents = m['contents'];
  if (typeof m['message'] === 'string') out.message = m['message'];
  return out;
}
