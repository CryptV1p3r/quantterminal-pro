/**
 * Types and the typed wrapper of the marketplace sandbox (`crates/quant-core/src/sandbox.rs`:
 * creator WebAssembly modules run in an interpreter with no imports, a fuel budget and a memory
 * cap) and the social module (`crates/quant-core/src/social`: author reputation, the spam and
 * pump-and-dump screen, verified track records).
 */

import type { BacktestResult, BarColumns, ValidationReport } from './strategy.ts';

/** One tunable parameter of a module (the same shape as a strategy specification's). */
export interface ModuleParam {
  default: number;
  min: number;
  max: number;
  step: number;
  integer?: boolean;
}

/** The `qt.manifest` a module carries. */
export interface ModuleManifest {
  abi: number;
  kind: 'indicator' | 'strategy';
  name: string;
  version: string;
  description?: string;
  params: Record<string, ModuleParam>;
  constraints?: Record<string, [string | number, string | number]>[];
  outputs?: string[];
}

/** Resource limits of a module (absent fields take their defaults). */
export interface SandboxLimits {
  max_module_bytes: number;
  max_memory_bytes: number;
  fuel_per_bar: number;
  fuel_fixed: number;
  /** Fuel of everything one call runs, such as the backtests of the six checks (no limit when absent). */
  fuel_total?: number;
}

/** What loading a module reports. */
export interface ModuleInfo {
  manifest: ModuleManifest;
  /** SHA-256 of the module bytes: its `strategy_hash`. */
  module_hash: string;
  bytes: number;
  exports: string[];
  limits: SandboxLimits;
}

/** An indicator module's series and the fuel it used. */
export interface SandboxIndicator {
  outputs: Record<string, (number | null)[]>;
  fuel: number;
}

/** Determinism and repaint audit of an indicator module. */
export interface IndicatorAudit {
  deterministic: boolean;
  repaints: boolean;
  prefixes: number[];
  /** `[output, bar index, prefix length]` of the first disagreement. */
  first_difference: [string, number, number] | null;
  fuel_per_bar: number;
  passed: boolean;
}

/** A strategy module's backtest and the fuel it used. */
export interface SandboxBacktest extends BacktestResult {
  fuel: number;
}

/** One resolved call of an author. */
export interface ResolvedCall {
  entry_ts: number;
  resolution_ts: number;
  r_multiple: number;
}

/** Settings of the reputation score (absent fields take their defaults). */
export interface ReputationConfig {
  weight_r: number;
  weight_sortino: number;
  weight_calmar: number;
  scale_r: number;
  scale_sortino: number;
  scale_calmar: number;
  prior_calls: number;
  grace_days: number;
  half_life_days: number;
  calmar_floor_days: number;
}

/** An author's reputation; `null` marks an undefined or unbounded ratio. */
export interface Reputation {
  score: number;
  calls: number;
  mean_r: number | null;
  total_r: number;
  win_rate: number | null;
  sortino: number | null;
  calmar: number | null;
  max_drawdown_r: number;
  raw: number;
  confidence: number;
  inactive_days: number;
  decay: number;
}

/** Recent bars of a called market, oldest first. */
export interface MarketWindow {
  high: number[];
  low: number[];
  close: number[];
  volume: number[];
  quote_volume: number[];
}

/** A call about to be published and its context. */
export interface PostInput {
  text: string;
  direction: 'LONG' | 'SHORT';
  entry_price: number;
  stop_price: number;
  target_price: number;
  recent_texts?: string[];
  posts_last_hour?: number;
  posts_last_day?: number;
  symbol_authors_last_hour?: number;
  market?: MarketWindow | null;
}

/** Thresholds of the screen. */
export interface ScreenConfig {
  flag_at: number;
  block_at: number;
  min_quote_volume: number;
}

/** One reason a call's screen score went up. */
export interface Finding {
  code: string;
  weight: number;
  detail: string;
}

/** The pre-publication screen's result. */
export interface ScreenReport {
  score: number;
  verdict: 'publish' | 'flag' | 'block';
  findings: Finding[];
  hype_terms: string[];
  max_similarity: number;
}

/** One point of an account's history. */
export interface TrackPoint {
  ts: number;
  equity: number;
  pnl?: number | null;
}

/** An account's verified performance; `null` marks an undefined ratio. */
export interface TrackRecord {
  points: number;
  start_ts: number;
  end_ts: number;
  pnl_based: boolean;
  periods_per_year: number;
  total_return: number;
  cagr: number | null;
  volatility: number | null;
  sharpe: number | null;
  sortino: number | null;
  max_drawdown: number;
  calmar: number | null;
  positive_periods: number;
  best_period: number;
  worst_period: number;
  pnl: number;
}

type Columns = [Float64Array, Float64Array, Float64Array, Float64Array, Float64Array];

/** The sandbox and social exports of a quant-core build. */
export interface RawSocialCore {
  sandboxInspect(module: Uint8Array, limits: string): string;
  sandboxIndicator(module: Uint8Array, params: string, ...rest: [...Columns, string]): string;
  sandboxAuditIndicator(module: Uint8Array, params: string, ...rest: [...Columns, string]): string;
  sandboxBacktest(
    module: Uint8Array,
    params: string,
    ...rest: [...Columns, Float64Array | undefined, string, string]
  ): string;
  sandboxValidate(module: Uint8Array, ...rest: [...Columns, Float64Array | undefined, string, string]): string;
  socialReputation(input: string, config: string): string;
  socialSharpeContributions(r: Float64Array): string;
  socialScreen(post: string, config: string): string;
  trackRecord(points: string): string;
}

function f64(values: ArrayLike<number>): Float64Array {
  return values instanceof Float64Array ? values : Float64Array.from(values);
}

function cols(bars: BarColumns): Columns {
  return [f64(bars.open), f64(bars.high), f64(bars.low), f64(bars.close), f64(bars.volume)];
}

function ts(bars: BarColumns): Float64Array | undefined {
  return bars.tsOpenMs === undefined ? undefined : f64(bars.tsOpenMs);
}

function settings(value: object | undefined): string {
  return value === undefined ? '' : JSON.stringify(value);
}

/** The typed sandbox and social API over a build's raw exports. */
export function socialApi(core: () => RawSocialCore) {
  return {
    /** Loads and checks a module: manifest, hash, size, exports. Throws if it is refused. */
    sandboxInspect(module: Uint8Array, limits?: Partial<SandboxLimits>): ModuleInfo {
      return JSON.parse(core().sandboxInspect(module, settings(limits))) as ModuleInfo;
    },

    /** Runs an indicator module (parameters default to the manifest's). */
    sandboxIndicator(
      module: Uint8Array,
      bars: BarColumns,
      options: { params?: Record<string, number>; limits?: Partial<SandboxLimits> } = {},
    ): SandboxIndicator {
      return JSON.parse(
        core().sandboxIndicator(module, settings(options.params), ...cols(bars), settings(options.limits)),
      ) as SandboxIndicator;
    },

    /** Checks an indicator module is deterministic and does not repaint. */
    sandboxAuditIndicator(
      module: Uint8Array,
      bars: BarColumns,
      options: { params?: Record<string, number>; limits?: Partial<SandboxLimits> } = {},
    ): IndicatorAudit {
      return JSON.parse(
        core().sandboxAuditIndicator(module, settings(options.params), ...cols(bars), settings(options.limits)),
      ) as IndicatorAudit;
    },

    /** Backtests a strategy module. */
    sandboxBacktest(
      module: Uint8Array,
      bars: BarColumns,
      options: { params?: Record<string, number>; config?: object; limits?: Partial<SandboxLimits> } = {},
    ): SandboxBacktest {
      return JSON.parse(
        core().sandboxBacktest(
          module,
          settings(options.params),
          ...cols(bars),
          ts(bars),
          settings(options.config),
          settings(options.limits),
        ),
      ) as SandboxBacktest;
    },

    /** Runs the six checks on a strategy module; the report's `strategy_hash` is the module's. */
    sandboxValidate(
      module: Uint8Array,
      bars: BarColumns,
      options: { config?: object; limits?: Partial<SandboxLimits> } = {},
    ): ValidationReport {
      return JSON.parse(
        core().sandboxValidate(module, ...cols(bars), ts(bars), settings(options.config), settings(options.limits)),
      ) as ValidationReport;
    },

    /** An author's reputation from resolved calls. */
    socialReputation(
      input: { calls: ResolvedCall[]; last_activity_ts: number; now_ts: number },
      config?: Partial<ReputationConfig>,
    ): Reputation {
      return JSON.parse(core().socialReputation(JSON.stringify(input), settings(config))) as Reputation;
    },

    /** Each call's leave-one-out contribution to the author's Sharpe ratio of R. */
    socialSharpeContributions(r: ArrayLike<number>): (number | null)[] {
      return JSON.parse(core().socialSharpeContributions(f64(r))) as (number | null)[];
    },

    /** Screens a call for spam and pump-and-dump patterns before publication. */
    socialScreen(post: PostInput, config?: Partial<ScreenConfig>): ScreenReport {
      return JSON.parse(core().socialScreen(JSON.stringify(post), settings(config))) as ScreenReport;
    },

    /** Sharpe, Sortino, drawdown and Calmar of an account history. */
    trackRecord(points: TrackPoint[]): TrackRecord {
      return JSON.parse(core().trackRecord(JSON.stringify(points))) as TrackRecord;
    },
  };
}
