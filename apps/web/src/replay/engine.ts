/**
 * The bar replay engine: hides the bars after a start point and reveals them again bar by bar
 * or tick by tick, while a paper account takes market, limit and stop orders with take-profit
 * and stop-loss brackets.
 *
 * Deterministic by construction: the replay is a fixed sequence of ticks (real trades from the
 * lake where it has them, otherwise four synthetic ticks per bar: open, the nearer extreme, the
 * other extreme, close), and the account is recomputed from the orders and the position in
 * that sequence. Stepping back therefore undoes exactly what happened after the new position,
 * including orders placed later, and stepping forward again replays it identically.
 */

import type { NormalizedBar } from '@quantterminal/sdk';

import { barEnd } from '../workspace/barSpan.ts';

/** One price in the replay sequence. */
export interface ReplayTick {
  time: number;
  price: number;
  size: number;
  /** Index of the bar (into the full series) the tick belongs to. */
  bar: number;
  /** First tick of its bar: the price may gap from the previous tick. */
  opens: boolean;
}

/** A trade from the lake, for bars that have them. */
export interface RecordedTrade {
  time: number;
  price: number;
  size: number;
}

/**
 * The synthetic path through a bar: open, the extreme nearer the open, the other extreme,
 * close. A tie goes to the low first on an up bar and to the high first on a down bar.
 */
export function barPath(bar: Pick<NormalizedBar, 'open' | 'high' | 'low' | 'close'>): number[] {
  const toHigh = bar.high - bar.open;
  const toLow = bar.open - bar.low;
  const lowFirst = toLow < toHigh || (toLow === toHigh && bar.close >= bar.open);
  return lowFirst ? [bar.open, bar.low, bar.high, bar.close] : [bar.open, bar.high, bar.low, bar.close];
}

/** The tick sequence of bars `start..`: recorded trades where given, synthetic paths elsewhere. */
export function buildTicks(
  bars: readonly NormalizedBar[],
  start: number,
  recorded: ReadonlyMap<number, readonly RecordedTrade[]> = new Map(),
): ReplayTick[] {
  const ticks: ReplayTick[] = [];
  for (let i = start; i < bars.length; i += 1) {
    const bar = bars[i] as NormalizedBar;
    const trades = recorded.get(i);
    if (trades !== undefined && trades.length > 0) {
      trades.forEach((t, k) => ticks.push({ time: t.time, price: t.price, size: t.size, bar: i, opens: k === 0 }));
      continue;
    }
    const duration = barEnd(bar.ts_open, bar.timeframe) - bar.ts_open;
    const path = barPath(bar);
    path.forEach((price, k) =>
      ticks.push({ time: bar.ts_open + (k * duration) / path.length, price, size: bar.volume / path.length, bar: i, opens: k === 0 }),
    );
  }
  return ticks;
}

/** Groups trades (sorted by time) by the bar that contains them. */
export function tradesByBar(bars: readonly NormalizedBar[], trades: readonly RecordedTrade[]): Map<number, RecordedTrade[]> {
  const out = new Map<number, RecordedTrade[]>();
  let b = 0;
  for (const trade of trades) {
    while (b < bars.length) {
      const bar = bars[b] as NormalizedBar;
      const end = barEnd(bar.ts_open, bar.timeframe);
      if (trade.time < end) break;
      b += 1;
    }
    const bar = bars[b];
    if (bar === undefined) break;
    if (trade.time < bar.ts_open) continue;
    const list = out.get(b) ?? [];
    list.push(trade);
    out.set(b, list);
  }
  return out;
}

export type OrderSide = 'BUY' | 'SELL';
export type OrderType = 'market' | 'limit' | 'stop';

/** What the user asks for. Limit and stop orders need `price`. */
export interface OrderRequest {
  side: OrderSide;
  type: OrderType;
  qty: number;
  price?: number;
  takeProfit?: number;
  stopLoss?: number;
}

/** An order with the replay position it was placed at (and cancelled at). */
export interface PlacedOrder extends OrderRequest {
  id: string;
  placedAt: number;
  cancelledAt?: number;
}

export type FillRole = 'entry' | 'take_profit' | 'stop_loss';

export interface Fill {
  orderId: string;
  role: FillRole;
  side: OrderSide;
  qty: number;
  price: number;
  time: number;
  /** Index of the tick it filled on. */
  tick: number;
  fee: number;
}

export type OrderState = 'working' | 'filled' | 'cancelled';

/** A bracket exit of a filled entry. */
export interface ExitView {
  role: 'take_profit' | 'stop_loss';
  type: 'limit' | 'stop';
  side: OrderSide;
  price: number;
  state: OrderState;
}

export interface OrderView {
  order: PlacedOrder;
  state: OrderState;
  fill: Fill | null;
  exits: ExitView[];
}

export interface ReplayCosts {
  /** Fee on notional per fill (`0.0005` = 5 bps). */
  feeRate: number;
  /** Adverse slippage on market and stop fills, basis points. */
  slippageBps: number;
}

export interface Account {
  netQty: number;
  avgPrice: number;
  realizedPnl: number;
  unrealizedPnl: number;
  fees: number;
  equity: number;
}

export interface ReplaySnapshot {
  /** Ticks revealed. */
  position: number;
  total: number;
  bars: NormalizedBar[];
  /** Bars fully revealed after the start. */
  barsRevealed: number;
  time: number;
  price: number;
  orders: OrderView[];
  fills: Fill[];
  account: Account;
  done: boolean;
}

/** Validates an order request; returns the reason it is refused, or `null`. */
export function checkOrder(request: OrderRequest, price: number): string | null {
  if (!(request.qty > 0) || !Number.isFinite(request.qty)) return 'quantity must be positive';
  if (request.type !== 'market' && !(request.price !== undefined && request.price > 0)) return `${request.type} orders need a price`;
  const entry = request.type === 'market' ? price : (request.price as number);
  const long = request.side === 'BUY';
  if (request.takeProfit !== undefined && (long ? request.takeProfit <= entry : request.takeProfit >= entry)) {
    return `take profit must be ${long ? 'above' : 'below'} the entry`;
  }
  if (request.stopLoss !== undefined && (long ? request.stopLoss >= entry : request.stopLoss <= entry)) {
    return `stop loss must be ${long ? 'below' : 'above'} the entry`;
  }
  return null;
}

interface Resting {
  id: string;
  role: FillRole;
  side: OrderSide;
  type: OrderType;
  price: number | undefined;
  qty: number;
  /** First tick it can fill on. */
  from: number;
  until: number;
  /** Entry this exit belongs to, and its sibling exit. */
  parent?: string;
  done: boolean;
}

/**
 * The account after the first `position` ticks with `orders`: which orders filled where, the
 * brackets they spawned, and the resulting position and P&L.
 */
export function simulate(
  ticks: readonly ReplayTick[],
  position: number,
  orders: readonly PlacedOrder[],
  costs: ReplayCosts,
  initialEquity: number,
): { fills: Fill[]; views: OrderView[]; account: Account } {
  const resting: Resting[] = orders.map((o) => ({
    id: o.id,
    role: 'entry',
    side: o.side,
    type: o.type,
    price: o.price,
    qty: o.qty,
    from: o.placedAt,
    until: o.cancelledAt ?? Number.POSITIVE_INFINITY,
    done: false,
  }));
  const exits = new Map<string, Resting[]>();
  const fills: Fill[] = [];
  let netQty = 0;
  let avgPrice = 0;
  let realized = 0;
  let fees = 0;

  const apply = (r: Resting, qty: number, price: number, k: number, time: number) => {
    const signed = r.side === 'BUY' ? qty : -qty;
    const fee = Math.abs(qty * price) * costs.feeRate;
    fees += fee;
    if (netQty === 0 || Math.sign(netQty) === Math.sign(signed)) {
      avgPrice = (avgPrice * Math.abs(netQty) + price * qty) / (Math.abs(netQty) + qty);
      netQty += signed;
    } else {
      const closing = Math.min(Math.abs(netQty), qty);
      realized += closing * (price - avgPrice) * Math.sign(netQty);
      netQty += signed;
      if (Math.abs(signed) > closing) avgPrice = price;
      if (netQty === 0) avgPrice = 0;
    }
    fills.push({ orderId: r.id, role: r.role, side: r.side, qty, price, time, tick: k, fee });
  };

  for (let k = 0; k < position && k < ticks.length; k += 1) {
    const tick = ticks[k] as ReplayTick;
    const prev = k > 0 && !tick.opens ? ticks[k - 1] : undefined;
    const slip = costs.slippageBps / 10_000;
    for (const r of resting) {
      if (r.done || k < r.from || k >= r.until) continue;
      const buy = r.side === 'BUY';
      let price: number | null = null;
      if (r.type === 'market') {
        price = tick.price * (buy ? 1 + slip : 1 - slip);
      } else if (r.type === 'limit') {
        const limit = r.price as number;
        if (buy ? tick.price <= limit : tick.price >= limit) {
          const crossed = prev !== undefined && (buy ? prev.price > limit : prev.price < limit);
          price = crossed ? limit : tick.price;
        }
      } else {
        const stop = r.price as number;
        if (buy ? tick.price >= stop : tick.price <= stop) {
          const crossed = prev !== undefined && (buy ? prev.price < stop : prev.price > stop);
          price = (crossed ? stop : tick.price) * (buy ? 1 + slip : 1 - slip);
        }
      }
      if (price === null) continue;
      let qty = r.qty;
      if (r.role !== 'entry') {
        // Exits only reduce the position they protect.
        const reducible = buy ? Math.max(-netQty, 0) : Math.max(netQty, 0);
        qty = Math.min(qty, reducible);
        for (const sibling of exits.get(r.parent ?? '') ?? []) sibling.done = true;
        if (qty <= 0) continue;
      }
      r.done = true;
      apply(r, qty, price, k, tick.time);
      if (r.role === 'entry') {
        const order = orders.find((o) => o.id === r.id) as PlacedOrder;
        const exitSide: OrderSide = buy ? 'SELL' : 'BUY';
        const spawned: Resting[] = [];
        if (order.takeProfit !== undefined) {
          spawned.push({ id: `${r.id}.tp`, role: 'take_profit', side: exitSide, type: 'limit', price: order.takeProfit, qty, from: k + 1, until: Number.POSITIVE_INFINITY, parent: r.id, done: false });
        }
        if (order.stopLoss !== undefined) {
          spawned.push({ id: `${r.id}.sl`, role: 'stop_loss', side: exitSide, type: 'stop', price: order.stopLoss, qty, from: k + 1, until: Number.POSITIVE_INFINITY, parent: r.id, done: false });
        }
        if (spawned.length > 0) {
          exits.set(r.id, spawned);
          resting.push(...spawned);
        }
      }
    }
    // Brackets whose position is gone are cancelled.
    for (const [, list] of exits) {
      for (const e of list) {
        if (e.done) continue;
        const reducible = e.side === 'BUY' ? Math.max(-netQty, 0) : Math.max(netQty, 0);
        if (reducible === 0) e.done = true;
      }
    }
  }

  const last = ticks[Math.min(position, ticks.length) - 1];
  const mark = last?.price ?? 0;
  const unrealized = netQty === 0 ? 0 : (mark - avgPrice) * netQty;
  const views: OrderView[] = orders.map((order) => {
    const fill = fills.find((f) => f.orderId === order.id) ?? null;
    const exitViews = (exits.get(order.id) ?? []).map((e): ExitView => {
      const filled = fills.some((f) => f.orderId === e.id);
      return {
        role: e.role as 'take_profit' | 'stop_loss',
        type: e.type as 'limit' | 'stop',
        side: e.side,
        price: e.price as number,
        state: filled ? 'filled' : e.done ? 'cancelled' : 'working',
      };
    });
    const cancelled = order.cancelledAt !== undefined && order.cancelledAt <= position;
    return { order, state: fill !== null ? 'filled' : cancelled ? 'cancelled' : 'working', fill, exits: exitViews };
  });
  return {
    fills,
    views,
    account: { netQty, avgPrice, realizedPnl: realized, unrealizedPnl: unrealized, fees, equity: initialEquity + realized + unrealized - fees },
  };
}

export type ReplayMode = 'bar' | 'tick';

export interface ReplayOptions {
  mode?: ReplayMode;
  costs?: ReplayCosts;
  initialEquity?: number;
  recorded?: ReadonlyMap<number, readonly RecordedTrade[]>;
}

/** A replay session over one series. */
export class ReplayEngine {
  readonly ticks: ReplayTick[];
  /** Tick positions at which a bar is complete, ascending (the last is `ticks.length`). */
  private readonly boundaries: number[];
  mode: ReplayMode;
  readonly costs: ReplayCosts;
  readonly initialEquity: number;
  private positionValue = 0;
  private placed: PlacedOrder[] = [];
  private nextId = 1;
  private cached: ReplaySnapshot | null = null;

  constructor(
    readonly bars: readonly NormalizedBar[],
    readonly start: number,
    options: ReplayOptions = {},
  ) {
    if (!Number.isInteger(start) || start < 1 || start >= bars.length) {
      throw new RangeError(`replay start must be a bar index in 1..${bars.length - 1}`);
    }
    this.mode = options.mode ?? 'bar';
    this.costs = options.costs ?? { feeRate: 0, slippageBps: 0 };
    this.initialEquity = options.initialEquity ?? 100_000;
    this.ticks = buildTicks(bars, start, options.recorded);
    this.boundaries = [];
    this.ticks.forEach((t, k) => {
      const next = this.ticks[k + 1];
      if (next === undefined || next.bar !== t.bar) this.boundaries.push(k + 1);
    });
  }

  get position(): number {
    return this.positionValue;
  }

  get orders(): readonly PlacedOrder[] {
    return this.placed;
  }

  private moveTo(position: number): boolean {
    const clamped = Math.max(0, Math.min(position, this.ticks.length));
    if (clamped === this.positionValue) return false;
    if (clamped < this.positionValue) {
      // Undo what happened after the new position.
      this.placed = this.placed
        .filter((o) => o.placedAt <= clamped)
        .map((o) => {
          if (o.cancelledAt === undefined || o.cancelledAt <= clamped) return o;
          const { cancelledAt: _undone, ...rest } = o;
          return rest;
        });
    }
    this.positionValue = clamped;
    this.cached = null;
    return true;
  }

  /** One tick, or (in bar mode) to the end of the current or next bar. */
  stepForward(): boolean {
    if (this.mode === 'tick') return this.moveTo(this.positionValue + 1);
    const next = this.boundaries.find((b) => b > this.positionValue);
    return next !== undefined && this.moveTo(next);
  }

  /** One tick back, or (in bar mode) back to the end of the previous bar. */
  stepBack(): boolean {
    if (this.mode === 'tick') return this.moveTo(this.positionValue - 1);
    const previous = [...this.boundaries].reverse().find((b) => b < this.positionValue) ?? 0;
    return this.moveTo(previous);
  }

  /** Jumps to the end of bar `barsRevealed` of the replay (0 = the start). */
  seekBars(barsRevealed: number): boolean {
    return this.moveTo(barsRevealed <= 0 ? 0 : (this.boundaries[Math.min(barsRevealed, this.boundaries.length) - 1] ?? 0));
  }

  get done(): boolean {
    return this.positionValue >= this.ticks.length;
  }

  /** Places an order at the current position; throws with the reason when it is refused. */
  place(request: OrderRequest): string {
    const snapshot = this.snapshot();
    const problem = checkOrder(request, snapshot.price);
    if (problem !== null) throw new RangeError(problem);
    const id = `R${this.nextId++}`;
    this.placed = [...this.placed, { ...request, id, placedAt: this.positionValue }];
    this.cached = null;
    return id;
  }

  /** Cancels a working order; `false` when it already filled or was cancelled. */
  cancel(id: string): boolean {
    const view = this.snapshot().orders.find((o) => o.order.id === id);
    if (view === undefined || view.state !== 'working') return false;
    this.placed = this.placed.map((o) => (o.id === id ? { ...o, cancelledAt: this.positionValue } : o));
    this.cached = null;
    return true;
  }

  snapshot(): ReplaySnapshot {
    if (this.cached !== null) return this.cached;
    const position = this.positionValue;
    const complete = this.boundaries.filter((b) => b <= position).length;
    const bars: NormalizedBar[] = this.bars.slice(0, this.start + complete);
    const lastComplete = complete === 0 ? 0 : (this.boundaries[complete - 1] as number);
    if (position > lastComplete) {
      const forming = this.ticks.slice(lastComplete, position);
      const first = forming[0] as ReplayTick;
      const source = this.bars[first.bar] as NormalizedBar;
      const prices = forming.map((t) => t.price);
      const volume = forming.reduce((sum, t) => sum + t.size, 0);
      bars.push({
        ...source,
        open: first.price,
        high: Math.max(...prices),
        low: Math.min(...prices),
        close: prices[prices.length - 1] as number,
        volume,
        quote_volume: volume * (prices[prices.length - 1] as number),
        trades_count: Math.round((source.trades_count * forming.length) / Math.max(this.ticks.filter((t) => t.bar === first.bar).length, 1)),
      });
    }
    const lastTick = this.ticks[position - 1];
    const before = this.bars[this.start - 1] as NormalizedBar;
    const { fills, views, account } = simulate(this.ticks, position, this.placed, this.costs, this.initialEquity);
    this.cached = {
      position,
      total: this.ticks.length,
      bars,
      barsRevealed: complete,
      time: lastTick?.time ?? before.ts_open,
      price: lastTick?.price ?? before.close,
      orders: views,
      fills,
      account: position === 0 ? { ...account, equity: this.initialEquity } : account,
      done: position >= this.ticks.length,
    };
    return this.cached;
  }
}

/** Playback speeds offered, ×. */
export const SPEEDS = [0.1, 0.25, 0.5, 1, 2, 3, 5, 10, 25, 50, 100] as const;

/**
 * Steps due after `elapsedMs` at `speed` (× `stepsPerSecond`), carrying the fraction over in
 * `carry` so slow speeds still advance on time.
 */
export function playbackSteps(carry: number, elapsedMs: number, speed: number, stepsPerSecond = 1): { steps: number; carry: number } {
  const clamped = Math.min(Math.max(speed, 0.1), 100);
  const due = carry + (Math.max(elapsedMs, 0) / 1000) * clamped * stepsPerSecond;
  const steps = Math.floor(due);
  return { steps, carry: due - steps };
}
