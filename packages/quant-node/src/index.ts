/**
 * QuantTerminal Pro's Rust core in Node.js as a native addon (napi-rs): the indicator catalog
 * and engine, volume profile, cumulative volume delta, canonical primitive validation, the
 * backtest runners, the six graduation checks, seasonals, order flow, session analytics, the
 * natural-language screener and alert compilers, the chart-to-backtest pipeline, the portfolio
 * risk engine and chart scripts.
 *
 * Same API and the same numbers as `@quantterminal/quant-wasm` in the browser, without loading
 * WebAssembly: services, scripts and backtests on the server compute exactly what the chart
 * draws. Build the addon with `pnpm --filter @quantterminal/quant-node build`
 * (`scripts/build-node.sh`); `QUANT_NODE_BINDING` may point at another build of it.
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { agentApi, type RawAgentCore } from '@quantterminal/quant-wasm/agent';
import { alertsApi, type RawAlertCore } from '@quantterminal/quant-wasm/alerts';
import { orderflowApi, type RawOrderflowCore } from '@quantterminal/quant-wasm/orderflow';
import { riskApi, type RawRiskCore } from '@quantterminal/quant-wasm/risk';
import { scriptApi, type RawScriptCore } from '@quantterminal/quant-wasm/script';
import { socialApi, type RawSocialCore } from '@quantterminal/quant-wasm/social';
import { strategyApi } from '@quantterminal/quant-wasm/strategy';
import type {
  BarArrays,
  IndicatorParams,
  IndicatorSeries,
  IndicatorSpec,
  RawStrategyCore,
  VolumeProfile,
} from '@quantterminal/quant-wasm';

export type {
  BarArrays,
  IndicatorCategory,
  IndicatorInput,
  IndicatorParams,
  IndicatorSeries,
  IndicatorSpec,
  ParamSpec,
  VolumeProfile,
} from '@quantterminal/quant-wasm';
export type * from '@quantterminal/quant-wasm/agent';
export type * from '@quantterminal/quant-wasm/alerts';
export type * from '@quantterminal/quant-wasm/orderflow';
export type * from '@quantterminal/quant-wasm/risk';
export type * from '@quantterminal/quant-wasm/script';
export type * from '@quantterminal/quant-wasm/social';
export type * from '@quantterminal/quant-wasm/strategy';
export { AGENT_STEPS, TextSpanError, pipelineValidation } from '@quantterminal/quant-wasm/agent';
export { ScreenerCompileError } from '@quantterminal/quant-wasm/orderflow';
export { scriptColor, zoneOffsets } from '@quantterminal/quant-wasm/script';
export { CHECK_NAMES } from '@quantterminal/quant-wasm/strategy';

/** The functions `crates/quant-node` exports. */
interface NativeCore
  extends RawStrategyCore,
    RawOrderflowCore,
    RawAgentCore,
    RawAlertCore,
    RawRiskCore,
    RawScriptCore,
    RawSocialCore {
  indicatorCatalog(): string;
  computeIndicator(
    id: string,
    paramsJson: string,
    open: Float64Array,
    high: Float64Array,
    low: Float64Array,
    close: Float64Array,
    volume: Float64Array,
    tsOpenMs?: Float64Array | null,
  ): { name: string; offset: number; values: Float64Array }[];
  volumeProfile(high: Float64Array, low: Float64Array, volume: Float64Array, rows: number, valueArea: number): string;
  cumulativeVolumeDelta(signedSizes: Float64Array): Float64Array;
  validatePrimitiveJson(primitive: string, json: string): string;
  canonicalDdl(): string;
}

/** Where the addon is loaded from. */
export const BINDING_PATH =
  process.env.QUANT_NODE_BINDING ?? fileURLToPath(new URL('../native/quant_core.node', import.meta.url));

let native: NativeCore | null = null;

function core(): NativeCore {
  if (native === null) {
    if (!existsSync(BINDING_PATH)) {
      throw new Error(
        `quant-core native addon not found at ${BINDING_PATH}: run \`pnpm --filter @quantterminal/quant-node build\``,
      );
    }
    native = createRequire(import.meta.url)(BINDING_PATH) as NativeCore;
  }
  return native;
}

let catalogCache: readonly IndicatorSpec[] | null = null;

/** Every chart indicator with its parameters, inputs and outputs. */
export function indicatorCatalog(): readonly IndicatorSpec[] {
  catalogCache ??= Object.freeze(JSON.parse(core().indicatorCatalog()) as IndicatorSpec[]);
  return catalogCache;
}

/** Catalog entry by id. */
export function findIndicator(id: string): IndicatorSpec | undefined {
  return indicatorCatalog().find((spec) => spec.id === id);
}

function f64(values: ArrayLike<number>): Float64Array {
  return values instanceof Float64Array ? values : Float64Array.from(values);
}

/**
 * Computes catalog indicator `id` on `bars`. Throws on an unknown id, unknown or out-of-range
 * parameters, mismatched column lengths or non-finite inputs.
 */
export function computeIndicator(id: string, params: IndicatorParams, bars: BarArrays): IndicatorSeries[] {
  return core().computeIndicator(
    id,
    JSON.stringify(params),
    f64(bars.open),
    f64(bars.high),
    f64(bars.low),
    f64(bars.close),
    f64(bars.volume),
    bars.tsOpenMs === undefined ? null : f64(bars.tsOpenMs),
  );
}

/** Volume profile of bars (or trades with `high = low = price`). */
export function volumeProfile(
  high: ArrayLike<number>,
  low: ArrayLike<number>,
  volume: ArrayLike<number>,
  rows: number,
  valueArea = 0.7,
): VolumeProfile {
  return JSON.parse(core().volumeProfile(f64(high), f64(low), f64(volume), rows, valueArea)) as VolumeProfile;
}

/** Running sum of aggressor-signed trade sizes (`+` buys, `-` sells). */
export function cumulativeVolumeDelta(signedSizes: ArrayLike<number>): Float64Array {
  return core().cumulativeVolumeDelta(f64(signedSizes));
}

/** Validation issues (`{code, field}`) of one primitive given as JSON, from the Rust validator. */
export function validatePrimitiveJson(primitive: string, json: string): { code: string; field: string }[] {
  return JSON.parse(core().validatePrimitiveJson(primitive, json)) as { code: string; field: string }[];
}

/** The canonical DuckDB DDL. */
export function canonicalDdl(): string {
  return core().canonicalDdl();
}

const strategy = strategyApi(core);

/** The sample strategies shipped with the Strategy Tester. */
export const strategySamples = strategy.strategySamples;
/** Checks a specification; throws with the reason when it is invalid. */
export const strategyInfo = strategy.strategyInfo;
/** Backtests a specification (`bars`: event-driven with stops and targets; `vectorized`: signals). */
export const backtestStrategy = strategy.backtestStrategy;
/** Backtests a target-exposure series. */
export const backtestTargets = strategy.backtestTargets;
/** Aggregates trades into bars and backtests a specification trade by trade. */
export const backtestTicks = strategy.backtestTicks;
/** Runs the six graduation checks on a specification. */
export const validateStrategy = strategy.validateStrategy;
/** The full validation settings, defaults filled in; throws on unknown fields. */
export const validationConfig = strategy.validationConfig;
/** Walk-forward analysis of trial return series. */
export const walkForward = strategy.walkForward;
/** Probability of backtest overfitting (CSCV). */
export const probabilityOfOverfitting = strategy.probabilityOfOverfitting;
/** Deflated Sharpe ratio. */
export const deflatedSharpe = strategy.deflatedSharpe;
/** Monte Carlo trade resampling. */
export const monteCarlo = strategy.monteCarlo;
/** Year × month return matrix and weekday statistics. */
export const seasonals = strategy.seasonals;

const orderflow = orderflowApi(core);

/** Signs trades: Lee-Ready quote rule, tick test otherwise. */
export const classifyTrades = orderflow.classifyTrades;
/** Best bid and ask prevailing before each trade. */
export const prevailingQuotes = orderflow.prevailingQuotes;
/** Order book ladders at given times. */
export const bookSnapshots = orderflow.bookSnapshots;
/** Footprint bars with imbalances and stacked zones. */
export const footprint = orderflow.footprint;
/** Trade volume profile with the bid/ask split. */
export const tradeProfile = orderflow.tradeProfile;
/** Cumulative volume delta candles. */
export const deltaBars = orderflow.deltaBars;
/** Iceberg orders. */
export const icebergs = orderflow.icebergs;
/** Absorption events. */
export const absorption = orderflow.absorption;
/** Default footprint, DOM and session settings. */
export const orderflowDefaults = orderflow.orderflowDefaults;
/** Session VWAP, bands, initial balance, profiles and events. */
export const sessionAnalytics = orderflow.sessionAnalytics;
/** Compiles an English screener query to DuckDB SQL. */
export const screenerCompile = orderflow.screenerCompile;

const agent = agentApi(core);

/** Parses a chart-to-backtest request against the chart context. */
export const agentPlan = agent.agentPlan;
/** The lake series a request's symbol stands for ("BTC" -> `BTCUSDT`), or `null`. */
export const agentResolve = agent.agentResolve;
/** Steps 2 to 6 of a plan on its bars: detection, strategy, backtest, six checks, artifacts. */
export const agentRun = agent.agentRun;

const alertRules = alertsApi(core);

/** Compiles an English alert rule to its AND/OR/NOT/SEQUENCE tree. */
export const alertCompile = alertRules.alertCompile;
/** Evaluates a compiled alert rule on bars. */
export const alertEvaluate = alertRules.alertEvaluate;

const risk = riskApi(core);

/** VaR/ES, factors, correlation clusters, drawdown attribution and stress tests. */
export const riskReport = risk.riskReport;
/** The built-in stress scenarios. */
export const riskScenarios = risk.riskScenarios;

const script = scriptApi(core);

/** Reads a chart script: settings, plots, alert conditions and mistakes. */
export const scriptCheck = script.scriptCheck;
/** The language of chart scripts, for an editor. */
export const scriptReference = script.scriptReference;
/** Runs a chart script over bars. */
export const scriptRun = script.scriptRun;

const social = socialApi(core);

/** Loads and checks a marketplace module (manifest, hash, exports); throws if refused. */
export const sandboxInspect = social.sandboxInspect;
/** Runs a sandboxed indicator module. */
export const sandboxIndicator = social.sandboxIndicator;
/** Determinism and repaint audit of a sandboxed indicator. */
export const sandboxAuditIndicator = social.sandboxAuditIndicator;
/** Backtests a sandboxed strategy module. */
export const sandboxBacktest = social.sandboxBacktest;
/** The six checks on a sandboxed strategy module. */
export const sandboxValidate = social.sandboxValidate;
/** An author's reputation from resolved calls. */
export const socialReputation = social.socialReputation;
/** Leave-one-out Sharpe contributions of R multiples. */
export const socialSharpeContributions = social.socialSharpeContributions;
/** The pre-publication spam and pump-and-dump screen. */
export const socialScreen = social.socialScreen;
/** Sharpe, Sortino, drawdown and Calmar of an account history. */
export const trackRecord = social.trackRecord;
