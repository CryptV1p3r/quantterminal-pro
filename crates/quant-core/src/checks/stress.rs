//! Cost and slippage stress.
//!
//! The strategy is re-run with fees, spread and slippage multiplied by each of
//! `cost_multipliers`, combined with each execution delay in `latency_bars` (decisions fill
//! that many bars later). The gate requires a positive net return in every scenario whose delay
//! is at most `max_gated_latency_bars`; longer delays are reported for information.

use serde::{Deserialize, Serialize};

use super::{CheckError, Gate, Result, map_indices};
use crate::backtest::{BacktestResult, Costs};

/// Settings of the stress check.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct StressConfig {
    /// Multipliers applied to fees, spread and slippage.
    pub cost_multipliers: Vec<f64>,
    /// Extra bars of execution delay.
    pub latency_bars: Vec<usize>,
    /// Scenarios with up to this much delay must stay profitable.
    pub max_gated_latency_bars: usize,
}

impl Default for StressConfig {
    fn default() -> Self {
        Self {
            cost_multipliers: vec![1.0, 2.0, 3.0],
            latency_bars: vec![0, 1, 2],
            max_gated_latency_bars: 1,
        }
    }
}

/// One re-run.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct StressScenario {
    /// Multiplier on fees, spread and slippage.
    pub cost_multiplier: f64,
    /// Extra bars of delay.
    pub latency_bars: usize,
    /// Net return.
    pub total_return: f64,
    /// Annualized Sharpe ratio.
    pub sharpe: f64,
    /// Maximum drawdown.
    pub max_drawdown: f64,
    /// Fees paid.
    pub fees: f64,
    /// Closed trades.
    pub trades: usize,
    /// Whether this scenario counts toward the gate.
    pub gated: bool,
    /// Whether it stayed profitable.
    pub profitable: bool,
}

/// What the stress check found.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct StressResult {
    /// Every scenario, by multiplier then delay.
    pub scenarios: Vec<StressScenario>,
    /// Worst net return among the gated scenarios.
    pub worst_gated_return: f64,
    /// Whether every gated scenario stayed profitable.
    pub passed: bool,
}

impl Gate for StressResult {
    fn passed(&self) -> bool {
        self.passed
    }
}

/// Runs the scenarios through `run`, which backtests the strategy with the given costs.
pub fn stress<F>(base: Costs, config: &StressConfig, run: F) -> Result<StressResult>
where
    F: Fn(Costs) -> crate::backtest::Result<BacktestResult> + Sync + Send,
{
    if config.cost_multipliers.is_empty() || config.latency_bars.is_empty() {
        return Err(CheckError::InvalidConfig(
            "give at least one multiplier and one delay".into(),
        ));
    }
    if config
        .cost_multipliers
        .iter()
        .any(|m| !(m.is_finite() && *m >= 0.0))
    {
        return Err(CheckError::InvalidConfig(
            "cost multipliers must be non-negative".into(),
        ));
    }
    let mut cases = Vec::new();
    for &m in &config.cost_multipliers {
        for &lat in &config.latency_bars {
            cases.push((m, lat));
        }
    }
    let runs = map_indices(cases.len(), |k| {
        let (m, lat) = cases[k];
        let costs = Costs {
            latency_bars: base.latency_bars + lat,
            ..base.scaled(m)
        };
        run(costs)
    });
    let mut scenarios = Vec::with_capacity(cases.len());
    for ((m, lat), result) in cases.into_iter().zip(runs) {
        let result = result?;
        let metrics = result.metrics;
        let gated = lat <= config.max_gated_latency_bars;
        scenarios.push(StressScenario {
            cost_multiplier: m,
            latency_bars: lat,
            total_return: metrics.total_return,
            sharpe: metrics.sharpe,
            max_drawdown: metrics.max_drawdown,
            fees: metrics.fees,
            trades: metrics.trade_count,
            gated,
            profitable: metrics.total_return > 0.0,
        });
    }
    let gated: Vec<&StressScenario> = scenarios.iter().filter(|s| s.gated).collect();
    if gated.is_empty() {
        return Err(CheckError::InvalidConfig(
            "no scenario falls within max_gated_latency_bars".into(),
        ));
    }
    let worst = gated
        .iter()
        .map(|s| s.total_return)
        .fold(f64::INFINITY, f64::min);
    let passed = gated.iter().all(|s| s.profitable);
    Ok(StressResult {
        scenarios,
        worst_gated_return: worst,
        passed,
    })
}
