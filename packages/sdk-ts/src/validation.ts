/**
 * Business-rule validation for the five primitives.
 *
 * The rules and issue codes are specified in `schemas/README.md` and pinned by
 * `schemas/conformance/*.json`; the Rust core and the Python SDK implement the same rules and
 * run the same fixtures.
 */

import type {
  BracketOrder,
  BracketState,
  LegStatus,
  NormalizedBar,
  NormalizedTick,
  PortfolioPosition,
  PrimitiveName,
  PrimitiveTypes,
  VerifiedSignal,
} from './primitives.ts';

export const ISSUE_CODES = [
  'EMPTY_STRING',
  'SYMBOL_WHITESPACE',
  'INVALID_VENUE',
  'NOT_FINITE',
  'NEGATIVE_TIMESTAMP',
  'NEGATIVE',
  'NOT_POSITIVE',
  'INVALID_TIMEFRAME',
  'HIGH_BELOW_BODY',
  'LOW_ABOVE_BODY',
  'SELF_PARENT',
  'FRACTION_OUT_OF_RANGE',
  'FRACTIONS_EXCEED_ONE',
  'DUPLICATE_LEG_ID',
  'TARGET_WRONG_SIDE',
  'STOP_WRONG_SIDE',
  'TRAIL_PERCENT_OUT_OF_RANGE',
  'ACTIVATION_WRONG_SIDE',
  'LEG_STATUS_INCONSISTENT',
  'FLAT_WITH_UNREALIZED_PNL',
  'INVALID_STRATEGY_HASH',
  'RESOLUTION_BEFORE_ENTRY',
  'UNRESOLVED_R_MULTIPLE',
] as const;
export type IssueCode = (typeof ISSUE_CODES)[number];

/** One broken rule: what and where (`take_profit_legs[1].qty_fraction`). */
export interface Issue {
  code: IssueCode;
  field: string;
}

const VENUE = /^[a-z0-9][a-z0-9_.-]*$/;
const WHITESPACE = /\s/u;
const TIMEFRAME = /^[1-9][0-9]*[smhdwM]$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const U32_MAX = 0xffff_ffff;

/** Tolerance for the take-profit fraction sum, so 0.1 + 0.2 + 0.7 is accepted. */
export const FRACTION_SUM_TOLERANCE = 1e-9;

export function isVenueSlug(text: string): boolean {
  return VENUE.test(text);
}

/** True for `^[1-9][0-9]*(s|m|h|d|w|M)$` whose count fits in an unsigned 32-bit integer. */
export function isValidTimeframe(text: string): boolean {
  return TIMEFRAME.test(text) && Number(text.slice(0, -1)) <= U32_MAX;
}

const UNIT_MS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** Fixed duration of a timeframe in milliseconds; `undefined` for months or invalid input. */
export function timeframeDurationMs(text: string): number | undefined {
  if (!isValidTimeframe(text)) return undefined;
  const unit = UNIT_MS[text.slice(-1)];
  return unit === undefined ? undefined : Number(text.slice(0, -1)) * unit;
}

/**
 * Accumulates issues. Each check returns whether the value passed so dependent rules can be
 * skipped instead of producing cascades.
 */
class Checker {
  readonly issues: Issue[] = [];

  push(code: IssueCode, field: string): void {
    this.issues.push({ code, field });
  }

  nonEmpty(field: string, value: string): boolean {
    if (value.length === 0) {
      this.push('EMPTY_STRING', field);
      return false;
    }
    return true;
  }

  symbol(field: string, value: string): void {
    if (this.nonEmpty(field, value) && WHITESPACE.test(value)) this.push('SYMBOL_WHITESPACE', field);
  }

  venue(field: string, value: string): void {
    if (this.nonEmpty(field, value) && !isVenueSlug(value)) this.push('INVALID_VENUE', field);
  }

  finite(field: string, value: number): boolean {
    if (!Number.isFinite(value)) {
      this.push('NOT_FINITE', field);
      return false;
    }
    return true;
  }

  nonNegative(field: string, value: number): boolean {
    if (!this.finite(field, value)) return false;
    if (value < 0) {
      this.push('NEGATIVE', field);
      return false;
    }
    return true;
  }

  positive(field: string, value: number): boolean {
    if (!this.finite(field, value)) return false;
    if (value <= 0) {
      this.push('NOT_POSITIVE', field);
      return false;
    }
    return true;
  }

  timestamp(field: string, value: number | bigint): void {
    if (value < 0) this.push('NEGATIVE_TIMESTAMP', field);
  }
}

export function validateNormalizedBar(bar: NormalizedBar): Issue[] {
  const c = new Checker();
  c.symbol('symbol', bar.symbol);
  c.venue('venue', bar.venue);
  if (!isValidTimeframe(bar.timeframe)) c.push('INVALID_TIMEFRAME', 'timeframe');
  c.timestamp('ts_open', bar.ts_open);
  const open = c.finite('open', bar.open);
  const high = c.finite('high', bar.high);
  const low = c.finite('low', bar.low);
  const close = c.finite('close', bar.close);
  c.nonNegative('volume', bar.volume);
  c.nonNegative('quote_volume', bar.quote_volume);
  if (bar.trades_count < 0) c.push('NEGATIVE', 'trades_count');
  if (bar.funding_rate !== undefined) c.finite('funding_rate', bar.funding_rate);
  if (bar.open_interest !== undefined) c.nonNegative('open_interest', bar.open_interest);
  if (open && close && high && bar.high < Math.max(bar.open, bar.close)) c.push('HIGH_BELOW_BODY', 'high');
  if (open && close && low && bar.low > Math.min(bar.open, bar.close)) c.push('LOW_ABOVE_BODY', 'low');
  return c.issues;
}

export function validateNormalizedTick(tick: NormalizedTick): Issue[] {
  const c = new Checker();
  c.symbol('symbol', tick.symbol);
  c.venue('venue', tick.venue);
  c.timestamp('ts_ns', tick.ts_ns);
  c.finite('price', tick.price);
  c.positive('size', tick.size);
  c.nonEmpty('trade_id', tick.trade_id);
  if (tick.level2_delta !== undefined) {
    c.finite('level2_delta.bid_depth_change', tick.level2_delta.bid_depth_change);
    c.finite('level2_delta.ask_depth_change', tick.level2_delta.ask_depth_change);
  }
  return c.issues;
}

const PRE_FILL: ReadonlySet<BracketState> = new Set(['IDLE', 'ENTRY_SUBMITTED', 'REJECTED']);
const ALLOWED_LEG_STATUS: Record<BracketState, ReadonlySet<LegStatus>> = {
  IDLE: new Set(['PENDING']),
  ENTRY_SUBMITTED: new Set(['PENDING']),
  REJECTED: new Set(['PENDING', 'CANCELLED']),
  CLOSED: new Set(['FILLED', 'CANCELLED']),
  ENTRY_FILLED: new Set(['PENDING', 'TRIGGERED', 'FILLED', 'CANCELLED']),
  BRACKETS_ACTIVE: new Set(['PENDING', 'TRIGGERED', 'FILLED', 'CANCELLED']),
};

export function validateBracketOrder(order: BracketOrder): Issue[] {
  const c = new Checker();
  c.nonEmpty('order_id', order.order_id);
  if (order.parent_id !== undefined && c.nonEmpty('parent_id', order.parent_id) && order.parent_id === order.order_id) {
    c.push('SELF_PARENT', 'parent_id');
  }
  c.nonEmpty('oco_group_id', order.oco_group_id);
  c.nonEmpty('account_id', order.account_id);
  c.venue('venue', order.venue);
  c.symbol('symbol', order.symbol);
  const entry = c.finite('entry_price', order.entry_price);
  c.positive('qty', order.qty);
  if (order.gas_estimate !== undefined) c.nonNegative('gas_estimate', order.gas_estimate);
  c.timestamp('created_at', order.created_at);

  const sign = order.side === 'BUY' ? 1 : -1;
  const allowed = ALLOWED_LEG_STATUS[order.state_machine_status];
  const seen = new Set<string>();
  let fractionSum = 0;
  let fractionsFinite = true;
  order.take_profit_legs.forEach((leg, i) => {
    const path = `take_profit_legs[${i}]`;
    if (c.nonEmpty(`${path}.leg_id`, leg.leg_id)) {
      if (seen.has(leg.leg_id)) c.push('DUPLICATE_LEG_ID', `${path}.leg_id`);
      seen.add(leg.leg_id);
    }
    if (c.finite(`${path}.target_price`, leg.target_price) && entry && !(sign * (leg.target_price - order.entry_price) > 0)) {
      c.push('TARGET_WRONG_SIDE', `${path}.target_price`);
    }
    if (c.finite(`${path}.qty_fraction`, leg.qty_fraction)) {
      if (!(leg.qty_fraction > 0 && leg.qty_fraction <= 1)) c.push('FRACTION_OUT_OF_RANGE', `${path}.qty_fraction`);
      fractionSum += leg.qty_fraction;
    } else {
      fractionsFinite = false;
    }
    if (!allowed.has(leg.status)) c.push('LEG_STATUS_INCONSISTENT', `${path}.status`);
  });
  if (fractionsFinite && fractionSum > 1 + FRACTION_SUM_TOLERANCE) c.push('FRACTIONS_EXCEED_ONE', 'take_profit_legs');

  const stop = order.stop_loss_leg;
  if (
    c.finite('stop_loss_leg.stop_price', stop.stop_price) &&
    entry &&
    PRE_FILL.has(order.state_machine_status) &&
    sign * (order.entry_price - stop.stop_price) <= 0
  ) {
    c.push('STOP_WRONG_SIDE', 'stop_loss_leg.stop_price');
  }
  const trail = stop.trailing_config;
  if (trail !== undefined) {
    const valuePath = 'stop_loss_leg.trailing_config.trail_value';
    if (c.positive(valuePath, trail.trail_value) && trail.trail_type === 'PERCENT' && trail.trail_value >= 100) {
      c.push('TRAIL_PERCENT_OUT_OF_RANGE', valuePath);
    }
    if (trail.activation_price !== undefined) {
      const path = 'stop_loss_leg.trailing_config.activation_price';
      if (c.finite(path, trail.activation_price) && entry && sign * (trail.activation_price - order.entry_price) < 0) {
        c.push('ACTIVATION_WRONG_SIDE', path);
      }
    }
  }
  if (!allowed.has(stop.status)) c.push('LEG_STATUS_INCONSISTENT', 'stop_loss_leg.status');
  return c.issues;
}

export function validatePortfolioPosition(position: PortfolioPosition): Issue[] {
  const c = new Checker();
  c.nonEmpty('position_id', position.position_id);
  c.nonEmpty('account_id', position.account_id);
  c.venue('venue', position.venue);
  c.symbol('symbol', position.symbol);
  const qty = c.finite('net_qty', position.net_qty);
  c.finite('avg_entry', position.avg_entry);
  c.finite('mark_price', position.mark_price);
  const upnl = c.finite('unrealized_pnl', position.unrealized_pnl);
  c.finite('realized_pnl', position.realized_pnl);
  c.nonNegative('margin_used', position.margin_used);
  c.finite('delta_exposure', position.delta_exposure);
  c.finite('beta_benchmark', position.beta_benchmark);
  if (qty && upnl && position.net_qty === 0 && position.unrealized_pnl !== 0) {
    c.push('FLAT_WITH_UNREALIZED_PNL', 'unrealized_pnl');
  }
  return c.issues;
}

export function validateVerifiedSignal(signal: VerifiedSignal): Issue[] {
  const c = new Checker();
  c.nonEmpty('signal_id', signal.signal_id);
  c.nonEmpty('author_id', signal.author_id);
  if (!SHA256_HEX.test(signal.strategy_hash)) c.push('INVALID_STRATEGY_HASH', 'strategy_hash');
  c.symbol('symbol', signal.symbol);
  if (signal.linked_execution_id !== undefined) c.nonEmpty('linked_execution_id', signal.linked_execution_id);
  c.timestamp('entry_ts', signal.entry_ts);
  const entry = c.finite('entry_price', signal.entry_price);
  const stop = c.finite('stop_price', signal.stop_price);
  const target = c.finite('target_price', signal.target_price);
  c.finite('reputation_score', signal.reputation_score);
  if (signal.realized_r_multiple !== undefined) c.finite('realized_r_multiple', signal.realized_r_multiple);
  if (signal.sharpe_contribution !== undefined) c.finite('sharpe_contribution', signal.sharpe_contribution);
  const long = signal.direction === 'LONG';
  const stopOk = long ? signal.stop_price < signal.entry_price : signal.stop_price > signal.entry_price;
  const targetOk = long ? signal.target_price > signal.entry_price : signal.target_price < signal.entry_price;
  if (entry && stop && !stopOk) c.push('STOP_WRONG_SIDE', 'stop_price');
  if (entry && target && !targetOk) c.push('TARGET_WRONG_SIDE', 'target_price');
  if (signal.resolution_ts !== undefined) {
    c.timestamp('resolution_ts', signal.resolution_ts);
    if (signal.resolution_ts < signal.entry_ts) c.push('RESOLUTION_BEFORE_ENTRY', 'resolution_ts');
  } else if (signal.realized_r_multiple !== undefined) {
    c.push('UNRESOLVED_R_MULTIPLE', 'realized_r_multiple');
  }
  return c.issues;
}

export const VALIDATORS: { [K in PrimitiveName]: (value: PrimitiveTypes[K]) => Issue[] } = {
  NormalizedBar: validateNormalizedBar,
  NormalizedTick: validateNormalizedTick,
  BracketOrder: validateBracketOrder,
  PortfolioPosition: validatePortfolioPosition,
  VerifiedSignal: validateVerifiedSignal,
};

/** Every rule the value breaks; empty when valid. */
export function validate<K extends PrimitiveName>(kind: K, value: PrimitiveTypes[K]): Issue[] {
  return VALIDATORS[kind](value);
}

/** Quantity closed by each take-profit leg, in leg order. */
export function takeProfitQuantities(order: BracketOrder): number[] {
  return order.take_profit_legs.map((leg) => leg.qty_fraction * order.qty);
}

/** Outcome of exiting a signal at `exitPrice`, in units of initial risk `|entry - stop|`. */
export function rMultipleAt(signal: VerifiedSignal, exitPrice: number): number | undefined {
  const risk = Math.abs(signal.entry_price - signal.stop_price);
  if (!(risk > 0)) return undefined;
  const sign = signal.direction === 'LONG' ? 1 : -1;
  const r = (sign * (exitPrice - signal.entry_price)) / risk;
  return Number.isFinite(r) ? r : undefined;
}
