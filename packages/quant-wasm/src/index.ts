/**
 * QuantTerminal Pro's Rust core in the browser: the indicator catalog and engine, volume
 * profile, cumulative volume delta, canonical primitive validation, the backtest runners, the
 * six graduation checks, seasonals, order flow (footprint, book, DOM events), session analytics,
 * the natural-language screener and alert compilers, the chart-to-backtest pipeline, the
 * portfolio risk engine and chart scripts, compiled to WebAssembly.
 *
 * Call {@link loadQuantCore} (async, fetches the `.wasm`) or {@link loadQuantCoreSync} (with
 * the bytes in hand, e.g. in tests or workers) once before anything else.
 */

import init, {
  absorption as rawAbsorption,
  agentPlan as rawAgentPlan,
  agentResolve as rawAgentResolve,
  agentRun as rawAgentRun,
  alertCompile as rawAlertCompile,
  alertEvaluate as rawAlertEvaluate,
  backtestStrategy as rawBacktestStrategy,
  backtestTargets as rawBacktestTargets,
  backtestTicks as rawBacktestTicks,
  bookSnapshots as rawBookSnapshots,
  canonicalDdl as rawCanonicalDdl,
  classifyTrades as rawClassifyTrades,
  computeIndicator as rawComputeIndicator,
  cumulativeVolumeDelta as rawCumulativeVolumeDelta,
  deflatedSharpe as rawDeflatedSharpe,
  deltaBars as rawDeltaBars,
  footprint as rawFootprint,
  icebergs as rawIcebergs,
  indicatorCatalog as rawIndicatorCatalog,
  initSync,
  monteCarlo as rawMonteCarlo,
  orderflowDefaults as rawOrderflowDefaults,
  prevailingQuotes as rawPrevailingQuotes,
  probabilityOfOverfitting as rawProbabilityOfOverfitting,
  riskReport as rawRiskReport,
  riskScenarios as rawRiskScenarios,
  sandboxAuditIndicator as rawSandboxAuditIndicator,
  sandboxBacktest as rawSandboxBacktest,
  sandboxIndicator as rawSandboxIndicator,
  sandboxInspect as rawSandboxInspect,
  sandboxValidate as rawSandboxValidate,
  screenerCompile as rawScreenerCompile,
  scriptCheck as rawScriptCheck,
  scriptReference as rawScriptReference,
  scriptRun as rawScriptRun,
  seasonals as rawSeasonals,
  sessionAnalytics as rawSessionAnalytics,
  socialReputation as rawSocialReputation,
  socialScreen as rawSocialScreen,
  socialSharpeContributions as rawSocialSharpeContributions,
  strategyInfo as rawStrategyInfo,
  strategySamples as rawStrategySamples,
  trackRecord as rawTrackRecord,
  tradeProfile as rawTradeProfile,
  validatePrimitiveJson as rawValidatePrimitiveJson,
  validateStrategy as rawValidateStrategy,
  validationConfig as rawValidationConfig,
  volumeProfile as rawVolumeProfile,
  walkForward as rawWalkForward,
} from '../pkg/quant_core.js';
import { agentApi } from './agent.js';
import { alertsApi } from './alerts.js';
import { orderflowApi } from './orderflow.js';
import { riskApi } from './risk.js';
import { scriptApi } from './script.js';
import { socialApi } from './social.js';
import { strategyApi } from './strategy.js';

export * from './agent.js';
export * from './alerts.js';
export * from './orderflow.js';
export * from './risk.js';
export * from './script.js';
export * from './social.js';
export * from './strategy.js';

/** Picker group. */
export type IndicatorCategory =
  | 'overlap'
  | 'trend'
  | 'momentum'
  | 'volatility'
  | 'volume'
  | 'statistic'
  | 'price'
  | 'pattern'
  /** Written by the user: no entry of the catalog has it. */
  | 'script';

/** A bar field an indicator reads. */
export type IndicatorInput = 'open' | 'high' | 'low' | 'close' | 'volume' | 'timestamp';

/** One parameter with its default and valid range. */
export type ParamSpec =
  | { name: string; type: 'int'; default: number; min: number; max: number }
  | { name: string; type: 'float'; default: number; min: number; max: number }
  | { name: string; type: 'choice'; default: string; options: string[] };

/** Catalog entry for one chart indicator. */
export interface IndicatorSpec {
  id: string;
  name: string;
  category: IndicatorCategory;
  /** Drawn on the price pane (`true`) or in its own pane. */
  overlay: boolean;
  inputs: IndicatorInput[];
  params: ParamSpec[];
  /** Output names, in the order {@link computeIndicator} returns them. */
  outputs: string[];
  /** `talib`: reproduces TA-Lib 0.8.4. `definitional`: follows the published formula. */
  reference: 'talib' | 'definitional';
}

/** Parameter values by name; absent names take their defaults. */
export type IndicatorParams = Readonly<Record<string, number | string>>;

/** Bar columns, all the same length. */
export interface BarArrays {
  open: ArrayLike<number>;
  high: ArrayLike<number>;
  low: ArrayLike<number>;
  close: ArrayLike<number>;
  volume: ArrayLike<number>;
  /** Bar open times in epoch milliseconds; required by anchored indicators (VWAP). */
  tsOpenMs?: ArrayLike<number>;
}

/** One computed series. */
export interface IndicatorSeries {
  name: string;
  /** Bars to shift when drawing: positive to the right, negative to the left. */
  offset: number;
  /** One value per bar; `NaN` during warm-up. */
  values: Float64Array;
}

/** Volume per price row with point of control and value area (rows counted from the bottom). */
export interface VolumeProfile {
  bottom: number;
  top: number;
  row_volumes: number[];
  poc_row: number;
  value_area_low_row: number;
  value_area_high_row: number;
}

/** What `initSync` / `init` accept: the wasm bytes, a compiled module, or (async) a URL. */
export type WasmSource = BufferSource | WebAssembly.Module;

let loading: Promise<void> | null = null;
let loaded = false;

/** Loads the WebAssembly module (once); by default fetched next to the generated bindings. */
export function loadQuantCore(source?: WasmSource | URL | string): Promise<void> {
  loading ??= init(source === undefined ? undefined : { module_or_path: source }).then(() => {
    loaded = true;
  });
  return loading;
}

/** Instantiates the module synchronously from bytes or a compiled module (once). */
export function loadQuantCoreSync(source: WasmSource): void {
  if (loaded) return;
  initSync({ module: source });
  loaded = true;
  loading = Promise.resolve();
}

/** Whether the module is ready. */
export function isQuantCoreLoaded(): boolean {
  return loaded;
}

function requireLoaded(): void {
  if (!loaded) {
    throw new Error('quant-core WebAssembly is not loaded: call loadQuantCore() first');
  }
}

let catalogCache: readonly IndicatorSpec[] | null = null;

/** Every chart indicator with its parameters, inputs and outputs. */
export function indicatorCatalog(): readonly IndicatorSpec[] {
  requireLoaded();
  catalogCache ??= Object.freeze(JSON.parse(rawIndicatorCatalog()) as IndicatorSpec[]);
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
export function computeIndicator(
  id: string,
  params: IndicatorParams,
  bars: BarArrays,
): IndicatorSeries[] {
  requireLoaded();
  const result = rawComputeIndicator(
    id,
    JSON.stringify(params),
    f64(bars.open),
    f64(bars.high),
    f64(bars.low),
    f64(bars.close),
    f64(bars.volume),
    bars.tsOpenMs === undefined ? undefined : f64(bars.tsOpenMs),
  );
  try {
    const series: IndicatorSeries[] = [];
    for (let i = 0; i < result.count; i += 1) {
      const name = result.name(i);
      const offset = result.offset(i);
      const values = result.values(i);
      if (name === undefined || offset === undefined || values === undefined) {
        throw new Error(`indicator ${id}: output ${i} is missing`);
      }
      series.push({ name, offset, values });
    }
    return series;
  } finally {
    result.free();
  }
}

/** Volume profile of bars (or trades with `high = low = price`). */
export function volumeProfile(
  high: ArrayLike<number>,
  low: ArrayLike<number>,
  volume: ArrayLike<number>,
  rows: number,
  valueArea = 0.7,
): VolumeProfile {
  requireLoaded();
  return JSON.parse(rawVolumeProfile(f64(high), f64(low), f64(volume), rows, valueArea)) as VolumeProfile;
}

/** Running sum of aggressor-signed trade sizes (`+` buys, `-` sells). */
export function cumulativeVolumeDelta(signedSizes: ArrayLike<number>): Float64Array {
  requireLoaded();
  return rawCumulativeVolumeDelta(f64(signedSizes));
}

/** Validation issues (`{code, field}`) of one primitive given as JSON, from the Rust validator. */
export function validatePrimitiveJson(
  primitive: string,
  json: string,
): { code: string; field: string }[] {
  requireLoaded();
  return JSON.parse(rawValidatePrimitiveJson(primitive, json)) as { code: string; field: string }[];
}

/** The canonical DuckDB DDL for DuckDB-WASM. */
export function canonicalDdl(): string {
  requireLoaded();
  return rawCanonicalDdl();
}

const strategy = strategyApi(() => {
  requireLoaded();
  return {
    strategySamples: rawStrategySamples,
    strategyInfo: rawStrategyInfo,
    backtestStrategy: rawBacktestStrategy,
    backtestTargets: rawBacktestTargets,
    backtestTicks: rawBacktestTicks,
    validateStrategy: rawValidateStrategy,
    validationConfig: rawValidationConfig,
    walkForward: rawWalkForward,
    probabilityOfOverfitting: rawProbabilityOfOverfitting,
    deflatedSharpe: rawDeflatedSharpe,
    monteCarlo: rawMonteCarlo,
    seasonals: rawSeasonals,
  };
});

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

const orderflow = orderflowApi(() => {
  requireLoaded();
  return {
    classifyTrades: rawClassifyTrades,
    prevailingQuotes: rawPrevailingQuotes,
    bookSnapshots: rawBookSnapshots,
    footprint: rawFootprint,
    tradeProfile: rawTradeProfile,
    deltaBars: rawDeltaBars,
    icebergs: rawIcebergs,
    absorption: rawAbsorption,
    orderflowDefaults: rawOrderflowDefaults,
    sessionAnalytics: rawSessionAnalytics,
    screenerCompile: rawScreenerCompile,
  };
});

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

const agent = agentApi(() => {
  requireLoaded();
  return { agentPlan: rawAgentPlan, agentResolve: rawAgentResolve, agentRun: rawAgentRun };
});

/** Parses a chart-to-backtest request against the chart context. */
export const agentPlan = agent.agentPlan;
/** The lake series a request's symbol stands for ("BTC" -> `BTCUSDT`), or `null`. */
export const agentResolve = agent.agentResolve;
/** Steps 2 to 6 of a plan on its bars: detection, strategy, backtest, six checks, artifacts. */
export const agentRun = agent.agentRun;

const alertRules = alertsApi(() => {
  requireLoaded();
  return { alertCompile: rawAlertCompile, alertEvaluate: rawAlertEvaluate };
});

/** Compiles an English alert rule to its AND/OR/NOT/SEQUENCE tree. */
export const alertCompile = alertRules.alertCompile;
/** Evaluates a compiled alert rule on bars. */
export const alertEvaluate = alertRules.alertEvaluate;

const risk = riskApi(() => {
  requireLoaded();
  return { riskReport: rawRiskReport, riskScenarios: rawRiskScenarios };
});

/** VaR/ES, factors, correlation clusters, drawdown attribution and stress tests. */
export const riskReport = risk.riskReport;
/** The built-in stress scenarios. */
export const riskScenarios = risk.riskScenarios;

const script = scriptApi(() => {
  requireLoaded();
  return { scriptCheck: rawScriptCheck, scriptReference: rawScriptReference, scriptRun: rawScriptRun };
});

/** Reads a chart script: settings, plots, alert conditions and mistakes. */
export const scriptCheck = script.scriptCheck;
/** The language of chart scripts, for an editor. */
export const scriptReference = script.scriptReference;
/** Runs a chart script over bars. */
export const scriptRun = script.scriptRun;

const social = socialApi(() => {
  requireLoaded();
  return {
    sandboxInspect: rawSandboxInspect,
    sandboxIndicator: rawSandboxIndicator,
    sandboxAuditIndicator: rawSandboxAuditIndicator,
    sandboxBacktest: rawSandboxBacktest,
    sandboxValidate: rawSandboxValidate,
    socialReputation: rawSocialReputation,
    socialSharpeContributions: rawSocialSharpeContributions,
    socialScreen: rawSocialScreen,
    trackRecord: rawTrackRecord,
  };
});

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
