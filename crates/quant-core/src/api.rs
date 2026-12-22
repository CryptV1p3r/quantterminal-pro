//! The JSON-level API shared by the WASM, Python (PyO3) and Node (napi-rs) bindings.
//!
//! Strategy specifications, parameter sets, settings and results cross the language boundary
//! as JSON text, and price columns as `f64` slices, so the three bindings are thin wrappers over
//! these functions and return byte-identical JSON for the same inputs. Settings use the serde
//! defaults of their Rust types: `""` or `"{}"` selects every default.

use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::agent::{
    self, AgentError, AgentPlan, ChartContext, DataSource, Instrument, PipelineOptions,
};
use crate::alerts::{self, AlertBars, AlertError, AlertRule, Trigger};
use crate::backtest::{
    BacktestConfig, BacktestError, BacktestResult, ParamSet, StrategySpec, TickInput, aggregate,
    run_bars, run_ticks, run_vectorized, spec,
};
use crate::checks::{
    self, CheckError, ValidationConfig, dsr::DsrConfig, monte_carlo::MonteCarloConfig,
    pbo::PboConfig, wfa::WfaConfig,
};
use crate::indicators::BarInput;
use crate::orderflow::{
    OrderflowError, Trades,
    book::{self, BookUpdates},
    classify,
    dom::{self, DomConfig},
    footprint::{self as fp, FootprintConfig},
};
use crate::risk::{self, RiskConfig, RiskError, RiskInput};
use crate::sandbox::{Limits, SandboxError, SandboxModule};
use crate::screener::{self, CompileOptions, ScreenerError};
use crate::script::{self, Paint, RunOptions, ScriptBars};
use crate::seasonals::{self, SeasonalsError};
use crate::sessions::{self, SessionBars, SessionConfig, SessionError, SessionWindow};
use crate::social::{self, AnomalyConfig, PostInput, ReputationConfig, ResolvedCall, TrackPoint};

/// Why an API call failed.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum ApiError {
    /// A JSON argument could not be decoded.
    #[error("invalid {what}: {message}")]
    Json {
        /// Which argument.
        what: &'static str,
        /// The decoder's message.
        message: String,
    },
    /// The backtest rejected its input.
    #[error(transparent)]
    Backtest(#[from] BacktestError),
    /// A check could not run.
    #[error(transparent)]
    Check(#[from] CheckError),
    /// Seasonals rejected their input.
    #[error(transparent)]
    Seasonals(#[from] SeasonalsError),
    /// An order flow computation rejected its input.
    #[error(transparent)]
    Orderflow(#[from] OrderflowError),
    /// Session analytics rejected their input.
    #[error(transparent)]
    Session(#[from] SessionError),
    /// A screener query did not compile.
    #[error(transparent)]
    Screener(#[from] ScreenerError),
    /// A chart-to-backtest request or pipeline step failed.
    #[error(transparent)]
    Agent(#[from] AgentError),
    /// An alert rule did not compile or could not be evaluated.
    #[error(transparent)]
    Alert(#[from] AlertError),
    /// A risk report could not be computed.
    #[error(transparent)]
    Risk(#[from] RiskError),
    /// A marketplace module was refused or failed.
    #[error(transparent)]
    Sandbox(#[from] SandboxError),
    /// A social computation rejected its input.
    #[error("{0}")]
    Social(String),
    /// The bars of a chart script do not fit together.
    #[error("{0}")]
    Script(String),
}

/// Result alias for the API.
pub type Result<T, E = ApiError> = std::result::Result<T, E>;

fn settings<T: DeserializeOwned + Default>(what: &'static str, json: &str) -> Result<T> {
    if json.trim().is_empty() {
        return Ok(T::default());
    }
    serde_json::from_str(json).map_err(|e| ApiError::Json {
        what,
        message: e.to_string(),
    })
}

fn to_json<T: Serialize>(value: &T) -> String {
    // Every type serialized here is plain data: numbers, strings, vectors and maps with string
    // keys. Non-finite floats become `null`.
    serde_json::to_string(value).expect("API results always serialize")
}

fn strategy(json: &str) -> Result<StrategySpec> {
    Ok(StrategySpec::from_json(json)?)
}

/// The parameter set to run: the specification's defaults, overridden by `params_json` (an
/// object of parameter name to number; `""` for the defaults). Unknown names are rejected.
pub fn resolve_params(spec: &StrategySpec, params_json: &str) -> Result<ParamSet> {
    let mut params = spec.defaults();
    if params_json.trim().is_empty() {
        return Ok(params);
    }
    let given: ParamSet = serde_json::from_str(params_json).map_err(|e| ApiError::Json {
        what: "params",
        message: e.to_string(),
    })?;
    for (name, value) in given {
        if !params.contains_key(&name) {
            return Err(BacktestError::InvalidStrategy(format!(
                "{} has no parameter {name}",
                spec.name
            ))
            .into());
        }
        if !value.is_finite() {
            return Err(BacktestError::InvalidStrategy(format!(
                "parameter {name} must be a finite number"
            ))
            .into());
        }
        params.insert(name, value);
    }
    Ok(params)
}

/// One sample strategy.
#[derive(Debug, Clone, Serialize)]
struct Sample {
    id: &'static str,
    strategy_hash: String,
    spec: StrategySpec,
}

/// The sample strategies as a JSON array of `{id, strategy_hash, spec}`.
pub fn strategy_samples() -> String {
    let samples: Vec<Sample> = spec::samples()
        .iter()
        .map(|(id, json)| {
            let spec = StrategySpec::from_json(json).expect("bundled samples are valid");
            Sample {
                id,
                strategy_hash: spec.hash(),
                spec,
            }
        })
        .collect();
    to_json(&samples)
}

/// Checks a specification and returns `{strategy_hash, canonical, grid_size}`: its hash, its
/// canonical JSON text and the number of parameter combinations of its grid.
pub fn strategy_info(spec_json: &str) -> Result<String> {
    #[derive(Serialize)]
    struct Info {
        strategy_hash: String,
        canonical: String,
        defaults: ParamSet,
        grid_size: usize,
    }
    let spec = strategy(spec_json)?;
    let grid_size = spec.grid(crate::backtest::spec::MAX_GRID)?.len();
    Ok(to_json(&Info {
        strategy_hash: spec.hash(),
        canonical: spec.canonical_json(),
        defaults: spec.defaults(),
        grid_size,
    }))
}

/// The `strategy_hash` of a specification.
pub fn strategy_hash(spec_json: &str) -> Result<String> {
    Ok(strategy(spec_json)?.hash())
}

/// How [`backtest`] simulates a specification.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// Event-driven bar runner with stops and targets.
    Bars,
    /// Vectorized runner on the specification's signals (no stops or targets).
    Vectorized,
}

impl Mode {
    /// Parses `bars` or `vectorized`.
    pub fn parse(name: &str) -> Result<Self> {
        match name {
            "" | "bars" => Ok(Self::Bars),
            "vectorized" => Ok(Self::Vectorized),
            other => Err(ApiError::Json {
                what: "mode",
                message: format!("unknown mode {other:?} (expected \"bars\" or \"vectorized\")"),
            }),
        }
    }
}

/// Backtest output: the specification's hash, the parameters used and the result.
#[derive(Debug, Clone, Serialize)]
struct Backtest<'a> {
    strategy_hash: String,
    params: ParamSet,
    mode: &'static str,
    #[serde(flatten)]
    result: &'a BacktestResult,
}

/// Backtests `spec_json` with `params_json` on `bars` (`config_json`: a
/// [`BacktestConfig`]). Returns `{strategy_hash, params, mode, equity, returns, position,
/// trades, metrics}`.
pub fn backtest(
    spec_json: &str,
    params_json: &str,
    bars: &BarInput<'_>,
    config_json: &str,
    mode: Mode,
) -> Result<String> {
    let spec = strategy(spec_json)?;
    let params = resolve_params(&spec, params_json)?;
    let config: BacktestConfig = settings("backtest config", config_json)?;
    let mut compiled = spec.compile(&params, bars)?;
    let (result, mode_name) = match mode {
        Mode::Bars => (run_bars(bars, &mut compiled, &config)?, "bars"),
        Mode::Vectorized => {
            let targets = compiled.targets(bars.close.len());
            (run_vectorized(bars, &targets, &config)?, "vectorized")
        }
    };
    Ok(to_json(&Backtest {
        strategy_hash: spec.hash(),
        params,
        mode: mode_name,
        result: &result,
    }))
}

/// Backtests a target-exposure series (see [`run_vectorized`]). Returns `{equity, returns,
/// position, trades, metrics}`.
pub fn backtest_targets(bars: &BarInput<'_>, targets: &[f64], config_json: &str) -> Result<String> {
    let config: BacktestConfig = settings("backtest config", config_json)?;
    Ok(to_json(&run_vectorized(bars, targets, &config)?))
}

/// Aggregates trades into `timeframe_ms` bars and backtests `spec_json` trade by trade.
/// Returns the backtest fields plus `bars: {ts_open_ms, open, high, low, close, volume}`.
pub fn backtest_ticks(
    spec_json: &str,
    params_json: &str,
    ticks: &TickInput<'_>,
    timeframe_ms: i64,
    config_json: &str,
) -> Result<String> {
    #[derive(Serialize)]
    struct Bars<'a> {
        ts_open_ms: &'a [i64],
        open: &'a [f64],
        high: &'a [f64],
        low: &'a [f64],
        close: &'a [f64],
        volume: &'a [f64],
    }
    #[derive(Serialize)]
    struct TickBacktest<'a> {
        #[serde(flatten)]
        backtest: Backtest<'a>,
        bars: Bars<'a>,
    }
    let spec = strategy(spec_json)?;
    let params = resolve_params(&spec, params_json)?;
    let config: BacktestConfig = settings("backtest config", config_json)?;
    let bars = aggregate(ticks, timeframe_ms)?;
    let mut compiled = spec.compile(&params, &bars.input())?;
    let result = run_ticks(ticks, &bars, timeframe_ms, &mut compiled, &config)?;
    Ok(to_json(&TickBacktest {
        backtest: Backtest {
            strategy_hash: spec.hash(),
            params,
            mode: "ticks",
            result: &result,
        },
        bars: Bars {
            ts_open_ms: &bars.ts_open_ms,
            open: &bars.open,
            high: &bars.high,
            low: &bars.low,
            close: &bars.close,
            volume: &bars.volume,
        },
    }))
}

/// The full validation settings `config_json` stands for, with every default filled in
/// (rejects unknown fields): what a report will hold in its `config`.
pub fn validation_config(config_json: &str) -> Result<String> {
    let config: ValidationConfig = settings("validation config", config_json)?;
    Ok(to_json(&config))
}

/// Runs the six checks on `spec_json` (`config_json`: a [`ValidationConfig`]) and returns the
/// [`checks::ValidationReport`] as JSON.
pub fn validate(spec_json: &str, bars: &BarInput<'_>, config_json: &str) -> Result<String> {
    let spec = strategy(spec_json)?;
    let config: ValidationConfig = settings("validation config", config_json)?;
    Ok(to_json(&checks::validate(&spec, bars, &config)?))
}

/// Walk-forward analysis of `trials` (one return series per parameter combination, equal
/// lengths). Returns the [`checks::wfa::WfaResult`].
pub fn walk_forward(
    trials: &[Vec<f64>],
    periods_per_year: f64,
    config_json: &str,
) -> Result<String> {
    let config: WfaConfig = settings("walk-forward config", config_json)?;
    Ok(to_json(&checks::wfa::walk_forward(
        trials,
        periods_per_year,
        &config,
    )?))
}

/// Probability of backtest overfitting of `trials` by CSCV.
pub fn pbo(trials: &[Vec<f64>], config_json: &str) -> Result<String> {
    let config: PboConfig = settings("PBO config", config_json)?;
    let r = checks::pbo::pbo(trials, &config)?;
    Ok(to_json(&r))
}

/// Deflated Sharpe ratio of `returns` given the number of trials and the variance of their
/// (per-period) Sharpe ratios.
pub fn deflated_sharpe(
    returns: &[f64],
    trials: usize,
    trial_sharpe_variance: f64,
    periods_per_year: f64,
    config_json: &str,
) -> Result<String> {
    let config: DsrConfig = settings("deflated Sharpe config", config_json)?;
    let r = checks::dsr::deflated_sharpe(
        returns,
        trials,
        trial_sharpe_variance,
        periods_per_year,
        &config,
    )?;
    Ok(to_json(&r))
}

/// Monte Carlo resampling of per-trade returns on equity.
pub fn monte_carlo(trade_returns: &[f64], config_json: &str) -> Result<String> {
    let config: MonteCarloConfig = settings("Monte Carlo config", config_json)?;
    let r = checks::monte_carlo::monte_carlo(trade_returns, &config)?;
    Ok(to_json(&r))
}

/// Seasonals of a close series (see [`crate::seasonals`]).
pub fn seasonals(ts_open_ms: &[i64], close: &[f64]) -> Result<String> {
    Ok(to_json(&seasonals::seasonals(ts_open_ms, close)?))
}

/// Signs trades by the Lee-Ready quote rule with the tick test as fallback (`bid`/`ask` may be
/// empty). Returns `{side: [+1|-1|0], rule: ["quote"|"tick"|"none"]}`.
pub fn classify_trades(price: &[f64], bid: &[f64], ask: &[f64]) -> Result<String> {
    #[derive(Serialize)]
    struct Out {
        side: Vec<i8>,
        rule: Vec<classify::Rule>,
    }
    let (side, rule) = classify::classify_trades(price, bid, ask)?;
    Ok(to_json(&Out { side, rule }))
}

/// Best bid and ask prevailing just before each trade time, replayed from book updates:
/// `{bid, ask}` (`null` where a side is empty).
pub fn prevailing_quotes(
    updates: BookUpdates<'_>,
    tick_size: f64,
    trade_ts_ms: &[f64],
) -> Result<String> {
    #[derive(Serialize)]
    struct Out {
        bid: Vec<f64>,
        ask: Vec<f64>,
    }
    let (bid, ask) = book::prevailing_quotes(updates, tick_size, trade_ts_ms)?;
    Ok(to_json(&Out { bid, ask }))
}

/// The best `depth` levels of the book at each time in `at_ms` (non-decreasing):
/// `[{ts_ms, bids, asks, bid_levels, ask_levels}]`.
pub fn book_snapshots(
    updates: BookUpdates<'_>,
    tick_size: f64,
    at_ms: &[f64],
    depth: usize,
) -> Result<String> {
    Ok(to_json(&book::book_snapshots(
        updates, tick_size, at_ms, depth,
    )?))
}

/// Footprint bars with imbalances and stacked zones (`config_json`: a [`FootprintConfig`]).
pub fn footprint(trades: &Trades<'_>, tick_size: f64, config_json: &str) -> Result<String> {
    let config: FootprintConfig = settings("footprint config", config_json)?;
    Ok(to_json(&fp::footprint(trades, tick_size, &config)?))
}

/// Volume profile of trades on the tick grid, split by aggressor.
pub fn trade_profile(
    trades: &Trades<'_>,
    tick_size: f64,
    row_ticks: i64,
    value_area: f64,
) -> Result<String> {
    Ok(to_json(&fp::trade_profile(
        trades, tick_size, row_ticks, value_area,
    )?))
}

/// Cumulative volume delta candles (`reset_ms`: times the running total restarts).
pub fn delta_bars(trades: &Trades<'_>, timeframe_ms: i64, reset_ms: &[f64]) -> Result<String> {
    Ok(to_json(&fp::delta_bars(trades, timeframe_ms, reset_ms)?))
}

/// Iceberg orders found by replaying book updates and trades (`config_json`: a [`DomConfig`]).
pub fn icebergs(
    updates: BookUpdates<'_>,
    trades: &Trades<'_>,
    tick_size: f64,
    config_json: &str,
) -> Result<String> {
    let config: DomConfig = settings("DOM config", config_json)?;
    Ok(to_json(&dom::icebergs(
        updates, trades, tick_size, &config,
    )?))
}

/// Absorption events in trades (`config_json`: a [`DomConfig`]).
pub fn absorption(trades: &Trades<'_>, tick_size: f64, config_json: &str) -> Result<String> {
    let config: DomConfig = settings("DOM config", config_json)?;
    Ok(to_json(&dom::absorption(trades, tick_size, &config)?))
}

/// The order flow settings with defaults filled in: `{footprint, dom, session}`.
pub fn orderflow_defaults() -> String {
    #[derive(Serialize)]
    struct Defaults {
        footprint: FootprintConfig,
        dom: DomConfig,
        session: SessionConfig,
    }
    to_json(&Defaults {
        footprint: FootprintConfig::default(),
        dom: DomConfig::default(),
        session: SessionConfig::default(),
    })
}

/// Session VWAP and bands, initial balance, per-session profiles and events
/// (`windows_json`: `[{start_ms, end_ms}]`, sorted and disjoint; `config_json`: a
/// [`SessionConfig`]).
pub fn session_analytics(
    ts_open_ms: &[i64],
    high: &[f64],
    low: &[f64],
    close: &[f64],
    volume: &[f64],
    windows_json: &str,
    config_json: &str,
) -> Result<String> {
    let windows: Vec<SessionWindow> =
        serde_json::from_str(windows_json).map_err(|e| ApiError::Json {
            what: "session windows",
            message: e.to_string(),
        })?;
    let config: SessionConfig = settings("session config", config_json)?;
    let bars = SessionBars {
        ts_open_ms,
        high,
        low,
        close,
        volume,
    };
    Ok(to_json(&sessions::session_analytics(
        &bars, &windows, &config,
    )?))
}

/// Compiles an English screener query to a DuckDB plan (`options_json`: [`CompileOptions`]).
pub fn screener_compile(query: &str, options_json: &str) -> Result<String> {
    let options: CompileOptions = settings("screener options", options_json)?;
    Ok(to_json(&screener::compile(query, &options)?))
}

/// Parses a chart-to-backtest request against the chart (`context_json`: a [`ChartContext`]).
/// Returns the [`AgentPlan`]; errors carry the span of the step at fault.
pub fn agent_plan(request: &str, context_json: &str) -> Result<String> {
    let context: ChartContext = settings("chart context", context_json)?;
    Ok(to_json(&agent::plan(request, &context)?))
}

/// The lake instrument a request's symbol stands for (`instruments_json`: a list of
/// [`Instrument`]), or `null`.
pub fn agent_resolve(
    query: &str,
    venue: &str,
    timeframe: &str,
    instruments_json: &str,
) -> Result<String> {
    let instruments: Vec<Instrument> =
        serde_json::from_str(instruments_json).map_err(|e| ApiError::Json {
            what: "instruments",
            message: e.to_string(),
        })?;
    let venue = (!venue.is_empty()).then_some(venue);
    Ok(to_json(&agent::resolve_instrument(
        query,
        venue,
        timeframe,
        &instruments,
    )))
}

fn agent_plan_arg(plan_json: &str) -> Result<AgentPlan> {
    serde_json::from_str(plan_json).map_err(|e| ApiError::Json {
        what: "plan",
        message: e.to_string(),
    })
}

fn data_source(source_json: &str) -> Result<DataSource> {
    serde_json::from_str(source_json).map_err(|e| ApiError::Json {
        what: "data source",
        message: e.to_string(),
    })
}

/// Step 2 alone: pattern occurrences, regimes and forward returns for a plan.
pub fn agent_detect(plan_json: &str, bars: &BarInput<'_>) -> Result<String> {
    Ok(to_json(&agent::detect::detect(
        &agent_plan_arg(plan_json)?,
        bars,
    )?))
}

/// Step 3 alone: the plan's strategy, hash, backtest settings and Python script
/// (`options_json`: [`PipelineOptions`], for its costs).
pub fn agent_compile(plan_json: &str, source_json: &str, options_json: &str) -> Result<String> {
    let options: PipelineOptions = settings("pipeline options", options_json)?;
    Ok(to_json(&agent::compile::compile(
        &agent_plan_arg(plan_json)?,
        &data_source(source_json)?,
        &options.costs,
    )?))
}

/// Steps 2 to 6 of a plan on its bars (`source_json`: [`DataSource`], `options_json`:
/// [`PipelineOptions`]). Returns the [`agent::PipelineResult`].
pub fn agent_run(
    plan_json: &str,
    bars: &BarInput<'_>,
    source_json: &str,
    options_json: &str,
) -> Result<String> {
    let options: PipelineOptions = settings("pipeline options", options_json)?;
    Ok(to_json(&agent::run(
        &agent_plan_arg(plan_json)?,
        bars,
        &data_source(source_json)?,
        &options,
    )?))
}

/// Compiles an English alert rule (`default_timeframe` sizes spans written in time units when
/// the rule names no timeframe). Returns the [`AlertRule`] with its AST, explanation and the
/// bars a host should load (`history_bars`).
pub fn alert_compile(text: &str, default_timeframe: &str) -> Result<String> {
    let rule = alerts::compile(text, default_timeframe)?;
    let mut value = serde_json::to_value(&rule).map_err(|e| ApiError::Json {
        what: "alert rule",
        message: e.to_string(),
    })?;
    value["history_bars"] = alerts::history_bars(&rule).into();
    Ok(value.to_string())
}

/// Evaluates a compiled rule (`rule_json`, as [`alert_compile`] returned it; `history_bars` is
/// ignored) on bars. Empty `funding` / `open_interest` slices mean the bars carry none;
/// `trigger` is `edge` (default) or `every_bar`. Returns the [`alerts::Evaluation`].
#[allow(clippy::too_many_arguments)]
pub fn alert_evaluate(
    rule_json: &str,
    ts: &[i64],
    open: &[f64],
    high: &[f64],
    low: &[f64],
    close: &[f64],
    volume: &[f64],
    funding: &[f64],
    open_interest: &[f64],
    trigger: &str,
) -> Result<String> {
    let mut value: serde_json::Value =
        serde_json::from_str(rule_json).map_err(|e| ApiError::Json {
            what: "alert rule",
            message: e.to_string(),
        })?;
    if let Some(map) = value.as_object_mut() {
        map.remove("history_bars");
    }
    let rule: AlertRule = serde_json::from_value(value).map_err(|e| ApiError::Json {
        what: "alert rule",
        message: e.to_string(),
    })?;
    let trigger = match trigger {
        "" | "edge" => Trigger::Edge,
        "every_bar" => Trigger::EveryBar,
        other => {
            return Err(ApiError::Json {
                what: "trigger",
                message: format!("unknown trigger {other:?} (expected \"edge\" or \"every_bar\")"),
            });
        }
    };
    let bars = AlertBars {
        ts,
        open,
        high,
        low,
        close,
        volume,
        funding: (!funding.is_empty()).then_some(funding),
        open_interest: (!open_interest.is_empty()).then_some(open_interest),
    };
    Ok(to_json(&alerts::evaluate(&rule, &bars, trigger)?))
}

/// The portfolio risk report (`input_json`: a [`RiskInput`], `config_json`: a [`RiskConfig`]).
pub fn risk_report(input_json: &str, config_json: &str) -> Result<String> {
    let input: RiskInput = serde_json::from_str(input_json).map_err(|e| ApiError::Json {
        what: "risk input",
        message: e.to_string(),
    })?;
    let config: RiskConfig = settings("risk config", config_json)?;
    Ok(to_json(&risk::analyze(&input, &config)?))
}

/// The built-in stress scenarios.
pub fn risk_scenarios() -> String {
    to_json(&risk::scenarios())
}

fn json_arg<T: DeserializeOwned>(what: &'static str, json: &str) -> Result<T> {
    serde_json::from_str(json).map_err(|e| ApiError::Json {
        what,
        message: e.to_string(),
    })
}

fn module(bytes: &[u8], limits_json: &str) -> Result<SandboxModule> {
    let limits: Limits = settings("sandbox limits", limits_json)?;
    Ok(SandboxModule::load(bytes, limits)?)
}

fn module_params(m: &SandboxModule, params_json: &str) -> Result<ParamSet> {
    let mut params = crate::backtest::spec::param_defaults(&m.manifest().params);
    if !params_json.trim().is_empty() {
        let given: ParamSet = json_arg("parameters", params_json)?;
        params.extend(given);
    }
    Ok(params)
}

/// Loads and checks a marketplace module: its manifest, hash, size and exports.
pub fn sandbox_inspect(module_bytes: &[u8], limits_json: &str) -> Result<String> {
    Ok(to_json(&module(module_bytes, limits_json)?.info()))
}

/// Runs an indicator module (`params_json`: overrides of the manifest defaults).
pub fn sandbox_indicator(
    module_bytes: &[u8],
    params_json: &str,
    bars: &BarInput<'_>,
    limits_json: &str,
) -> Result<String> {
    let m = module(module_bytes, limits_json)?;
    let params = module_params(&m, params_json)?;
    Ok(to_json(&m.indicator(&params, bars)?))
}

/// Determinism and repaint audit of an indicator module.
pub fn sandbox_audit_indicator(
    module_bytes: &[u8],
    params_json: &str,
    bars: &BarInput<'_>,
    limits_json: &str,
) -> Result<String> {
    let m = module(module_bytes, limits_json)?;
    let params = module_params(&m, params_json)?;
    Ok(to_json(&m.audit_indicator(&params, bars)?))
}

/// Backtests a strategy module (`config_json`: a [`BacktestConfig`]).
pub fn sandbox_backtest(
    module_bytes: &[u8],
    params_json: &str,
    bars: &BarInput<'_>,
    config_json: &str,
    limits_json: &str,
) -> Result<String> {
    let m = module(module_bytes, limits_json)?;
    let params = module_params(&m, params_json)?;
    let config: BacktestConfig = settings("backtest config", config_json)?;
    Ok(to_json(&m.backtest_with_fuel(&params, bars, &config)?))
}

/// Runs the six checks on a strategy module (`config_json`: a [`ValidationConfig`]). The
/// report's `strategy_hash` is the module's SHA-256.
pub fn sandbox_validate(
    module_bytes: &[u8],
    bars: &BarInput<'_>,
    config_json: &str,
    limits_json: &str,
) -> Result<String> {
    let m = module(module_bytes, limits_json)?;
    if m.manifest().kind != crate::sandbox::ModuleKind::Strategy {
        return Err(SandboxError::Input("only strategy modules can be validated".into()).into());
    }
    let config: ValidationConfig = settings("validation config", config_json)?;
    Ok(to_json(&checks::validate_source(&m, bars, &config)?))
}

/// An author's reputation. `input_json`: `{"calls": [ResolvedCall], "last_activity_ts",
/// "now_ts"}`; `config_json`: a [`ReputationConfig`].
pub fn social_reputation(input_json: &str, config_json: &str) -> Result<String> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        calls: Vec<ResolvedCall>,
        last_activity_ts: i64,
        now_ts: i64,
    }
    let input: Input = json_arg("reputation input", input_json)?;
    let config: ReputationConfig = settings("reputation config", config_json)?;
    let rep = social::reputation(&input.calls, input.last_activity_ts, input.now_ts, &config)
        .map_err(ApiError::Social)?;
    Ok(to_json(&rep))
}

/// Leave-one-out Sharpe contributions of R multiples in resolution order (`null` where
/// undefined).
pub fn social_sharpe_contributions(r: &[f64]) -> String {
    to_json(&social::sharpe_contributions(r))
}

/// Screens a call before publication (`post_json`: a [`PostInput`], `config_json`: an
/// [`AnomalyConfig`]).
pub fn social_screen(post_json: &str, config_json: &str) -> Result<String> {
    let post: PostInput = json_arg("post", post_json)?;
    let config: AnomalyConfig = settings("screen config", config_json)?;
    Ok(to_json(
        &social::screen(&post, &config).map_err(ApiError::Social)?,
    ))
}

/// Performance of an account history (`points_json`: a list of [`TrackPoint`]).
pub fn track_record(points_json: &str) -> Result<String> {
    let points: Vec<TrackPoint> = json_arg("track points", points_json)?;
    Ok(to_json(
        &social::track_record(&points).map_err(ApiError::Social)?,
    ))
}

/// Reads a chart script: its name, settings, plots and alert conditions, and what to tell the
/// author about it. A script with mistakes is an answer, not an error.
pub fn script_check(source: &str) -> String {
    to_json(&script::compile(source).info())
}

/// The language of chart scripts as data, for an editor.
pub fn script_reference() -> String {
    to_json(&script::reference())
}

/// What a chart script draws. The series of its plots cross language boundaries as arrays, one
/// after the other in the order the summary names them.
#[derive(Debug, Clone, PartialEq)]
pub struct ScriptRun {
    /// Everything but the series, as JSON.
    pub summary: String,
    /// The number columns of all plots, each with a value for every bar.
    pub numbers: Vec<f64>,
    /// The colour columns of plots whose colour changes (`null` in the summary), `0xRRGGBBAA`.
    pub colors: Vec<u32>,
}

/// Runs a chart script over `bars` (`options_json`: a [`RunOptions`]).
pub fn script_run(source: &str, options_json: &str, bars: &ScriptBars<'_>) -> Result<ScriptRun> {
    let options: RunOptions = settings("script options", options_json)?;
    let ScriptBars {
        ts,
        open,
        high,
        low,
        close,
        volume,
    } = *bars;
    let columns = [
        ("open", open),
        ("high", high),
        ("low", low),
        ("close", close),
        ("volume", volume),
    ];
    for (name, column) in columns {
        if column.len() != ts.len() {
            return Err(ApiError::Script(format!(
                "{name} has {} values for {} bars",
                column.len(),
                ts.len()
            )));
        }
        if let Some(row) = column.iter().position(|x| !x.is_finite()) {
            return Err(ApiError::Script(format!(
                "{name} is not a number on bar {row}"
            )));
        }
    }
    if let Some(row) = ts.windows(2).position(|pair| pair[0] >= pair[1]) {
        return Err(ApiError::Script(format!(
            "bar {} does not open after the one before it",
            row + 1
        )));
    }
    let output = script::compile(source).run(bars, &options);
    let (mut numbers, mut colors) = (Vec::new(), Vec::new());
    for plot in &output.plots {
        numbers.extend(plot.numbers.iter().flatten());
        for paint in &plot.colors {
            if let Paint::Each(column) = paint {
                colors.extend(column);
            }
        }
    }
    Ok(ScriptRun {
        summary: output.summary().to_string(),
        numbers,
        colors,
    })
}

/// Converts epoch-millisecond times that crossed a JavaScript boundary as `f64`.
pub fn ts_from_f64(ts: &[f64]) -> Result<Vec<i64>> {
    ts.iter()
        .map(|&t| {
            // Exact integers up to 2^53 ms (year 287,396) survive the f64 round trip.
            if t.is_finite() && t.fract() == 0.0 && t.abs() <= 9_007_199_254_740_992.0 {
                Ok(t as i64)
            } else {
                Err(ApiError::Json {
                    what: "timestamps",
                    message: format!("{t} is not an integer millisecond time"),
                })
            }
        })
        .collect()
}

/// Splits a flat row-major `rows × cols` buffer into `rows` series (how trial matrices cross
/// the JavaScript boundary).
pub fn split_rows(flat: &[f64], rows: usize) -> Result<Vec<Vec<f64>>> {
    if rows == 0 || flat.len() % rows != 0 {
        return Err(ApiError::Json {
            what: "trial matrix",
            message: format!("{} values do not split into {rows} equal rows", flat.len()),
        });
    }
    Ok(flat
        .chunks(flat.len() / rows)
        .map(<[f64]>::to_vec)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    type Columns = (Vec<f64>, Vec<f64>, Vec<f64>, Vec<f64>, Vec<f64>, Vec<i64>);

    fn bars(n: usize) -> Columns {
        let mut rng = crate::rng::Xoshiro256::new(7);
        let mut price = 100.0;
        let (mut o, mut h, mut l, mut c, mut v, mut t) =
            (vec![], vec![], vec![], vec![], vec![], vec![]);
        for i in 0..n {
            let swing = if (i / 30) % 2 == 0 { 0.004 } else { -0.003 };
            let open = price;
            price *= 1.0 + swing + (rng.unit() - 0.5) * 0.01;
            o.push(open);
            c.push(price);
            h.push(open.max(price) * 1.002);
            l.push(open.min(price) * 0.998);
            v.push(1000.0);
            t.push(1_700_000_000_000 + i as i64 * 86_400_000);
        }
        (o, h, l, c, v, t)
    }

    fn ema() -> &'static str {
        spec::samples()[0].1
    }

    #[test]
    fn samples_carry_their_hash() {
        let samples: Value = serde_json::from_str(&strategy_samples()).unwrap();
        let list = samples.as_array().unwrap();
        assert_eq!(list.len(), 3);
        assert_eq!(list[0]["id"], "ema_cross");
        let hash = strategy_hash(&list[0]["spec"].to_string()).unwrap();
        assert_eq!(list[0]["strategy_hash"], hash.as_str());
        assert_eq!(hash, strategy_hash(ema()).unwrap());
        let info: Value = serde_json::from_str(&strategy_info(ema()).unwrap()).unwrap();
        assert_eq!(info["strategy_hash"], hash.as_str());
        assert_eq!(info["defaults"]["fast"], 12.0);
        assert!(info["grid_size"].as_u64().unwrap() > 100);
    }

    #[test]
    fn params_override_defaults_and_reject_unknown_names() {
        let spec = StrategySpec::from_json(ema()).unwrap();
        let p = resolve_params(&spec, r#"{"fast": 10}"#).unwrap();
        assert_eq!(p["fast"], 10.0);
        assert_eq!(p["slow"], 26.0);
        assert!(resolve_params(&spec, r#"{"nope": 1}"#).is_err());
        assert!(resolve_params(&spec, "[1]").is_err());
    }

    #[test]
    fn backtest_modes_and_settings() {
        let (o, h, l, c, v, t) = bars(400);
        let input = BarInput {
            open: &o,
            high: &h,
            low: &l,
            close: &c,
            volume: &v,
            ts_open_ms: Some(&t),
        };
        let out: Value =
            serde_json::from_str(&backtest(ema(), "", &input, "", Mode::Bars).unwrap()).unwrap();
        assert_eq!(out["mode"], "bars");
        assert_eq!(out["equity"].as_array().unwrap().len(), 400);
        assert!(!out["trades"].as_array().unwrap().is_empty());
        let vec: Value = serde_json::from_str(
            &backtest(
                ema(),
                "",
                &input,
                r#"{"initial_equity": 5000}"#,
                Mode::Vectorized,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(vec["mode"], "vectorized");
        assert_eq!(vec["equity"][0], 5000.0);
        assert!(backtest(ema(), "", &input, r#"{"bogus": 1}"#, Mode::Bars).is_err());
        assert!(Mode::parse("ticks").is_err());
    }

    #[test]
    fn vectorized_signals_match_the_event_runner_without_brackets() {
        // Without stops or targets, both runners trade the same signals at the same opens.
        let (o, h, l, c, v, _) = bars(300);
        let input = BarInput {
            open: &o,
            high: &h,
            low: &l,
            close: &c,
            volume: &v,
            ts_open_ms: None,
        };
        let mut spec: Value = serde_json::from_str(ema()).unwrap();
        spec.as_object_mut().unwrap().remove("stop");
        spec.as_object_mut().unwrap().remove("target");
        spec["params"].as_object_mut().unwrap().remove("stop_atr");
        let spec = spec.to_string();
        let a: Value =
            serde_json::from_str(&backtest(&spec, "", &input, "", Mode::Bars).unwrap()).unwrap();
        let b: Value =
            serde_json::from_str(&backtest(&spec, "", &input, "", Mode::Vectorized).unwrap())
                .unwrap();
        let ea = a["equity"].as_array().unwrap();
        let eb = b["equity"].as_array().unwrap();
        for (x, y) in ea.iter().zip(eb) {
            let (x, y) = (x.as_f64().unwrap(), y.as_f64().unwrap());
            assert!((x - y).abs() <= 1e-9 * x.abs(), "{x} vs {y}");
        }
        assert_eq!(
            a["trades"].as_array().unwrap().len(),
            b["trades"].as_array().unwrap().len()
        );
    }

    #[test]
    fn tick_backtest_returns_its_bars() {
        let n = 2000;
        // Minute-aligned start: 2,000 trades 15 s apart make exactly 500 one-minute bars.
        let ts: Vec<i64> = (0..n).map(|i| 1_699_999_980_000 + i * 15_000).collect();
        let mut rng = crate::rng::Xoshiro256::new(11);
        let mut p = 100.0;
        let price: Vec<f64> = (0..n)
            .map(|i| {
                let drift = if (i / 400) % 2 == 0 { 0.0006 } else { -0.0004 };
                p *= 1.0 + drift + (rng.unit() - 0.5) * 0.002;
                p
            })
            .collect();
        let size = vec![1.0; n as usize];
        let ticks = TickInput {
            ts_ms: &ts,
            price: &price,
            size: &size,
        };
        let out: Value = serde_json::from_str(
            &backtest_ticks(ema(), r#"{"fast": 6, "slow": 20}"#, &ticks, 60_000, "").unwrap(),
        )
        .unwrap();
        assert_eq!(out["mode"], "ticks");
        let bars = out["bars"]["close"].as_array().unwrap().len();
        assert_eq!(bars, 500);
        assert_eq!(out["equity"].as_array().unwrap().len(), bars);
    }

    #[test]
    fn standalone_checks_report_their_gate() {
        let mut rng = crate::rng::Xoshiro256::new(3);
        let trades: Vec<f64> = (0..60).map(|_| 0.01 + (rng.unit() - 0.5) * 0.02).collect();
        let mc: Value =
            serde_json::from_str(&monte_carlo(&trades, r#"{"paths": 500}"#).unwrap()).unwrap();
        assert_eq!(mc["passed"], true);
        assert_eq!(mc["paths"], 500);
        let returns: Vec<f64> = (0..200)
            .map(|_| 0.001 + (rng.unit() - 0.5) * 0.01)
            .collect();
        let dsr: Value =
            serde_json::from_str(&deflated_sharpe(&returns, 1, 0.0, 365.0, "").unwrap()).unwrap();
        assert!(dsr["passed"].is_boolean());
        let trials: Vec<Vec<f64>> = (0..8)
            .map(|_| (0..240).map(|_| (rng.unit() - 0.5) * 0.01).collect())
            .collect();
        let p: Value =
            serde_json::from_str(&pbo(&trials, r#"{"partitions": 8}"#).unwrap()).unwrap();
        assert!(p["pbo"].as_f64().unwrap() >= 0.0);
        let w: Value = serde_json::from_str(&walk_forward(&trials, 365.0, "").unwrap()).unwrap();
        assert!(w["windows"].is_array());
        assert!(monte_carlo(&trades, r#"{"paths": "many"}"#).is_err());
    }

    #[test]
    fn validation_config_fills_defaults_and_rejects_typos() {
        let full: Value =
            serde_json::from_str(&validation_config(r#"{"max_trials": 50}"#).unwrap()).unwrap();
        assert_eq!(full["max_trials"], 50);
        assert_eq!(full["monte_carlo"]["paths"], 10_000);
        assert_eq!(full["wfa"]["min_efficiency"], 0.6);
        assert_eq!(full["pbo"]["max_pbo"], 0.25);
        assert_eq!(full["dsr"]["min_deflated_sharpe"], 1.0);
        assert_eq!(full["sensitivity"]["max_drop"], 0.4);
        assert!(validation_config(r#"{"max_trails": 50}"#).is_err());
        assert!(validation_config(r#"{"wfa": {"min_eff": 0.5}}"#).is_err());
    }

    #[test]
    fn helpers_validate_their_input() {
        assert_eq!(ts_from_f64(&[1.0, 2.0]).unwrap(), vec![1, 2]);
        assert!(ts_from_f64(&[1.5]).is_err());
        assert!(ts_from_f64(&[f64::NAN]).is_err());
        assert_eq!(
            split_rows(&[1.0, 2.0, 3.0, 4.0], 2).unwrap(),
            vec![vec![1.0, 2.0], vec![3.0, 4.0]]
        );
        assert!(split_rows(&[1.0, 2.0, 3.0], 2).is_err());
        assert!(split_rows(&[], 0).is_err());
    }
}
