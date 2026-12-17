//! The chart-to-backtest pipeline.
//!
//! A request in English ("fetch BTC 1h data -> find bullish engulfing -> build a strategy with
//! $1,000 capital -> backtest") becomes an [`plan::AgentPlan`], and the plan runs as six steps:
//!
//! 1. `extract_chart_context`: the host loads the plan's bars from its lake and writes them to a
//!    Parquet snapshot (its SHA-256 goes into the certificate); [`plan::resolve_instrument`]
//!    maps "BTC" to the lake's `BTCUSDT`.
//! 2. `detect_pattern` ([`detect`]): every occurrence of the candlestick pattern, the market
//!    regime at each one and the forward returns after it, against the unconditional baseline.
//! 3. `compile_strategy` ([`compile`]): a [`StrategySpec`] that trades the pattern with an ATR
//!    stop and an R-multiple target, its canonical hash, and a typed Python script that re-runs
//!    it with the SDK.
//! 4. `run_backtest`: the event-driven bar runner with the plan's capital.
//! 5. `run_6_quant_checks`: [`crate::checks::validate`].
//! 6. `emit_artifacts` ([`artifacts`]): equity and drawdown curves, the parameter sensitivity
//!    heatmap and the certificate payload the host signs.
//!
//! Everything here is deterministic: the same plan, bars and settings give byte-identical JSON
//! in the browser (WASM), Python and Node, so a certificate can be checked by re-running it.

pub mod artifacts;
pub mod compile;
pub mod detect;
pub mod plan;

use serde::{Deserialize, Serialize};

use crate::backtest::{BacktestConfig, BacktestResult, Costs, StrategySpec, run_bars};
use crate::checks::{self, ValidationConfig, ValidationReport};
use crate::indicators::BarInput;

pub use artifacts::{Artifacts, Heatmap};
pub use compile::CompiledPlan;
pub use detect::{Detection, Regime};
pub use plan::{AgentPlan, ChartContext, Direction, Instrument, STEPS, plan, resolve_instrument};

/// A request or pipeline step that could not run, with the span of the request to highlight
/// (code point indices; `0..0` when no part of the text is at fault).
#[derive(Debug, Clone, PartialEq, Serialize, thiserror::Error)]
#[error("{message} (at {start}..{end})")]
pub struct AgentError {
    /// What went wrong, for people.
    pub message: String,
    /// First code point of the offending text.
    pub start: usize,
    /// One past its last code point.
    pub end: usize,
}

impl AgentError {
    /// An error over `start..end`.
    pub fn at(message: impl Into<String>, start: usize, end: usize) -> Self {
        Self {
            message: message.into(),
            start,
            end: end.max(start),
        }
    }

    /// An error about the pipeline rather than the text.
    pub fn new(message: impl Into<String>) -> Self {
        Self::at(message, 0, 0)
    }
}

/// Where the bars came from, as the host saw them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DataSource {
    /// Symbol in the lake.
    pub symbol: String,
    /// Venue in the lake.
    pub venue: String,
    /// Asset class (`CRYPTO`, `EQUITY`, `FX`, `FUTURES`, `OPTIONS`).
    pub asset_class: String,
    /// Bar timeframe.
    pub timeframe: String,
    /// SHA-256 (hex) of the Parquet snapshot the bars were read from.
    pub snapshot_sha256: String,
    /// Snapshot file name, as written next to the other artifacts.
    #[serde(default = "snapshot_name")]
    pub snapshot_file: String,
}

fn snapshot_name() -> String {
    "snapshot.parquet".into()
}

/// Settings of a pipeline run.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct PipelineOptions {
    /// Fill costs (the backtest defaults when absent).
    pub costs: Costs,
    /// The six checks; its `backtest` settings are replaced by the plan's capital, costs and
    /// annualization.
    pub validation: ValidationConfig,
    /// Skip the six checks (a backtest-only run; no certificate payload).
    pub skip_checks: bool,
    /// Time the run was issued, epoch ms, written into the certificate payload.
    pub issued_at_ms: i64,
}

/// What one step did, for the step list in the UI and the MCP tool replies.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct StepRecord {
    /// Step name from [`STEPS`].
    pub name: &'static str,
    /// Whether the request named the step (the others run with defaults).
    pub requested: bool,
    /// One-line outcome.
    pub summary: String,
}

/// The bars a run used.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DataSummary {
    /// Source as given by the host.
    #[serde(flatten)]
    pub source: DataSource,
    /// Number of bars.
    pub bars: usize,
    /// First bar open, epoch ms.
    pub first_ts: i64,
    /// Last bar open, epoch ms.
    pub last_ts: i64,
    /// First close.
    pub first_close: f64,
    /// Last close.
    pub last_close: f64,
}

/// Everything a pipeline run produced.
#[derive(Debug, Clone, Serialize)]
pub struct PipelineResult {
    /// The plan that ran.
    pub plan: AgentPlan,
    /// One record per step, in order.
    pub steps: Vec<StepRecord>,
    /// The bars used.
    pub data: DataSummary,
    /// Pattern occurrences, regimes and forward returns.
    pub detection: Detection,
    /// The strategy, its hash, settings and script.
    pub strategy: CompiledPlan,
    /// The backtest at the default parameters.
    pub backtest: BacktestResult,
    /// The six checks (absent when skipped). Serialized once, as the exact text
    /// `artifacts.validation_json` that the certificate's `report_sha256` covers.
    #[serde(skip)]
    pub validation: Option<ValidationReport>,
    /// Curves, heatmap and certificate payload.
    pub artifacts: Artifacts,
}

fn fmt_pct(x: f64) -> String {
    if x.is_finite() {
        format!("{:+.2}%", x * 100.0)
    } else {
        "n/a".into()
    }
}

/// Runs steps 2 to 6 of `plan` on `bars` (step 1, loading and snapshotting, is the host's).
pub fn run(
    plan: &AgentPlan,
    bars: &BarInput<'_>,
    source: &DataSource,
    options: &PipelineOptions,
) -> Result<PipelineResult, AgentError> {
    let ts = bars
        .ts_open_ms
        .ok_or_else(|| AgentError::new("bars need their open times"))?;
    let n = bars.close.len();
    if n == 0 {
        return Err(AgentError::new(format!(
            "no {} {} bars in the lake for that range",
            plan.symbol, plan.timeframe
        )));
    }
    bars.check_lengths()
        .map_err(|e| AgentError::new(e.to_string()))?;
    if ts.windows(2).any(|w| w[1] <= w[0]) {
        return Err(AgentError::new("bar times must increase"));
    }
    let data = DataSummary {
        source: source.clone(),
        bars: n,
        first_ts: ts[0],
        last_ts: ts[n - 1],
        first_close: bars.close[0],
        last_close: bars.close[n - 1],
    };
    let mut steps = vec![StepRecord {
        name: STEPS[0],
        requested: plan.named(STEPS[0]),
        summary: format!(
            "{n} {} bars of {} on {} ({})",
            source.timeframe, source.symbol, source.venue, source.snapshot_file
        ),
    }];

    let detection = detect::detect(plan, bars)?;
    steps.push(StepRecord {
        name: STEPS[1],
        requested: plan.named(STEPS[1]),
        summary: detection.summary(),
    });

    let compiled = compile::compile(plan, source, &options.costs)?;
    steps.push(StepRecord {
        name: STEPS[2],
        requested: plan.named(STEPS[2]),
        summary: format!(
            "{} (hash {}…)",
            compiled.spec.name,
            &compiled.strategy_hash[..12]
        ),
    });

    let spec: &StrategySpec = &compiled.spec;
    let params = spec.defaults();
    let mut strategy = spec
        .compile(&params, bars)
        .map_err(|e| AgentError::new(e.to_string()))?;
    let backtest = run_bars(bars, &mut strategy, &compiled.config)
        .map_err(|e| AgentError::new(e.to_string()))?;
    let m = &backtest.metrics;
    steps.push(StepRecord {
        name: STEPS[3],
        requested: plan.named(STEPS[3]),
        summary: format!(
            "{} trades, return {}, max drawdown {}, Sharpe {:.2}, final equity {:.2}",
            m.trade_count,
            fmt_pct(m.total_return),
            fmt_pct(-m.max_drawdown.abs()),
            m.sharpe,
            m.final_equity
        ),
    });

    let validation = if options.skip_checks {
        steps.push(StepRecord {
            name: STEPS[4],
            requested: plan.named(STEPS[4]),
            summary: "skipped".into(),
        });
        None
    } else {
        let mut config = options.validation.clone();
        config.backtest = compiled.config;
        let report = checks::validate(spec, bars, &config)
            .map_err(|e| AgentError::new(format!("the six checks could not run: {e}")))?;
        steps.push(StepRecord {
            name: STEPS[4],
            requested: plan.named(STEPS[4]),
            summary: if report.passed {
                "all six checks passed".into()
            } else {
                format!(
                    "{} of 6 passed; failed: {}",
                    6 - report.failed.len(),
                    report.failed.join(", ")
                )
            },
        });
        Some(report)
    };

    let artifacts = artifacts::build(
        plan,
        &data,
        &compiled,
        &backtest,
        ts,
        validation.as_ref(),
        options.issued_at_ms,
    );
    steps.push(StepRecord {
        name: STEPS[5],
        requested: plan.named(STEPS[5]),
        summary: artifacts.summary(validation.is_some()),
    });

    Ok(PipelineResult {
        plan: plan.clone(),
        steps,
        data,
        detection,
        strategy: compiled,
        backtest,
        validation,
        artifacts,
    })
}

/// Backtest settings for a plan: its capital, costs and the annualization of its timeframe.
pub fn backtest_config(plan: &AgentPlan, asset_class: &str, costs: &Costs) -> BacktestConfig {
    BacktestConfig {
        initial_equity: plan.capital,
        periods_per_year: periods_per_year(asset_class, &plan.timeframe),
        costs: *costs,
    }
}

/// Bars per year of `timeframe` for an asset class: crypto trades around the clock (365
/// days), equities 252 sessions of 6.5 hours, futures 252 sessions of 23 hours, FX 260 days of
/// 24 hours. Weekly bars are 52 a year everywhere.
pub fn periods_per_year(asset_class: &str, timeframe: &str) -> f64 {
    const DAY: f64 = 86_400_000.0;
    let ms = crate::screener::timeframe_ms(timeframe).unwrap_or(86_400_000) as f64;
    if ms >= 7.0 * DAY {
        return 52.0 * 7.0 * DAY / ms;
    }
    let (days, session_ms) = match asset_class {
        "EQUITY" | "OPTIONS" => (252.0, 23_400_000.0),
        "FUTURES" => (252.0, 82_800_000.0),
        "FX" => (260.0, DAY),
        _ => (365.0, DAY),
    };
    if ms >= DAY {
        days * DAY / ms
    } else {
        days * session_ms / ms
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn annualization() {
        assert_eq!(periods_per_year("CRYPTO", "1h"), 8_760.0);
        assert_eq!(periods_per_year("CRYPTO", "1d"), 365.0);
        assert_eq!(periods_per_year("EQUITY", "1d"), 252.0);
        assert_eq!(periods_per_year("EQUITY", "30m"), 252.0 * 13.0);
        assert_eq!(periods_per_year("FX", "4h"), 260.0 * 6.0);
        assert_eq!(periods_per_year("EQUITY", "1w"), 52.0);
    }
}
