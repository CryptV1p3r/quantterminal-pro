/**
 * dYdX v4 for the OMS: the venue contract of `quantterminal_oms.venues.base.Venue`, served over
 * JSON-RPC by `rpc.ts`.
 *
 * Orders:
 * - MARKET (entries, flattens) are short-term IOC orders with a worst price `slippage` beyond the
 *   touch, valid for `shortTermBlocks` blocks. They are acknowledged after CheckTx.
 * - LIMIT orders are long-term (stateful, good for `statefulLifetimeS`); STOP_MARKET and
 *   STOP_LIMIT are conditional stop-loss orders triggered by the oracle price. Both are
 *   acknowledged once the block that includes them is committed, so a refusal is definitive.
 * - dYdX accepts reduce-only only on IOC executions, so the venue reports `reduce_only: false`
 *   (resting take-profits cannot carry it) and the gateway adds it where dYdX allows: stops and
 *   flattens that execute IOC.
 * - Amending is cancel and place (a new client id), so `amend` is false.
 *
 * Identity: the dYdX client id is a 32-bit hash of the OMS client id; lookups match it with the
 * CLOB pair, order flags, side and size. The indexer lags the chain by a block or two, so an
 * order this process sent within `indexGraceMs` that the indexer does not show yet is reported as
 * "unavailable" (look again later), never as "not at the venue".
 *
 * Events come from the indexer's subaccount channel; after a reconnect every working order is
 * looked up again. A short-term order the indexer marks BEST_EFFORT_CANCELED can still be matched
 * by another validator until its good-til-block passes, so it is reported cancelled only then.
 */
import {
  type Chain,
  CONDITIONAL,
  type ChainOrder,
  LONG_TERM,
  NotSentError,
  type OrderFlags,
  SHORT_TERM,
  type Signer,
} from './chain.ts';
import { VenueConfigError, VenueUnavailableError, describe } from './errors.ts';
import type { IndexerClient } from './indexer-client.ts';
import {
  type IndexerFill,
  type IndexerOrder,
  type MarketInfo,
  type StreamMessage,
  parseOraclePrices,
  parseSubaccountContents,
} from './indexer.ts';
import { addressOfKey, authorizeTradingKey, newTradingKey } from './keys.ts';
import { type KeyStore, type TradingKeyRecord, type TradingKeyView, viewOf } from './keystore.ts';
import {
  clientIdOf,
  isOnStep,
  quantumsOf,
  roundToStep,
  subticksOf,
} from './numeric.ts';
import type {
  Capabilities,
  ExecutionPreview,
  FillEvent,
  InstrumentSpec,
  OrderSnapshot,
  PreviewRequest,
  VenueEvent,
  VenueOrder,
} from './protocol.ts';
import type { Secret } from './secret.ts';
import { IndexerStream, type StreamOptions } from './stream.ts';

import type { NormalizedBar, PortfolioPosition } from '@quantterminal/sdk';

export type Indexer = Pick<
  IndexerClient,
  'markets' | 'orderbook' | 'openOrders' | 'recentOrders' | 'order' | 'fills' | 'positions' | 'candles'
>;

export interface GatewayOptions {
  chain: Chain;
  indexer: Indexer;
  websocketUrl: string;
  keys: KeyStore;
  venue?: string;
  clock?: () => number;
  /** Worst-price distance of market and stop-market orders, as a fraction. */
  slippage?: number;
  statefulLifetimeS?: number;
  shortTermBlocks?: number;
  cancelLifetimeS?: number;
  indexGraceMs?: number;
  blockTimeMs?: number;
  marketsTtlMs?: number;
  stream?: Omit<StreamOptions, 'url' | 'log'>;
  log?: (message: string) => void;
}

export const CAPABILITIES: Capabilities = {
  native_stop: true,
  native_stop_limit: true,
  amend: false,
  amend_stops: false,
  reduce_only: false,
  reserves_balance: false,
};

/** dYdX accepts short-term good-til-blocks up to this many blocks ahead (SDK bound). */
const SHORT_BLOCK_WINDOW = 20;
const MAX_STATEFUL_LIFETIME_S = 95 * 24 * 3600;
const ACCOUNT = /^(dydx1[02-9ac-hj-np-z]{38,58})(?:\/(\d{1,6}))?$/;
/** OMS timeframe → indexer candle resolution and its length. */
const RESOLUTIONS: Record<string, { resolution: string; ms: number }> = {
  '1m': { resolution: '1MIN', ms: 60_000 },
  '5m': { resolution: '5MINS', ms: 300_000 },
  '15m': { resolution: '15MINS', ms: 900_000 },
  '30m': { resolution: '30MINS', ms: 1_800_000 },
  '1h': { resolution: '1HOUR', ms: 3_600_000 },
  '4h': { resolution: '4HOURS', ms: 14_400_000 },
  '1d': { resolution: '1DAY', ms: 86_400_000 },
};
const FILL_PAGE = 1000;
const ENDED_RETENTION_MS = 10 * 60_000;

interface Tracked {
  clientId: string;
  owner: string;
  subaccount: number;
  ticker: string;
  clobPairId: number;
  flags: OrderFlags;
  dydxId: number;
  type: VenueOrder['type'];
  side: VenueOrder['side'];
  qty: number;
  price: number | null;
  trigger: number | null;
  goodTilBlock: number | null;
  sentAt: number | null;
  uuid: string | null;
  accepted: boolean;
  triggered: boolean;
  ended: boolean;
  endedAt: number | null;
  fills: Set<string>;
  filledQty: number;
  confirm: NodeJS.Timeout | undefined;
}

interface Found {
  order: IndexerOrder;
  status: OrderSnapshot['status'];
  triggered: boolean;
  reason: string;
  fills: IndexerFill[];
}

function flagsOf(type: VenueOrder['type']): OrderFlags {
  switch (type) {
    case 'MARKET':
      return SHORT_TERM;
    case 'LIMIT':
      return LONG_TERM;
    case 'STOP_MARKET':
    case 'STOP_LIMIT':
      return CONDITIONAL;
  }
}

/** `BTC-USD`, `BTC/USD`, `BTC/USD:USD` and `BTCUSD` all name dYdX's `BTC-USD`. */
export function tickerOf(symbol: string): string {
  const base = symbol.toUpperCase().split(':')[0] ?? symbol;
  if (base.includes('/')) return base.replace('/', '-');
  if (!base.includes('-') && base.endsWith('USD') && base.length > 3) {
    return `${base.slice(0, -3)}-USD`;
  }
  return base;
}

export function parseAccount(accountId: string): { owner: string; subaccount: number } {
  const match = ACCOUNT.exec(accountId);
  if (match === null) {
    throw new VenueConfigError(
      `account ${accountId} is not a dYdX account ("dydx1…" or "dydx1…/<subaccount>")`,
    );
  }
  return { owner: match[1] ?? accountId, subaccount: Number(match[2] ?? 0) };
}

function reasonOf(removal: string | null, fallback: string): string {
  if (removal === null) return fallback;
  return removal.replace(/^ORDER_REMOVAL_REASON_/, '').toLowerCase().replaceAll('_', ' ');
}

export class DydxGateway {
  readonly venue: string;
  readonly capabilities = CAPABILITIES;
  readonly #chain: Chain;
  readonly #indexer: Indexer;
  readonly #keys: KeyStore;
  readonly #clock: () => number;
  readonly #emit: (event: VenueEvent) => void;
  readonly #log: (message: string) => void;
  readonly #slippage: number;
  readonly #statefulLifetimeS: number;
  readonly #shortTermBlocks: number;
  readonly #cancelLifetimeS: number;
  readonly #indexGraceMs: number;
  readonly #blockTimeMs: number;
  readonly #marketsTtlMs: number;
  readonly #stream: IndexerStream;
  readonly #byClient = new Map<string, Tracked>();
  readonly #byKey = new Map<string, Tracked>();
  readonly #byUuid = new Map<string, Tracked>();
  readonly #foreign = new Set<string>();
  readonly #prices = new Map<string, Set<string>>();
  #markets: Map<string, MarketInfo> | undefined;
  #marketsAt = 0;
  #inbox: Promise<void> = Promise.resolve();
  #sweeper: NodeJS.Timeout | undefined;

  constructor(options: GatewayOptions, emit: (event: VenueEvent) => void) {
    this.venue = options.venue ?? 'dydx';
    this.#chain = options.chain;
    this.#indexer = options.indexer;
    this.#keys = options.keys;
    this.#clock = options.clock ?? Date.now;
    this.#emit = emit;
    this.#log = options.log ?? (() => undefined);
    this.#slippage = options.slippage ?? 0.05;
    this.#statefulLifetimeS = Math.min(options.statefulLifetimeS ?? 90 * 24 * 3600, MAX_STATEFUL_LIFETIME_S);
    this.#shortTermBlocks = Math.min(options.shortTermBlocks ?? 15, SHORT_BLOCK_WINDOW);
    this.#cancelLifetimeS = options.cancelLifetimeS ?? 60;
    this.#indexGraceMs = options.indexGraceMs ?? 30_000;
    this.#blockTimeMs = options.blockTimeMs ?? 1_000;
    this.#marketsTtlMs = options.marketsTtlMs ?? 60_000;
    if (!(this.#slippage > 0 && this.#slippage < 1)) {
      throw new RangeError('slippage must be between 0 and 1');
    }
    this.#stream = new IndexerStream(
      { ...options.stream, url: options.websocketUrl, log: this.#log },
      (message) => {
        this.#inbox = this.#inbox
          .then(() => this.#onStream(message))
          .catch((error: unknown) => this.#log(`stream message: ${describe(error)}`));
      },
      () => {
        this.#inbox = this.#inbox
          .then(() => this.#resyncAll())
          .catch((error: unknown) => this.#log(`resync after reconnect: ${describe(error)}`));
      },
    );
  }

  get streamConnections(): number {
    return this.#stream.connections;
  }

  /** Drops the indexer websocket (it reconnects); for tests and operators. */
  dropStream(): void {
    this.#stream.drop();
  }

  async start(): Promise<void> {
    for (const record of this.#keys.all()) {
      if (record.authenticatorId !== null) {
        this.#stream.subscribe('v4_subaccounts', `${record.owner}/${record.subaccount}`);
      }
    }
    this.#stream.start();
    this.#sweeper = setInterval(() => this.#sweep(), 60_000);
    this.#sweeper.unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.#sweeper);
    for (const t of this.#byClient.values()) clearTimeout(t.confirm);
    await this.#stream.stop();
    await this.#inbox;
  }

  // -- venue ------------------------------------------------------------------------------------

  async instrument(symbol: string): Promise<InstrumentSpec> {
    const market = await this.#market(symbol);
    return {
      symbol,
      tick_size: market.tickSize,
      lot_size: market.stepSize,
      min_qty: market.stepSize,
    };
  }

  async place(order: VenueOrder): Promise<VenueEvent[]> {
    const market = await this.#market(order.symbol);
    const signer = this.#signer(order.account_id);
    const t = this.#track(order, market);
    const now = this.#clock();
    if (market.status !== 'ACTIVE') {
      return this.#refuse(t, `${market.ticker} is ${market.status}`);
    }
    let chainOrder: ChainOrder;
    try {
      chainOrder = await this.#chainOrder(order, market, t);
    } catch (error) {
      if (error instanceof RangeError || error instanceof VenueConfigError) {
        return this.#refuse(t, error.message);
      }
      throw error;
    }
    t.sentAt = now;
    let outcome;
    try {
      outcome = await this.#chain.place(signer, chainOrder);
    } catch (error) {
      if (error instanceof NotSentError) {
        t.sentAt = null;
        throw new VenueUnavailableError(`not sent: ${error.message}`);
      }
      if (error instanceof VenueConfigError) throw error;
      throw new VenueUnavailableError(describe(error));
    }
    if (outcome.ok) {
      t.accepted = true;
      return [{ kind: 'accepted', ts: this.#clock(), client_id: t.clientId, venue_order_id: this.#venueId(t) }];
    }
    if (/already exists|duplicate|replacement/i.test(outcome.log)) {
      // An earlier attempt landed: let the engine look it up.
      throw new VenueUnavailableError(`already at the venue (${outcome.log})`);
    }
    return this.#refuse(t, outcome.log);
  }

  async cancel(order: VenueOrder): Promise<VenueEvent[]> {
    const market = await this.#market(order.symbol);
    const signer = this.#signer(order.account_id);
    const t = this.#track(order, market);
    const stateful = t.flags !== SHORT_TERM;
    const height = stateful ? 0 : await this.#height();
    let outcome;
    try {
      outcome = await this.#chain.cancel(signer, {
        clobPairId: t.clobPairId,
        clientId: t.dydxId,
        orderFlags: t.flags,
        goodTilBlock: stateful ? 0 : height + SHORT_BLOCK_WINDOW,
        goodTilBlockTime: stateful ? Math.floor(this.#clock() / 1000) + this.#cancelLifetimeS : 0,
      });
    } catch (error) {
      if (error instanceof VenueConfigError) throw error;
      throw new VenueUnavailableError(describe(error));
    }
    if (outcome.ok) {
      if (!stateful) {
        // Short-term cancels are best effort until the good-til-block passes.
        this.#confirmLater(t, (SHORT_BLOCK_WINDOW + 2) * this.#blockTimeMs);
        return [];
      }
      if (t.ended) return [];
      this.#end(t);
      return [{ kind: 'cancelled', ts: this.#clock(), client_id: t.clientId, reason: 'cancelled' }];
    }
    if (/does not exist|not found|already|fully filled|cancel/i.test(outcome.log)) {
      // Gone already (filled, cancelled or expired): report what the venue knows.
      const snapshot = await this.lookup(order);
      if (snapshot === null) {
        this.#end(t);
        return [{ kind: 'cancelled', ts: this.#clock(), client_id: t.clientId, reason: 'not at the venue' }];
      }
      return this.#snapshotEvents(snapshot);
    }
    throw new VenueUnavailableError(`cancel refused: ${outcome.log}`);
  }

  async lookup(order: VenueOrder): Promise<OrderSnapshot | null> {
    const market = await this.#market(order.symbol);
    parseAccount(order.account_id);
    const t = this.#track(order, market);
    const found = await this.#find(t);
    if (found === null) {
      if (t.sentAt !== null && this.#clock() - t.sentAt < this.#indexGraceMs) {
        throw new VenueUnavailableError('sent moments ago and not indexed yet');
      }
      if (t.flags === SHORT_TERM && t.goodTilBlock !== null && (await this.#height()) <= t.goodTilBlock) {
        throw new VenueUnavailableError('may still be included before its good-til-block');
      }
      return null;
    }
    t.accepted = true;
    if (found.triggered) t.triggered = true;
    const fills = found.fills.map((f) => this.#fillEvent(t, f));
    for (const f of found.fills) {
      if (!t.fills.has(f.id)) {
        t.fills.add(f.id);
        t.filledQty += f.size;
      }
    }
    if (found.status !== 'OPEN') this.#end(t);
    return {
      client_id: t.clientId,
      venue_order_id: this.#venueId(t),
      status: found.status,
      qty: found.order.size,
      price: t.type === 'LIMIT' || t.type === 'STOP_LIMIT' ? found.order.price : null,
      trigger_price: found.order.triggerPrice,
      fills,
      triggered: found.triggered,
      reason: found.reason,
    };
  }

  async subscribe(symbol: string): Promise<void> {
    const market = await this.#market(symbol);
    let symbols = this.#prices.get(market.ticker);
    if (symbols === undefined) {
      symbols = new Set();
      this.#prices.set(market.ticker, symbols);
    }
    symbols.add(symbol);
    this.#stream.subscribe('v4_markets');
    const fresh = await this.#refreshMarkets();
    const price = fresh.get(market.ticker)?.oraclePrice;
    if (price !== undefined && price > 0) {
      this.#emit({ kind: 'price', ts: this.#clock(), venue: this.venue, symbol, price });
    }
  }

  async positions(accountId: string): Promise<PortfolioPosition[]> {
    const { owner, subaccount } = parseAccount(accountId);
    const [positions, markets] = await Promise.all([
      this.#indexer.positions(owner, subaccount),
      this.#refreshMarkets(),
    ]);
    return positions
      .filter((p) => p.size !== 0)
      .map((p) => {
        const market = markets.get(p.ticker);
        const mark = market !== undefined && market.oraclePrice > 0 ? market.oraclePrice : p.entryPrice;
        return {
          position_id: `${accountId}:${this.venue}:${p.ticker}`,
          account_id: accountId,
          venue: this.venue,
          asset_class: 'CRYPTO',
          symbol: p.ticker,
          net_qty: p.size,
          avg_entry: p.entryPrice,
          mark_price: mark,
          unrealized_pnl: (mark - p.entryPrice) * p.size,
          realized_pnl: p.realizedPnl,
          margin_used: Math.abs(p.size) * mark * (market?.initialMarginFraction ?? 0),
          delta_exposure: p.size * mark,
          beta_benchmark: 1,
        };
      });
  }

  async preview(request: PreviewRequest): Promise<ExecutionPreview> {
    const market = await this.#market(request.symbol);
    const { owner } = parseAccount(request.account_id);
    const [book, fees] = await Promise.all([
      this.#indexer.orderbook(market.ticker),
      this.#chain.feeRates(owner),
    ]);
    const bestBid = book.bids[0]?.price;
    const bestAsk = book.asks[0]?.price;
    const mid =
      bestBid !== undefined && bestAsk !== undefined
        ? (bestBid + bestAsk) / 2
        : market.oraclePrice > 0
          ? market.oraclePrice
          : undefined;
    if (mid === undefined) throw new VenueUnavailableError(`no prices for ${market.ticker}`);
    const buy = request.side === 'BUY';
    const sign = buy ? 1 : -1;
    const notes = ['dYdX charges no gas for placing or cancelling orders'];
    const gas = { gas_units: 0, gas_price: 0, gas_fee: 0, gas_asset: 'USDC' };
    const limit = request.limit_price;
    const touch = buy ? bestAsk : bestBid;
    if (limit !== null && (touch === undefined || (buy ? limit < touch : limit > touch))) {
      notes.unshift('rests on the book as a maker order');
      return {
        venue: this.venue,
        symbol: request.symbol,
        side: request.side,
        qty: request.qty,
        mid_price: mid,
        expected_avg_price: limit,
        worst_price: limit,
        slippage_bps: (sign * (limit - mid)) / mid * 10_000,
        fillable_qty: request.qty,
        fee_rate: fees.maker,
        fee: request.qty * limit * fees.maker,
        ...gas,
        notes,
      };
    }
    const cap = limit ?? (buy ? mid * (1 + this.#slippage) : mid * (1 - this.#slippage));
    let remaining = request.qty;
    let notional = 0;
    let worst = 0;
    for (const level of buy ? book.asks : book.bids) {
      if (buy ? level.price > cap : level.price < cap) break;
      const take = Math.min(remaining, level.size);
      notional += take * level.price;
      remaining -= take;
      worst = level.price;
      if (remaining <= 1e-12) {
        remaining = 0;
        break;
      }
    }
    const filled = request.qty - remaining;
    if (filled <= 0) throw new VenueUnavailableError(`no liquidity for a ${request.side} of ${request.qty}`);
    if (filled < request.qty) notes.unshift(`only ${filled} of ${request.qty} is available within the price limit`);
    const average = notional / filled;
    return {
      venue: this.venue,
      symbol: request.symbol,
      side: request.side,
      qty: request.qty,
      mid_price: mid,
      expected_avg_price: average,
      worst_price: worst,
      slippage_bps: (sign * (average - mid)) / mid * 10_000,
      fillable_qty: filled,
      fee_rate: fees.taker,
      fee: filled * average * fees.taker,
      ...gas,
      notes,
    };
  }

  async history(symbol: string, timeframe: string, limit: number): Promise<NormalizedBar[]> {
    const spec = RESOLUTIONS[timeframe];
    if (spec === undefined || limit <= 0) return [];
    const duration = spec.ms;
    const market = await this.#market(symbol);
    const candles = await this.#indexer.candles(market.ticker, spec.resolution, Math.min(limit + 1, 1000));
    const now = this.#clock();
    return candles
      .filter((c) => c.startedAt + duration <= now)
      .sort((a, b) => a.startedAt - b.startedAt)
      .slice(-limit)
      .map((c) => ({
        symbol,
        venue: this.venue,
        asset_class: 'CRYPTO',
        timeframe,
        ts_open: c.startedAt,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.baseVolume,
        quote_volume: c.usdVolume,
        trades_count: c.trades,
      }));
  }

  // -- trading keys -----------------------------------------------------------------------------

  async prepareKey(
    owner: string,
    subaccount: number,
    markets: readonly string[],
  ): Promise<{ key: TradingKeyView; authenticator: { type: 'AllOf'; data_base64: string; nodes: unknown[] } }> {
    parseAccount(`${owner}/${subaccount}`);
    const tickers = [...new Set(markets.map(tickerOf))].sort();
    const ids: number[] = [];
    for (const ticker of tickers) ids.push((await this.#market(ticker)).clobPairId);
    let record = this.#keys.get(owner, subaccount);
    if (record?.authenticatorId !== null && record !== undefined) {
      throw new VenueConfigError(
        `${owner}/${subaccount} already has an active trading key (${record.address}); forget it first`,
      );
    }
    if (record === undefined || record.markets.join(',') !== tickers.join(',')) {
      const key = await newTradingKey();
      record = {
        owner,
        subaccount,
        address: key.address,
        publicKey: key.publicKey,
        privateKey: key.privateKey,
        authenticatorId: null,
        markets: tickers,
        createdAt: this.#clock(),
      };
      if (record.address === owner) throw new VenueConfigError('generated key collides with the owner');
      await this.#keys.put(record);
    }
    const args = authorizeTradingKey(record.publicKey, subaccount, ids);
    return {
      key: viewOf(record),
      authenticator: {
        type: args.type,
        data_base64: Buffer.from(args.data).toString('base64'),
        nodes: args.nodes,
      },
    };
  }

  async activateKey(owner: string, subaccount: number): Promise<TradingKeyView> {
    const record = this.#keys.get(owner, subaccount);
    if (record === undefined) {
      throw new VenueConfigError(`no trading key for ${owner}/${subaccount}; prepare one first`);
    }
    const authorized = await this.#chain.authorizedKeys(owner);
    const match = authorized.find((a) => a.address === record.address);
    if (match === undefined) {
      throw new VenueConfigError(
        `${owner} has not authorized ${record.address} yet: add the authenticator from the owner's wallet`,
      );
    }
    const active: TradingKeyRecord = { ...record, authenticatorId: match.id };
    await this.#keys.put(active);
    this.#stream.subscribe('v4_subaccounts', `${owner}/${subaccount}`);
    return viewOf(active);
  }

  /** Stores a trading key created elsewhere (e.g. the dYdX web app's API trading keys) after
   * checking that it is not the owner's key and that the owner has authorized it on chain. */
  async importKey(owner: string, subaccount: number, privateKey: Secret): Promise<TradingKeyView> {
    parseAccount(`${owner}/${subaccount}`);
    const { address, publicKey } = await addressOfKey(privateKey);
    if (address === owner) {
      throw new VenueConfigError(
        'this is the account owner key: only delegated trading keys can be imported',
      );
    }
    const existing = this.#keys.get(owner, subaccount);
    if (existing !== undefined && existing.authenticatorId !== null && existing.address !== address) {
      throw new VenueConfigError(
        `${owner}/${subaccount} already has an active trading key (${existing.address}); forget it first`,
      );
    }
    const match = (await this.#chain.authorizedKeys(owner)).find((a) => a.address === address);
    if (match === undefined) {
      throw new VenueConfigError(`${address} is not an authorized trading key of ${owner}`);
    }
    const record: TradingKeyRecord = {
      owner,
      subaccount,
      address,
      publicKey,
      privateKey,
      authenticatorId: match.id,
      markets: [],
      createdAt: this.#clock(),
    };
    await this.#keys.put(record);
    this.#stream.subscribe('v4_subaccounts', `${owner}/${subaccount}`);
    return viewOf(record);
  }

  listKeys(): TradingKeyView[] {
    return this.#keys.all().map(viewOf);
  }

  async forgetKey(owner: string, subaccount: number): Promise<{ removed: boolean; authenticator_id: string | null }> {
    const record = this.#keys.get(owner, subaccount);
    const removed = await this.#keys.remove(owner, subaccount);
    if (removed) this.#stream.unsubscribe('v4_subaccounts', `${owner}/${subaccount}`);
    return { removed, authenticator_id: record?.authenticatorId ?? null };
  }

  // -- orders -----------------------------------------------------------------------------------

  async #chainOrder(order: VenueOrder, market: MarketInfo, t: Tracked): Promise<ChainOrder> {
    if (!isOnStep(order.qty, market.stepSize)) {
      throw new RangeError(`quantity ${order.qty} is not a multiple of the ${market.ticker} step ${market.stepSize}`);
    }
    const quantums = quantumsOf(roundToStep(order.qty, market.stepSize, 'nearest'), market);
    const buy = order.side === 'BUY';
    const ioc = order.type === 'MARKET' || order.type === 'STOP_MARKET';
    const exit = order.role === 'STOP' || order.role === 'FLATTEN' || order.reduce_only;
    const base: Omit<ChainOrder, 'subticks' | 'timeInForce' | 'goodTilBlock' | 'goodTilBlockTime' | 'conditionType' | 'triggerSubticks' | 'clientMetadata'> = {
      clobPairId: market.clobPairId,
      clientId: t.dydxId,
      orderFlags: t.flags,
      side: order.side,
      quantums,
      reduceOnly: ioc && exit,
    };
    const expiry = Math.floor(this.#clock() / 1000) + this.#statefulLifetimeS;
    const tick = (price: number, mode: 'nearest' | 'up' | 'down'): bigint =>
      subticksOf(roundToStep(price, market.tickSize, mode), market);
    switch (order.type) {
      case 'MARKET': {
        const book = await this.#indexer.orderbook(market.ticker);
        const touch = buy ? book.asks[0]?.price : book.bids[0]?.price;
        const reference = touch ?? market.oraclePrice;
        if (!(reference > 0)) throw new VenueUnavailableError(`no price for ${market.ticker}`);
        const worst = buy ? reference * (1 + this.#slippage) : reference * (1 - this.#slippage);
        const height = await this.#height();
        t.goodTilBlock = height + this.#shortTermBlocks;
        return {
          ...base,
          subticks: tick(Math.max(worst, market.tickSize), buy ? 'up' : 'down'),
          timeInForce: 'IOC',
          goodTilBlock: t.goodTilBlock,
          goodTilBlockTime: 0,
          conditionType: 'UNSPECIFIED',
          triggerSubticks: 0n,
          clientMetadata: 1,
        };
      }
      case 'LIMIT': {
        if (order.price === null) throw new RangeError('a limit order needs a price');
        return {
          ...base,
          subticks: tick(order.price, 'nearest'),
          timeInForce: 'UNSPECIFIED',
          goodTilBlock: 0,
          goodTilBlockTime: expiry,
          conditionType: 'UNSPECIFIED',
          triggerSubticks: 0n,
          clientMetadata: 0,
        };
      }
      case 'STOP_MARKET': {
        if (order.trigger_price === null) throw new RangeError('a stop order needs a trigger price');
        const worst = buy ? order.trigger_price * (1 + this.#slippage) : order.trigger_price * (1 - this.#slippage);
        return {
          ...base,
          subticks: tick(Math.max(worst, market.tickSize), buy ? 'up' : 'down'),
          timeInForce: 'IOC',
          goodTilBlock: 0,
          goodTilBlockTime: expiry,
          conditionType: 'STOP_LOSS',
          triggerSubticks: tick(order.trigger_price, 'nearest'),
          clientMetadata: 1,
        };
      }
      case 'STOP_LIMIT': {
        if (order.trigger_price === null || order.price === null) {
          throw new RangeError('a stop-limit order needs a trigger price and a limit price');
        }
        return {
          ...base,
          subticks: tick(order.price, 'nearest'),
          timeInForce: 'UNSPECIFIED',
          goodTilBlock: 0,
          goodTilBlockTime: expiry,
          conditionType: 'STOP_LOSS',
          triggerSubticks: tick(order.trigger_price, 'nearest'),
          clientMetadata: 0,
        };
      }
    }
  }

  #refuse(t: Tracked, reason: string): VenueEvent[] {
    this.#end(t);
    return [{ kind: 'rejected', ts: this.#clock(), client_id: t.clientId, reason }];
  }

  #venueId(t: Tracked): string {
    return `${t.clobPairId}/${t.flags}/${t.dydxId}`;
  }

  static #key(owner: string, subaccount: number, clobPairId: number, flags: number, dydxId: number): string {
    return `${owner}/${subaccount}/${clobPairId}/${flags}/${dydxId}`;
  }

  #track(order: VenueOrder, market: MarketInfo): Tracked {
    const { owner, subaccount } = parseAccount(order.account_id);
    let t = this.#byClient.get(order.client_id);
    if (t === undefined) {
      t = {
        clientId: order.client_id,
        owner,
        subaccount,
        ticker: market.ticker,
        clobPairId: market.clobPairId,
        flags: flagsOf(order.type),
        dydxId: clientIdOf(order.client_id),
        type: order.type,
        side: order.side,
        qty: order.qty,
        price: order.price,
        trigger: order.trigger_price,
        goodTilBlock: null,
        sentAt: null,
        uuid: null,
        accepted: false,
        triggered: false,
        ended: false,
        endedAt: null,
        fills: new Set(),
        filledQty: 0,
        confirm: undefined,
      };
      this.#byClient.set(t.clientId, t);
      this.#byKey.set(DydxGateway.#key(owner, subaccount, t.clobPairId, t.flags, t.dydxId), t);
    }
    return t;
  }

  #end(t: Tracked): void {
    t.ended = true;
    t.endedAt ??= this.#clock();
    clearTimeout(t.confirm);
    t.confirm = undefined;
  }

  #sweep(): void {
    const cutoff = this.#clock() - ENDED_RETENTION_MS;
    for (const t of this.#byClient.values()) {
      if (t.ended && t.endedAt !== null && t.endedAt < cutoff) {
        this.#byClient.delete(t.clientId);
        this.#byKey.delete(DydxGateway.#key(t.owner, t.subaccount, t.clobPairId, t.flags, t.dydxId));
        if (t.uuid !== null) this.#byUuid.delete(t.uuid);
      }
    }
  }

  #signer(accountId: string): Signer {
    const { owner, subaccount } = parseAccount(accountId);
    const record = this.#keys.get(owner, subaccount);
    if (record === undefined) {
      throw new VenueConfigError(`no trading key for ${owner}/${subaccount}: prepare and activate one`);
    }
    if (record.authenticatorId === null) {
      throw new VenueConfigError(
        `the trading key for ${owner}/${subaccount} is not active yet: the owner must add its authenticator`,
      );
    }
    return {
      owner,
      subaccount,
      address: record.address,
      authenticatorId: record.authenticatorId,
      privateKey: record.privateKey,
    };
  }

  async #height(): Promise<number> {
    try {
      return await this.#chain.latestHeight();
    } catch (error) {
      throw new VenueUnavailableError(`block height: ${describe(error)}`);
    }
  }

  async #refreshMarkets(): Promise<Map<string, MarketInfo>> {
    this.#markets = await this.#indexer.markets();
    this.#marketsAt = this.#clock();
    return this.#markets;
  }

  async #market(symbol: string): Promise<MarketInfo> {
    const ticker = tickerOf(symbol);
    let markets = this.#markets;
    if (markets === undefined || this.#clock() - this.#marketsAt > this.#marketsTtlMs || !markets.has(ticker)) {
      markets = await this.#refreshMarkets();
    }
    const market = markets.get(ticker);
    if (market === undefined) throw new VenueConfigError(`dYdX does not list ${symbol}`);
    return market;
  }

  /** The indexer's record of `t` with its fills, or `null`. */
  async #find(t: Tracked): Promise<Found | null> {
    const matches = (o: IndexerOrder): boolean =>
      o.clientId === t.dydxId &&
      o.clobPairId === t.clobPairId &&
      o.orderFlags === t.flags &&
      o.side === t.side &&
      Math.abs(o.size - t.qty) <= 1e-9 * Math.max(1, t.qty);
    let order = (await this.#indexer.openOrders(t.owner, t.subaccount, t.ticker)).find(matches);
    order ??= (await this.#indexer.recentOrders(t.owner, t.subaccount, t.ticker, FILL_PAGE)).find(matches);
    if (order === undefined) return null;
    this.#learn(t, order);
    let status: OrderSnapshot['status'];
    let reason = '';
    switch (order.status) {
      case 'OPEN':
      case 'UNTRIGGERED':
      case 'BEST_EFFORT_OPENED':
        status = 'OPEN';
        break;
      case 'FILLED':
        status = 'FILLED';
        break;
      case 'CANCELED':
        status = 'CANCELLED';
        reason = reasonOf(order.removalReason, 'cancelled');
        break;
      case 'BEST_EFFORT_CANCELED': {
        const expired =
          t.flags === SHORT_TERM && order.goodTilBlock !== null && (await this.#height()) > order.goodTilBlock;
        status = expired ? 'CANCELLED' : 'OPEN';
        reason = expired ? reasonOf(order.removalReason, 'expired') : '';
        break;
      }
    }
    const fills = order.totalFilled > 0 ? await this.#fillsOf(t, order) : [];
    return { order, status, triggered: this.#isTriggered(t, order), reason, fills };
  }

  #isTriggered(t: Tracked, order: IndexerOrder): boolean {
    if (t.flags !== CONDITIONAL) return false;
    return (
      order.totalFilled > 0 ||
      order.status === 'OPEN' ||
      order.status === 'BEST_EFFORT_OPENED' ||
      order.status === 'FILLED'
    );
  }

  async #fillsOf(t: Tracked, order: IndexerOrder): Promise<IndexerFill[]> {
    const floor = order.createdAtHeight ?? (order.goodTilBlock !== null ? order.goodTilBlock - 2 * SHORT_BLOCK_WINDOW : 0);
    const out: IndexerFill[] = [];
    let total = 0;
    let before: number | null = null;
    for (;;) {
      const page = await this.#indexer.fills(t.owner, t.subaccount, t.ticker, FILL_PAGE, before);
      for (const fill of page) {
        if (fill.orderId === order.id && !out.some((f) => f.id === fill.id)) {
          out.push(fill);
          total += fill.size;
        }
      }
      const oldest = page.at(-1);
      if (
        page.length < FILL_PAGE ||
        oldest === undefined ||
        oldest.createdAtHeight < floor ||
        total >= order.totalFilled - 1e-12
      ) {
        break;
      }
      // Fills of one block can straddle pages: ask again from that height.
      before = oldest.createdAtHeight === before ? oldest.createdAtHeight - 1 : oldest.createdAtHeight;
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  #learn(t: Tracked, order: IndexerOrder): void {
    if (t.uuid !== order.id) {
      t.uuid = order.id;
      this.#byUuid.set(order.id, t);
    }
  }

  #fillEvent(t: Tracked, fill: IndexerFill): FillEvent {
    return {
      kind: 'filled',
      ts: fill.createdAt,
      client_id: t.clientId,
      trade_id: fill.id,
      qty: fill.size,
      price: fill.price,
      fee: fill.fee,
      liquidity: fill.liquidity,
    };
  }

  #snapshotEvents(snapshot: OrderSnapshot): VenueEvent[] {
    const ts = this.#clock();
    const events: VenueEvent[] = [
      { kind: 'accepted', ts, client_id: snapshot.client_id, venue_order_id: snapshot.venue_order_id },
    ];
    if (snapshot.triggered) events.push({ kind: 'triggered', ts, client_id: snapshot.client_id });
    events.push(...snapshot.fills);
    if (snapshot.status === 'CANCELLED') {
      events.push({ kind: 'cancelled', ts, client_id: snapshot.client_id, reason: snapshot.reason });
    }
    return events;
  }

  #confirmLater(t: Tracked, delayMs: number): void {
    if (t.ended || t.confirm !== undefined) return;
    t.confirm = setTimeout(() => {
      t.confirm = undefined;
      this.#inbox = this.#inbox
        .then(() => this.#reconcile(t))
        .catch((error: unknown) => this.#log(`confirming ${t.clientId}: ${describe(error)}`));
    }, delayMs);
    t.confirm.unref();
  }

  /** Looks `t` up and reports what the stream has not. */
  async #reconcile(t: Tracked): Promise<void> {
    if (t.ended) return;
    const found = await this.#find(t);
    if (found === null) return;
    const ts = this.#clock();
    if (!t.accepted) {
      t.accepted = true;
      this.#emit({ kind: 'accepted', ts, client_id: t.clientId, venue_order_id: this.#venueId(t) });
    }
    if (found.triggered && !t.triggered) {
      t.triggered = true;
      this.#emit({ kind: 'triggered', ts, client_id: t.clientId });
    }
    for (const fill of found.fills) this.#reportFill(t, fill);
    if (found.status === 'CANCELLED') {
      this.#end(t);
      this.#emit({ kind: 'cancelled', ts, client_id: t.clientId, reason: found.reason });
    } else if (found.status === 'FILLED') {
      this.#end(t);
    } else if (found.order.status === 'BEST_EFFORT_CANCELED') {
      this.#confirmLater(t, (SHORT_BLOCK_WINDOW + 2) * this.#blockTimeMs);
    }
  }

  async #resyncAll(): Promise<void> {
    for (const t of [...this.#byClient.values()]) {
      if (t.ended) continue;
      try {
        await this.#reconcile(t);
      } catch (error) {
        this.#log(`resync of ${t.clientId}: ${describe(error)}`);
      }
    }
  }

  #reportFill(t: Tracked, fill: IndexerFill): void {
    if (t.fills.has(fill.id)) return;
    t.fills.add(fill.id);
    t.filledQty += fill.size;
    this.#emit(this.#fillEvent(t, fill));
  }

  // -- stream -----------------------------------------------------------------------------------

  async #onStream(message: StreamMessage): Promise<void> {
    if (message.type !== 'subscribed' && message.type !== 'channel_data' && message.type !== 'channel_batch_data') {
      return;
    }
    const contents = message.type === 'channel_batch_data' && Array.isArray(message.contents)
      ? message.contents
      : [message.contents];
    for (const content of contents) {
      if (content === undefined || content === null) continue;
      if (message.channel === 'v4_subaccounts' && message.id !== undefined) {
        await this.#onSubaccount(message.id, content);
      } else if (message.channel === 'v4_markets') {
        this.#onMarkets(content);
      }
    }
  }

  async #onSubaccount(channelId: string, content: unknown): Promise<void> {
    const [owner = '', number = '0'] = channelId.split('/');
    const subaccount = Number(number);
    const { orders, fills } = parseSubaccountContents(content);
    for (const order of orders) this.#onOrder(owner, subaccount, order);
    for (const fill of fills) await this.#onFill(owner, subaccount, fill);
  }

  #onOrder(owner: string, subaccount: number, order: IndexerOrder): void {
    const t = this.#byKey.get(DydxGateway.#key(owner, subaccount, order.clobPairId, order.orderFlags, order.clientId));
    if (t === undefined || t.side !== order.side) return;
    this.#learn(t, order);
    const ts = order.updatedAt ?? this.#clock();
    if (!t.accepted) {
      t.accepted = true;
      this.#emit({ kind: 'accepted', ts, client_id: t.clientId, venue_order_id: this.#venueId(t) });
    }
    if (!t.triggered && this.#isTriggered(t, order)) {
      t.triggered = true;
      this.#emit({ kind: 'triggered', ts, client_id: t.clientId });
    }
    switch (order.status) {
      case 'CANCELED':
        if (!t.ended) {
          this.#end(t);
          this.#emit({ kind: 'cancelled', ts, client_id: t.clientId, reason: reasonOf(order.removalReason, 'cancelled') });
        }
        break;
      case 'BEST_EFFORT_CANCELED':
        if (t.flags === SHORT_TERM) this.#confirmLater(t, (SHORT_BLOCK_WINDOW + 2) * this.#blockTimeMs);
        break;
      case 'FILLED':
        if (t.filledQty < order.size - 1e-12) {
          // Fills normally arrive in the same message; fetch them if they did not.
          this.#confirmLater(t, 2 * this.#blockTimeMs);
        }
        break;
      default:
        break;
    }
  }

  async #onFill(owner: string, subaccount: number, fill: IndexerFill): Promise<void> {
    if (fill.orderId === null || this.#foreign.has(fill.orderId)) return;
    let t = this.#byUuid.get(fill.orderId);
    if (t === undefined) {
      const order = await this.#indexer.order(fill.orderId);
      if (order !== null) {
        t = this.#byKey.get(DydxGateway.#key(owner, subaccount, order.clobPairId, order.orderFlags, order.clientId));
        if (t !== undefined) this.#learn(t, order);
      }
      if (t === undefined) {
        this.#foreign.add(fill.orderId);
        return;
      }
    }
    if (!t.accepted) {
      t.accepted = true;
      this.#emit({ kind: 'accepted', ts: fill.createdAt, client_id: t.clientId, venue_order_id: this.#venueId(t) });
    }
    this.#reportFill(t, fill);
    if (t.filledQty >= t.qty - 1e-12) this.#end(t);
  }

  #onMarkets(content: unknown): void {
    const now = this.#clock();
    for (const update of parseOraclePrices(content, now)) {
      const market = this.#markets?.get(update.ticker);
      if (market !== undefined) market.oraclePrice = update.price;
      for (const symbol of this.#prices.get(update.ticker) ?? []) {
        this.#emit({ kind: 'price', ts: update.ts, venue: this.venue, symbol, price: update.price });
      }
    }
  }
}
