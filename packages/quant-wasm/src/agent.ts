/**
 * Types and the typed wrapper of the chart-to-backtest pipeline (`crates/quant-core/src/agent`):
 * request planning, symbol resolution and steps 2 to 6 (pattern detection, strategy compiler,
 * backtest, the six checks and the artifacts with the certificate payload), shared by the
 * WebAssembly build and the native Node addon.
 */

import type {
  BacktestConfig,
  BacktestResult,
  Costs,
  StrategySpec,
  ValidationConfigInput,
  ValidationReport,
} from './strategy.js';

/** What the chart shows when the request is made. */
export interface ChartContext {
  symbol?: string;
  venue?: string;
  timeframe?: string;
  asset_class?: string;
  start_ms?: number;
  end_ms?: number;
  /** Indicators on the chart (catalog ids). */
  indicators?: string[];
}

/** Which side the strategy trades. */
export type AgentDirection = 'long' | 'short' | 'both';

/** The six pipeline steps, in order. */
export const AGENT_STEPS = [
  'extract_chart_context',
  'detect_pattern',
  'compile_strategy',
  'run_backtest',
  'run_6_quant_checks',
  'emit_artifacts',
] as const;

/** A pipeline step name. */
export type AgentStep = (typeof AGENT_STEPS)[number];

/** A parsed request. */
export interface AgentPlan {
  request: string;
  /** The symbol as written ("BTC"); resolve it against the lake with `agentResolve`. */
  symbol: string;
  venue: string | null;
  timeframe: string;
  start_ms: number | null;
  /** Last bar, inclusive. */
  end_ms: number | null;
  /** Keep only the latest this many bars. */
  max_bars: number | null;
  /** Catalog id of the candlestick pattern (`cdl_engulfing`). */
  pattern: string;
  direction: AgentDirection;
  capital: number;
  /** Stop distance in ATR(14) multiples. */
  stop_atr: number;
  /** Target in stop distances. */
  target_r: number;
  /** The steps the request named. */
  requested: AgentStep[];
  /** Where each setting came from, for people. */
  explain: string[];
}

/** A bar series in the lake. */
export interface AgentInstrument {
  symbol: string;
  venue: string;
  asset_class: string;
  timeframes: string[];
}

/** Where the bars came from: the lake series and its Parquet snapshot. */
export interface DataSource {
  symbol: string;
  venue: string;
  asset_class: string;
  timeframe: string;
  /** SHA-256 (hex) of the snapshot file's bytes. */
  snapshot_sha256: string;
  snapshot_file?: string;
}

/** Settings of a pipeline run. */
export interface PipelineOptions {
  costs?: Partial<Costs>;
  /** The six checks; their backtest settings come from the plan. */
  validation?: ValidationConfigInput;
  /** A backtest-only run (no certificate payload). */
  skip_checks?: boolean;
  /** Issue time written into the certificate payload, epoch ms. */
  issued_at_ms?: number;
}

/** What one step did. */
export interface StepRecord {
  name: AgentStep;
  requested: boolean;
  summary: string;
}

/** The bars a run used. */
export interface DataSummary extends Required<DataSource> {
  bars: number;
  first_ts: number;
  last_ts: number;
  first_close: number;
  last_close: number;
}

/** Market regime at a bar. */
export type Regime = 'trend_up' | 'trend_down' | 'squeeze' | 'range' | 'transition' | 'warm_up';

/** One bar where the pattern printed. */
export interface Occurrence {
  index: number;
  ts: number;
  direction: 'bullish' | 'bearish';
  strength: number;
  close: number;
  regime: Regime;
  /** Direction-signed forward return per horizon (`null` past the last bar). */
  forward: (number | null)[];
}

/** Forward-return statistics at one horizon. */
export interface HorizonStat {
  bars: number;
  count: number;
  mean: number | null;
  median: number | null;
  hit_rate: number | null;
}

/** Occurrences in one regime. */
export interface RegimeStat {
  regime: Regime;
  count: number;
  mean_forward_5: number | null;
  hit_rate_5: number | null;
}

/** What step 2 found. */
export interface Detection {
  pattern: string;
  name: string;
  direction: AgentDirection;
  bars: number;
  bullish: number;
  bearish: number;
  occurrences: Occurrence[];
  horizons: HorizonStat[];
  baseline: HorizonStat[];
  by_regime: RegimeStat[];
  regime_now: Regime;
  hypothesis: string;
}

/** What step 3 produced. */
export interface CompiledPlan {
  spec: StrategySpec;
  /** Canonical JSON of the specification (what the hash covers). */
  spec_json: string;
  strategy_hash: string;
  config: BacktestConfig;
  /** The typed Python script that reproduces the backtest from the snapshot. */
  python: string;
  rules: string[];
}

/** Sharpe ratios of the sensitivity surface on its two axes. */
export interface Heatmap {
  y_param: string;
  x_param: string;
  y_moves: number[];
  x_moves: number[];
  y_values: number[];
  x_values: number[];
  sharpe: (number | null)[][];
  drop: (number | null)[][];
  base_sharpe: number;
  max_drop: number;
}

/** Curves, heatmap and certificate payload of a run. */
export interface PipelineArtifacts {
  ts: number[];
  equity: number[];
  /** Drawdown from the running peak (`<= 0`). */
  drawdown: number[];
  heatmap: Heatmap | null;
  /** The canonical certificate payload text to sign. */
  certificate_payload: string | null;
  /** The validation report: the exact text of `validation.json` the payload's hash covers. */
  validation_json: string | null;
  /** Files of a run directory, in order. */
  files: string[];
}

/** Everything a pipeline run produced. */
export interface PipelineResult {
  plan: AgentPlan;
  steps: StepRecord[];
  data: DataSummary;
  detection: Detection;
  strategy: CompiledPlan;
  backtest: BacktestResult;
  artifacts: PipelineArtifacts;
}

/** The parsed certificate payload. */
export interface CertificatePayload {
  type: 'quantterminal.validation-certificate';
  version: number;
  issued_at: number;
  request: string;
  data: {
    symbol: string;
    venue: string;
    asset_class: string;
    timeframe: string;
    bars: number;
    first_ts: number;
    last_ts: number;
    snapshot_file: string;
    snapshot_sha256: string;
  };
  strategy: {
    name: string;
    strategy_hash: string;
    params: Record<string, number>;
    initial_equity: number;
    periods_per_year: number;
    costs: Costs;
  };
  backtest: Record<string, number>;
  checks: Record<string, { passed: boolean; metric?: string; value?: number | null; threshold?: number }>;
  /** Names of the checks that failed. */
  failed: string[];
  report_sha256: string;
  /** Whether all six checks passed. */
  passed: boolean;
}

/** Bars with their open times, oldest first. */
export interface AgentBars {
  open: ArrayLike<number>;
  high: ArrayLike<number>;
  low: ArrayLike<number>;
  close: ArrayLike<number>;
  volume: ArrayLike<number>;
  tsOpenMs: ArrayLike<number>;
}

/** The pipeline's raw exports in a quant-core build. */
export interface RawAgentCore {
  agentPlan(request: string, contextJson: string): string;
  agentResolve(query: string, venue: string, timeframe: string, instrumentsJson: string): string;
  agentRun(
    planJson: string,
    open: Float64Array,
    high: Float64Array,
    low: Float64Array,
    close: Float64Array,
    volume: Float64Array,
    tsOpenMs: Float64Array,
    sourceJson: string,
    optionsJson: string,
  ): string;
}

/** An English text the core could not read, with the code-point span to highlight. */
export class TextSpanError extends Error {
  readonly start: number;
  readonly end: number;

  constructor(message: string, start: number, end: number) {
    super(message);
    this.name = 'TextSpanError';
    this.start = start;
    this.end = end;
  }
}

const SPAN = /^(.*) \(at (\d+)\.\.(\d+)\)$/s;

/** Splits the core's `"message (at a..b)"` errors into a {@link TextSpanError}. */
export function textSpanError(error: unknown): TextSpanError | Error {
  const text = error instanceof Error ? error.message : String(error);
  const match = SPAN.exec(text);
  if (match === null) return error instanceof Error ? error : new Error(text);
  return new TextSpanError(match[1] ?? text, Number(match[2]), Number(match[3]));
}

function f64(values: ArrayLike<number>): Float64Array {
  return values instanceof Float64Array ? values : Float64Array.from(values);
}

/** The typed pipeline API over a build's raw exports (`core` is called on every use). */
export function agentApi(core: () => RawAgentCore) {
  return {
    /** Parses a request ("fetch BTC 1h data -> find bullish engulfing -> ..."). Throws a
     * {@link TextSpanError} pointing at the words it could not use. */
    agentPlan(request: string, context: ChartContext = {}): AgentPlan {
      try {
        return JSON.parse(core().agentPlan(request, JSON.stringify(context))) as AgentPlan;
      } catch (error) {
        throw textSpanError(error);
      }
    },

    /** The lake series a plan's symbol stands for ("BTC" -> `BTCUSDT`), or `null`. */
    agentResolve(
      query: string,
      instruments: readonly AgentInstrument[],
      options: { venue?: string | null; timeframe?: string } = {},
    ): AgentInstrument | null {
      return JSON.parse(
        core().agentResolve(query, options.venue ?? '', options.timeframe ?? '', JSON.stringify(instruments)),
      ) as AgentInstrument | null;
    },

    /** Steps 2 to 6 of a plan on its bars (step 1, loading and snapshotting, is the host's). */
    agentRun(plan: AgentPlan, bars: AgentBars, source: DataSource, options: PipelineOptions = {}): PipelineResult {
      try {
        return JSON.parse(
          core().agentRun(
            JSON.stringify(plan),
            f64(bars.open),
            f64(bars.high),
            f64(bars.low),
            f64(bars.close),
            f64(bars.volume),
            f64(bars.tsOpenMs),
            JSON.stringify(source),
            JSON.stringify(options),
          ),
        ) as PipelineResult;
      } catch (error) {
        throw textSpanError(error);
      }
    },
  };
}

/** The validation report of a result (parsed from the exact `validation.json` text). */
export function pipelineValidation(result: PipelineResult): ValidationReport | null {
  const text = result.artifacts.validation_json;
  return text === null ? null : (JSON.parse(text) as ValidationReport);
}
