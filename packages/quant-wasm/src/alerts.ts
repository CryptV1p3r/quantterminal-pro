/**
 * Types and the typed wrapper of the smart alert compiler (`crates/quant-core/src/alerts`):
 * plain-English rules to `and` / `or` / `not` / `sequence` trees, evaluated bar by bar in
 * three-valued logic. The same compiler runs in the browser, in Node and in the OMS.
 */

import { textSpanError } from './agent.ts';

/** A bar series a condition reads. */
export type AlertSeries =
  | { kind: 'open' | 'high' | 'low' | 'close' | 'volume' | 'funding' | 'open_interest' }
  | { kind: 'sma' | 'ema' | 'rsi' | 'atr' | 'avg_volume' | 'rel_volume' | 'prior_high' | 'prior_low'; period: number }
  | { kind: 'change' | 'oi_change'; bars: number };

/** A condition operand. */
export type AlertOperand = { number: number } | { series: AlertSeries } | { scaled: { factor: number; series: AlertSeries } };

/** A node of the rule tree. */
export type AlertExpr =
  | { op: 'and' | 'or'; args: AlertExpr[] }
  | { op: 'not'; arg: AlertExpr }
  | { op: 'sequence'; steps: AlertExpr[]; within: number }
  | { op: 'compare'; left: AlertOperand; cmp: 'gt' | 'ge' | 'lt' | 'le'; right: AlertOperand }
  | { op: 'cross'; left: AlertOperand; above: boolean; right: AlertOperand };

/** A compiled rule. */
export interface AlertRule {
  text: string;
  /** The symbol the rule names ("BTC"), if any. */
  symbol: string | null;
  /** The chart timeframe the rule names ("4h"), if any. */
  timeframe: string | null;
  expr: AlertExpr;
  /** The tree in words. */
  explain: string;
  series: AlertSeries[];
  warm_up: number;
  /** Whether it reads funding or open interest. */
  needs_derivatives: boolean;
  /** Bars to load so every series is warmed up. */
  history_bars: number;
}

/** When an alert fires: as the rule turns true, or on every bar where it holds. */
export type AlertTrigger = 'edge' | 'every_bar';

/** A node's value at the last bar (`null`: unknown). */
export interface AlertNodeState {
  op: AlertExpr['op'];
  label: string;
  value: boolean | null;
  children?: AlertNodeState[];
}

/** What an evaluation found. */
export interface AlertEvaluation {
  bars: number;
  /** Per bar: 1 true, 0 false, -1 unknown. */
  values: number[];
  fired: number[];
  fired_ts: number[];
  fires_now: boolean;
  last: AlertNodeState | null;
  /** Series the rule reads that the bars do not carry. */
  missing: string[];
}

/** Bars for an evaluation; funding and open interest are optional (`NaN`: unknown). */
export interface AlertBars {
  tsOpenMs: ArrayLike<number>;
  open: ArrayLike<number>;
  high: ArrayLike<number>;
  low: ArrayLike<number>;
  close: ArrayLike<number>;
  volume: ArrayLike<number>;
  funding?: ArrayLike<number> | null;
  openInterest?: ArrayLike<number> | null;
}

/** The alert compiler's raw exports in a quant-core build. */
export interface RawAlertCore {
  alertCompile(text: string, defaultTimeframe: string): string;
  alertEvaluate(
    ruleJson: string,
    tsOpenMs: Float64Array,
    open: Float64Array,
    high: Float64Array,
    low: Float64Array,
    close: Float64Array,
    volume: Float64Array,
    funding: Float64Array,
    openInterest: Float64Array,
    trigger: string,
  ): string;
}

function f64(values: ArrayLike<number> | null | undefined): Float64Array {
  if (values === null || values === undefined) return new Float64Array(0);
  return values instanceof Float64Array ? values : Float64Array.from(values);
}

/** The typed alert API over a build's raw exports. */
export function alertsApi(core: () => RawAlertCore) {
  return {
    /** Compiles an English rule. `defaultTimeframe` sizes spans written in time ("within 4
     * hours") when the rule names no chart. Throws a `TextSpanError` at the unreadable words. */
    alertCompile(text: string, defaultTimeframe = '1h'): AlertRule {
      try {
        return JSON.parse(core().alertCompile(text, defaultTimeframe)) as AlertRule;
      } catch (error) {
        throw textSpanError(error);
      }
    },

    /** Evaluates a compiled rule on one series of bars, oldest first. */
    alertEvaluate(rule: AlertRule, bars: AlertBars, trigger: AlertTrigger = 'edge'): AlertEvaluation {
      return JSON.parse(
        core().alertEvaluate(
          JSON.stringify(rule),
          f64(bars.tsOpenMs),
          f64(bars.open),
          f64(bars.high),
          f64(bars.low),
          f64(bars.close),
          f64(bars.volume),
          f64(bars.funding),
          f64(bars.openInterest),
          trigger,
        ),
      ) as AlertEvaluation;
    },
  };
}
