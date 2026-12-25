/**
 * An in-memory dYdX: the chain (the `Chain` contract, with the protocol's validation rules) and
 * the indexer (REST and websocket, same paths and JSON shapes as the real one) over one local
 * HTTP server.
 *
 * Matching model: the oracle price moves only when a test sets it, which commits a block.
 * - Short-term IOC orders fill at once against a synthetic book around the oracle (five levels
 *   per side, one tick apart), up to their worst price; the rest is BEST_EFFORT_CANCELED.
 * - Long-term limit orders that cross the oracle when placed fill at the oracle as takers;
 *   resting ones fill at their price as makers in the first block whose oracle reaches it.
 * - Conditional stop-loss orders trigger when the oracle reaches the trigger (sell: at or below,
 *   buy: at or above); a stop-market then fills at the oracle unless that is beyond its worst
 *   price; a stop-limit rests as a limit order.
 * - Reduce-only orders shrink to the position and are cancelled when there is none.
 * Authenticators are checked like `x/accountplus`: the signing key must match the authorized
 * public key, the message type, the subaccount and (if set) the CLOB pair must be allowed.
 */
import { createHash } from 'node:crypto';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import Long from 'long';
import WebSocket, { WebSocketServer } from 'ws';

import {
  type Chain,
  type ChainCancel,
  type ChainOrder,
  CONDITIONAL,
  NotSentError,
  SHORT_TERM,
  type Signer,
  type TxOutcome,
} from '../src/chain.ts';
import type { FeeRates, MarketInfo, Side } from '../src/indexer.ts';
import { type AuthorizedKey, addressOfKey, authorizedKeys } from '../src/keys.ts';
import { priceOf, sizeOf } from '../src/numeric.ts';

export const BTC: MarketInfo = {
  ticker: 'BTC-USD',
  clobPairId: 0,
  status: 'ACTIVE',
  oraclePrice: 60_000,
  tickSize: 1,
  stepSize: 0.0001,
  atomicResolution: -10,
  stepBaseQuantums: 1_000_000,
  quantumConversionExponent: -9,
  subticksPerTick: 100_000,
  initialMarginFraction: 0.05,
};

export const ETH: MarketInfo = {
  ticker: 'ETH-USD',
  clobPairId: 1,
  status: 'ACTIVE',
  oraclePrice: 3_000,
  tickSize: 0.1,
  stepSize: 0.001,
  atomicResolution: -9,
  stepBaseQuantums: 1_000_000,
  quantumConversionExponent: -9,
  subticksPerTick: 100_000,
  initialMarginFraction: 0.05,
};

type Status = 'OPEN' | 'FILLED' | 'CANCELED' | 'BEST_EFFORT_CANCELED' | 'UNTRIGGERED' | 'BEST_EFFORT_OPENED';

interface Order {
  id: string;
  owner: string;
  subaccount: number;
  market: MarketInfo;
  clientId: number;
  flags: number;
  side: Side;
  size: number;
  price: number;
  trigger: number | null;
  type: 'LIMIT' | 'MARKET' | 'STOP_LIMIT' | 'STOP_MARKET';
  ioc: boolean;
  reduceOnly: boolean;
  status: Status;
  filled: number;
  goodTilBlock: number | null;
  goodTilBlockTime: number | null;
  createdAtHeight: number;
  updatedAt: number;
  removalReason: string | null;
}

interface Fill {
  id: string;
  orderId: string;
  owner: string;
  subaccount: number;
  ticker: string;
  side: Side;
  size: number;
  price: number;
  fee: number;
  liquidity: 'MAKER' | 'TAKER';
  createdAt: number;
  height: number;
}

interface Position {
  size: number;
  entry: number;
  realized: number;
}

interface Authenticator {
  id: number;
  type: string;
  config: Uint8Array;
  address: string;
  subaccounts: number[];
  clobPairIds: number[] | null;
  messages: string[];
}

export interface CandleRow {
  startedAt: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  trades: number;
}

const TAKER_FEE = 0.0005;
const MAKER_FEE = -0.0001;
const PLACE = '/dydxprotocol.clob.MsgPlaceOrder';
const CANCEL = '/dydxprotocol.clob.MsgCancelOrder';

function uuid(text: string): string {
  const h = createHash('sha256').update(text).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function decode(base64: string): string {
  return Buffer.from(base64, 'base64').toString('utf8');
}

export class FakeDydx implements Chain {
  readonly network = 'fake';
  height = 1_000;
  readonly markets = new Map<string, MarketInfo>([
    [BTC.ticker, { ...BTC }],
    [ETH.ticker, { ...ETH }],
  ]);
  readonly orders = new Map<string, Order>();
  readonly fills: Fill[] = [];
  readonly positions = new Map<string, Position>();
  readonly candles = new Map<string, CandleRow[]>();
  /** Orders the indexer does not show yet (simulates indexer lag). */
  readonly hidden = new Set<string>();
  readonly #authenticators = new Map<string, Authenticator[]>();
  #nextAuthenticator = 1;
  #nextFill = 1;
  #fail: { kind: 'unknown' | 'not-sent'; method: 'place' | 'cancel' } | undefined;
  #refuse: string | undefined;
  #server: Server | undefined;
  #wss: WebSocketServer | undefined;
  readonly #subscribers = new Map<WebSocket, Set<string>>();
  readonly #pending = new Map<string, { orders: Map<string, Order>; fills: Fill[] }>();
  #oracleUpdates = new Map<string, number>();
  /** Where the middle of a market's book lies when it is not the oracle price. */
  readonly bookAt = new Map<string, number>();
  readonly #busyPaths = new Set<string>();
  /** Requests served, by path (tests check call counts). */
  readonly requests: string[] = [];
  placed: ChainOrder[] = [];

  // -- server ------------------------------------------------------------------------------------

  async start(): Promise<{ rest: string; ws: string }> {
    this.#server = createServer((request, response) => this.#rest(request, response));
    this.#wss = new WebSocketServer({ server: this.#server, path: '/v4/ws' });
    this.#wss.on('connection', (socket) => this.#connected(socket));
    await new Promise<void>((resolve) => this.#server?.listen(0, '127.0.0.1', resolve));
    const { port } = this.#server.address() as AddressInfo;
    return { rest: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}/v4/ws` };
  }

  async stop(): Promise<void> {
    for (const socket of this.#subscribers.keys()) socket.terminate();
    await new Promise<void>((resolve) => this.#wss?.close(() => resolve()));
    await new Promise<void>((resolve) => this.#server?.close(() => resolve()));
  }

  /** Drops every websocket connection (a network failure). */
  dropSockets(): void {
    for (const socket of this.#subscribers.keys()) socket.terminate();
    this.#subscribers.clear();
  }

  get socketCount(): number {
    return this.#subscribers.size;
  }

  // -- test controls -------------------------------------------------------------------------------

  /** The owner's wallet sends MsgAddAuthenticator. */
  addAuthenticator(owner: string, type: string, data: Uint8Array): number {
    if (type !== 'AllOf') throw new Error('only AllOf trading keys are modelled');
    const nodes = JSON.parse(Buffer.from(data).toString('utf8')) as { type: string; config: string }[];
    let publicKey: string | undefined;
    let subaccounts: number[] = [];
    let clobPairIds: number[] | null = null;
    let messages: string[] = [];
    for (const node of nodes) {
      switch (node.type) {
        case 'SignatureVerification':
          publicKey = node.config;
          break;
        case 'AnyOf':
          messages = (JSON.parse(decode(node.config)) as { type: string; config: string }[]).map((m) => {
            if (m.type !== 'MessageFilter') throw new Error(`unexpected ${m.type} in AnyOf`);
            return decode(m.config);
          });
          break;
        case 'SubaccountFilter':
          subaccounts = decode(node.config).split(',').map(Number);
          break;
        case 'ClobPairIdFilter':
          clobPairIds = decode(node.config).split(',').map(Number);
          break;
        default:
          throw new Error(`unexpected authenticator ${node.type}`);
      }
    }
    if (publicKey === undefined) throw new Error('no SignatureVerification');
    const id = this.#nextAuthenticator++;
    // The address of the authorized key, derived by the SDK's own parser.
    const address = authorizedKeys([{ id: Long.fromNumber(id, true), type, config: data }])[0]?.address;
    if (address === undefined) throw new Error('the authenticator has no usable public key');
    const list = this.#authenticators.get(owner) ?? [];
    list.push({ id, type, config: data, address, subaccounts, clobPairIds, messages });
    this.#authenticators.set(owner, list);
    return id;
  }

  removeAuthenticator(owner: string, id: number): void {
    const list = this.#authenticators.get(owner) ?? [];
    this.#authenticators.set(
      owner,
      list.filter((a) => a.id !== id),
    );
  }

  /** The next `place` or `cancel` fails without an answer. */
  failNext(method: 'place' | 'cancel', kind: 'unknown' | 'not-sent' = 'unknown'): void {
    this.#fail = { kind, method };
  }

  /** The next `place` or `cancel` is refused by CheckTx with `log`. */
  refuseNext(log: string): void {
    this.#refuse = log;
  }

  /** The indexer answers every request for `path` with 429 from now on. */
  refusePath(path: string): void {
    this.#busyPaths.add(path);
  }

  /** Commits a block with a new oracle price. */
  setOracle(ticker: string, price: number): void {
    const market = this.#market(ticker);
    market.oraclePrice = price;
    this.#oracleUpdates.set(ticker, price);
    this.block();
  }

  /** Commits a block: conditional triggers, resting fills, expiries. */
  block(): void {
    this.height += 1;
    for (const order of [...this.orders.values()]) {
      if (order.status === 'UNTRIGGERED') {
        const oracle = order.market.oraclePrice;
        const trigger = order.trigger ?? 0;
        if (order.side === 'SELL' ? oracle <= trigger : oracle >= trigger) this.#trigger(order);
      } else if (order.status === 'OPEN' && order.flags !== SHORT_TERM) {
        const oracle = order.market.oraclePrice;
        if (order.side === 'BUY' ? oracle <= order.price : oracle >= order.price) {
          this.#fill(order, order.size - order.filled, order.price, 'MAKER');
        }
      }
      if (
        order.flags === SHORT_TERM &&
        order.goodTilBlock !== null &&
        this.height > order.goodTilBlock &&
        order.status === 'BEST_EFFORT_CANCELED'
      ) {
        this.#update(order, 'CANCELED', 'ORDER_REMOVAL_REASON_EXPIRED');
      }
    }
    this.#publish();
  }

  // -- Chain ---------------------------------------------------------------------------------------

  async latestHeight(): Promise<number> {
    return this.height;
  }

  async authorizedKeys(owner: string): Promise<AuthorizedKey[]> {
    return (this.#authenticators.get(owner) ?? []).map((a) => ({
      id: String(a.id),
      address: a.address,
      publicKey: '',
    }));
  }

  async feeRates(): Promise<FeeRates> {
    return { maker: MAKER_FEE, taker: TAKER_FEE };
  }

  async place(signer: Signer, order: ChainOrder): Promise<TxOutcome> {
    this.placed.push(order);
    const failure = this.#failure('place');
    if (failure !== undefined) return failure;
    const market = [...this.markets.values()].find((m) => m.clobPairId === order.clobPairId);
    if (market === undefined) return this.#refused('clob pair does not exist');
    const auth = await this.#authorize(signer, PLACE, order.clobPairId);
    if (auth !== null) return auth;
    if (order.quantums <= 0n || order.quantums % BigInt(market.stepBaseQuantums) !== 0n) {
      return this.#refused('order quantums must be a multiple of step base quantums');
    }
    if (order.subticks <= 0n || order.subticks % BigInt(market.subticksPerTick) !== 0n) {
      return this.#refused('order subticks must be a multiple of subticks per tick');
    }
    const ioc = order.timeInForce === 'IOC' || order.timeInForce === 'FILL_OR_KILL';
    if (order.reduceOnly && !ioc) return this.#refused('reduce-only orders must be IOC or FOK');
    const now = Math.floor(Date.now() / 1000);
    if (order.orderFlags === SHORT_TERM) {
      if (!(order.goodTilBlock > this.height && order.goodTilBlock <= this.height + 20)) {
        return this.#refused('good til block is outside the short block window');
      }
    } else if (!(order.goodTilBlockTime > now && order.goodTilBlockTime <= now + 95 * 86_400)) {
      return this.#refused('good til block time is outside the stateful order window');
    }
    if (order.orderFlags === CONDITIONAL && (order.conditionType === 'UNSPECIFIED' || order.triggerSubticks <= 0n)) {
      return this.#refused('conditional orders need a condition and a trigger');
    }
    const id = uuid(`${signer.owner}-${signer.subaccount}-${order.clientId}-${order.clobPairId}-${order.orderFlags}`);
    const existing = this.orders.get(id);
    if (existing !== undefined && ['OPEN', 'UNTRIGGERED', 'BEST_EFFORT_OPENED'].includes(existing.status)) {
      return this.#refused(
        order.orderFlags === SHORT_TERM
          ? 'invalid replacement: the existing order has a greater or equal good til block'
          : 'A stateful order with this OrderId already exists',
      );
    }
    const type: Order['type'] =
      order.orderFlags === CONDITIONAL
        ? ioc
          ? 'STOP_MARKET'
          : 'STOP_LIMIT'
        : order.orderFlags === SHORT_TERM
          ? 'MARKET'
          : 'LIMIT';
    const placed: Order = {
      id,
      owner: signer.owner,
      subaccount: signer.subaccount,
      market,
      clientId: order.clientId,
      flags: order.orderFlags,
      side: order.side,
      size: sizeOf(order.quantums, market),
      price: priceOf(order.subticks, market),
      trigger: order.orderFlags === CONDITIONAL ? priceOf(order.triggerSubticks, market) : null,
      type,
      ioc,
      reduceOnly: order.reduceOnly,
      status: 'OPEN',
      filled: 0,
      goodTilBlock: order.orderFlags === SHORT_TERM ? order.goodTilBlock : null,
      goodTilBlockTime: order.orderFlags === SHORT_TERM ? null : order.goodTilBlockTime,
      createdAtHeight: this.height,
      updatedAt: Date.now(),
      removalReason: null,
    };
    this.orders.set(id, placed);
    if (order.orderFlags === SHORT_TERM) {
      placed.status = 'BEST_EFFORT_OPENED';
      this.#queue(placed);
      this.#takeFromBook(placed);
    } else if (order.orderFlags === CONDITIONAL) {
      this.height += 1;
      placed.status = 'UNTRIGGERED';
      this.#queue(placed);
      const oracle = market.oraclePrice;
      const trigger = placed.trigger ?? 0;
      if (placed.side === 'SELL' ? oracle <= trigger : oracle >= trigger) this.#trigger(placed);
    } else {
      this.height += 1;
      this.#queue(placed);
      const oracle = market.oraclePrice;
      if (placed.side === 'BUY' ? placed.price >= oracle : placed.price <= oracle) {
        this.#fill(placed, placed.size, oracle, 'TAKER');
      }
    }
    this.#publish();
    return { ok: true, hash: createHash('sha256').update(id + this.height).digest('hex').toUpperCase() };
  }

  async cancel(signer: Signer, cancel: ChainCancel): Promise<TxOutcome> {
    const failure = this.#failure('cancel');
    if (failure !== undefined) return failure;
    const auth = await this.#authorize(signer, CANCEL, cancel.clobPairId);
    if (auth !== null) return auth;
    const id = uuid(`${signer.owner}-${signer.subaccount}-${cancel.clientId}-${cancel.clobPairId}-${cancel.orderFlags}`);
    const order = this.orders.get(id);
    if (order === undefined || !['OPEN', 'UNTRIGGERED', 'BEST_EFFORT_OPENED'].includes(order.status)) {
      return this.#refused('Order to cancel does not exist');
    }
    if (cancel.orderFlags === SHORT_TERM) {
      this.#update(order, 'BEST_EFFORT_CANCELED', 'ORDER_REMOVAL_REASON_USER_CANCELED');
    } else {
      this.height += 1;
      this.#update(order, 'CANCELED', 'ORDER_REMOVAL_REASON_USER_CANCELED');
    }
    this.#publish();
    return { ok: true, hash: createHash('sha256').update(`cancel${id}${this.height}`).digest('hex').toUpperCase() };
  }

  // -- matching ------------------------------------------------------------------------------------

  #market(ticker: string): MarketInfo {
    const market = this.markets.get(ticker);
    if (market === undefined) throw new Error(`no market ${ticker}`);
    return market;
  }

  book(ticker: string): { bids: { price: number; size: number }[]; asks: { price: number; size: number }[] } {
    const market = this.#market(ticker);
    const levels = [1, 2, 3, 4, 5];
    const round = (p: number): number => Number(p.toFixed(6));
    const middle = this.bookAt.get(ticker) ?? market.oraclePrice;
    return {
      bids: levels.map((k) => ({ price: round(middle - k * market.tickSize), size: 0.5 })),
      asks: levels.map((k) => ({ price: round(middle + k * market.tickSize), size: 0.5 })),
    };
  }

  #positionKey(order: Order): string {
    return `${order.owner}/${order.subaccount}/${order.market.ticker}`;
  }

  /** How much of `order` may fill: reduce-only orders only shrink the position. */
  #allowed(order: Order, wanted: number): number {
    if (!order.reduceOnly) return wanted;
    const position = this.positions.get(this.#positionKey(order))?.size ?? 0;
    const reducing = order.side === 'BUY' ? -position : position;
    return Math.max(0, Math.min(wanted, reducing));
  }

  #takeFromBook(order: Order): void {
    const book = this.book(order.market.ticker);
    let remaining = this.#allowed(order, order.size);
    for (const level of order.side === 'BUY' ? book.asks : book.bids) {
      if (remaining <= 1e-12) break;
      if (order.side === 'BUY' ? level.price > order.price : level.price < order.price) break;
      const take = Number(Math.min(remaining, level.size).toFixed(10));
      this.#fill(order, take, level.price, 'TAKER');
      remaining = Number((remaining - take).toFixed(10));
    }
    if (order.status !== 'FILLED') {
      this.#update(order, 'BEST_EFFORT_CANCELED', order.reduceOnly ? 'ORDER_REMOVAL_REASON_REDUCE_ONLY_RESIZE' : 'ORDER_REMOVAL_REASON_IMMEDIATE_OR_CANCEL_WOULD_REST_ON_BOOK');
    }
  }

  #trigger(order: Order): void {
    const oracle = order.market.oraclePrice;
    if (order.ioc) {
      const ok = order.side === 'SELL' ? oracle >= order.price : oracle <= order.price;
      const size = this.#allowed(order, order.size);
      order.status = 'OPEN';
      this.#queue(order);
      if (ok && size > 0) {
        this.#fill(order, size, oracle, 'TAKER');
      }
      if ((order.status as Status) !== 'FILLED') {
        this.#update(order, 'CANCELED', 'ORDER_REMOVAL_REASON_CONDITIONAL_IOC_WOULD_REST_ON_BOOK');
      }
    } else {
      this.#update(order, 'OPEN', null);
      if (order.side === 'BUY' ? oracle <= order.price : oracle >= order.price) {
        this.#fill(order, order.size, order.price, 'MAKER');
      }
    }
  }

  #fill(order: Order, size: number, price: number, liquidity: 'MAKER' | 'TAKER'): void {
    if (size <= 0) return;
    const fee = Number((size * price * (liquidity === 'MAKER' ? MAKER_FEE : TAKER_FEE)).toFixed(6));
    const fill: Fill = {
      id: uuid(`fill-${this.#nextFill++}`),
      orderId: order.id,
      owner: order.owner,
      subaccount: order.subaccount,
      ticker: order.market.ticker,
      side: order.side,
      size,
      price,
      fee,
      liquidity,
      createdAt: Date.now(),
      height: this.height,
    };
    this.fills.push(fill);
    order.filled = Number((order.filled + size).toFixed(10));
    const key = this.#positionKey(order);
    const position = this.positions.get(key) ?? { size: 0, entry: 0, realized: 0 };
    const signed = order.side === 'BUY' ? size : -size;
    const next = Number((position.size + signed).toFixed(10));
    if (position.size === 0 || Math.sign(position.size) === Math.sign(signed)) {
      position.entry = (position.entry * Math.abs(position.size) + price * size) / Math.abs(next);
    } else {
      const closing = Math.min(Math.abs(signed), Math.abs(position.size));
      position.realized += (price - position.entry) * closing * Math.sign(position.size);
      if (Math.sign(next) !== Math.sign(position.size) && next !== 0) position.entry = price;
      if (next === 0) position.entry = 0;
    }
    position.realized -= fee;
    position.size = next;
    this.positions.set(key, position);
    this.#queueFill(fill);
    if (order.filled >= order.size - 1e-12) this.#update(order, 'FILLED', null);
    else this.#queue(order);
  }

  #update(order: Order, status: Status, reason: string | null): void {
    order.status = status;
    order.removalReason = reason;
    order.updatedAt = Date.now();
    this.#queue(order);
  }

  // -- authorization -------------------------------------------------------------------------------

  async #authorize(signer: Signer, message: string, clobPairId: number): Promise<TxOutcome | null> {
    const list = this.#authenticators.get(signer.owner) ?? [];
    const auth = list.find((a) => String(a.id) === signer.authenticatorId);
    if (auth === undefined) return this.#refused('authenticator not found', 'accountplus');
    const { address } = await addressOfKey(signer.privateKey);
    if (address !== auth.address) return this.#refused('signature verification failed', 'accountplus');
    if (!auth.messages.includes(message)) return this.#refused('message type not allowed', 'accountplus');
    if (!auth.subaccounts.includes(signer.subaccount)) return this.#refused('subaccount not allowed', 'accountplus');
    if (auth.clobPairIds !== null && !auth.clobPairIds.includes(clobPairId)) {
      return this.#refused('clob pair not allowed', 'accountplus');
    }
    return null;
  }

  #failure(method: 'place' | 'cancel'): TxOutcome | undefined {
    if (this.#fail?.method === method) {
      const { kind } = this.#fail;
      this.#fail = undefined;
      if (kind === 'not-sent') throw new NotSentError('account lookup failed');
      throw new Error('broadcast timed out');
    }
    if (this.#refuse !== undefined) {
      const log = this.#refuse;
      this.#refuse = undefined;
      return this.#refused(log);
    }
    return undefined;
  }

  #refused(log: string, codespace = 'clob'): TxOutcome {
    return { ok: false, code: 2_000, codespace, log };
  }

  // -- indexer JSON --------------------------------------------------------------------------------

  #orderJson(order: Order): Record<string, unknown> {
    return {
      id: order.id,
      subaccountId: uuid(`${order.owner}-${order.subaccount}`),
      clientId: String(order.clientId),
      clobPairId: String(order.market.clobPairId),
      side: order.side,
      size: String(order.size),
      totalFilled: String(order.filled),
      price: String(order.price),
      type: order.type,
      status: order.status,
      timeInForce: order.ioc ? 'IOC' : 'GTT',
      reduceOnly: order.reduceOnly,
      orderFlags: String(order.flags),
      ...(order.goodTilBlock === null ? {} : { goodTilBlock: String(order.goodTilBlock) }),
      ...(order.goodTilBlockTime === null ? {} : { goodTilBlockTime: iso(order.goodTilBlockTime * 1000) }),
      createdAtHeight: String(order.createdAtHeight),
      clientMetadata: order.type === 'MARKET' || order.type === 'STOP_MARKET' ? '1' : '0',
      ...(order.trigger === null ? {} : { triggerPrice: String(order.trigger) }),
      updatedAt: iso(order.updatedAt),
      updatedAtHeight: String(this.height),
      postOnly: false,
      ticker: order.market.ticker,
      subaccountNumber: order.subaccount,
      ...(order.removalReason === null ? {} : { removalReason: order.removalReason }),
    };
  }

  #fillJson(fill: Fill, socket: boolean): Record<string, unknown> {
    return {
      id: fill.id,
      side: fill.side,
      liquidity: fill.liquidity,
      type: 'LIMIT',
      ...(socket ? { ticker: fill.ticker, clobPairId: String(this.#market(fill.ticker).clobPairId) } : { market: fill.ticker, marketType: 'PERPETUAL' }),
      price: String(fill.price),
      size: String(fill.size),
      fee: String(fill.fee),
      createdAt: iso(fill.createdAt),
      createdAtHeight: String(fill.height),
      orderId: fill.orderId,
      subaccountNumber: fill.subaccount,
    };
  }

  #marketJson(market: MarketInfo): Record<string, unknown> {
    return {
      clobPairId: String(market.clobPairId),
      ticker: market.ticker,
      status: market.status,
      oraclePrice: String(market.oraclePrice),
      initialMarginFraction: String(market.initialMarginFraction),
      maintenanceMarginFraction: '0.03',
      atomicResolution: market.atomicResolution,
      quantumConversionExponent: market.quantumConversionExponent,
      tickSize: String(market.tickSize),
      stepSize: String(market.stepSize),
      stepBaseQuantums: market.stepBaseQuantums,
      subticksPerTick: market.subticksPerTick,
      marketType: 'CROSS',
    };
  }

  #visible(order: Order): boolean {
    return !this.hidden.has(order.id);
  }

  #rest(request: IncomingMessage, response: ServerResponse): void {
    const url = new URL(request.url ?? '/', 'http://fake');
    this.requests.push(url.pathname);
    const send = (status: number, body: unknown): void => {
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    };
    const q = url.searchParams;
    const path = url.pathname;
    if (this.#busyPaths.has(path)) return send(429, { errors: [{ msg: 'Too many requests' }] });
    if (path === '/v4/perpetualMarkets') {
      send(200, { markets: Object.fromEntries([...this.markets].map(([t, m]) => [t, this.#marketJson(m)])) });
      return;
    }
    let match = /^\/v4\/orderbooks\/perpetualMarket\/(.+)$/.exec(path);
    if (match !== null) {
      const ticker = decodeURIComponent(match[1] ?? '');
      if (!this.markets.has(ticker)) return send(404, { errors: [{ msg: 'not found' }] });
      const book = this.book(ticker);
      const level = (l: { price: number; size: number }) => ({ price: String(l.price), size: String(l.size) });
      send(200, { bids: book.bids.map(level), asks: book.asks.map(level) });
      return;
    }
    match = /^\/v4\/orders\/(.+)$/.exec(path);
    if (match !== null) {
      const order = this.orders.get(decodeURIComponent(match[1] ?? ''));
      if (order === undefined || !this.#visible(order)) return send(404, { errors: [{ msg: 'not found' }] });
      send(200, this.#orderJson(order));
      return;
    }
    if (path === '/v4/orders') {
      const owner = q.get('address');
      const subaccount = Number(q.get('subaccountNumber'));
      const ticker = q.get('ticker');
      const status = q.get('status');
      const limit = Number(q.get('limit') ?? 100);
      const rows = [...this.orders.values()]
        .filter(
          (o) =>
            o.owner === owner &&
            o.subaccount === subaccount &&
            (ticker === null || o.market.ticker === ticker) &&
            (status === null || o.status === status) &&
            this.#visible(o),
        )
        .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAtHeight - a.createdAtHeight)
        .slice(0, limit)
        .map((o) => this.#orderJson(o));
      send(200, rows);
      return;
    }
    if (path === '/v4/fills') {
      const owner = q.get('address');
      const subaccount = Number(q.get('subaccountNumber'));
      const ticker = q.get('ticker');
      const limit = Number(q.get('limit') ?? 100);
      const before = q.get('createdBeforeOrAtHeight');
      const rows = this.fills
        .filter(
          (f) =>
            f.owner === owner &&
            f.subaccount === subaccount &&
            (ticker === null || f.ticker === ticker) &&
            (before === null || f.height <= Number(before)),
        )
        .reverse()
        .slice(0, limit)
        .map((f) => this.#fillJson(f, false));
      send(200, { fills: rows });
      return;
    }
    if (path === '/v4/perpetualPositions') {
      const prefix = `${q.get('address')}/${q.get('subaccountNumber')}/`;
      const rows = [...this.positions]
        .filter(([key, p]) => key.startsWith(prefix) && p.size !== 0)
        .map(([key, p]) => {
          const ticker = key.slice(prefix.length);
          const oracle = this.#market(ticker).oraclePrice;
          return {
            market: ticker,
            status: 'OPEN',
            side: p.size > 0 ? 'LONG' : 'SHORT',
            size: String(p.size),
            maxSize: String(Math.abs(p.size)),
            entryPrice: String(p.entry),
            realizedPnl: String(p.realized),
            unrealizedPnl: String((oracle - p.entry) * p.size),
            netFunding: '0',
            createdAt: iso(Date.now()),
            createdAtHeight: String(this.height),
            sumOpen: String(Math.abs(p.size)),
            sumClose: '0',
            subaccountNumber: Number(q.get('subaccountNumber')),
          };
        });
      send(200, { positions: rows });
      return;
    }
    match = /^\/v4\/candles\/perpetualMarkets\/(.+)$/.exec(path);
    if (match !== null) {
      const ticker = decodeURIComponent(match[1] ?? '');
      const limit = Number(q.get('limit') ?? 100);
      const rows = [...(this.candles.get(`${ticker}|${q.get('resolution')}`) ?? [])]
        .sort((a, b) => b.startedAt - a.startedAt)
        .slice(0, limit)
        .map((c) => ({
          startedAt: iso(c.startedAt),
          ticker,
          resolution: q.get('resolution'),
          low: String(c.low),
          high: String(c.high),
          open: String(c.open),
          close: String(c.close),
          baseTokenVolume: String(c.volume),
          usdVolume: String(c.volume * c.close),
          trades: c.trades,
          startingOpenInterest: '0',
          id: uuid(`${ticker}${c.startedAt}`),
        }));
      send(200, { candles: rows });
      return;
    }
    send(404, { errors: [{ msg: `no route ${path}` }] });
  }

  // -- websocket -----------------------------------------------------------------------------------

  #connected(socket: WebSocket): void {
    this.#subscribers.set(socket, new Set());
    socket.send(JSON.stringify({ type: 'connected', connection_id: uuid(String(Math.random())), message_id: 0 }));
    socket.on('message', (data: WebSocket.RawData) => {
      const message = JSON.parse(data.toString()) as { type: string; channel: string; id?: string };
      const key = `${message.channel}|${message.id ?? ''}`;
      const channels = this.#subscribers.get(socket);
      if (channels === undefined) return;
      if (message.type === 'unsubscribe') {
        channels.delete(key);
        return;
      }
      channels.add(key);
      let contents: unknown;
      if (message.channel === 'v4_markets') {
        contents = { markets: Object.fromEntries([...this.markets].map(([t, m]) => [t, this.#marketJson(m)])) };
      } else if (message.channel === 'v4_subaccounts') {
        const [owner, number] = (message.id ?? '').split('/');
        contents = {
          subaccount: { address: owner, subaccountNumber: Number(number) },
          orders: [...this.orders.values()]
            .filter(
              (o) =>
                o.owner === owner &&
                String(o.subaccount) === number &&
                ['OPEN', 'UNTRIGGERED', 'BEST_EFFORT_OPENED'].includes(o.status),
            )
            .map((o) => this.#orderJson(o)),
        };
      } else {
        return;
      }
      socket.send(JSON.stringify({ type: 'subscribed', connection_id: 'fake', message_id: 1, channel: message.channel, id: message.id, contents }));
    });
    socket.on('close', () => this.#subscribers.delete(socket));
  }

  #queue(order: Order): void {
    const key = `${order.owner}/${order.subaccount}`;
    const pending = this.#pending.get(key) ?? { orders: new Map<string, Order>(), fills: [] as Fill[] };
    pending.orders.set(order.id, order);
    this.#pending.set(key, pending);
  }

  #queueFill(fill: Fill): void {
    const key = `${fill.owner}/${fill.subaccount}`;
    const pending = this.#pending.get(key) ?? { orders: new Map<string, Order>(), fills: [] as Fill[] };
    pending.fills.push(fill);
    this.#pending.set(key, pending);
  }

  #publish(): void {
    const send = (channel: string, id: string | undefined, contents: unknown): void => {
      const key = `${channel}|${id ?? ''}`;
      const text = JSON.stringify({ type: 'channel_data', connection_id: 'fake', message_id: 2, channel, id, contents, version: '3.0.0' });
      for (const [socket, channels] of this.#subscribers) {
        if (channels.has(key) && socket.readyState === WebSocket.OPEN) socket.send(text);
      }
    };
    for (const [account, pending] of this.#pending) {
      const orders = [...pending.orders.values()].filter((o) => this.#visible(o)).map((o) => this.#orderJson(o));
      const fills = pending.fills.map((f) => this.#fillJson(f, true));
      if (orders.length > 0 || fills.length > 0) {
        send('v4_subaccounts', account, { ...(orders.length > 0 ? { orders } : {}), ...(fills.length > 0 ? { fills } : {}) });
      }
    }
    this.#pending.clear();
    if (this.#oracleUpdates.size > 0) {
      const oraclePrices = Object.fromEntries(
        [...this.#oracleUpdates].map(([ticker, price]) => [
          ticker,
          { oraclePrice: String(price), effectiveAt: iso(Date.now()), effectiveAtHeight: String(this.height), marketId: this.#market(ticker).clobPairId },
        ]),
      );
      send('v4_markets', undefined, { oraclePrices });
      this.#oracleUpdates = new Map();
    }
  }
}
