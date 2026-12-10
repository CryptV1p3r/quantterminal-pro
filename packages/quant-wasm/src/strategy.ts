/**
 * Types of the strategy, backtest and validation API (the JSON that `crates/quant-core/src/api.rs`
 * produces), shared by the WebAssembly build and the native Node addon.
 */

/** A literal number or a strategy parameter. */
export type Value64 = number | { param: string };

/** One tunable parameter: the default trades live, `min..max` by `step` is searched. */
export interface ParamDef {
  default: number;
  min: number;
  max: number;
  step: number;
  integer?: boolean;
}

/** A parameter name or a number. */
export type ConstraintOperand = string | number;

/** A relation the parameter grid must satisfy. */
export type Constraint =
  | { lt: [ConstraintOperand, ConstraintOperand] }
  | { le: [ConstraintOperand, ConstraintOperand] }
  | { gt: [ConstraintOperand, ConstraintOperand] }
  | { ge: [ConstraintOperand, ConstraintOperand] };

/** A catalog indicator; a parameter value may be `{param: name}`. */
export interface IndicatorRef {
  id: string;
  params?: Record<string, number | string | { param: string }>;
}

/**
 * A rule operand: a number, a parameter, a bar field (`close`), an indicator output
 * (`fast_ema`, `bb.upper`), optionally lagged (`dc.upper[1]`).
 */
export type Operand = number | { param: string } | string;

/** An entry or exit rule. */
export type Condition =
  | { cross_above: [Operand, Operand] }
  | { cross_below: [Operand, Operand] }
  | { gt: [Operand, Operand] }
  | { ge: [Operand, Operand] }
  | { lt: [Operand, Operand] }
  | { le: [Operand, Operand] }
  | { all: Condition[] }
  | { any: Condition[] }
  | { not: Condition };

/** A stop or target distance from the entry fill. */
export type Distance =
  | { percent: Value64 }
  | { atr: { period: Value64; multiple: Value64 } }
  | { r_multiple: Value64 };

/** A declarative strategy (see `crates/quant-core/src/backtest/spec.rs`). */
export interface StrategySpec {
  name: string;
  description?: string;
  params?: Record<string, ParamDef>;
  constraints?: Constraint[];
  indicators?: Record<string, IndicatorRef>;
  entry_long?: Condition;
  exit_long?: Condition;
  entry_short?: Condition;
  exit_short?: Condition;
  stop?: Distance;
  target?: Distance;
  /** Share of equity per entry, in `(0, 1]` (default 1). */
  position_fraction?: number;
}

/** Parameter values by name. */
export type ParamSet = Record<string, number>;

/** A bundled sample strategy. */
export interface StrategySample {
  id: string;
  strategy_hash: string;
  spec: StrategySpec;
}

/** What {@link StrategySpec} checking reports. */
export interface StrategyInfo {
  /** SHA-256 of the canonical JSON: the id that links backtests, reports and live orders. */
  strategy_hash: string;
  canonical: string;
  defaults: ParamSet;
  grid_size: number;
}

/** Fill costs. */
export interface Costs {
  /** Fee on notional per fill (`0.0005` = 5 bps). */
  fee_rate: number;
  /** Full quoted spread in basis points (each fill pays half). */
  spread_bps: number;
  /** Extra adverse slippage per fill, basis points. */
  slippage_bps: number;
  /** Bars between decision and fill, beyond the next open. */
  latency_bars: number;
  /** Milliseconds between bar close and fill in the tick runner. */
  latency_ms: number;
}

/** Settings shared by every runner. */
export interface BacktestConfig {
  initial_equity: number;
  periods_per_year: number;
  costs: Costs;
}

/** A closed trade. */
export interface Trade {
  side: 'LONG' | 'SHORT';
  entry_index: number;
  exit_index: number;
  entry_ts: number;
  exit_ts: number;
  entry_price: number;
  exit_price: number;
  qty: number;
  fees: number;
  pnl: number;
  return_on_equity: number;
  r_multiple: number | null;
  exit_reason: 'SIGNAL' | 'REVERSE' | 'STOP' | 'TARGET' | 'END_OF_DATA';
}

/** Summary statistics of a backtest (`null` where undefined, e.g. no trades). */
export interface Metrics {
  total_return: number;
  cagr: number | null;
  volatility: number | null;
  sharpe: number | null;
  sortino: number | null;
  max_drawdown: number;
  calmar: number | null;
  trade_count: number;
  win_rate: number | null;
  profit_factor: number | null;
  expectancy: number | null;
  avg_r_multiple: number | null;
  exposure: number;
  skewness: number | null;
  kurtosis: number | null;
  final_equity: number;
  fees: number;
}

/** The output of every runner. */
export interface BacktestResult {
  /** Equity at every bar close. */
  equity: number[];
  /** Return from the previous close (`0` on the first bar). */
  returns: number[];
  /** Signed position in units at every bar close. */
  position: number[];
  trades: Trade[];
  metrics: Metrics;
}

/** How a specification was simulated. */
export type BacktestMode = 'bars' | 'vectorized' | 'ticks';

/** A specification's backtest. */
export interface StrategyBacktest extends BacktestResult {
  strategy_hash: string;
  params: ParamSet;
  mode: BacktestMode;
}

/** A tick backtest with the bars it aggregated. */
export interface TickBacktest extends StrategyBacktest {
  bars: {
    ts_open_ms: number[];
    open: number[];
    high: number[];
    low: number[];
    close: number[];
    volume: number[];
  };
}

/** Walk-forward settings. */
export interface WfaConfig {
  windows: number;
  in_sample_ratio: number;
  anchored: boolean;
  min_efficiency: number;
}

/** One walk-forward window. */
export interface WfaWindow {
  is_start: number;
  is_end: number;
  oos_end: number;
  trial: number;
  is_sharpe: number | null;
  oos_sharpe: number | null;
  is_return: number;
  oos_return: number;
}

/** Walk-forward analysis. */
export interface WfaResult {
  windows: WfaWindow[];
  efficiency: number | null;
  min_efficiency: number;
  /** Share of windows with a positive out-of-sample return. */
  profitable_windows: number;
  oos_sharpe: number | null;
  oos_total_return: number;
  passed: boolean;
}

/** PBO settings. */
export interface PboConfig {
  partitions: number;
  max_pbo: number;
}

/** Probability of backtest overfitting (CSCV). */
export interface PboResult {
  pbo: number;
  max_pbo: number;
  trials: number;
  partitions: number;
  block_bars: number;
  combinations: number;
  median_logit: number;
  probability_of_loss: number;
  degradation_slope: number | null;
  logits: { lo: number; hi: number; count: number }[];
  passed: boolean;
}

/** Deflated Sharpe settings. */
export interface DsrConfig {
  min_deflated_sharpe: number;
  max_p_value: number;
}

/** Deflated Sharpe ratio. */
export interface DsrResult {
  sharpe: number;
  sharpe_annualized: number;
  skewness: number;
  kurtosis: number;
  observations: number;
  trials: number;
  trial_sharpe_variance: number;
  expected_max_sharpe: number;
  /** Annualized Sharpe ratio above the expected maximum of the trials. */
  deflated_sharpe: number;
  /** Probability that the true Sharpe ratio exceeds that maximum. */
  dsr: number;
  p_value: number;
  psr: number;
  min_deflated_sharpe: number;
  max_p_value: number;
  passed: boolean;
}

/** Stress settings. */
export interface StressConfig {
  cost_multipliers: number[];
  latency_bars: number[];
  max_gated_latency_bars: number;
}

/** One stress scenario. */
export interface StressScenario {
  cost_multiplier: number;
  latency_bars: number;
  total_return: number;
  sharpe: number | null;
  max_drawdown: number;
  fees: number;
  trades: number;
  gated: boolean;
  profitable: boolean;
}

/** Cost and latency stress. */
export interface StressResult {
  scenarios: StressScenario[];
  worst_gated_return: number;
  passed: boolean;
}

/** Sensitivity settings. */
export interface SensitivityConfig {
  steps: number[];
  max_drop: number;
  max_points: number;
}

/** One neighbour on the sensitivity surface. */
export interface SensitivityPoint {
  moves: Record<string, number>;
  params: ParamSet;
  sharpe: number | null;
  total_return: number | null;
  drop: number | null;
}

/** Parameter sensitivity surface. */
export interface SensitivityResult {
  mode: 'grid' | 'axial';
  base_sharpe: number;
  points: SensitivityPoint[];
  worst_drop: number;
  max_drop: number;
  passed: boolean;
}

/** Monte Carlo settings. */
export interface MonteCarloConfig {
  paths: number;
  /** At most 2^53 − 1. */
  seed: number;
  ruin_drawdown: number;
  max_ruin_probability: number;
  max_drawdown_p99: number;
  min_trades: number;
}

/** Outcome distribution of one resampling method. */
export interface Distribution {
  max_drawdown_p50: number;
  max_drawdown_p95: number;
  max_drawdown_p99: number;
  ruin_probability: number;
  final_return_p5: number;
  final_return_p50: number;
  final_return_p95: number;
  drawdown_histogram: number[];
  drawdown_histogram_max: number;
}

/** Monte Carlo trade resampling. */
export interface MonteCarloResult {
  paths: number;
  trades: number;
  historical_max_drawdown: number;
  bootstrap: Distribution;
  reshuffle: Distribution;
  max_ruin_probability: number;
  max_drawdown_p99: number;
  ruin_drawdown: number;
  passed: boolean;
}

/** Validation settings (every field optional: omitted fields take their defaults). */
export interface ValidationConfig {
  backtest: BacktestConfig;
  max_trials: number;
  wfa: WfaConfig;
  pbo: PboConfig;
  dsr: DsrConfig;
  stress: StressConfig;
  sensitivity: SensitivityConfig;
  monte_carlo: MonteCarloConfig;
}

/** Partial settings, nested. */
export type ValidationConfigInput = {
  [K in keyof ValidationConfig]?: K extends 'backtest' ? BacktestConfigInput : Partial<ValidationConfig[K]>;
};

/** One check in a report: its figures, or the reason it could not run (which fails it). */
export type Check<T> = { passed: boolean; error?: string } & Partial<T>;

/** The six graduation checks. */
export interface Checks {
  walk_forward: Check<WfaResult>;
  pbo: Check<PboResult>;
  deflated_sharpe: Check<DsrResult>;
  cost_stress: Check<StressResult>;
  sensitivity: Check<SensitivityResult>;
  monte_carlo: Check<MonteCarloResult>;
}

/** Names of the six checks, in report order. */
export const CHECK_NAMES = [
  'walk_forward',
  'pbo',
  'deflated_sharpe',
  'cost_stress',
  'sensitivity',
  'monte_carlo',
] as const satisfies readonly (keyof Checks)[];

/** A full validation report. */
export interface ValidationReport {
  strategy_hash: string;
  strategy_name: string;
  params: ParamSet;
  bars: number;
  period: [number, number] | null;
  trials: number;
  config: ValidationConfig;
  backtest: Metrics;
  /** `[bar index, equity]`, at most 1,000 points. */
  equity: [number, number][];
  trades: Trade[];
  checks: Checks;
  failed: string[];
  /** All six passed: the strategy may graduate to live trading. */
  passed: boolean;
}

/** Statistics of the returns in one bucket. */
export interface BucketStats {
  count: number;
  mean: number | null;
  median: number | null;
  positive_ratio: number | null;
  best: number | null;
  worst: number | null;
}

/** Seasonality of returns. */
export interface Seasonals {
  years: { year: number; months: (number | null)[]; total: number | null }[];
  /** January first. */
  month_stats: BucketStats[];
  /** Monday first. */
  weekday_stats: BucketStats[];
  days: number;
}

/** Trades for the tick runner, oldest first. */
export interface TickArrays {
  tsMs: ArrayLike<number>;
  price: ArrayLike<number>;
  size: ArrayLike<number>;
}

/** A specification given as an object or as JSON text. */
export type SpecInput = StrategySpec | string;

/** Bar columns, all the same length. */
export interface BarColumns {
  open: ArrayLike<number>;
  high: ArrayLike<number>;
  low: ArrayLike<number>;
  close: ArrayLike<number>;
  volume: ArrayLike<number>;
  /** Bar open times in epoch milliseconds. */
  tsOpenMs?: ArrayLike<number>;
}

/** Backtest settings, nested and partial. */
export type BacktestConfigInput = Partial<Omit<BacktestConfig, 'costs'>> & { costs?: Partial<Costs> };

/** The raw exports of a quant-core build (WebAssembly or the native addon). */
export interface RawStrategyCore {
  strategySamples(): string;
  strategyInfo(spec: string): string;
  backtestStrategy(
    spec: string,
    params: string,
    open: Float64Array,
    high: Float64Array,
    low: Float64Array,
    close: Float64Array,
    volume: Float64Array,
    tsOpenMs: Float64Array | undefined,
    config: string,
    mode: string,
  ): string;
  backtestTargets(
    open: Float64Array,
    high: Float64Array,
    low: Float64Array,
    close: Float64Array,
    volume: Float64Array,
    tsOpenMs: Float64Array | undefined,
    targets: Float64Array,
    config: string,
  ): string;
  backtestTicks(
    spec: string,
    params: string,
    tsMs: Float64Array,
    price: Float64Array,
    size: Float64Array,
    timeframeMs: number,
    config: string,
  ): string;
  validationConfig(config: string): string;
  validateStrategy(
    spec: string,
    open: Float64Array,
    high: Float64Array,
    low: Float64Array,
    close: Float64Array,
    volume: Float64Array,
    tsOpenMs: Float64Array | undefined,
    config: string,
  ): string;
  walkForward(trials: Float64Array, rows: number, periodsPerYear: number, config: string): string;
  probabilityOfOverfitting(trials: Float64Array, rows: number, config: string): string;
  deflatedSharpe(
    returns: Float64Array,
    trials: number,
    trialSharpeVariance: number,
    periodsPerYear: number,
    config: string,
  ): string;
  monteCarlo(tradeReturns: Float64Array, config: string): string;
  seasonals(tsOpenMs: Float64Array, close: Float64Array): string;
}

function f64(values: ArrayLike<number>): Float64Array {
  return values instanceof Float64Array ? values : Float64Array.from(values);
}

function columns(bars: BarColumns): [Float64Array, Float64Array, Float64Array, Float64Array, Float64Array, Float64Array | undefined] {
  return [
    f64(bars.open),
    f64(bars.high),
    f64(bars.low),
    f64(bars.close),
    f64(bars.volume),
    bars.tsOpenMs === undefined ? undefined : f64(bars.tsOpenMs),
  ];
}

/**
 * The typed strategy API over a build's raw exports. `core` is called on every use, so a
 * build can check that it is loaded.
 */
export function strategyApi(core: () => RawStrategyCore) {
  return {
    strategySamples(): StrategySample[] {
      return JSON.parse(core().strategySamples()) as StrategySample[];
    },

    strategyInfo(spec: SpecInput): StrategyInfo {
      return JSON.parse(core().strategyInfo(specJson(spec))) as StrategyInfo;
    },

    backtestStrategy(
      spec: SpecInput,
      bars: BarColumns,
      options: { params?: ParamSet; config?: BacktestConfigInput; mode?: 'bars' | 'vectorized' } = {},
    ): StrategyBacktest {
      return JSON.parse(
        core().backtestStrategy(
          specJson(spec),
          settingsJson(options.params),
          ...columns(bars),
          settingsJson(options.config),
          options.mode ?? 'bars',
        ),
      ) as StrategyBacktest;
    },

    backtestTargets(bars: BarColumns, targets: ArrayLike<number>, config?: BacktestConfigInput): BacktestResult {
      return JSON.parse(core().backtestTargets(...columns(bars), f64(targets), settingsJson(config))) as BacktestResult;
    },

    backtestTicks(
      spec: SpecInput,
      ticks: TickArrays,
      timeframeMs: number,
      options: { params?: ParamSet; config?: BacktestConfigInput } = {},
    ): TickBacktest {
      return JSON.parse(
        core().backtestTicks(
          specJson(spec),
          settingsJson(options.params),
          f64(ticks.tsMs),
          f64(ticks.price),
          f64(ticks.size),
          timeframeMs,
          settingsJson(options.config),
        ),
      ) as TickBacktest;
    },

    validationConfig(config?: ValidationConfigInput): ValidationConfig {
      return JSON.parse(core().validationConfig(settingsJson(config))) as ValidationConfig;
    },

    validateStrategy(spec: SpecInput, bars: BarColumns, config?: ValidationConfigInput): ValidationReport {
      return JSON.parse(
        core().validateStrategy(specJson(spec), ...columns(bars), settingsJson(config)),
      ) as ValidationReport;
    },

    walkForward(trials: readonly ArrayLike<number>[], periodsPerYear: number, config?: Partial<WfaConfig>): WfaResult {
      const { flat, rows } = flattenRows(trials);
      return JSON.parse(core().walkForward(flat, rows, periodsPerYear, settingsJson(config))) as WfaResult;
    },

    probabilityOfOverfitting(trials: readonly ArrayLike<number>[], config?: Partial<PboConfig>): PboResult {
      const { flat, rows } = flattenRows(trials);
      return JSON.parse(core().probabilityOfOverfitting(flat, rows, settingsJson(config))) as PboResult;
    },

    deflatedSharpe(
      returns: ArrayLike<number>,
      trials: number,
      trialSharpeVariance: number,
      periodsPerYear: number,
      config?: Partial<DsrConfig>,
    ): DsrResult {
      return JSON.parse(
        core().deflatedSharpe(f64(returns), trials, trialSharpeVariance, periodsPerYear, settingsJson(config)),
      ) as DsrResult;
    },

    monteCarlo(tradeReturns: ArrayLike<number>, config?: Partial<MonteCarloConfig>): MonteCarloResult {
      return JSON.parse(core().monteCarlo(f64(tradeReturns), settingsJson(config))) as MonteCarloResult;
    },

    seasonals(tsOpenMs: ArrayLike<number>, close: ArrayLike<number>): Seasonals {
      return JSON.parse(core().seasonals(f64(tsOpenMs), f64(close))) as Seasonals;
    },
  };
}

/** The JSON text of a specification. */
export function specJson(spec: SpecInput): string {
  return typeof spec === 'string' ? spec : JSON.stringify(spec);
}

/** Settings as JSON text (`""` selects every default). */
export function settingsJson(settings: object | undefined): string {
  return settings === undefined ? '' : JSON.stringify(settings);
}

/** A row-major copy of equal-length series, for the trial-matrix checks. */
export function flattenRows(rows: readonly ArrayLike<number>[]): { flat: Float64Array; rows: number } {
  const width = rows[0]?.length ?? 0;
  const flat = new Float64Array(rows.length * width);
  rows.forEach((row, r) => {
    if (row.length !== width) {
      throw new Error(`trial ${r} has ${row.length} returns, expected ${width}`);
    }
    for (let i = 0; i < width; i += 1) flat[r * width + i] = row[i] ?? Number.NaN;
  });
  return { flat, rows: rows.length };
}
