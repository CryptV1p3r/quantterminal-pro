//! Node.js bindings of `quant-core` (N-API through napi-rs), wrapped by
//! `@quantterminal/quant-node`. The surface matches the WebAssembly build so Node services run
//! the exact indicator code the chart runs: catalog and values cross as JSON text, series as
//! `Float64Array`s read in place. Backtests, the six validation checks and seasonals wrap
//! `quant_core::api` and return the JSON the WASM and Python builds return.

use napi::bindgen_prelude::{Float64Array, Float64ArraySlice, Uint8ArraySlice, Uint32Array};
use napi::{Error, Result};
use napi_derive::napi;
use quant_core::api::{self, Mode};
use quant_core::backtest::TickInput;
use quant_core::indicators::{self, BarInput};
use quant_core::orderflow::{Trades, book::BookUpdates};
use quant_core::primitives::PrimitiveKind;
use quant_core::schema;
use quant_core::script::ScriptBars;
use quant_core::validation::validate_json;

fn reason(error: impl std::fmt::Display) -> Error {
    Error::from_reason(error.to_string())
}

/// One computed series.
#[napi(object)]
pub struct IndicatorSeries {
    /// Output name (`value`, `upper`, `signal`, ...).
    pub name: String,
    /// Bars to shift when drawing: positive to the right, negative to the left.
    pub offset: i32,
    /// One value per bar; `NaN` during warm-up.
    pub values: Float64Array,
}

impl std::fmt::Debug for IndicatorSeries {
    // `Float64Array` has no `Debug`; the length says enough.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("IndicatorSeries")
            .field("name", &self.name)
            .field("offset", &self.offset)
            .field("len", &self.values.len())
            .finish()
    }
}

/// The chart-indicator catalog as JSON.
#[napi]
pub fn indicator_catalog() -> Result<String> {
    serde_json::to_string(indicators::catalog()).map_err(reason)
}

/// Epoch milliseconds given as JS numbers: exact integers only (up to 2^53).
fn epoch_ms(values: &[f64]) -> Result<Vec<i64>> {
    values
        .iter()
        .map(|&t| {
            if t.is_finite() && t.fract() == 0.0 && t.abs() <= 9_007_199_254_740_992.0 {
                Ok(t as i64)
            } else {
                Err(reason(format!("ts_open_ms value {t} is not an integer")))
            }
        })
        .collect()
}

/// Computes catalog indicator `id` with `params_json` (a JSON object; `""` for defaults) on
/// bar columns. `ts_open_ms` (epoch milliseconds) is required only by anchored indicators.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn compute_indicator(
    id: String,
    params_json: String,
    open: Float64ArraySlice,
    high: Float64ArraySlice,
    low: Float64ArraySlice,
    close: Float64ArraySlice,
    volume: Float64ArraySlice,
    ts_open_ms: Option<Float64ArraySlice>,
) -> Result<Vec<IndicatorSeries>> {
    let ts = ts_open_ms.as_deref().map(epoch_ms).transpose()?;
    let bars = BarInput {
        open: &open,
        high: &high,
        low: &low,
        close: &close,
        volume: &volume,
        ts_open_ms: ts.as_deref(),
    };
    let outputs = indicators::registry::compute_json(&id, &params_json, &bars).map_err(reason)?;
    outputs
        .into_iter()
        .map(|output| {
            Ok(IndicatorSeries {
                name: output.name.to_owned(),
                offset: i32::try_from(output.offset).map_err(reason)?,
                values: Float64Array::new(output.values),
            })
        })
        .collect()
}

/// Volume profile of bars (or trades with `high = low = price`) as JSON.
#[napi]
pub fn volume_profile(
    high: Float64ArraySlice,
    low: Float64ArraySlice,
    volume: Float64ArraySlice,
    rows: u32,
    value_area: f64,
) -> Result<String> {
    let rows = usize::try_from(rows).map_err(reason)?;
    let profile =
        indicators::volume_profile(&high, &low, &volume, rows, value_area).map_err(reason)?;
    serde_json::to_string(&profile).map_err(reason)
}

/// Running sum of aggressor-signed trade sizes (`+` buys, `-` sells).
#[napi]
pub fn cumulative_volume_delta(signed_sizes: Float64ArraySlice) -> Result<Float64Array> {
    let cvd = indicators::cumulative_volume_delta(&signed_sizes).map_err(reason)?;
    Ok(Float64Array::new(cvd))
}

/// Validation issues of one primitive given as JSON (`primitive` is a type or table name), as
/// a JSON array of `{code, field}`. Throws on decode errors.
#[napi]
pub fn validate_primitive_json(primitive: String, json: String) -> Result<String> {
    let kind = PrimitiveKind::parse(&primitive).map_err(reason)?;
    let issues = validate_json(kind, &json).map_err(reason)?;
    serde_json::to_string(&issues).map_err(reason)
}

/// The canonical DuckDB DDL.
#[napi]
pub fn canonical_ddl() -> String {
    schema::canonical_ddl()
}

fn bars<'a>(
    open: &'a [f64],
    high: &'a [f64],
    low: &'a [f64],
    close: &'a [f64],
    volume: &'a [f64],
    ts: Option<&'a [i64]>,
) -> BarInput<'a> {
    BarInput {
        open,
        high,
        low,
        close,
        volume,
        ts_open_ms: ts,
    }
}

/// The sample strategies as JSON: `[{id, strategy_hash, spec}]`.
#[napi]
pub fn strategy_samples() -> String {
    api::strategy_samples()
}

/// Checks a strategy specification: `{strategy_hash, canonical, defaults, grid_size}`.
#[napi]
pub fn strategy_info(spec_json: String) -> Result<String> {
    api::strategy_info(&spec_json).map_err(reason)
}

/// Backtests a specification on bar columns; `mode` is `bars` or `vectorized`.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn backtest_strategy(
    spec_json: String,
    params_json: String,
    open: Float64ArraySlice,
    high: Float64ArraySlice,
    low: Float64ArraySlice,
    close: Float64ArraySlice,
    volume: Float64ArraySlice,
    ts_open_ms: Option<Float64ArraySlice>,
    config_json: String,
    mode: String,
) -> Result<String> {
    let ts = ts_open_ms.as_deref().map(epoch_ms).transpose()?;
    let mode = Mode::parse(&mode).map_err(reason)?;
    api::backtest(
        &spec_json,
        &params_json,
        &bars(&open, &high, &low, &close, &volume, ts.as_deref()),
        &config_json,
        mode,
    )
    .map_err(reason)
}

/// Backtests a target-exposure series (one value per bar in `[-1, 1]`, `NaN` = flat).
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn backtest_targets(
    open: Float64ArraySlice,
    high: Float64ArraySlice,
    low: Float64ArraySlice,
    close: Float64ArraySlice,
    volume: Float64ArraySlice,
    ts_open_ms: Option<Float64ArraySlice>,
    targets: Float64ArraySlice,
    config_json: String,
) -> Result<String> {
    let ts = ts_open_ms.as_deref().map(epoch_ms).transpose()?;
    api::backtest_targets(
        &bars(&open, &high, &low, &close, &volume, ts.as_deref()),
        &targets,
        &config_json,
    )
    .map_err(reason)
}

/// Aggregates trades into `timeframe_ms` bars and backtests a specification trade by trade.
#[napi]
pub fn backtest_ticks(
    spec_json: String,
    params_json: String,
    ts_ms: Float64ArraySlice,
    price: Float64ArraySlice,
    size: Float64ArraySlice,
    timeframe_ms: f64,
    config_json: String,
) -> Result<String> {
    let ts = epoch_ms(&ts_ms)?;
    let timeframe = epoch_ms(&[timeframe_ms])?[0];
    let ticks = TickInput {
        ts_ms: &ts,
        price: &price,
        size: &size,
    };
    api::backtest_ticks(&spec_json, &params_json, &ticks, timeframe, &config_json).map_err(reason)
}

/// The full validation settings with defaults filled in (rejects unknown fields).
#[napi]
pub fn validation_config(config_json: String) -> Result<String> {
    api::validation_config(&config_json).map_err(reason)
}

/// Runs the six graduation checks on a specification: the report as JSON.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn validate_strategy(
    spec_json: String,
    open: Float64ArraySlice,
    high: Float64ArraySlice,
    low: Float64ArraySlice,
    close: Float64ArraySlice,
    volume: Float64ArraySlice,
    ts_open_ms: Option<Float64ArraySlice>,
    config_json: String,
) -> Result<String> {
    let ts = ts_open_ms.as_deref().map(epoch_ms).transpose()?;
    api::validate(
        &spec_json,
        &bars(&open, &high, &low, &close, &volume, ts.as_deref()),
        &config_json,
    )
    .map_err(reason)
}

/// Walk-forward analysis of `rows` trial return series given row-major in `trials`.
#[napi]
pub fn walk_forward(
    trials: Float64ArraySlice,
    rows: u32,
    periods_per_year: f64,
    config_json: String,
) -> Result<String> {
    let trials = api::split_rows(&trials, rows as usize).map_err(reason)?;
    api::walk_forward(&trials, periods_per_year, &config_json).map_err(reason)
}

/// Probability of backtest overfitting (CSCV) of `rows` trial return series (row-major).
#[napi]
pub fn probability_of_overfitting(
    trials: Float64ArraySlice,
    rows: u32,
    config_json: String,
) -> Result<String> {
    let trials = api::split_rows(&trials, rows as usize).map_err(reason)?;
    api::pbo(&trials, &config_json).map_err(reason)
}

/// Deflated Sharpe ratio of `returns`.
#[napi]
pub fn deflated_sharpe(
    returns: Float64ArraySlice,
    trials: u32,
    trial_sharpe_variance: f64,
    periods_per_year: f64,
    config_json: String,
) -> Result<String> {
    api::deflated_sharpe(
        &returns,
        trials as usize,
        trial_sharpe_variance,
        periods_per_year,
        &config_json,
    )
    .map_err(reason)
}

/// Monte Carlo resampling of per-trade returns on equity.
#[napi]
pub fn monte_carlo(trade_returns: Float64ArraySlice, config_json: String) -> Result<String> {
    api::monte_carlo(&trade_returns, &config_json).map_err(reason)
}

/// Year × month returns and weekday statistics of a close series.
#[napi]
pub fn seasonals(ts_open_ms: Float64ArraySlice, close: Float64ArraySlice) -> Result<String> {
    let ts = epoch_ms(&ts_open_ms)?;
    api::seasonals(&ts, &close).map_err(reason)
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

fn whole(name: &str, value: f64) -> Result<i64> {
    if value.is_finite() && value.fract() == 0.0 && value.abs() <= 9_007_199_254_740_992.0 {
        Ok(value as i64)
    } else {
        Err(reason(format!(
            "{name} must be a whole number, got {value}"
        )))
    }
}

/// Signs trades (Lee-Ready quote rule, tick test fallback): `{side, rule}`.
#[napi]
pub fn classify_trades(
    price: Float64ArraySlice,
    bid: Float64ArraySlice,
    ask: Float64ArraySlice,
) -> Result<String> {
    api::classify_trades(&price, &bid, &ask).map_err(reason)
}

/// Best bid and ask prevailing just before each trade: `{bid, ask}`.
#[napi]
pub fn prevailing_quotes(
    book_ts: Float64ArraySlice,
    book_side: Float64ArraySlice,
    book_price: Float64ArraySlice,
    book_size: Float64ArraySlice,
    book_snapshot: Float64ArraySlice,
    tick_size: f64,
    trade_ts: Float64ArraySlice,
) -> Result<String> {
    let updates = book(
        &book_ts,
        &book_side,
        &book_price,
        &book_size,
        &book_snapshot,
    );
    api::prevailing_quotes(updates, tick_size, &trade_ts).map_err(reason)
}

/// The best `depth` levels of the book at each time in `at_ms`.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn book_snapshots(
    book_ts: Float64ArraySlice,
    book_side: Float64ArraySlice,
    book_price: Float64ArraySlice,
    book_size: Float64ArraySlice,
    book_snapshot: Float64ArraySlice,
    tick_size: f64,
    at_ms: Float64ArraySlice,
    depth: u32,
) -> Result<String> {
    let updates = book(
        &book_ts,
        &book_side,
        &book_price,
        &book_size,
        &book_snapshot,
    );
    api::book_snapshots(updates, tick_size, &at_ms, depth as usize).map_err(reason)
}

/// Footprint bars with imbalances and stacked imbalance zones.
#[napi]
pub fn footprint(
    ts: Float64ArraySlice,
    price: Float64ArraySlice,
    size: Float64ArraySlice,
    side: Float64ArraySlice,
    tick_size: f64,
    config_json: String,
) -> Result<String> {
    api::footprint(&trades(&ts, &price, &size, &side), tick_size, &config_json).map_err(reason)
}

/// Volume profile of trades on the tick grid, split by aggressor.
#[napi]
pub fn trade_profile(
    ts: Float64ArraySlice,
    price: Float64ArraySlice,
    size: Float64ArraySlice,
    side: Float64ArraySlice,
    tick_size: f64,
    row_ticks: f64,
    value_area: f64,
) -> Result<String> {
    let row_ticks = whole("row_ticks", row_ticks)?;
    api::trade_profile(
        &trades(&ts, &price, &size, &side),
        tick_size,
        row_ticks,
        value_area,
    )
    .map_err(reason)
}

/// Cumulative volume delta candles.
#[napi]
pub fn delta_bars(
    ts: Float64ArraySlice,
    price: Float64ArraySlice,
    size: Float64ArraySlice,
    side: Float64ArraySlice,
    timeframe_ms: f64,
    reset_ms: Float64ArraySlice,
) -> Result<String> {
    let timeframe = whole("timeframe_ms", timeframe_ms)?;
    api::delta_bars(&trades(&ts, &price, &size, &side), timeframe, &reset_ms).map_err(reason)
}

/// Iceberg orders from book updates and trades.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn icebergs(
    book_ts: Float64ArraySlice,
    book_side: Float64ArraySlice,
    book_price: Float64ArraySlice,
    book_size: Float64ArraySlice,
    book_snapshot: Float64ArraySlice,
    ts: Float64ArraySlice,
    price: Float64ArraySlice,
    size: Float64ArraySlice,
    side: Float64ArraySlice,
    tick_size: f64,
    config_json: String,
) -> Result<String> {
    let updates = book(
        &book_ts,
        &book_side,
        &book_price,
        &book_size,
        &book_snapshot,
    );
    api::icebergs(
        updates,
        &trades(&ts, &price, &size, &side),
        tick_size,
        &config_json,
    )
    .map_err(reason)
}

/// Absorption events in trades.
#[napi]
pub fn absorption(
    ts: Float64ArraySlice,
    price: Float64ArraySlice,
    size: Float64ArraySlice,
    side: Float64ArraySlice,
    tick_size: f64,
    config_json: String,
) -> Result<String> {
    api::absorption(&trades(&ts, &price, &size, &side), tick_size, &config_json).map_err(reason)
}

/// Default footprint, DOM and session settings.
#[napi]
pub fn orderflow_defaults() -> String {
    api::orderflow_defaults()
}

/// Session VWAP, bands, initial balance, profiles and events.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn session_analytics(
    ts_open_ms: Float64ArraySlice,
    high: Float64ArraySlice,
    low: Float64ArraySlice,
    close: Float64ArraySlice,
    volume: Float64ArraySlice,
    windows_json: String,
    config_json: String,
) -> Result<String> {
    let ts = epoch_ms(&ts_open_ms)?;
    api::session_analytics(
        &ts,
        &high,
        &low,
        &close,
        &volume,
        &windows_json,
        &config_json,
    )
    .map_err(reason)
}

/// Compiles an English screener query to a DuckDB plan.
#[napi]
pub fn screener_compile(query: String, options_json: String) -> Result<String> {
    api::screener_compile(&query, &options_json).map_err(reason)
}

/// Parses a chart-to-backtest request against the chart context.
#[napi]
pub fn agent_plan(request: String, context_json: String) -> Result<String> {
    api::agent_plan(&request, &context_json).map_err(reason)
}

/// The lake instrument a request's symbol stands for, or `null`.
#[napi]
pub fn agent_resolve(
    query: String,
    venue: String,
    timeframe: String,
    instruments_json: String,
) -> Result<String> {
    api::agent_resolve(&query, &venue, &timeframe, &instruments_json).map_err(reason)
}

/// Runs steps 2 to 6 of a chart-to-backtest plan on its bars.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn agent_run(
    plan_json: String,
    open: Float64ArraySlice,
    high: Float64ArraySlice,
    low: Float64ArraySlice,
    close: Float64ArraySlice,
    volume: Float64ArraySlice,
    ts_open_ms: Float64ArraySlice,
    source_json: String,
    options_json: String,
) -> Result<String> {
    let ts = epoch_ms(&ts_open_ms)?;
    api::agent_run(
        &plan_json,
        &bars(&open, &high, &low, &close, &volume, Some(&ts)),
        &source_json,
        &options_json,
    )
    .map_err(reason)
}

/// Compiles an English alert rule to its expression tree.
#[napi]
pub fn alert_compile(text: String, default_timeframe: String) -> Result<String> {
    api::alert_compile(&text, &default_timeframe).map_err(reason)
}

/// Evaluates a compiled alert rule on bars (empty funding / open interest: not carried).
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn alert_evaluate(
    rule_json: String,
    ts_open_ms: Float64ArraySlice,
    open: Float64ArraySlice,
    high: Float64ArraySlice,
    low: Float64ArraySlice,
    close: Float64ArraySlice,
    volume: Float64ArraySlice,
    funding: Float64ArraySlice,
    open_interest: Float64ArraySlice,
    trigger: String,
) -> Result<String> {
    let ts = epoch_ms(&ts_open_ms)?;
    api::alert_evaluate(
        &rule_json,
        &ts,
        &open,
        &high,
        &low,
        &close,
        &volume,
        &funding,
        &open_interest,
        &trigger,
    )
    .map_err(reason)
}

/// The portfolio risk report.
#[napi]
pub fn risk_report(input_json: String, config_json: String) -> Result<String> {
    api::risk_report(&input_json, &config_json).map_err(reason)
}

/// The built-in stress scenarios.
#[napi]
pub fn risk_scenarios() -> String {
    api::risk_scenarios()
}

/// Loads and checks a marketplace module (manifest, hash, size, exports).
#[napi]
pub fn sandbox_inspect(module: Uint8ArraySlice, limits_json: String) -> Result<String> {
    api::sandbox_inspect(&module, &limits_json).map_err(reason)
}

/// Runs an indicator module on bars.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn sandbox_indicator(
    module: Uint8ArraySlice,
    params_json: String,
    open: Float64ArraySlice,
    high: Float64ArraySlice,
    low: Float64ArraySlice,
    close: Float64ArraySlice,
    volume: Float64ArraySlice,
    limits_json: String,
) -> Result<String> {
    api::sandbox_indicator(
        &module,
        &params_json,
        &bars(&open, &high, &low, &close, &volume, None),
        &limits_json,
    )
    .map_err(reason)
}

/// Determinism and repaint audit of an indicator module.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn sandbox_audit_indicator(
    module: Uint8ArraySlice,
    params_json: String,
    open: Float64ArraySlice,
    high: Float64ArraySlice,
    low: Float64ArraySlice,
    close: Float64ArraySlice,
    volume: Float64ArraySlice,
    limits_json: String,
) -> Result<String> {
    api::sandbox_audit_indicator(
        &module,
        &params_json,
        &bars(&open, &high, &low, &close, &volume, None),
        &limits_json,
    )
    .map_err(reason)
}

/// Backtests a strategy module.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn sandbox_backtest(
    module: Uint8ArraySlice,
    params_json: String,
    open: Float64ArraySlice,
    high: Float64ArraySlice,
    low: Float64ArraySlice,
    close: Float64ArraySlice,
    volume: Float64ArraySlice,
    ts_open_ms: Option<Float64ArraySlice>,
    config_json: String,
    limits_json: String,
) -> Result<String> {
    let ts = ts_open_ms.as_deref().map(epoch_ms).transpose()?;
    api::sandbox_backtest(
        &module,
        &params_json,
        &bars(&open, &high, &low, &close, &volume, ts.as_deref()),
        &config_json,
        &limits_json,
    )
    .map_err(reason)
}

/// Runs the six checks on a strategy module.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn sandbox_validate(
    module: Uint8ArraySlice,
    open: Float64ArraySlice,
    high: Float64ArraySlice,
    low: Float64ArraySlice,
    close: Float64ArraySlice,
    volume: Float64ArraySlice,
    ts_open_ms: Option<Float64ArraySlice>,
    config_json: String,
    limits_json: String,
) -> Result<String> {
    let ts = ts_open_ms.as_deref().map(epoch_ms).transpose()?;
    api::sandbox_validate(
        &module,
        &bars(&open, &high, &low, &close, &volume, ts.as_deref()),
        &config_json,
        &limits_json,
    )
    .map_err(reason)
}

/// An author's reputation from resolved calls.
#[napi]
pub fn social_reputation(input_json: String, config_json: String) -> Result<String> {
    api::social_reputation(&input_json, &config_json).map_err(reason)
}

/// Leave-one-out Sharpe contributions of R multiples.
#[napi]
pub fn social_sharpe_contributions(r: Float64ArraySlice) -> String {
    api::social_sharpe_contributions(&r)
}

/// Screens a call for spam and pump-and-dump patterns before publication.
#[napi]
pub fn social_screen(post_json: String, config_json: String) -> Result<String> {
    api::social_screen(&post_json, &config_json).map_err(reason)
}

/// Performance of an account history.
#[napi]
pub fn track_record(points_json: String) -> Result<String> {
    api::track_record(&points_json).map_err(reason)
}

/// Reads a chart script: settings, plots, alert conditions and diagnostics, as JSON.
#[napi]
pub fn script_check(source: String) -> String {
    api::script_check(&source)
}

/// The language of chart scripts: functions, variables and constants with their help.
#[napi]
pub fn script_reference() -> String {
    api::script_reference()
}

/// What a chart script draws.
#[napi(object)]
pub struct ScriptRun {
    /// Everything but the series of the plots, as JSON.
    pub summary: String,
    /// The number columns of all plots, one after the other.
    pub numbers: Float64Array,
    /// The colour columns, one after the other, `0xRRGGBBAA`.
    pub colors: Uint32Array,
}

impl std::fmt::Debug for ScriptRun {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ScriptRun")
            .field("summary", &self.summary)
            .field("numbers", &self.numbers.len())
            .field("colors", &self.colors.len())
            .finish()
    }
}

/// Runs a chart script over bars.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn script_run(
    source: String,
    options_json: String,
    ts_open_ms: Float64ArraySlice,
    open: Float64ArraySlice,
    high: Float64ArraySlice,
    low: Float64ArraySlice,
    close: Float64ArraySlice,
    volume: Float64ArraySlice,
) -> Result<ScriptRun> {
    let ts = epoch_ms(&ts_open_ms)?;
    let bars = ScriptBars {
        ts: &ts,
        open: &open,
        high: &high,
        low: &low,
        close: &close,
        volume: &volume,
    };
    let run = api::script_run(&source, &options_json, &bars).map_err(reason)?;
    Ok(ScriptRun {
        summary: run.summary,
        numbers: run.numbers.into(),
        colors: run.colors.into(),
    })
}
