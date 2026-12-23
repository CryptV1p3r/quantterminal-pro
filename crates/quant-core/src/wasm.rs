//! wasm-bindgen exports for the browser and mobile build.
//!
//! Values cross the boundary as JSON text in the canonical wire format, so the browser runs the
//! exact validation code that the native conformance tests exercise. Indicator series cross as
//! `Float64Array`s. Backtests, the six validation checks and seasonals wrap [`crate::api`], so
//! they return the JSON the Python and Node bindings return.

use wasm_bindgen::prelude::*;

use crate::api::{self, Mode};
use crate::backtest::TickInput;
use crate::indicators::{self, BarInput, IndicatorOutput};
use crate::orderflow::{Trades, book::BookUpdates};
use crate::primitives::PrimitiveKind;
use crate::schema;
use crate::script::ScriptBars;
use crate::validation::validate_json;

/// Validates one primitive given as JSON. `primitive` is a type name (`NormalizedBar`) or a
/// table name (`normalized_bars`). Returns the issues as a JSON array; throws on decode errors.
#[wasm_bindgen(js_name = validatePrimitiveJson)]
pub fn validate_primitive_json(primitive: &str, json: &str) -> Result<String, JsError> {
    let kind = PrimitiveKind::parse(primitive).map_err(|e| JsError::new(&e.to_string()))?;
    let issues = validate_json(kind, json).map_err(|e| JsError::new(&e.to_string()))?;
    serde_json::to_string(&issues).map_err(|e| JsError::new(&e.to_string()))
}

/// The canonical DuckDB DDL, for DuckDB-WASM in the browser.
#[wasm_bindgen(js_name = canonicalDdl)]
pub fn canonical_ddl() -> String {
    schema::canonical_ddl()
}

/// The chart-indicator catalog as JSON: ids, names, categories, inputs, parameters with
/// defaults and ranges, and output names.
#[wasm_bindgen(js_name = indicatorCatalog)]
pub fn indicator_catalog() -> Result<String, JsError> {
    serde_json::to_string(indicators::catalog()).map_err(|e| JsError::new(&e.to_string()))
}

/// Series computed by [`compute_indicator`], one per catalog output.
#[wasm_bindgen]
#[derive(Debug)]
pub struct IndicatorResult {
    outputs: Vec<IndicatorOutput>,
}

#[wasm_bindgen]
impl IndicatorResult {
    /// Number of output series.
    #[wasm_bindgen(getter)]
    pub fn count(&self) -> usize {
        self.outputs.len()
    }

    /// Name of output `i` (`value`, `upper`, `signal`, ...).
    pub fn name(&self, i: usize) -> Option<String> {
        self.outputs.get(i).map(|o| o.name.to_owned())
    }

    /// Drawing offset of output `i` in bars (positive = to the right).
    pub fn offset(&self, i: usize) -> Option<i32> {
        self.outputs
            .get(i)
            .map(|o| i32::try_from(o.offset).unwrap_or(i32::MAX))
    }

    /// Values of output `i` as a `Float64Array` (`NaN` during warm-up).
    pub fn values(&self, i: usize) -> Option<Vec<f64>> {
        self.outputs.get(i).map(|o| o.values.clone())
    }
}

/// Computes catalog indicator `id` with `params_json` (a JSON object; `""` for defaults) on
/// bar columns. `ts_open_ms` (epoch milliseconds) is required only by anchored indicators.
#[wasm_bindgen(js_name = computeIndicator)]
#[allow(clippy::too_many_arguments)]
pub fn compute_indicator(
    id: &str,
    params_json: &str,
    open: &[f64],
    high: &[f64],
    low: &[f64],
    close: &[f64],
    volume: &[f64],
    ts_open_ms: Option<Vec<f64>>,
) -> Result<IndicatorResult, JsError> {
    let ts: Option<Vec<i64>> = ts_open_ms
        .as_deref()
        .map(api::ts_from_f64)
        .transpose()
        .map_err(js)?;
    let bars = BarInput {
        open,
        high,
        low,
        close,
        volume,
        ts_open_ms: ts.as_deref(),
    };
    let outputs = indicators::registry::compute_json(id, params_json, &bars)
        .map_err(|e| JsError::new(&e.to_string()))?;
    Ok(IndicatorResult { outputs })
}

/// Volume profile of bars (or trades with `high = low = price`) as JSON.
#[wasm_bindgen(js_name = volumeProfile)]
pub fn volume_profile_json(
    high: &[f64],
    low: &[f64],
    volume: &[f64],
    rows: usize,
    value_area: f64,
) -> Result<String, JsError> {
    let profile = indicators::volume_profile(high, low, volume, rows, value_area)
        .map_err(|e| JsError::new(&e.to_string()))?;
    serde_json::to_string(&profile).map_err(|e| JsError::new(&e.to_string()))
}

/// Running sum of aggressor-signed trade sizes.
#[wasm_bindgen(js_name = cumulativeVolumeDelta)]
pub fn cumulative_volume_delta(signed_sizes: &[f64]) -> Result<Vec<f64>, JsError> {
    indicators::cumulative_volume_delta(signed_sizes).map_err(|e| JsError::new(&e.to_string()))
}

fn js(error: impl std::fmt::Display) -> JsError {
    JsError::new(&error.to_string())
}

/// Bar columns as JavaScript passes them (`ts_open_ms` as `f64` epoch milliseconds).
struct Bars {
    ts: Option<Vec<i64>>,
}

impl Bars {
    fn new(ts_open_ms: Option<Vec<f64>>) -> Result<Self, JsError> {
        Ok(Self {
            ts: ts_open_ms
                .as_deref()
                .map(api::ts_from_f64)
                .transpose()
                .map_err(js)?,
        })
    }

    fn input<'a>(
        &'a self,
        open: &'a [f64],
        high: &'a [f64],
        low: &'a [f64],
        close: &'a [f64],
        volume: &'a [f64],
    ) -> BarInput<'a> {
        BarInput {
            open,
            high,
            low,
            close,
            volume,
            ts_open_ms: self.ts.as_deref(),
        }
    }
}

/// The sample strategies as JSON: `[{id, strategy_hash, spec}]`.
#[wasm_bindgen(js_name = strategySamples)]
pub fn strategy_samples() -> String {
    api::strategy_samples()
}

/// Checks a strategy specification: `{strategy_hash, canonical, defaults, grid_size}`.
#[wasm_bindgen(js_name = strategyInfo)]
pub fn strategy_info(spec_json: &str) -> Result<String, JsError> {
    api::strategy_info(spec_json).map_err(js)
}

/// Backtests a strategy specification on bar columns. `mode` is `bars` (event-driven, with
/// stops and targets) or `vectorized` (signals only).
#[wasm_bindgen(js_name = backtestStrategy)]
#[allow(clippy::too_many_arguments)]
pub fn backtest_strategy(
    spec_json: &str,
    params_json: &str,
    open: &[f64],
    high: &[f64],
    low: &[f64],
    close: &[f64],
    volume: &[f64],
    ts_open_ms: Option<Vec<f64>>,
    config_json: &str,
    mode: &str,
) -> Result<String, JsError> {
    let bars = Bars::new(ts_open_ms)?;
    let mode = Mode::parse(mode).map_err(js)?;
    api::backtest(
        spec_json,
        params_json,
        &bars.input(open, high, low, close, volume),
        config_json,
        mode,
    )
    .map_err(js)
}

/// Backtests a target-exposure series (one value in `[-1, 1]` per bar, `NaN` = flat).
#[wasm_bindgen(js_name = backtestTargets)]
#[allow(clippy::too_many_arguments)]
pub fn backtest_targets(
    open: &[f64],
    high: &[f64],
    low: &[f64],
    close: &[f64],
    volume: &[f64],
    ts_open_ms: Option<Vec<f64>>,
    targets: &[f64],
    config_json: &str,
) -> Result<String, JsError> {
    let bars = Bars::new(ts_open_ms)?;
    api::backtest_targets(
        &bars.input(open, high, low, close, volume),
        targets,
        config_json,
    )
    .map_err(js)
}

/// Aggregates trades into `timeframe_ms` bars and backtests a specification trade by trade.
#[wasm_bindgen(js_name = backtestTicks)]
pub fn backtest_ticks(
    spec_json: &str,
    params_json: &str,
    ts_ms: &[f64],
    price: &[f64],
    size: &[f64],
    timeframe_ms: f64,
    config_json: &str,
) -> Result<String, JsError> {
    let ts = api::ts_from_f64(ts_ms).map_err(js)?;
    let timeframe = api::ts_from_f64(&[timeframe_ms]).map_err(js)?[0];
    let ticks = TickInput {
        ts_ms: &ts,
        price,
        size,
    };
    api::backtest_ticks(spec_json, params_json, &ticks, timeframe, config_json).map_err(js)
}

/// The full validation settings with defaults filled in (rejects unknown fields).
#[wasm_bindgen(js_name = validationConfig)]
pub fn validation_config(config_json: &str) -> Result<String, JsError> {
    api::validation_config(config_json).map_err(js)
}

/// Runs the six validation checks on a specification: the full report as JSON.
#[wasm_bindgen(js_name = validateStrategy)]
#[allow(clippy::too_many_arguments)]
pub fn validate_strategy(
    spec_json: &str,
    open: &[f64],
    high: &[f64],
    low: &[f64],
    close: &[f64],
    volume: &[f64],
    ts_open_ms: Option<Vec<f64>>,
    config_json: &str,
) -> Result<String, JsError> {
    let bars = Bars::new(ts_open_ms)?;
    api::validate(
        spec_json,
        &bars.input(open, high, low, close, volume),
        config_json,
    )
    .map_err(js)
}

/// Walk-forward analysis of `rows` trial return series given row-major in `trials`.
#[wasm_bindgen(js_name = walkForward)]
pub fn walk_forward(
    trials: &[f64],
    rows: usize,
    periods_per_year: f64,
    config_json: &str,
) -> Result<String, JsError> {
    let trials = api::split_rows(trials, rows).map_err(js)?;
    api::walk_forward(&trials, periods_per_year, config_json).map_err(js)
}

/// Probability of backtest overfitting (CSCV) of `rows` trial return series (row-major).
#[wasm_bindgen(js_name = probabilityOfOverfitting)]
pub fn probability_of_overfitting(
    trials: &[f64],
    rows: usize,
    config_json: &str,
) -> Result<String, JsError> {
    let trials = api::split_rows(trials, rows).map_err(js)?;
    api::pbo(&trials, config_json).map_err(js)
}

/// Deflated Sharpe ratio of `returns`.
#[wasm_bindgen(js_name = deflatedSharpe)]
pub fn deflated_sharpe(
    returns: &[f64],
    trials: usize,
    trial_sharpe_variance: f64,
    periods_per_year: f64,
    config_json: &str,
) -> Result<String, JsError> {
    api::deflated_sharpe(
        returns,
        trials,
        trial_sharpe_variance,
        periods_per_year,
        config_json,
    )
    .map_err(js)
}

/// Monte Carlo resampling of per-trade returns on equity.
#[wasm_bindgen(js_name = monteCarlo)]
pub fn monte_carlo(trade_returns: &[f64], config_json: &str) -> Result<String, JsError> {
    api::monte_carlo(trade_returns, config_json).map_err(js)
}

/// Year × month returns and weekday statistics of a close series.
#[wasm_bindgen(js_name = seasonals)]
pub fn seasonals(ts_open_ms: &[f64], close: &[f64]) -> Result<String, JsError> {
    let ts = api::ts_from_f64(ts_open_ms).map_err(js)?;
    api::seasonals(&ts, close).map_err(js)
}

fn trades<'a>(ts: &'a [f64], price: &'a [f64], size: &'a [f64], side: &'a [f64]) -> Trades<'a> {
    Trades {
        ts_ms: ts,
        price,
        size,
        side,
    }
}

fn book<'a>(
    ts: &'a [f64],
    side: &'a [f64],
    price: &'a [f64],
    size: &'a [f64],
    snapshot: &'a [f64],
) -> BookUpdates<'a> {
    BookUpdates {
        ts_ms: ts,
        side,
        price,
        size,
        snapshot,
    }
}

/// Signs trades (Lee-Ready quote rule, tick test fallback; `bid`/`ask` may be empty):
/// `{side, rule}`.
#[wasm_bindgen(js_name = classifyTrades)]
pub fn classify_trades(price: &[f64], bid: &[f64], ask: &[f64]) -> Result<String, JsError> {
    api::classify_trades(price, bid, ask).map_err(js)
}

/// Best bid and ask prevailing just before each trade: `{bid, ask}`.
#[wasm_bindgen(js_name = prevailingQuotes)]
#[allow(clippy::too_many_arguments)]
pub fn prevailing_quotes(
    book_ts: &[f64],
    book_side: &[f64],
    book_price: &[f64],
    book_size: &[f64],
    book_snapshot: &[f64],
    tick_size: f64,
    trade_ts: &[f64],
) -> Result<String, JsError> {
    let updates = book(book_ts, book_side, book_price, book_size, book_snapshot);
    api::prevailing_quotes(updates, tick_size, trade_ts).map_err(js)
}

/// The best `depth` levels of the book at each time in `at_ms`.
#[wasm_bindgen(js_name = bookSnapshots)]
#[allow(clippy::too_many_arguments)]
pub fn book_snapshots(
    book_ts: &[f64],
    book_side: &[f64],
    book_price: &[f64],
    book_size: &[f64],
    book_snapshot: &[f64],
    tick_size: f64,
    at_ms: &[f64],
    depth: usize,
) -> Result<String, JsError> {
    let updates = book(book_ts, book_side, book_price, book_size, book_snapshot);
    api::book_snapshots(updates, tick_size, at_ms, depth).map_err(js)
}

/// Footprint bars with imbalances and stacked imbalance zones.
#[wasm_bindgen]
pub fn footprint(
    ts: &[f64],
    price: &[f64],
    size: &[f64],
    side: &[f64],
    tick_size: f64,
    config_json: &str,
) -> Result<String, JsError> {
    api::footprint(&trades(ts, price, size, side), tick_size, config_json).map_err(js)
}

/// Volume profile of trades on the tick grid, split by aggressor.
#[wasm_bindgen(js_name = tradeProfile)]
#[allow(clippy::too_many_arguments)]
pub fn trade_profile(
    ts: &[f64],
    price: &[f64],
    size: &[f64],
    side: &[f64],
    tick_size: f64,
    row_ticks: f64,
    value_area: f64,
) -> Result<String, JsError> {
    let row_ticks = api::ts_from_f64(&[row_ticks]).map_err(js)?[0];
    api::trade_profile(
        &trades(ts, price, size, side),
        tick_size,
        row_ticks,
        value_area,
    )
    .map_err(js)
}

/// Cumulative volume delta candles.
#[wasm_bindgen(js_name = deltaBars)]
pub fn delta_bars(
    ts: &[f64],
    price: &[f64],
    size: &[f64],
    side: &[f64],
    timeframe_ms: f64,
    reset_ms: &[f64],
) -> Result<String, JsError> {
    let timeframe = api::ts_from_f64(&[timeframe_ms]).map_err(js)?[0];
    api::delta_bars(&trades(ts, price, size, side), timeframe, reset_ms).map_err(js)
}

/// Iceberg orders from book updates and trades.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn icebergs(
    book_ts: &[f64],
    book_side: &[f64],
    book_price: &[f64],
    book_size: &[f64],
    book_snapshot: &[f64],
    ts: &[f64],
    price: &[f64],
    size: &[f64],
    side: &[f64],
    tick_size: f64,
    config_json: &str,
) -> Result<String, JsError> {
    let updates = book(book_ts, book_side, book_price, book_size, book_snapshot);
    api::icebergs(
        updates,
        &trades(ts, price, size, side),
        tick_size,
        config_json,
    )
    .map_err(js)
}

/// Absorption events in trades.
#[wasm_bindgen]
pub fn absorption(
    ts: &[f64],
    price: &[f64],
    size: &[f64],
    side: &[f64],
    tick_size: f64,
    config_json: &str,
) -> Result<String, JsError> {
    api::absorption(&trades(ts, price, size, side), tick_size, config_json).map_err(js)
}

/// Default footprint, DOM and session settings.
#[wasm_bindgen(js_name = orderflowDefaults)]
pub fn orderflow_defaults() -> String {
    api::orderflow_defaults()
}

/// Session VWAP, bands, initial balance, profiles and events.
#[wasm_bindgen(js_name = sessionAnalytics)]
#[allow(clippy::too_many_arguments)]
pub fn session_analytics(
    ts_open_ms: &[f64],
    high: &[f64],
    low: &[f64],
    close: &[f64],
    volume: &[f64],
    windows_json: &str,
    config_json: &str,
) -> Result<String, JsError> {
    let ts = api::ts_from_f64(ts_open_ms).map_err(js)?;
    api::session_analytics(&ts, high, low, close, volume, windows_json, config_json).map_err(js)
}

/// Compiles an English screener query to a DuckDB plan.
#[wasm_bindgen(js_name = screenerCompile)]
pub fn screener_compile(query: &str, options_json: &str) -> Result<String, JsError> {
    api::screener_compile(query, options_json).map_err(js)
}

/// Parses a chart-to-backtest request against the chart context.
#[wasm_bindgen(js_name = agentPlan)]
pub fn agent_plan(request: &str, context_json: &str) -> Result<String, JsError> {
    api::agent_plan(request, context_json).map_err(js)
}

/// The lake instrument a request's symbol stands for, or `null`.
#[wasm_bindgen(js_name = agentResolve)]
pub fn agent_resolve(
    query: &str,
    venue: &str,
    timeframe: &str,
    instruments_json: &str,
) -> Result<String, JsError> {
    api::agent_resolve(query, venue, timeframe, instruments_json).map_err(js)
}

/// Runs steps 2 to 6 of a chart-to-backtest plan on its bars.
#[wasm_bindgen(js_name = agentRun)]
#[allow(clippy::too_many_arguments)]
pub fn agent_run(
    plan_json: &str,
    open: &[f64],
    high: &[f64],
    low: &[f64],
    close: &[f64],
    volume: &[f64],
    ts_open_ms: Vec<f64>,
    source_json: &str,
    options_json: &str,
) -> Result<String, JsError> {
    let bars = Bars::new(Some(ts_open_ms))?;
    api::agent_run(
        plan_json,
        &bars.input(open, high, low, close, volume),
        source_json,
        options_json,
    )
    .map_err(js)
}

/// Compiles an English alert rule to its expression tree.
#[wasm_bindgen(js_name = alertCompile)]
pub fn alert_compile(text: &str, default_timeframe: &str) -> Result<String, JsError> {
    api::alert_compile(text, default_timeframe).map_err(js)
}

/// Evaluates a compiled alert rule on bars (empty funding / open interest: not carried).
#[wasm_bindgen(js_name = alertEvaluate)]
#[allow(clippy::too_many_arguments)]
pub fn alert_evaluate(
    rule_json: &str,
    ts_open_ms: &[f64],
    open: &[f64],
    high: &[f64],
    low: &[f64],
    close: &[f64],
    volume: &[f64],
    funding: &[f64],
    open_interest: &[f64],
    trigger: &str,
) -> Result<String, JsError> {
    let ts = api::ts_from_f64(ts_open_ms).map_err(js)?;
    api::alert_evaluate(
        rule_json,
        &ts,
        open,
        high,
        low,
        close,
        volume,
        funding,
        open_interest,
        trigger,
    )
    .map_err(js)
}

/// The portfolio risk report.
#[wasm_bindgen(js_name = riskReport)]
pub fn risk_report(input_json: &str, config_json: &str) -> Result<String, JsError> {
    api::risk_report(input_json, config_json).map_err(js)
}

/// The built-in stress scenarios.
#[wasm_bindgen(js_name = riskScenarios)]
pub fn risk_scenarios() -> String {
    api::risk_scenarios()
}

/// Reads a chart script: settings, plots, alert conditions and diagnostics.
#[wasm_bindgen(js_name = scriptCheck)]
pub fn script_check(source: &str) -> String {
    api::script_check(source)
}

/// The language of chart scripts: functions, variables and constants with their help.
#[wasm_bindgen(js_name = scriptReference)]
pub fn script_reference() -> String {
    api::script_reference()
}

/// What a chart script draws, see [`script_run`].
#[wasm_bindgen]
#[derive(Debug)]
pub struct ScriptRun {
    run: api::ScriptRun,
}

#[wasm_bindgen]
impl ScriptRun {
    /// Everything but the series of the plots, as JSON.
    #[wasm_bindgen(getter)]
    pub fn summary(&self) -> String {
        self.run.summary.clone()
    }

    /// The number columns of all plots, one after the other.
    #[wasm_bindgen(getter)]
    pub fn numbers(&self) -> Vec<f64> {
        self.run.numbers.clone()
    }

    /// The colour columns, one after the other, `0xRRGGBBAA`.
    #[wasm_bindgen(getter)]
    pub fn colors(&self) -> Vec<u32> {
        self.run.colors.clone()
    }
}

/// Runs a chart script over bars.
#[wasm_bindgen(js_name = scriptRun)]
#[allow(clippy::too_many_arguments)]
pub fn script_run(
    source: &str,
    options_json: &str,
    ts_open_ms: &[f64],
    open: &[f64],
    high: &[f64],
    low: &[f64],
    close: &[f64],
    volume: &[f64],
) -> Result<ScriptRun, JsError> {
    let ts = api::ts_from_f64(ts_open_ms).map_err(js)?;
    let bars = ScriptBars {
        ts: &ts,
        open,
        high,
        low,
        close,
        volume,
    };
    let run = api::script_run(source, options_json, &bars).map_err(js)?;
    Ok(ScriptRun { run })
}

/// Loads and checks a marketplace module (manifest, hash, size, exports).
#[wasm_bindgen(js_name = sandboxInspect)]
pub fn sandbox_inspect(module: &[u8], limits_json: &str) -> Result<String, JsError> {
    api::sandbox_inspect(module, limits_json).map_err(js)
}

/// Runs an indicator module on bars.
#[wasm_bindgen(js_name = sandboxIndicator)]
#[allow(clippy::too_many_arguments)]
pub fn sandbox_indicator(
    module: &[u8],
    params_json: &str,
    open: &[f64],
    high: &[f64],
    low: &[f64],
    close: &[f64],
    volume: &[f64],
    limits_json: &str,
) -> Result<String, JsError> {
    let bars = Bars::new(None)?;
    api::sandbox_indicator(
        module,
        params_json,
        &bars.input(open, high, low, close, volume),
        limits_json,
    )
    .map_err(js)
}

/// Determinism and repaint audit of an indicator module.
#[wasm_bindgen(js_name = sandboxAuditIndicator)]
#[allow(clippy::too_many_arguments)]
pub fn sandbox_audit_indicator(
    module: &[u8],
    params_json: &str,
    open: &[f64],
    high: &[f64],
    low: &[f64],
    close: &[f64],
    volume: &[f64],
    limits_json: &str,
) -> Result<String, JsError> {
    let bars = Bars::new(None)?;
    api::sandbox_audit_indicator(
        module,
        params_json,
        &bars.input(open, high, low, close, volume),
        limits_json,
    )
    .map_err(js)
}

/// Backtests a strategy module.
#[wasm_bindgen(js_name = sandboxBacktest)]
#[allow(clippy::too_many_arguments)]
pub fn sandbox_backtest(
    module: &[u8],
    params_json: &str,
    open: &[f64],
    high: &[f64],
    low: &[f64],
    close: &[f64],
    volume: &[f64],
    ts_open_ms: Option<Vec<f64>>,
    config_json: &str,
    limits_json: &str,
) -> Result<String, JsError> {
    let bars = Bars::new(ts_open_ms)?;
    api::sandbox_backtest(
        module,
        params_json,
        &bars.input(open, high, low, close, volume),
        config_json,
        limits_json,
    )
    .map_err(js)
}

/// Runs the six checks on a strategy module.
#[wasm_bindgen(js_name = sandboxValidate)]
#[allow(clippy::too_many_arguments)]
pub fn sandbox_validate(
    module: &[u8],
    open: &[f64],
    high: &[f64],
    low: &[f64],
    close: &[f64],
    volume: &[f64],
    ts_open_ms: Option<Vec<f64>>,
    config_json: &str,
    limits_json: &str,
) -> Result<String, JsError> {
    let bars = Bars::new(ts_open_ms)?;
    api::sandbox_validate(
        module,
        &bars.input(open, high, low, close, volume),
        config_json,
        limits_json,
    )
    .map_err(js)
}

/// An author's reputation from resolved calls.
#[wasm_bindgen(js_name = socialReputation)]
pub fn social_reputation(input_json: &str, config_json: &str) -> Result<String, JsError> {
    api::social_reputation(input_json, config_json).map_err(js)
}

/// Leave-one-out Sharpe contributions of R multiples.
#[wasm_bindgen(js_name = socialSharpeContributions)]
pub fn social_sharpe_contributions(r: &[f64]) -> String {
    api::social_sharpe_contributions(r)
}

/// Screens a call for spam and pump-and-dump patterns before publication.
#[wasm_bindgen(js_name = socialScreen)]
pub fn social_screen(post_json: &str, config_json: &str) -> Result<String, JsError> {
    api::social_screen(post_json, config_json).map_err(js)
}

/// Performance of an account history.
#[wasm_bindgen(js_name = trackRecord)]
pub fn track_record(points_json: &str) -> Result<String, JsError> {
    api::track_record(points_json).map_err(js)
}
