//! The six validation checks a strategy must pass before it may trade live.
//!
//! | Check | Module | Default gate |
//! | --- | --- | --- |
//! | Walk-forward analysis | [`wfa`] | walk-forward efficiency > 0.60 |
//! | Probability of backtest overfitting (CSCV) | [`pbo`] | PBO < 0.25 |
//! | Deflated Sharpe ratio | [`dsr`] | deflated Sharpe > 1.0 and p < 0.05 |
//! | Cost and slippage stress | [`stress`] | profitable at 1x, 2x and 3x costs with up to one bar of latency |
//! | Parameter sensitivity surface | [`sensitivity`] | no ±10 %/±20 % neighbour loses more than 40 % of the Sharpe ratio |
//! | Monte Carlo trade resampling | [`monte_carlo`] | ruin probability ≤ 1 % and 99th-percentile drawdown ≤ 50 % over 10,000 paths |
//!
//! [`validate`] runs all six on one [`crate::backtest::StrategySpec`] (and [`validate_source`] on
//! any [`StrategySource`], such as a sandboxed marketplace module): it backtests every
//! combination of the specification's parameter grid (the *trials*), and checks the default
//! parameters, which are the ones that would trade live. Each check can also be called on its
//! own with plain arrays.
//!
//! Every check is deterministic: Monte Carlo uses the seeded generator in [`crate::rng`], and
//! the parallel native build produces exactly the numbers of the single-threaded WASM build.

pub mod dsr;
pub mod monte_carlo;
pub mod pbo;
mod report;
pub mod sensitivity;
pub mod stress;
pub mod wfa;

use serde::Serialize;

pub use report::{
    Checks, ParamSpace, StrategySource, ValidationConfig, ValidationReport, validate,
    validate_source,
};

use crate::backtest::BacktestError;

/// Why a check could not be computed.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum CheckError {
    /// The data are too short or too few for the check.
    #[error("not enough data: {0}")]
    Insufficient(String),
    /// A setting is out of range.
    #[error("invalid configuration: {0}")]
    InvalidConfig(String),
    /// A backtest inside the check failed.
    #[error(transparent)]
    Backtest(#[from] BacktestError),
}

/// Result alias for checks.
pub type Result<T, E = CheckError> = std::result::Result<T, E>;

/// The outcome of one check in a report: its numbers, or why it could not run (which fails it).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Check<T> {
    /// Whether the gate passed.
    pub passed: bool,
    /// Why the check could not be computed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The check's figures.
    #[serde(flatten)]
    pub result: Option<T>,
}

/// A check result that knows whether it passed.
pub trait Gate {
    /// Whether the gate passed.
    fn passed(&self) -> bool;
}

impl<T: Gate> Check<T> {
    pub(crate) fn of(outcome: Result<T>) -> Self {
        match outcome {
            Ok(result) => Self {
                passed: result.passed(),
                error: None,
                result: Some(result),
            },
            Err(e) => Self {
                passed: false,
                error: Some(e.to_string()),
                result: None,
            },
        }
    }
}

/// `f(0), f(1), ..., f(n - 1)` in order; in parallel when the `parallel` feature is on.
pub(crate) fn map_indices<T, F>(n: usize, f: F) -> Vec<T>
where
    T: Send,
    F: Fn(usize) -> T + Sync + Send,
{
    #[cfg(feature = "parallel")]
    {
        use rayon::prelude::*;
        (0..n).into_par_iter().map(f).collect()
    }
    #[cfg(not(feature = "parallel"))]
    {
        (0..n).map(f).collect()
    }
}

/// A Sharpe ratio for ranking: undefined ratios (no trades, no dispersion) count as zero.
pub(crate) fn sharpe_or_zero(returns: &[f64]) -> f64 {
    let s = crate::stats::sharpe(returns);
    if s.is_finite() { s } else { 0.0 }
}
