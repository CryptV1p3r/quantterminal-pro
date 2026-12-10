/**
 * The JSON the daemon exchanges with the OMS (`quantterminal_oms.venues.remote`).
 *
 * Field names follow the Python domain models (`VenueOrder`, the order events, `OrderSnapshot`,
 * `ExecutionPreview`, `InstrumentSpec`) so the OMS validates them with the same pydantic models
 * it uses for every other venue.
 */
import { InvalidParamsError } from './errors.ts';
import type { Side } from './indexer.ts';

export type OmsOrderType = 'MARKET' | 'LIMIT' | 'STOP_MARKET' | 'STOP_LIMIT';
export type OmsRole = 'ENTRY' | 'TAKE_PROFIT' | 'STOP' | 'FLATTEN';

/** The parts of `VenueOrder` the daemon reads. */
export interface VenueOrder {
  client_id: string;
  order_id: string;
  account_id: string;
  symbol: string;
  role: OmsRole;
  side: Side;
  type: OmsOrderType;
  qty: number;
  price: number | null;
  trigger_price: number | null;
  reduce_only: boolean;
}

export type VenueEvent =
  | { kind: 'accepted'; ts: number; client_id: string; venue_order_id: string }
  | { kind: 'rejected'; ts: number; client_id: string; reason: string }
  | FillEvent
  | { kind: 'cancelled'; ts: number; client_id: string; reason: string }
  | { kind: 'triggered'; ts: number; client_id: string }
  | { kind: 'price'; ts: number; venue: string; symbol: string; price: number };

export interface FillEvent {
  kind: 'filled';
  ts: number;
  client_id: string;
  trade_id: string;
  qty: number;
  price: number;
  fee: number;
  liquidity: 'MAKER' | 'TAKER';
}

export interface OrderSnapshot {
  client_id: string;
  venue_order_id: string;
  status: 'OPEN' | 'FILLED' | 'CANCELLED' | 'REJECTED';
  qty: number;
  price: number | null;
  trigger_price: number | null;
  fills: FillEvent[];
  triggered: boolean;
  reason: string;
}

export interface InstrumentSpec {
  symbol: string;
  tick_size: number;
  lot_size: number;
  min_qty: number;
}

export interface Capabilities {
  native_stop: boolean;
  native_stop_limit: boolean;
  amend: boolean;
  amend_stops: boolean;
  reduce_only: boolean;
  reserves_balance: boolean;
}

export interface PreviewRequest {
  account_id: string;
  symbol: string;
  side: Side;
  qty: number;
  limit_price: number | null;
}

export interface ExecutionPreview {
  venue: string;
  symbol: string;
  side: Side;
  qty: number;
  mid_price: number;
  expected_avg_price: number;
  worst_price: number;
  slippage_bps: number;
  fillable_qty: number;
  fee_rate: number;
  fee: number;
  gas_units: number;
  gas_price: number;
  gas_fee: number;
  gas_asset: string;
  notes: string[];
}

// -- parameter parsing ------------------------------------------------------------------------

type Raw = Record<string, unknown>;

export function object(value: unknown, what: string): Raw {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidParamsError(`${what} must be an object`);
  }
  return value as Raw;
}

export function string(raw: Raw, key: string): string {
  const value = raw[key];
  if (typeof value !== 'string' || value === '') {
    throw new InvalidParamsError(`${key} must be a non-empty string`);
  }
  return value;
}

export function integer(raw: Raw, key: string, fallback?: number): number {
  const value = raw[key] ?? fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new InvalidParamsError(`${key} must be a non-negative integer`);
  }
  return value;
}

function positive(raw: Raw, key: string): number {
  const value = raw[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new InvalidParamsError(`${key} must be a positive number`);
  }
  return value;
}

function optionalPositive(raw: Raw, key: string): number | null {
  const value = raw[key];
  if (value === undefined || value === null) return null;
  return positive(raw, key);
}

function oneOf<T extends string>(raw: Raw, key: string, allowed: readonly T[]): T {
  const value = raw[key];
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new InvalidParamsError(`${key} must be one of ${allowed.join(', ')}`);
  }
  return value as T;
}

export function parseVenueOrder(value: unknown): VenueOrder {
  const raw = object(value, 'order');
  return {
    client_id: string(raw, 'client_id'),
    order_id: string(raw, 'order_id'),
    account_id: string(raw, 'account_id'),
    symbol: string(raw, 'symbol'),
    role: oneOf(raw, 'role', ['ENTRY', 'TAKE_PROFIT', 'STOP', 'FLATTEN'] as const),
    side: oneOf(raw, 'side', ['BUY', 'SELL'] as const),
    type: oneOf(raw, 'type', ['MARKET', 'LIMIT', 'STOP_MARKET', 'STOP_LIMIT'] as const),
    qty: positive(raw, 'qty'),
    price: optionalPositive(raw, 'price'),
    trigger_price: optionalPositive(raw, 'trigger_price'),
    reduce_only: raw['reduce_only'] === true,
  };
}

export function parsePreviewRequest(value: unknown): PreviewRequest {
  const raw = object(value, 'request');
  return {
    account_id: string(raw, 'account_id'),
    symbol: string(raw, 'symbol'),
    side: oneOf(raw, 'side', ['BUY', 'SELL'] as const),
    qty: positive(raw, 'qty'),
    limit_price: optionalPositive(raw, 'limit_price'),
  };
}
