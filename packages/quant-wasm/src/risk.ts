/**
 * Types and the typed wrapper of the portfolio risk engine (`crates/quant-core/src/risk`):
 * parametric, historical and Monte Carlo VaR and expected shortfall, factor decomposition,
 * correlation clustering, drawdown attribution and stress scenarios.
 */

/** A dated close series (a holding's or a factor's). */
export interface PriceSeries {
  name: string;
  /** Bar open times, epoch ms, increasing. */
  ts: number[];
  close: number[];
}

/** A position. */
export interface Holding {
  symbol: string;
  asset_class?: string;
  /** Units; negative for a short. */
  quantity: number;
  /** Mark price (the last close when absent). */
  price?: number | null;
  /** Modified duration in years, for rate shocks. */
  duration?: number | null;
  convexity?: number | null;
}

/** A stress scenario. */
export interface Scenario {
  id: string;
  name: string;
  kind: 'historical' | 'synthetic' | 'custom';
  start?: string | null;
  end?: string | null;
  /** Factor returns (fractions) by factor name. */
  shocks?: Record<string, number>;
  /** Parallel yield change in basis points. */
  rates_bp?: number | null;
  description?: string;
  source?: string;
}

/** Settings of a risk report (absent fields take their defaults). */
export interface RiskConfig {
  confidence: number[];
  horizon_days: number;
  /** Most recent returns used (0: all). */
  lookback: number;
  mc_paths: number;
  seed: number;
  periods_per_year: number;
  /** Factor order (names of factor series). */
  factors: string[];
  correlation_window: number;
  correlation_snapshots: number;
  cluster_distance: number;
  /** Scenarios to run (the built-in four when empty). */
  scenarios: Scenario[];
}

/** A risk report's input. */
export interface RiskInput {
  holdings: Holding[];
  prices: PriceSeries[];
  factors?: PriceSeries[];
}

/** One position in the report. */
export interface Exposure {
  symbol: string;
  asset_class: string;
  quantity: number;
  price: number;
  exposure: number;
  weight: number;
  volatility: number;
  standalone_var: number;
}

/** A holding's share of the parametric VaR. */
export interface ComponentVar {
  component: number;
  share: number;
  marginal: number;
}

/** VaR and expected shortfall at one confidence level (currency, positive = loss). */
export interface VarResult {
  confidence: number;
  parametric_var: number;
  parametric_es: number;
  historical_var: number;
  historical_es: number;
  monte_carlo_var: number;
  monte_carlo_es: number;
  components: ComponentVar[];
}

/** Factor loadings of one holding or the portfolio. */
export interface Loadings {
  name: string;
  betas: number[];
  orthogonal: number[];
  alpha: number;
  r_squared: number;
}

/** Factor decomposition. */
export interface FactorReport {
  factors: string[];
  orthogonal_labels: string[];
  missing: string[];
  observations: number;
  gamma: number[][];
  covariance: number[][];
  holdings: Loadings[];
  portfolio: Loadings;
  variance_share: number[];
  idiosyncratic_share: number;
}

/** An average-linkage merge. */
export interface Linkage {
  a: number;
  b: number;
  distance: number;
  size: number;
}

/** Correlations and clusters. */
export interface CorrelationReport {
  symbols: string[];
  matrix: number[][];
  linkage: Linkage[];
  /** Dendrogram leaf order (indices into `symbols`). */
  order: number[];
  clusters: number[];
  rolling_ts: number[];
  rolling_mean: (number | null)[];
  /** `[window end, matrix]` pairs. */
  snapshots: [number, number[][]][];
}

/** Drawdown split by holding. */
export interface DrawdownReport {
  ts: number[];
  value: number[];
  underwater: number[];
  peak_ts: number;
  trough_ts: number;
  drawdown: number;
  drawdown_pct: number | null;
  contributions: number[];
}

/** A factor's move in a scenario. */
export interface FactorShock {
  name: string;
  shock: number;
  implied: boolean;
}

/** A holding's move in a scenario. */
export interface HoldingShock {
  symbol: string;
  method: 'historical' | 'direct' | 'factor' | 'uncovered';
  price_return: number;
  rates_return: number;
  pnl: number;
}

/** A scenario's outcome. */
export interface ScenarioResult extends Scenario {
  factor_shocks: FactorShock[];
  holdings: HoldingShock[];
  pnl: number;
  pnl_pct: number;
  coverage: number;
}

/** Everything a risk report found. */
export interface RiskReport {
  ts: number[];
  observations: number;
  value: number;
  gross: number;
  volatility: number;
  exposures: Exposure[];
  var: VarResult[];
  factors: FactorReport | null;
  correlation: CorrelationReport | null;
  drawdown: DrawdownReport;
  stress: ScenarioResult[];
  config: RiskConfig;
}

/** The risk engine's raw exports in a quant-core build. */
export interface RawRiskCore {
  riskReport(inputJson: string, configJson: string): string;
  riskScenarios(): string;
}

/** The typed risk API over a build's raw exports. */
export function riskApi(core: () => RawRiskCore) {
  return {
    /** The portfolio risk report of `input` (holdings with their price series, factor series). */
    riskReport(input: RiskInput, config: Partial<RiskConfig> = {}): RiskReport {
      return JSON.parse(core().riskReport(JSON.stringify(input), JSON.stringify(config))) as RiskReport;
    },

    /** The built-in scenarios: 2008 GFC, March 2020 COVID, +100 bp rates, -60 % crypto winter. */
    riskScenarios(): Scenario[] {
      return JSON.parse(core().riskScenarios()) as Scenario[];
    },
  };
}
