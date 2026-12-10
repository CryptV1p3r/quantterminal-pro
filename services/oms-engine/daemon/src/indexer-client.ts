/**
 * dYdX indexer REST client.
 *
 * Plain `fetch` with a timeout on every request (the SDK's REST client sets none). Network
 * failures, timeouts, 429 and 5xx raise `VenueUnavailableError`; 404 is "not found" (`null`).
 */
import { VenueUnavailableError, describe } from './errors.ts';
import {
  type Candle,
  type IndexerFill,
  type IndexerOrder,
  type IndexerPosition,
  type MarketInfo,
  type OrderBook,
  parseCandles,
  parseFills,
  parseMarkets,
  parseOrder,
  parseOrderBook,
  parseOrders,
  parsePositions,
} from './indexer.ts';

type Query = Record<string, string | number | boolean | null | undefined>;

export class IndexerClient {
  readonly baseUrl: string;
  readonly #timeoutMs: number;

  constructor(baseUrl: string, timeoutMs = 10_000) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.#timeoutMs = timeoutMs;
  }

  async #get(path: string, query: Query = {}): Promise<unknown> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    let response: Response;
    try {
      response = await fetch(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      throw new VenueUnavailableError(`indexer ${path}: ${describe(error)}`);
    }
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (response.status === 429 || response.status >= 500) {
      await response.body?.cancel();
      throw new VenueUnavailableError(`indexer ${path}: HTTP ${response.status}`);
    }
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`indexer refused ${path}: HTTP ${response.status} ${text.slice(0, 300)}`);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new VenueUnavailableError(`indexer ${path}: unreadable response`);
    }
  }

  async markets(): Promise<Map<string, MarketInfo>> {
    return parseMarkets(await this.#get('/v4/perpetualMarkets'));
  }

  async orderbook(ticker: string): Promise<OrderBook> {
    const raw = await this.#get(`/v4/orderbooks/perpetualMarket/${encodeURIComponent(ticker)}`);
    return raw === null ? { bids: [], asks: [] } : parseOrderBook(raw);
  }

  /** Orders that can still fill: OPEN, UNTRIGGERED and BEST_EFFORT_OPENED. */
  async openOrders(owner: string, subaccount: number, ticker: string): Promise<IndexerOrder[]> {
    const out: IndexerOrder[] = [];
    for (const status of ['OPEN', 'UNTRIGGERED', 'BEST_EFFORT_OPENED']) {
      const raw = await this.#get('/v4/orders', {
        address: owner,
        subaccountNumber: subaccount,
        ticker,
        tickerType: 'PERPETUAL',
        status,
        limit: 1000,
      });
      if (raw !== null) out.push(...parseOrders(raw));
    }
    return out;
  }

  /** The latest `limit` orders of any status, newest first. */
  async recentOrders(owner: string, subaccount: number, ticker: string, limit: number): Promise<IndexerOrder[]> {
    const raw = await this.#get('/v4/orders', {
      address: owner,
      subaccountNumber: subaccount,
      ticker,
      tickerType: 'PERPETUAL',
      limit,
      returnLatestOrders: true,
    });
    return raw === null ? [] : parseOrders(raw);
  }

  async order(id: string): Promise<IndexerOrder | null> {
    const raw = await this.#get(`/v4/orders/${encodeURIComponent(id)}`);
    return raw === null ? null : parseOrder(raw);
  }

  /** Fills newest first, at or below `beforeHeight` when given. */
  async fills(
    owner: string,
    subaccount: number,
    ticker: string,
    limit: number,
    beforeHeight: number | null,
  ): Promise<IndexerFill[]> {
    const raw = await this.#get('/v4/fills', {
      address: owner,
      subaccountNumber: subaccount,
      ticker,
      tickerType: 'PERPETUAL',
      limit,
      createdBeforeOrAtHeight: beforeHeight,
    });
    return raw === null ? [] : parseFills(raw);
  }

  async positions(owner: string, subaccount: number): Promise<IndexerPosition[]> {
    const raw = await this.#get('/v4/perpetualPositions', {
      address: owner,
      subaccountNumber: subaccount,
      status: 'OPEN',
    });
    return raw === null ? [] : parsePositions(raw);
  }

  /** Candles newest first; `resolution` is the indexer's (1MIN, 5MINS, ..., 1DAY). */
  async candles(ticker: string, resolution: string, limit: number): Promise<Candle[]> {
    const raw = await this.#get(`/v4/candles/perpetualMarkets/${encodeURIComponent(ticker)}`, {
      resolution,
      limit,
    });
    return raw === null ? [] : parseCandles(raw);
  }
}
