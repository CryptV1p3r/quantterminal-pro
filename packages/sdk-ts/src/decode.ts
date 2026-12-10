/**
 * Strict decoders from untrusted JSON (`JSON.parse` output) to the primitives.
 *
 * Decoding rejects shape errors only: missing or unknown keys, wrong JSON types, unknown enum
 * values, non-integer or out-of-range integers. Business rules are checked separately by
 * `validate*`, so a malformed payload and an inconsistent one are never confused.
 */

import {
  ASSET_CLASSES,
  BRACKET_STATES,
  DIRECTIONS,
  ENTRY_TYPES,
  LEG_STATUSES,
  SIDES,
  STOP_TRIGGER_TYPES,
  TRAIL_TYPES,
  type BracketOrder,
  type Level2Delta,
  type NormalizedBar,
  type NormalizedTick,
  type PortfolioPosition,
  type PrimitiveName,
  type PrimitiveTypes,
  type StopLossLeg,
  type TakeProfitLeg,
  type TrailingConfig,
  type VerifiedSignal,
} from './primitives.ts';

export class DecodeError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${path || '<root>'}: ${message}`);
    this.name = 'DecodeError';
    this.path = path;
  }
}

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const DECIMAL = /^-?[0-9]+$/;

type Json = Record<string, unknown>;

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function join(path: string, key: string | number): string {
  return typeof key === 'number' ? `${path}[${key}]` : path ? `${path}.${key}` : key;
}

/** Reads an object with exactly the listed keys (optional keys may be absent or null). */
class Fields {
  private readonly obj: Json;
  private readonly path: string;

  constructor(value: unknown, path: string, required: readonly string[], optional: readonly string[] = []) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new DecodeError(path, `expected object, got ${describe(value)}`);
    }
    const obj = value as Json;
    const allowed = new Set([...required, ...optional]);
    for (const key of Object.keys(obj)) {
      if (!allowed.has(key)) throw new DecodeError(join(path, key), 'unknown field');
    }
    for (const key of required) {
      if (!(key in obj) || obj[key] === undefined || obj[key] === null) {
        throw new DecodeError(join(path, key), 'missing required field');
      }
    }
    this.obj = obj;
    this.path = path;
  }

  private raw(key: string): unknown {
    return this.obj[key];
  }

  has(key: string): boolean {
    const v = this.obj[key];
    return v !== undefined && v !== null;
  }

  string(key: string): string {
    const v = this.raw(key);
    if (typeof v !== 'string') throw new DecodeError(join(this.path, key), `expected string, got ${describe(v)}`);
    return v;
  }

  number(key: string): number {
    const v = this.raw(key);
    if (typeof v !== 'number') throw new DecodeError(join(this.path, key), `expected number, got ${describe(v)}`);
    return v;
  }

  integer(key: string): number {
    const v = this.number(key);
    if (!Number.isSafeInteger(v)) throw new DecodeError(join(this.path, key), `expected safe integer, got ${v}`);
    return v;
  }

  int64(key: string): bigint {
    const v = this.raw(key);
    let parsed: bigint;
    if (typeof v === 'string') {
      if (!DECIMAL.test(v)) throw new DecodeError(join(this.path, key), `${JSON.stringify(v)} is not a decimal int64`);
      parsed = BigInt(v);
    } else if (typeof v === 'number' && Number.isSafeInteger(v)) {
      parsed = BigInt(v);
    } else if (typeof v === 'bigint') {
      parsed = v;
    } else {
      throw new DecodeError(join(this.path, key), `expected int64 decimal string or safe integer, got ${describe(v)}`);
    }
    if (parsed < INT64_MIN || parsed > INT64_MAX) throw new DecodeError(join(this.path, key), 'overflows int64');
    return parsed;
  }

  literal<const T extends readonly string[]>(key: string, allowed: T): T[number] {
    const v = this.string(key);
    if (!(allowed as readonly string[]).includes(v)) {
      throw new DecodeError(join(this.path, key), `expected one of ${allowed.join('|')}, got ${JSON.stringify(v)}`);
    }
    return v as T[number];
  }

  object<T>(key: string, decode: (value: unknown, path: string) => T): T {
    return decode(this.raw(key), join(this.path, key));
  }

  array<T>(key: string, decode: (value: unknown, path: string) => T): T[] {
    const v = this.raw(key);
    if (!Array.isArray(v)) throw new DecodeError(join(this.path, key), `expected array, got ${describe(v)}`);
    return v.map((item, i) => decode(item, join(join(this.path, key), i)));
  }
}

/** Sets `target[key]` only when the source field is present (absent and null both omit it). */
function optional<T extends object, K extends keyof T & string>(target: T, f: Fields, key: K, read: (key: K) => T[K]): void {
  if (f.has(key)) target[key] = read(key);
}

export function decodeNormalizedBar(value: unknown, path = ''): NormalizedBar {
  const f = new Fields(
    value,
    path,
    ['symbol', 'venue', 'asset_class', 'timeframe', 'ts_open', 'open', 'high', 'low', 'close', 'volume', 'quote_volume', 'trades_count'],
    ['funding_rate', 'open_interest'],
  );
  const bar: NormalizedBar = {
    symbol: f.string('symbol'),
    venue: f.string('venue'),
    asset_class: f.literal('asset_class', ASSET_CLASSES),
    timeframe: f.string('timeframe'),
    ts_open: f.integer('ts_open'),
    open: f.number('open'),
    high: f.number('high'),
    low: f.number('low'),
    close: f.number('close'),
    volume: f.number('volume'),
    quote_volume: f.number('quote_volume'),
    trades_count: f.integer('trades_count'),
  };
  optional(bar, f, 'funding_rate', (k) => f.number(k));
  optional(bar, f, 'open_interest', (k) => f.number(k));
  return bar;
}

function decodeLevel2Delta(value: unknown, path: string): Level2Delta {
  const f = new Fields(value, path, ['bid_depth_change', 'ask_depth_change']);
  return { bid_depth_change: f.number('bid_depth_change'), ask_depth_change: f.number('ask_depth_change') };
}

export function decodeNormalizedTick(value: unknown, path = ''): NormalizedTick {
  const f = new Fields(value, path, ['symbol', 'venue', 'ts_ns', 'price', 'size', 'aggressor_side', 'trade_id'], ['level2_delta']);
  const tick: NormalizedTick = {
    symbol: f.string('symbol'),
    venue: f.string('venue'),
    ts_ns: f.int64('ts_ns'),
    price: f.number('price'),
    size: f.number('size'),
    aggressor_side: f.literal('aggressor_side', SIDES),
    trade_id: f.string('trade_id'),
  };
  optional(tick, f, 'level2_delta', (k) => f.object(k, decodeLevel2Delta));
  return tick;
}

function decodeTakeProfitLeg(value: unknown, path: string): TakeProfitLeg {
  const f = new Fields(value, path, ['leg_id', 'target_price', 'qty_fraction', 'status']);
  return {
    leg_id: f.string('leg_id'),
    target_price: f.number('target_price'),
    qty_fraction: f.number('qty_fraction'),
    status: f.literal('status', LEG_STATUSES),
  };
}

function decodeTrailingConfig(value: unknown, path: string): TrailingConfig {
  const f = new Fields(value, path, ['trail_type', 'trail_value'], ['activation_price']);
  const config: TrailingConfig = { trail_type: f.literal('trail_type', TRAIL_TYPES), trail_value: f.number('trail_value') };
  optional(config, f, 'activation_price', (k) => f.number(k));
  return config;
}

function decodeStopLossLeg(value: unknown, path: string): StopLossLeg {
  const f = new Fields(value, path, ['stop_price', 'trigger_type', 'status'], ['trailing_config']);
  const leg: StopLossLeg = {
    stop_price: f.number('stop_price'),
    trigger_type: f.literal('trigger_type', STOP_TRIGGER_TYPES),
    status: f.literal('status', LEG_STATUSES),
  };
  optional(leg, f, 'trailing_config', (k) => f.object(k, decodeTrailingConfig));
  return leg;
}

export function decodeBracketOrder(value: unknown, path = ''): BracketOrder {
  const f = new Fields(
    value,
    path,
    ['order_id', 'oco_group_id', 'account_id', 'venue', 'symbol', 'side', 'entry_type', 'entry_price', 'qty', 'take_profit_legs', 'stop_loss_leg', 'state_machine_status', 'created_at'],
    ['parent_id', 'gas_estimate'],
  );
  const order: BracketOrder = {
    order_id: f.string('order_id'),
    oco_group_id: f.string('oco_group_id'),
    account_id: f.string('account_id'),
    venue: f.string('venue'),
    symbol: f.string('symbol'),
    side: f.literal('side', SIDES),
    entry_type: f.literal('entry_type', ENTRY_TYPES),
    entry_price: f.number('entry_price'),
    qty: f.number('qty'),
    take_profit_legs: f.array('take_profit_legs', decodeTakeProfitLeg),
    stop_loss_leg: f.object('stop_loss_leg', decodeStopLossLeg),
    state_machine_status: f.literal('state_machine_status', BRACKET_STATES),
    created_at: f.integer('created_at'),
  };
  optional(order, f, 'parent_id', (k) => f.string(k));
  optional(order, f, 'gas_estimate', (k) => f.number(k));
  return order;
}

export function decodePortfolioPosition(value: unknown, path = ''): PortfolioPosition {
  const f = new Fields(value, path, [
    'position_id',
    'account_id',
    'venue',
    'asset_class',
    'symbol',
    'net_qty',
    'avg_entry',
    'mark_price',
    'unrealized_pnl',
    'realized_pnl',
    'margin_used',
    'delta_exposure',
    'beta_benchmark',
  ]);
  return {
    position_id: f.string('position_id'),
    account_id: f.string('account_id'),
    venue: f.string('venue'),
    asset_class: f.literal('asset_class', ASSET_CLASSES),
    symbol: f.string('symbol'),
    net_qty: f.number('net_qty'),
    avg_entry: f.number('avg_entry'),
    mark_price: f.number('mark_price'),
    unrealized_pnl: f.number('unrealized_pnl'),
    realized_pnl: f.number('realized_pnl'),
    margin_used: f.number('margin_used'),
    delta_exposure: f.number('delta_exposure'),
    beta_benchmark: f.number('beta_benchmark'),
  };
}

export function decodeVerifiedSignal(value: unknown, path = ''): VerifiedSignal {
  const f = new Fields(
    value,
    path,
    ['signal_id', 'author_id', 'strategy_hash', 'symbol', 'direction', 'entry_ts', 'entry_price', 'stop_price', 'target_price', 'reputation_score'],
    ['linked_execution_id', 'resolution_ts', 'realized_r_multiple', 'sharpe_contribution'],
  );
  const signal: VerifiedSignal = {
    signal_id: f.string('signal_id'),
    author_id: f.string('author_id'),
    strategy_hash: f.string('strategy_hash'),
    symbol: f.string('symbol'),
    direction: f.literal('direction', DIRECTIONS),
    entry_ts: f.integer('entry_ts'),
    entry_price: f.number('entry_price'),
    stop_price: f.number('stop_price'),
    target_price: f.number('target_price'),
    reputation_score: f.number('reputation_score'),
  };
  optional(signal, f, 'linked_execution_id', (k) => f.string(k));
  optional(signal, f, 'resolution_ts', (k) => f.integer(k));
  optional(signal, f, 'realized_r_multiple', (k) => f.number(k));
  optional(signal, f, 'sharpe_contribution', (k) => f.number(k));
  return signal;
}

export const DECODERS: { [K in PrimitiveName]: (value: unknown, path?: string) => PrimitiveTypes[K] } = {
  NormalizedBar: decodeNormalizedBar,
  NormalizedTick: decodeNormalizedTick,
  BracketOrder: decodeBracketOrder,
  PortfolioPosition: decodePortfolioPosition,
  VerifiedSignal: decodeVerifiedSignal,
};

/** Decodes untrusted JSON as the named primitive; throws `DecodeError` on shape errors. */
export function decode<K extends PrimitiveName>(kind: K, value: unknown): PrimitiveTypes[K] {
  return DECODERS[kind](value);
}

/** JSON-safe wire form: `ts_ns` as a decimal string, absent optionals omitted. */
export function toWire(value: PrimitiveTypes[PrimitiveName]): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))) as Record<string, unknown>;
}
