//! Monte Carlo resampling of a strategy's trades.
//!
//! The closed trades' returns on equity are replayed in random order, `paths` times each way:
//!
//! * **bootstrap**: draw as many trades as there were, with replacement (some trades repeat,
//!   some are missing), which varies both the final return and the path;
//! * **reshuffle**: a random permutation of the same trades, which keeps the final return and
//!   varies only the order, so only the drawdowns change.
//!
//! Each path compounds from 1.0; its maximum drawdown is taken from the running peak. A path
//! is *ruined* when its drawdown reaches `ruin_drawdown`. The gate holds the worse of the two
//! methods to `max_ruin_probability` and `max_drawdown_p99`.
//!
//! Path `p` of method `m` draws from its own generator `Xoshiro256::stream(seed, 2p + m)`
//! (bootstrap `m = 0`, reshuffle `m = 1`), so results do not depend on threading.

use serde::{Deserialize, Serialize};

use super::{CheckError, Gate, Result, map_indices};
use crate::rng::Xoshiro256;
use crate::stats::percentile_sorted;

/// Settings of the Monte Carlo check.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct MonteCarloConfig {
    /// Paths per method.
    pub paths: usize,
    /// Generator seed, at most 2^53 − 1 (the largest integer a JSON number keeps exactly in
    /// JavaScript, so a report's settings reproduce it in every language).
    pub seed: u64,
    /// Drawdown that counts as ruin.
    pub ruin_drawdown: f64,
    /// Gate: ruin probability must not exceed this.
    pub max_ruin_probability: f64,
    /// Gate: the 99th-percentile maximum drawdown must not exceed this.
    pub max_drawdown_p99: f64,
    /// Fewer trades than this fail the check (too little to resample).
    pub min_trades: usize,
}

impl Default for MonteCarloConfig {
    fn default() -> Self {
        Self {
            paths: 10_000,
            seed: 0x5154_4D43,
            ruin_drawdown: 0.5,
            max_ruin_probability: 0.01,
            max_drawdown_p99: 0.5,
            min_trades: 10,
        }
    }
}

/// Distribution of outcomes for one resampling method.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Distribution {
    /// Median maximum drawdown.
    pub max_drawdown_p50: f64,
    /// 95th-percentile maximum drawdown.
    pub max_drawdown_p95: f64,
    /// 99th-percentile maximum drawdown.
    pub max_drawdown_p99: f64,
    /// Share of paths that reached the ruin drawdown.
    pub ruin_probability: f64,
    /// 5th-percentile final return.
    pub final_return_p5: f64,
    /// Median final return.
    pub final_return_p50: f64,
    /// 95th-percentile final return.
    pub final_return_p95: f64,
    /// Max-drawdown histogram: 20 equal bins over `[0, max]`, counts of paths.
    pub drawdown_histogram: Vec<usize>,
    /// Upper edge of the last histogram bin.
    pub drawdown_histogram_max: f64,
}

/// What the Monte Carlo check found.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MonteCarloResult {
    /// Paths per method.
    pub paths: usize,
    /// Trades resampled.
    pub trades: usize,
    /// Maximum drawdown of the trades in their actual order.
    pub historical_max_drawdown: f64,
    /// Sampling with replacement.
    pub bootstrap: Distribution,
    /// Permutations.
    pub reshuffle: Distribution,
    /// Gate on ruin.
    pub max_ruin_probability: f64,
    /// Gate on the 99th-percentile drawdown.
    pub max_drawdown_p99: f64,
    /// Ruin threshold used.
    pub ruin_drawdown: f64,
    /// Whether both methods passed both gates.
    pub passed: bool,
}

impl Gate for MonteCarloResult {
    fn passed(&self) -> bool {
        self.passed
    }
}

/// `(max drawdown, final return)` of compounding `returns` in order.
pub fn path_stats(returns: impl IntoIterator<Item = f64>) -> (f64, f64) {
    let mut equity = 1.0_f64;
    let mut peak = 1.0_f64;
    let mut worst = 0.0_f64;
    for r in returns {
        equity *= 1.0 + r;
        if equity > peak {
            peak = equity;
        }
        worst = worst.max(1.0 - equity / peak);
    }
    (worst.min(1.0), equity - 1.0)
}

fn distribution(mut outcomes: Vec<(f64, f64)>, ruin: f64) -> Distribution {
    let n = outcomes.len() as f64;
    let ruined = outcomes.iter().filter(|o| o.0 >= ruin).count() as f64;
    let mut dd: Vec<f64> = outcomes.iter().map(|o| o.0).collect();
    outcomes.sort_by(|a, b| a.1.total_cmp(&b.1));
    let finals: Vec<f64> = outcomes.iter().map(|o| o.1).collect();
    dd.sort_by(f64::total_cmp);
    let top = dd.last().copied().unwrap_or(0.0).max(1e-12);
    let mut histogram = vec![0_usize; 20];
    for v in &dd {
        let b = ((v / top * 20.0) as usize).min(19);
        histogram[b] += 1;
    }
    Distribution {
        max_drawdown_p50: percentile_sorted(&dd, 50.0),
        max_drawdown_p95: percentile_sorted(&dd, 95.0),
        max_drawdown_p99: percentile_sorted(&dd, 99.0),
        ruin_probability: ruined / n,
        final_return_p5: percentile_sorted(&finals, 5.0),
        final_return_p50: percentile_sorted(&finals, 50.0),
        final_return_p95: percentile_sorted(&finals, 95.0),
        drawdown_histogram: histogram,
        drawdown_histogram_max: top,
    }
}

/// The largest seed: 2^53 − 1.
pub const MAX_SAFE_SEED: u64 = (1 << 53) - 1;

/// Resamples `trade_returns` (each trade's profit over the equity before it).
pub fn monte_carlo(trade_returns: &[f64], config: &MonteCarloConfig) -> Result<MonteCarloResult> {
    if config.paths == 0 || config.paths > 1_000_000 {
        return Err(CheckError::InvalidConfig(
            "paths must be between 1 and 1,000,000".into(),
        ));
    }
    if !(config.ruin_drawdown > 0.0 && config.ruin_drawdown <= 1.0) {
        return Err(CheckError::InvalidConfig(
            "ruin_drawdown must be in (0, 1]".into(),
        ));
    }
    if config.seed > MAX_SAFE_SEED {
        return Err(CheckError::InvalidConfig(
            "seed must be at most 2^53 - 1, so that JavaScript reproduces it exactly".into(),
        ));
    }
    let n = trade_returns.len();
    if n < config.min_trades.max(2) {
        return Err(CheckError::Insufficient(format!(
            "{n} trades; resampling needs at least {}",
            config.min_trades.max(2)
        )));
    }
    if trade_returns.iter().any(|r| !(r.is_finite() && *r > -1.0)) {
        return Err(CheckError::InvalidConfig(
            "trade returns must be finite and above -100 %".into(),
        ));
    }
    let bootstrap = map_indices(config.paths, |p| {
        let mut rng = Xoshiro256::stream(config.seed, 2 * p as u64);
        path_stats((0..n).map(|_| trade_returns[rng.below(n as u64) as usize]))
    });
    let reshuffle = map_indices(config.paths, |p| {
        let mut rng = Xoshiro256::stream(config.seed, 2 * p as u64 + 1);
        let mut order = trade_returns.to_vec();
        rng.shuffle(&mut order);
        path_stats(order)
    });
    let bootstrap = distribution(bootstrap, config.ruin_drawdown);
    let reshuffle = distribution(reshuffle, config.ruin_drawdown);
    let ok = |d: &Distribution| {
        d.ruin_probability <= config.max_ruin_probability
            && d.max_drawdown_p99 <= config.max_drawdown_p99
    };
    let passed = ok(&bootstrap) && ok(&reshuffle);
    Ok(MonteCarloResult {
        paths: config.paths,
        trades: n,
        historical_max_drawdown: path_stats(trade_returns.iter().copied()).0,
        bootstrap,
        reshuffle,
        max_ruin_probability: config.max_ruin_probability,
        max_drawdown_p99: config.max_drawdown_p99,
        ruin_drawdown: config.ruin_drawdown,
        passed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_statistics() {
        let (dd, fin) = path_stats([0.1, -0.5, 0.2]);
        assert!((dd - 0.5).abs() < 1e-15);
        assert!((fin - (1.1 * 0.5 * 1.2 - 1.0)).abs() < 1e-15);
    }

    #[test]
    fn reshuffling_keeps_the_final_return() {
        let trades = [
            0.02, -0.01, 0.03, -0.02, 0.01, 0.015, -0.005, 0.02, -0.01, 0.01,
        ];
        let config = MonteCarloConfig {
            paths: 2_000,
            ..MonteCarloConfig::default()
        };
        let result = monte_carlo(&trades, &config).unwrap();
        let (_, fin) = path_stats(trades);
        assert!((result.reshuffle.final_return_p5 - fin).abs() < 1e-12);
        assert!((result.reshuffle.final_return_p95 - fin).abs() < 1e-12);
        assert!(result.bootstrap.final_return_p95 > result.bootstrap.final_return_p5);
        assert!(result.passed);
        assert_eq!(
            result.bootstrap.drawdown_histogram.iter().sum::<usize>(),
            2_000
        );
    }

    #[test]
    fn deterministic_and_fails_ruinous_strategies() {
        let trades: Vec<f64> = (0..20)
            .map(|i| if i % 2 == 0 { 0.3 } else { -0.25 })
            .collect();
        let config = MonteCarloConfig::default();
        let a = monte_carlo(&trades, &config).unwrap();
        let b = monte_carlo(&trades, &config).unwrap();
        assert_eq!(a, b);
        assert!(a.bootstrap.ruin_probability > 0.01);
        assert!(!a.passed);
        assert!(monte_carlo(&trades[..3], &config).is_err());
    }
}
