//! Portfolio risk: value at risk and expected shortfall three ways, factor decomposition,
//! correlation clustering, drawdown attribution and scenario stress tests.
//!
//! # Data
//!
//! Holdings carry a quantity (negative for shorts) and are marked at their last close (or a
//! given price); their currency exposure is `x_i = quantity_i × price_i`. Each holding and each
//! factor (`SPY`, `QQQ`, `BTC` by default) comes as its own `(ts, close)` series. Holdings are
//! aligned on the dates they all share; daily simple returns `r_t = close_t / close_{t-1} - 1`
//! are taken between consecutive shared dates, and the last `lookback` of them are used (all
//! when `0`). At least 30 returns are required.
//!
//! # Value at risk and expected shortfall (per confidence `α`, horizon `h` days)
//!
//! With `μ` and `Σ` the sample mean and covariance (`ddof = 1`) of the returns, the daily
//! portfolio P&L is `x · r_t`, `μ_p = x · μ` and `σ_p = √(xᵀ Σ x)`.
//!
//! * **Parametric** (delta-normal): `VaR = z σ_p √h − μ_p h` and
//!   `ES = σ_p √h φ(z) / (1 − α) − μ_p h`, with `z = Φ⁻¹(α)`.
//! * **Historical**: `VaR₁ = −q` where `q` is the `1 − α` quantile of the daily P&L (linear
//!   interpolation, as NumPy) and `ES₁` is minus the mean of the P&L at or below `q`; both are
//!   scaled by `√h` (square-root-of-time).
//! * **Monte Carlo**: `paths` scenarios `r = μ h + √h L z`, with `L Lᵀ = Σ` (Cholesky, zero
//!   columns for redundant assets) and `z` standard normals from Box–Muller on xoshiro256**
//!   stream `p` of `seed` (`u₁ = 1 − unit()`, `u₂ = unit()`, `√(−2 ln u₁)·(cos, sin)(2π u₂)`);
//!   VaR and ES as in the historical method on the simulated P&L.
//! * **Components** (parametric): `z √h x_i (Σ x)_i / σ_p`, which sum to the parametric VaR
//!   before the mean term.
//!
//! VaR and ES are losses: positive numbers in the portfolio's currency.
//!
//! # Factors
//!
//! Factors are orthogonalized in order (Gram–Schmidt by regression): `g₁ = f₁`, and `g_j` is
//! the residual of `f_j` regressed on an intercept and `f₁ … f_{j−1}` (so with the default
//! order the factors read as SPY, QQQ beyond SPY, and BTC beyond both). Each holding's returns
//! and the portfolio P&L are regressed on an intercept and `g`; because the `g` are
//! uncorrelated in sample, the P&L variance splits exactly into `b_j² var(g_j)` per factor plus
//! the residual variance. Plain single-factor betas `cov(r, f) / var(f)` are reported too. A
//! factor whose series covers less than 80 % of the holdings' dates is left out.
//!
//! # Correlation
//!
//! Pearson correlation of the holdings' returns, clustered by average linkage on the distance
//! `√(½ (1 − ρ))` (the merges, distances and leaf order of `scipy.cluster.hierarchy.linkage`
//! with `method="average"`); clusters are the groups joined at or below `cluster_distance`
//! (`0.5` is a correlation of `0.5`), numbered by first appearance in leaf order. Rolling
//! windows of `correlation_window` returns give the mean pairwise correlation at every date and
//! `correlation_snapshots` full matrices at evenly spaced window ends (the last at the latest
//! date).
//!
//! # Drawdown attribution
//!
//! The current holdings are valued over the aligned history (`V_t = Σ q_i P_{i,t}`); the
//! largest fall from a running peak (in currency) is split by holding into
//! `q_i (P_{i,trough} − P_{i,peak})`, which sums to the fall.
//!
//! # Stress tests
//!
//! See [`stress`].

mod cluster;
pub mod linalg;
pub mod stress;
mod var;

use serde::{Deserialize, Serialize};

pub use cluster::{Linkage, average_linkage};
pub use stress::{Scenario, ScenarioResult, scenarios};
pub use var::{ComponentVar, VarResult};

use crate::stats;

/// Why a risk report could not be computed.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum RiskError {
    /// The inputs are inconsistent or too short.
    #[error("invalid risk input: {0}")]
    Invalid(String),
}

type Result<T> = std::result::Result<T, RiskError>;

fn invalid<T>(m: impl Into<String>) -> Result<T> {
    Err(RiskError::Invalid(m.into()))
}

/// Minimum number of aligned returns.
pub const MIN_RETURNS: usize = 30;

/// A dated close series.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PriceSeries {
    /// Symbol or factor name.
    pub name: String,
    /// Dates (bar open), epoch ms, increasing.
    pub ts: Vec<i64>,
    /// Closes.
    pub close: Vec<f64>,
}

/// A position.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Holding {
    /// Symbol (matches a [`PriceSeries`] name).
    pub symbol: String,
    /// Asset class (`CRYPTO`, `EQUITY`, `FX`, `FUTURES`, `OPTIONS`, `BOND`).
    #[serde(default)]
    pub asset_class: String,
    /// Units held; negative for a short.
    pub quantity: f64,
    /// Mark price (the last close when absent).
    #[serde(default)]
    pub price: Option<f64>,
    /// Modified duration in years, for rate shocks.
    #[serde(default)]
    pub duration: Option<f64>,
    /// Convexity, for rate shocks.
    #[serde(default)]
    pub convexity: Option<f64>,
}

/// Settings of a risk report.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct RiskConfig {
    /// Confidence levels.
    pub confidence: Vec<f64>,
    /// Horizon in days.
    pub horizon_days: f64,
    /// Most recent returns used (`0`: all).
    pub lookback: usize,
    /// Monte Carlo scenarios.
    pub mc_paths: usize,
    /// Monte Carlo seed (at most 2^53 − 1 so it survives JSON in JavaScript).
    pub seed: u64,
    /// Returns per year, for annualized volatility.
    pub periods_per_year: f64,
    /// Factor order (names of factor series).
    pub factors: Vec<String>,
    /// Returns per rolling correlation window.
    pub correlation_window: usize,
    /// Rolling correlation matrices kept.
    pub correlation_snapshots: usize,
    /// Cluster cut distance (`√(½(1 − ρ))`).
    pub cluster_distance: f64,
    /// Scenarios to run (the built-in four when empty).
    pub scenarios: Vec<Scenario>,
}

impl Default for RiskConfig {
    fn default() -> Self {
        Self {
            confidence: vec![0.95, 0.99],
            horizon_days: 1.0,
            lookback: 0,
            mc_paths: 10_000,
            seed: 7,
            periods_per_year: 252.0,
            factors: vec!["SPY".into(), "QQQ".into(), "BTC".into()],
            correlation_window: 60,
            correlation_snapshots: 12,
            cluster_distance: 0.5,
            scenarios: Vec::new(),
        }
    }
}

/// A risk report's input.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RiskInput {
    /// Positions.
    pub holdings: Vec<Holding>,
    /// One series per holding (by symbol).
    pub prices: Vec<PriceSeries>,
    /// Factor series (by name).
    #[serde(default)]
    pub factors: Vec<PriceSeries>,
}

/// One position in the report.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Exposure {
    /// Symbol.
    pub symbol: String,
    /// Asset class.
    pub asset_class: String,
    /// Units.
    pub quantity: f64,
    /// Mark price.
    pub price: f64,
    /// `quantity × price`.
    pub exposure: f64,
    /// Exposure over gross exposure (signed).
    pub weight: f64,
    /// Annualized volatility of its returns.
    pub volatility: f64,
    /// Its parametric VaR alone at the first confidence level.
    pub standalone_var: f64,
}

/// Factor loadings of one holding (or the portfolio).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Loadings {
    /// Symbol, or `portfolio`.
    pub name: String,
    /// Plain betas `cov(r, f) / var(f)`, by factor.
    pub betas: Vec<f64>,
    /// Coefficients on the orthogonalized factors.
    pub orthogonal: Vec<f64>,
    /// Intercept per day.
    pub alpha: f64,
    /// R² of the orthogonalized regression.
    pub r_squared: f64,
}

/// Factor decomposition.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FactorReport {
    /// Factors used, in order.
    pub factors: Vec<String>,
    /// Labels of the orthogonalized factors (`QQQ ex SPY`).
    pub orthogonal_labels: Vec<String>,
    /// Factors asked for but left out (no or too little data).
    pub missing: Vec<String>,
    /// Returns used.
    pub observations: usize,
    /// `γ[j][m]`: coefficient of raw factor `m < j` in the orthogonalization of factor `j`.
    pub gamma: Vec<Vec<f64>>,
    /// Sample covariance of the raw factor returns.
    pub covariance: Vec<Vec<f64>>,
    /// Per holding.
    pub holdings: Vec<Loadings>,
    /// Portfolio P&L on the factors: plain betas are in currency per unit factor return.
    pub portfolio: Loadings,
    /// Share of P&L variance per orthogonalized factor.
    pub variance_share: Vec<f64>,
    /// Share of P&L variance left unexplained.
    pub idiosyncratic_share: f64,
}

/// Correlations and clusters.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CorrelationReport {
    /// Holdings in input order.
    pub symbols: Vec<String>,
    /// Full-sample correlation matrix.
    pub matrix: Vec<Vec<f64>>,
    /// Average-linkage merges.
    pub linkage: Vec<Linkage>,
    /// Leaf order of the dendrogram (indices into `symbols`).
    pub order: Vec<usize>,
    /// Cluster number per holding (1-based, by first appearance in `order`).
    pub clusters: Vec<usize>,
    /// Dates of the rolling series.
    pub rolling_ts: Vec<i64>,
    /// Mean pairwise correlation of each rolling window (`NaN` before the first full window).
    pub rolling_mean: Vec<f64>,
    /// Rolling matrices: `(window end date, matrix)`.
    pub snapshots: Vec<(i64, Vec<Vec<f64>>)>,
}

/// Drawdown split by holding.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DrawdownReport {
    /// Dates.
    pub ts: Vec<i64>,
    /// Value of the current holdings at each date.
    pub value: Vec<f64>,
    /// Value minus its running peak.
    pub underwater: Vec<f64>,
    /// Date of the peak before the largest fall.
    pub peak_ts: i64,
    /// Date of the trough.
    pub trough_ts: i64,
    /// The fall in currency (`<= 0`).
    pub drawdown: f64,
    /// The fall over the peak value (`NaN` when the peak is not positive).
    pub drawdown_pct: f64,
    /// Contribution per holding (input order), summing to `drawdown`.
    pub contributions: Vec<f64>,
}

/// Everything [`analyze`] found.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RiskReport {
    /// Aligned dates.
    pub ts: Vec<i64>,
    /// Returns used.
    pub observations: usize,
    /// Net value `Σ x_i`.
    pub value: f64,
    /// Gross exposure `Σ |x_i|`.
    pub gross: f64,
    /// Annualized volatility of the daily P&L over gross exposure.
    pub volatility: f64,
    /// Positions.
    pub exposures: Vec<Exposure>,
    /// VaR and ES per confidence level.
    pub var: Vec<VarResult>,
    /// Factor decomposition (absent without factor data).
    pub factors: Option<FactorReport>,
    /// Correlations (absent with one holding).
    pub correlation: Option<CorrelationReport>,
    /// Drawdown attribution.
    pub drawdown: DrawdownReport,
    /// Scenario results.
    pub stress: Vec<ScenarioResult>,
    /// The settings used.
    pub config: RiskConfig,
}

/// Holdings' closes on the dates they share.
pub(crate) struct Aligned {
    pub ts: Vec<i64>,
    pub close: Vec<Vec<f64>>,
}

fn check_series(s: &PriceSeries) -> Result<()> {
    if s.ts.len() != s.close.len() {
        return invalid(format!("{}: ts and close differ in length", s.name));
    }
    if s.ts.windows(2).any(|w| w[1] <= w[0]) {
        return invalid(format!("{}: dates must increase", s.name));
    }
    if s.close.iter().any(|c| !c.is_finite()) {
        return invalid(format!("{}: closes must be finite", s.name));
    }
    Ok(())
}

fn align(series: &[&PriceSeries]) -> Aligned {
    let mut ts: Vec<i64> = series.first().map(|s| s.ts.clone()).unwrap_or_default();
    for s in &series[1..] {
        let mut keep = Vec::with_capacity(ts.len());
        let (mut i, mut j) = (0, 0);
        while i < ts.len() && j < s.ts.len() {
            match ts[i].cmp(&s.ts[j]) {
                std::cmp::Ordering::Less => i += 1,
                std::cmp::Ordering::Greater => j += 1,
                std::cmp::Ordering::Equal => {
                    keep.push(ts[i]);
                    i += 1;
                    j += 1;
                }
            }
        }
        ts = keep;
    }
    let close = series
        .iter()
        .map(|s| {
            let mut out = Vec::with_capacity(ts.len());
            let mut j = 0;
            for t in &ts {
                while s.ts[j] < *t {
                    j += 1;
                }
                out.push(s.close[j]);
            }
            out
        })
        .collect();
    Aligned { ts, close }
}

fn returns(close: &[f64]) -> Vec<f64> {
    close.windows(2).map(|w| w[1] / w[0] - 1.0).collect()
}

/// Computes the report (see the module documentation).
pub fn analyze(input: &RiskInput, config: &RiskConfig) -> Result<RiskReport> {
    if input.holdings.is_empty() {
        return invalid("no holdings");
    }
    if config.confidence.iter().any(|a| !(*a > 0.5 && *a < 1.0)) {
        return invalid("confidence levels must be between 0.5 and 1");
    }
    if !(config.horizon_days.is_finite() && config.horizon_days > 0.0) {
        return invalid("the horizon must be positive");
    }
    if config.mc_paths == 0 || config.mc_paths > 1_000_000 {
        return invalid("mc_paths must be between 1 and 1,000,000");
    }
    if config.seed > (1 << 53) - 1 {
        return invalid("the seed must be at most 2^53 - 1");
    }
    if config.correlation_window < 3 {
        return invalid("correlation_window must be at least 3");
    }
    for s in input.prices.iter().chain(&input.factors) {
        check_series(s)?;
    }
    let mut series = Vec::new();
    for h in &input.holdings {
        if !h.quantity.is_finite() {
            return invalid(format!("{}: quantity must be finite", h.symbol));
        }
        let s = input
            .prices
            .iter()
            .find(|s| s.name == h.symbol)
            .ok_or_else(|| RiskError::Invalid(format!("no prices for {}", h.symbol)))?;
        series.push(s);
    }
    let aligned = align(&series);
    if aligned.ts.len() < 2 {
        return invalid("the holdings share fewer than two dates");
    }
    let n_all = aligned.ts.len() - 1;
    let used = if config.lookback == 0 {
        n_all
    } else {
        config.lookback.min(n_all)
    };
    if used < MIN_RETURNS {
        return invalid(format!(
            "{used} aligned returns; at least {MIN_RETURNS} are needed"
        ));
    }
    let first = n_all - used; // first price index of the window
    let ts: Vec<i64> = aligned.ts[first..].to_vec();
    let close: Vec<Vec<f64>> = aligned.close.iter().map(|c| c[first..].to_vec()).collect();
    let rets: Vec<Vec<f64>> = close.iter().map(|c| returns(c)).collect();
    if rets.iter().flatten().any(|r| !r.is_finite()) {
        return invalid("a close of zero makes a return undefined");
    }

    let prices: Vec<f64> = input
        .holdings
        .iter()
        .zip(&close)
        .map(|(h, c)| h.price.unwrap_or(c[c.len() - 1]))
        .collect();
    if prices.iter().any(|p| !p.is_finite()) {
        return invalid("prices must be finite");
    }
    let x: Vec<f64> = input
        .holdings
        .iter()
        .zip(&prices)
        .map(|(h, p)| h.quantity * p)
        .collect();
    let value: f64 = x.iter().sum();
    let gross: f64 = x.iter().map(|v| v.abs()).sum();
    if gross == 0.0 {
        return invalid("the holdings have no exposure");
    }

    let (cov, means) = linalg::covariance(&rets);
    let pnl: Vec<f64> = (0..used)
        .map(|t| x.iter().zip(&rets).map(|(xi, r)| xi * r[t]).sum())
        .collect();
    let var = var::var_results(&x, &means, &cov, &pnl, config);
    let z0 = stats::norm_ppf(config.confidence[0]);
    let sqrt_h = libm::sqrt(config.horizon_days);
    let exposures = input
        .holdings
        .iter()
        .enumerate()
        .map(|(i, h)| Exposure {
            symbol: h.symbol.clone(),
            asset_class: h.asset_class.clone(),
            quantity: h.quantity,
            price: prices[i],
            exposure: x[i],
            weight: x[i] / gross,
            volatility: libm::sqrt(cov[i][i] * config.periods_per_year),
            standalone_var: z0 * sqrt_h * x[i].abs() * libm::sqrt(cov[i][i]),
        })
        .collect();
    let volatility = stats::std_dev(&pnl) * libm::sqrt(config.periods_per_year) / gross;

    let factors = factor_report(input, config, &ts, &rets, &pnl);
    let correlation =
        (input.holdings.len() > 1).then(|| correlation_report(input, config, &ts, &rets, &cov));
    let drawdown = drawdown_report(input, &ts, &close);
    let stress = stress::run(input, config, &x, factors.as_ref());

    Ok(RiskReport {
        observations: used,
        ts,
        value,
        gross,
        volatility,
        exposures,
        var,
        factors,
        correlation,
        drawdown,
        stress,
        config: config.clone(),
    })
}

fn r_squared(y: &[f64], resid: &[f64]) -> f64 {
    let vy = stats::variance(y);
    if vy > 0.0 {
        1.0 - stats::variance(resid) / vy
    } else {
        f64::NAN
    }
}

fn beta(y: &[f64], f: &[f64]) -> f64 {
    let (c, _) = linalg::covariance(&[y.to_vec(), f.to_vec()]);
    if c[1][1] > 0.0 {
        c[0][1] / c[1][1]
    } else {
        f64::NAN
    }
}

fn factor_report(
    input: &RiskInput,
    config: &RiskConfig,
    ts: &[i64],
    rets: &[Vec<f64>],
    pnl: &[f64],
) -> Option<FactorReport> {
    // Factor returns on the holdings' return dates (a return at ts[t+1] spans ts[t]..ts[t+1]).
    let mut names = Vec::new();
    let mut missing = Vec::new();
    let mut aligned: Vec<Vec<Option<f64>>> = Vec::new();
    for name in &config.factors {
        let Some(s) = input.factors.iter().find(|f| &f.name == name) else {
            missing.push(name.clone());
            continue;
        };
        let at = |t: i64| s.ts.binary_search(&t).ok().map(|i| s.close[i]);
        let r: Vec<Option<f64>> = ts
            .windows(2)
            .map(|w| match (at(w[0]), at(w[1])) {
                (Some(a), Some(b)) if a != 0.0 => Some(b / a - 1.0),
                _ => None,
            })
            .collect();
        let covered = r.iter().filter(|v| v.is_some()).count();
        if covered * 5 < r.len() * 4 {
            missing.push(name.clone());
            continue;
        }
        names.push(name.clone());
        aligned.push(r);
    }
    if names.is_empty() {
        return None;
    }
    let keep: Vec<usize> = (0..pnl.len())
        .filter(|t| aligned.iter().all(|f| f[*t].is_some()))
        .collect();
    if keep.len() < MIN_RETURNS {
        return None;
    }
    let f: Vec<Vec<f64>> = aligned
        .iter()
        .map(|s| keep.iter().map(|t| s[*t].unwrap_or(f64::NAN)).collect())
        .collect();
    let k = f.len();
    // Orthogonalize in order.
    let mut g: Vec<Vec<f64>> = Vec::with_capacity(k);
    let mut gamma = vec![Vec::new(); k];
    for j in 0..k {
        if j == 0 {
            g.push(f[0].clone());
            continue;
        }
        let prev: Vec<&[f64]> = f[..j].iter().map(Vec::as_slice).collect();
        let (_, coef, resid) = linalg::ols(&f[j], &prev)?;
        gamma[j] = coef;
        g.push(resid);
    }
    let gs: Vec<&[f64]> = g.iter().map(Vec::as_slice).collect();
    let loadings = |name: &str, y: &[f64]| -> Option<Loadings> {
        let (alpha, coef, resid) = linalg::ols(y, &gs)?;
        Some(Loadings {
            name: name.to_owned(),
            betas: f.iter().map(|fj| beta(y, fj)).collect(),
            orthogonal: coef,
            alpha,
            r_squared: r_squared(y, &resid),
        })
    };
    let holdings = input
        .holdings
        .iter()
        .zip(rets)
        .map(|(h, r)| {
            let y: Vec<f64> = keep.iter().map(|t| r[*t]).collect();
            loadings(&h.symbol, &y)
        })
        .collect::<Option<Vec<_>>>()?;
    let py: Vec<f64> = keep.iter().map(|t| pnl[*t]).collect();
    let portfolio = loadings("portfolio", &py)?;
    let total = stats::variance(&py);
    let variance_share: Vec<f64> = (0..k)
        .map(|j| {
            if total > 0.0 {
                portfolio.orthogonal[j].powi(2) * stats::variance(&g[j]) / total
            } else {
                f64::NAN
            }
        })
        .collect();
    let idiosyncratic_share = 1.0 - variance_share.iter().sum::<f64>();
    let orthogonal_labels = (0..k)
        .map(|j| {
            if j == 0 {
                names[0].clone()
            } else {
                format!("{} ex {}", names[j], names[..j].join("+"))
            }
        })
        .collect();
    let (covariance, _) = linalg::covariance(&f);
    Some(FactorReport {
        factors: names,
        orthogonal_labels,
        missing,
        observations: keep.len(),
        gamma,
        covariance,
        holdings,
        portfolio,
        variance_share,
        idiosyncratic_share,
    })
}

fn correlation_report(
    input: &RiskInput,
    config: &RiskConfig,
    ts: &[i64],
    rets: &[Vec<f64>],
    cov: &[Vec<f64>],
) -> CorrelationReport {
    let matrix = linalg::correlation(cov);
    let (linkage, order, clusters) = average_linkage(&matrix, config.cluster_distance);
    let n = rets[0].len();
    let w = config.correlation_window;
    let window_matrix = |end: usize| -> Vec<Vec<f64>> {
        let slice: Vec<Vec<f64>> = rets.iter().map(|r| r[end + 1 - w..=end].to_vec()).collect();
        linalg::correlation(&linalg::covariance(&slice).0)
    };
    let rolling_mean: Vec<f64> = (0..n)
        .map(|t| {
            if t + 1 < w {
                return f64::NAN;
            }
            let m = window_matrix(t);
            let mut sum = 0.0;
            let mut count = 0;
            for (i, row) in m.iter().enumerate() {
                for v in &row[..i] {
                    if v.is_finite() {
                        sum += v;
                        count += 1;
                    }
                }
            }
            if count > 0 {
                sum / count as f64
            } else {
                f64::NAN
            }
        })
        .collect();
    let mut snapshots = Vec::new();
    if n >= w && config.correlation_snapshots > 0 {
        let first = w - 1;
        let last = n - 1;
        let count = config.correlation_snapshots.min(last - first + 1);
        let mut ends: Vec<usize> = (0..count)
            .map(|s| {
                if count == 1 {
                    last
                } else {
                    last - (last - first) * (count - 1 - s) / (count - 1)
                }
            })
            .collect();
        ends.dedup();
        snapshots = ends
            .into_iter()
            .map(|e| (ts[e + 1], window_matrix(e)))
            .collect();
    }
    CorrelationReport {
        symbols: input.holdings.iter().map(|h| h.symbol.clone()).collect(),
        matrix,
        linkage,
        order,
        clusters,
        rolling_ts: ts[1..].to_vec(),
        rolling_mean,
        snapshots,
    }
}

fn drawdown_report(input: &RiskInput, ts: &[i64], close: &[Vec<f64>]) -> DrawdownReport {
    let n = ts.len();
    let q: Vec<f64> = input.holdings.iter().map(|h| h.quantity).collect();
    let value: Vec<f64> = (0..n)
        .map(|t| q.iter().zip(close).map(|(qi, c)| qi * c[t]).sum())
        .collect();
    let mut peak_i = 0;
    let mut best = (0, 0, 0.0_f64);
    let mut underwater = Vec::with_capacity(n);
    for t in 0..n {
        if value[t] > value[peak_i] {
            peak_i = t;
        }
        let fall = value[t] - value[peak_i];
        underwater.push(fall);
        if fall < best.2 {
            best = (peak_i, t, fall);
        }
    }
    let (p, tr, fall) = best;
    DrawdownReport {
        ts: ts.to_vec(),
        underwater,
        peak_ts: ts[p],
        trough_ts: ts[tr],
        drawdown: fall,
        drawdown_pct: if value[p] > 0.0 {
            fall / value[p]
        } else {
            f64::NAN
        },
        contributions: q
            .iter()
            .zip(close)
            .map(|(qi, c)| qi * (c[tr] - c[p]))
            .collect(),
        value,
    }
}

#[cfg(test)]
mod tests;
