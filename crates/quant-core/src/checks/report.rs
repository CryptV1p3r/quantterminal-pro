//! Runs the six checks on one strategy specification.

use serde::{Deserialize, Serialize};

use super::dsr::{DsrConfig, DsrResult, deflated_sharpe};
use super::monte_carlo::{MonteCarloConfig, MonteCarloResult, monte_carlo};
use super::pbo::{PboConfig, PboResult, pbo};
use super::sensitivity::{SensitivityConfig, SensitivityResult, sensitivity};
use super::stress::{StressConfig, StressResult, stress};
use super::wfa::{WfaConfig, WfaResult, walk_forward};
use super::{Check, CheckError, Result, map_indices};
use std::collections::BTreeMap;

use crate::backtest::spec::{ParamDef, param_defaults, param_grid};
use crate::backtest::{
    BacktestConfig, BacktestResult, Costs, Metrics, ParamSet, StrategySpec, Trade, run_bars,
};
use crate::indicators::BarInput;
use crate::stats;

/// A strategy's tunable parameters and the constraints between them.
pub trait ParamSpace {
    /// The parameters, by name.
    fn param_defs(&self) -> &BTreeMap<String, ParamDef>;
    /// Whether `params` satisfies every constraint.
    fn grid_is_valid(&self, params: &ParamSet) -> bool;
}

impl ParamSpace for StrategySpec {
    fn param_defs(&self) -> &BTreeMap<String, ParamDef> {
        &self.params
    }

    fn grid_is_valid(&self, params: &ParamSet) -> bool {
        StrategySpec::grid_is_valid(self, params)
    }
}

/// Anything the six checks can validate: a parameter space and a backtest for any point of it.
/// [`StrategySpec`] is one; a sandboxed marketplace module ([`crate::sandbox`]) is another.
pub trait StrategySource: ParamSpace + Sync {
    /// Display name.
    fn strategy_name(&self) -> String;
    /// The `strategy_hash` that links reports, signals and live orders to this exact strategy.
    fn strategy_hash(&self) -> String;
    /// The parameters traded live.
    fn defaults(&self) -> ParamSet {
        param_defaults(self.param_defs())
    }
    /// The parameter grid backtested as trials (see [`StrategySpec::grid`]).
    fn grid(&self, max: usize) -> crate::backtest::Result<Vec<ParamSet>>;
    /// Backtests `params` on `bars`.
    fn backtest(
        &self,
        params: &ParamSet,
        bars: &BarInput<'_>,
        config: &BacktestConfig,
    ) -> crate::backtest::Result<BacktestResult>;
}

impl StrategySource for StrategySpec {
    fn strategy_name(&self) -> String {
        self.name.clone()
    }

    fn strategy_hash(&self) -> String {
        self.hash()
    }

    fn grid(&self, max: usize) -> crate::backtest::Result<Vec<ParamSet>> {
        param_grid(&self.params, &self.constraints, max)
    }

    fn backtest(
        &self,
        params: &ParamSet,
        bars: &BarInput<'_>,
        config: &BacktestConfig,
    ) -> crate::backtest::Result<BacktestResult> {
        let mut strategy = self.compile(params, bars)?;
        run_bars(bars, &mut strategy, config)
    }
}

/// Settings of a full validation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct ValidationConfig {
    /// Capital, annualization and costs of every backtest.
    pub backtest: BacktestConfig,
    /// Most parameter combinations backtested as trials (an evenly spaced subset of a larger
    /// grid; the live parameters are always included).
    pub max_trials: usize,
    /// Walk-forward settings.
    pub wfa: WfaConfig,
    /// PBO settings.
    pub pbo: PboConfig,
    /// Deflated Sharpe settings.
    pub dsr: DsrConfig,
    /// Stress settings.
    pub stress: StressConfig,
    /// Sensitivity settings.
    pub sensitivity: SensitivityConfig,
    /// Monte Carlo settings.
    pub monte_carlo: MonteCarloConfig,
}

impl Default for ValidationConfig {
    fn default() -> Self {
        Self {
            backtest: BacktestConfig::default(),
            max_trials: 200,
            wfa: WfaConfig::default(),
            pbo: PboConfig::default(),
            dsr: DsrConfig::default(),
            stress: StressConfig::default(),
            sensitivity: SensitivityConfig::default(),
            monte_carlo: MonteCarloConfig::default(),
        }
    }
}

impl ValidationConfig {
    fn trials_cap(&self) -> usize {
        self.max_trials.max(2)
    }
}

/// The six checks of a report.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Checks {
    /// Walk-forward analysis.
    pub walk_forward: Check<WfaResult>,
    /// Probability of backtest overfitting.
    pub pbo: Check<PboResult>,
    /// Deflated Sharpe ratio.
    pub deflated_sharpe: Check<DsrResult>,
    /// Cost and slippage stress.
    pub cost_stress: Check<StressResult>,
    /// Parameter sensitivity surface.
    pub sensitivity: Check<SensitivityResult>,
    /// Monte Carlo trade resampling.
    pub monte_carlo: Check<MonteCarloResult>,
}

/// Everything [`validate`] found.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ValidationReport {
    /// [`StrategySource::strategy_hash`] of the validated strategy.
    pub strategy_hash: String,
    /// Its name.
    pub strategy_name: String,
    /// The live parameters that were checked.
    pub params: ParamSet,
    /// Bars used.
    pub bars: usize,
    /// First and last bar open time (epoch ms), when the bars carry time.
    pub period: Option<(i64, i64)>,
    /// Parameter combinations backtested.
    pub trials: usize,
    /// The settings used.
    pub config: ValidationConfig,
    /// Backtest of the live parameters.
    pub backtest: Metrics,
    /// Its equity curve, at most 1,000 points (every k-th bar plus the last).
    pub equity: Vec<(usize, f64)>,
    /// Its trades.
    pub trades: Vec<Trade>,
    /// The checks.
    pub checks: Checks,
    /// Names of the checks that failed.
    pub failed: Vec<String>,
    /// Whether all six passed: the strategy may graduate to live trading.
    pub passed: bool,
}

fn downsample(equity: &[f64], max: usize) -> Vec<(usize, f64)> {
    if equity.is_empty() {
        return Vec::new();
    }
    let step = equity.len().div_ceil(max).max(1);
    let mut out: Vec<(usize, f64)> = (0..equity.len())
        .step_by(step)
        .map(|i| (i, equity[i]))
        .collect();
    let last = equity.len() - 1;
    if out.last().map(|p| p.0) != Some(last) {
        out.push((last, equity[last]));
    }
    out
}

/// Validates `spec` on `bars` (see the module documentation of [`crate::checks`]).
pub fn validate(
    spec: &StrategySpec,
    bars: &BarInput<'_>,
    config: &ValidationConfig,
) -> Result<ValidationReport> {
    validate_source(spec, bars, config)
}

/// Validates any [`StrategySource`] on `bars`, exactly as [`validate`] does a specification.
pub fn validate_source(
    spec: &(impl StrategySource + ?Sized),
    bars: &BarInput<'_>,
    config: &ValidationConfig,
) -> Result<ValidationReport> {
    let live = spec.defaults();
    let grid = spec.grid(config.trials_cap())?;
    let bt = config.backtest;
    let run = |params: &ParamSet, costs: Costs| -> crate::backtest::Result<BacktestResult> {
        spec.backtest(params, bars, &BacktestConfig { costs, ..bt })
    };
    let base = run(&live, bt.costs)?;
    if base.returns.len() < 2 {
        return Err(CheckError::Insufficient(
            "validation needs at least two bars".into(),
        ));
    }
    let trial_runs = map_indices(grid.len(), |k| run(&grid[k], bt.costs).map(|r| r.returns));
    let mut trials = Vec::with_capacity(grid.len());
    for returns in trial_runs {
        // Drop the first return, which is always zero (no prior close).
        trials.push(returns?[1..].to_vec());
    }
    let ppy = bt.periods_per_year;

    let walk_forward = Check::of(walk_forward(&trials, ppy, &config.wfa));
    let pbo_check = Check::of(pbo(&trials, &config.pbo));
    let trial_sharpes: Vec<f64> = trials.iter().map(|r| super::sharpe_or_zero(r)).collect();
    let variance = stats::variance(&trial_sharpes);
    let deflated = Check::of(deflated_sharpe(
        &base.returns[1..],
        trials.len(),
        variance,
        ppy,
        &config.dsr,
    ));
    let cost_stress = Check::of(stress(bt.costs, &config.stress, |costs| run(&live, costs)));
    let base_metrics = (base.metrics.sharpe, base.metrics.total_return);
    let sensitivity_check = Check::of(sensitivity(
        spec,
        &live,
        base_metrics,
        &config.sensitivity,
        |params| {
            run(params, bt.costs)
                .ok()
                .map(|r| (r.metrics.sharpe, r.metrics.total_return))
        },
    ));
    let trade_returns: Vec<f64> = base.trades.iter().map(|t| t.return_on_equity).collect();
    let mc = Check::of(monte_carlo(&trade_returns, &config.monte_carlo));

    let checks = Checks {
        walk_forward,
        pbo: pbo_check,
        deflated_sharpe: deflated,
        cost_stress,
        sensitivity: sensitivity_check,
        monte_carlo: mc,
    };
    let outcome = [
        ("walk_forward", checks.walk_forward.passed),
        ("pbo", checks.pbo.passed),
        ("deflated_sharpe", checks.deflated_sharpe.passed),
        ("cost_stress", checks.cost_stress.passed),
        ("sensitivity", checks.sensitivity.passed),
        ("monte_carlo", checks.monte_carlo.passed),
    ];
    let failed: Vec<String> = outcome
        .iter()
        .filter(|(_, ok)| !ok)
        .map(|(name, _)| (*name).to_owned())
        .collect();
    let period = bars
        .ts_open_ms
        .and_then(|ts| Some((*ts.first()?, *ts.last()?)));
    Ok(ValidationReport {
        strategy_hash: spec.strategy_hash(),
        strategy_name: spec.strategy_name(),
        params: live,
        bars: bars.close.len(),
        period,
        trials: trials.len(),
        config: config.clone(),
        backtest: base.metrics,
        equity: downsample(&base.equity, 1_000),
        trades: base.trades,
        passed: failed.is_empty(),
        failed,
        checks,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn downsampling_keeps_the_last_point() {
        let e: Vec<f64> = (0..2_501).map(f64::from).collect();
        let d = downsample(&e, 1_000);
        assert!(d.len() <= 1_001);
        assert_eq!(d.last(), Some(&(2_500, 2_500.0)));
        assert_eq!(d[1].0, 3);
    }
}
