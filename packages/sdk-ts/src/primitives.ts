/**
 * The five canonical data primitives, exactly as specified in SPEC.md §3.
 *
 * The JSON wire format is shared with the Rust core (`crates/quant-core`) and the Python SDK
 * (`packages/sdk-python`) and is pinned by `schemas/conformance/*.json`.
 */

export const ASSET_CLASSES = ['CRYPTO', 'EQUITY', 'FX', 'FUTURES', 'OPTIONS'] as const;
export type AssetClass = (typeof ASSET_CLASSES)[number];

export const SIDES = ['BUY', 'SELL'] as const;
export type Side = (typeof SIDES)[number];

export const DIRECTIONS = ['LONG', 'SHORT'] as const;
export type Direction = (typeof DIRECTIONS)[number];

export const ENTRY_TYPES = ['MARKET', 'LIMIT', 'STOP_LIMIT'] as const;
export type EntryType = (typeof ENTRY_TYPES)[number];

export const LEG_STATUSES = ['PENDING', 'TRIGGERED', 'FILLED', 'CANCELLED'] as const;
export type LegStatus = (typeof LEG_STATUSES)[number];

export const STOP_TRIGGER_TYPES = ['MARKET', 'LIMIT'] as const;
export type StopTriggerType = (typeof STOP_TRIGGER_TYPES)[number];

export const TRAIL_TYPES = ['PERCENT', 'ABSOLUTE'] as const;
export type TrailType = (typeof TRAIL_TYPES)[number];

export const BRACKET_STATES = [
  'IDLE',
  'ENTRY_SUBMITTED',
  'ENTRY_FILLED',
  'BRACKETS_ACTIVE',
  'CLOSED',
  'REJECTED',
] as const;
export type BracketState = (typeof BRACKET_STATES)[number];

/** One OHLCV bar. `ts_open` is the bar open time in epoch milliseconds (UTC). */
export interface NormalizedBar {
  symbol: string;
  venue: string;
  asset_class: AssetClass;
  /** '1s' | '1m' | '5m' | '1h' | '1d' ...; grammar `^[1-9][0-9]*(s|m|h|d|w|M)$`. */
  timeframe: string;
  /** Epoch milliseconds. */
  ts_open: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quote_volume: number;
  trades_count: number;
  funding_rate?: number;
  open_interest?: number;
}

export interface Level2Delta {
  bid_depth_change: number;
  ask_depth_change: number;
}

/** One aggressor-classified trade print. */
export interface NormalizedTick {
  symbol: string;
  venue: string;
  /** Epoch nanoseconds. Serialized as a decimal string on the wire. */
  ts_ns: bigint;
  price: number;
  size: number;
  aggressor_side: Side;
  trade_id: string;
  level2_delta?: Level2Delta;
}

export interface TakeProfitLeg {
  leg_id: string;
  target_price: number;
  /** Fraction of the bracket quantity closed by this leg, in (0, 1]. */
  qty_fraction: number;
  status: LegStatus;
}

export interface TrailingConfig {
  trail_type: TrailType;
  /** Percentage points for PERCENT (1.5 = 1.5 %), price distance for ABSOLUTE. */
  trail_value: number;
  activation_price?: number;
}

export interface StopLossLeg {
  stop_price: number;
  trigger_type: StopTriggerType;
  trailing_config?: TrailingConfig;
  status: LegStatus;
}

/** Entry order with OCO take-profit legs and a protective stop, managed server-side. */
export interface BracketOrder {
  order_id: string;
  parent_id?: string;
  oco_group_id: string;
  account_id: string;
  venue: string;
  symbol: string;
  side: Side;
  entry_type: EntryType;
  entry_price: number;
  qty: number;
  take_profit_legs: TakeProfitLeg[];
  stop_loss_leg: StopLossLeg;
  state_machine_status: BracketState;
  gas_estimate?: number;
  /** Epoch milliseconds. */
  created_at: number;
}

/** Current state of one position in one account. */
export interface PortfolioPosition {
  position_id: string;
  account_id: string;
  venue: string;
  asset_class: AssetClass;
  symbol: string;
  net_qty: number;
  avg_entry: number;
  mark_price: number;
  unrealized_pnl: number;
  realized_pnl: number;
  margin_used: number;
  delta_exposure: number;
  beta_benchmark: number;
}

/** A published trade idea tied to the hash of the strategy that produced it. */
export interface VerifiedSignal {
  signal_id: string;
  author_id: string;
  /** Lowercase hex SHA-256. */
  strategy_hash: string;
  symbol: string;
  direction: Direction;
  /** Epoch milliseconds. */
  entry_ts: number;
  entry_price: number;
  stop_price: number;
  target_price: number;
  linked_execution_id?: string;
  /** Epoch milliseconds. */
  resolution_ts?: number;
  realized_r_multiple?: number;
  sharpe_contribution?: number;
  reputation_score: number;
}

export interface PrimitiveTypes {
  NormalizedBar: NormalizedBar;
  NormalizedTick: NormalizedTick;
  BracketOrder: BracketOrder;
  PortfolioPosition: PortfolioPosition;
  VerifiedSignal: VerifiedSignal;
}

export type PrimitiveName = keyof PrimitiveTypes;
export type Primitive = PrimitiveTypes[PrimitiveName];

export const PRIMITIVE_TABLES = {
  NormalizedBar: 'normalized_bars',
  NormalizedTick: 'normalized_ticks',
  BracketOrder: 'bracket_orders',
  PortfolioPosition: 'portfolio_positions',
  VerifiedSignal: 'verified_signals',
} as const satisfies Record<PrimitiveName, string>;

export type TableName = (typeof PRIMITIVE_TABLES)[PrimitiveName];

export const PRIMITIVE_NAMES = Object.keys(PRIMITIVE_TABLES) as PrimitiveName[];

/** Accepts a type name (`NormalizedBar`) or a table name (`normalized_bars`). */
export function parsePrimitiveName(name: string): PrimitiveName {
  for (const kind of PRIMITIVE_NAMES) {
    if (kind === name || PRIMITIVE_TABLES[kind] === name) return kind;
  }
  throw new Error(`unknown primitive ${JSON.stringify(name)}`);
}
