//! Python bindings of `quant-core`, importable as `quantterminal_core`.
//!
//! Series cross the boundary as Arrow arrays through the Arrow C data interface, so prices are
//! read straight from pyarrow's buffers and results are handed back without a copy. Inputs must
//! already have the right type (`float64`, `int64` epoch milliseconds) and no nulls: this layer
//! never converts values, it only borrows them. The GIL is released while indicators compute.
//!
//! Backtests, the six validation checks and seasonals wrap `quant_core::api`: specifications,
//! settings and results cross as JSON text, identical to what the WASM and Node builds return.

use arrow_array::cast::AsArray;
use arrow_array::types::{Float64Type, Int64Type};
use arrow_array::{Array, ArrayRef, Float64Array, UInt32Array, make_array};
use arrow_data::ArrayData;
use arrow_pyarrow::{PyArrowType, ToPyArrow};
use pyo3::exceptions::{PyTypeError, PyValueError};
use pyo3::prelude::*;
use quant_core::api::{self, Mode};
use quant_core::backtest::TickInput;
use quant_core::indicators::{self, BarInput};
use quant_core::orderflow::{Trades, book::BookUpdates};
use quant_core::primitives::PrimitiveKind;
use quant_core::schema;
use quant_core::script::ScriptBars;
use quant_core::validation::validate_json;

type ArrowArray = PyArrowType<ArrayData>;

fn value_error(error: impl std::fmt::Display) -> PyErr {
    PyValueError::new_err(error.to_string())
}

/// Borrows a non-null primitive Arrow array of exactly type `T`.
fn values<'a, T: arrow_array::ArrowPrimitiveType>(
    name: &str,
    array: &'a ArrayRef,
) -> PyResult<&'a [T::Native]> {
    let primitive = array.as_primitive_opt::<T>().ok_or_else(|| {
        PyTypeError::new_err(format!(
            "{name}: expected {}, got {}",
            T::DATA_TYPE,
            array.data_type()
        ))
    })?;
    if let Some(row) = (0..primitive.len()).find(|&i| primitive.is_null(i)) {
        return Err(value_error(format!("{name}: null at row {row}")));
    }
    Ok(primitive.values())
}

fn array(data: ArrowArray) -> ArrayRef {
    make_array(data.0)
}

fn to_pyarrow(py: Python<'_>, values: Vec<f64>) -> PyResult<Bound<'_, PyAny>> {
    Float64Array::from(values).into_data().to_pyarrow(py)
}

/// The chart-indicator catalog as JSON: ids, names, categories, inputs, parameters with
/// defaults and ranges, outputs, and the reference each indicator is pinned to.
#[pyfunction]
fn indicator_catalog() -> PyResult<String> {
    serde_json::to_string(indicators::catalog()).map_err(value_error)
}

/// Computes catalog indicator `id` with `params_json` (a JSON object; `""` for defaults) on
/// float64 bar columns. `ts_open_ms` (int64 epoch milliseconds) is needed only by anchored
/// indicators. Returns `(output name, drawing offset in bars, float64 values)` per output.
#[pyfunction]
#[pyo3(signature = (id, params_json, open, high, low, close, volume, ts_open_ms=None))]
#[allow(clippy::too_many_arguments)]
fn compute_indicator<'py>(
    py: Python<'py>,
    id: &str,
    params_json: &str,
    open: ArrowArray,
    high: ArrowArray,
    low: ArrowArray,
    close: ArrowArray,
    volume: ArrowArray,
    ts_open_ms: Option<ArrowArray>,
) -> PyResult<Vec<(String, i64, Bound<'py, PyAny>)>> {
    let (open, high, low, close, volume) = (
        array(open),
        array(high),
        array(low),
        array(close),
        array(volume),
    );
    let ts = ts_open_ms.map(array);
    let bars = BarInput {
        open: values::<Float64Type>("open", &open)?,
        high: values::<Float64Type>("high", &high)?,
        low: values::<Float64Type>("low", &low)?,
        close: values::<Float64Type>("close", &close)?,
        volume: values::<Float64Type>("volume", &volume)?,
        ts_open_ms: ts
            .as_ref()
            .map(|ts| values::<Int64Type>("ts_open_ms", ts))
            .transpose()?,
    };
    let outputs = py
        .detach(|| indicators::registry::compute_json(id, params_json, &bars))
        .map_err(value_error)?;
    outputs
        .into_iter()
        .map(|output| {
            Ok((
                output.name.to_owned(),
                output.offset,
                to_pyarrow(py, output.values)?,
            ))
        })
        .collect()
}

/// Volume profile of bars (or trades with `high = low = price`) as JSON.
#[pyfunction]
fn volume_profile(
    py: Python<'_>,
    high: ArrowArray,
    low: ArrowArray,
    volume: ArrowArray,
    rows: usize,
    value_area: f64,
) -> PyResult<String> {
    let (high, low, volume) = (array(high), array(low), array(volume));
    let (high, low, volume) = (
        values::<Float64Type>("high", &high)?,
        values::<Float64Type>("low", &low)?,
        values::<Float64Type>("volume", &volume)?,
    );
    let profile = py
        .detach(|| indicators::volume_profile(high, low, volume, rows, value_area))
        .map_err(value_error)?;
    serde_json::to_string(&profile).map_err(value_error)
}

/// Running sum of aggressor-signed trade sizes (`+` buys, `-` sells).
#[pyfunction]
fn cumulative_volume_delta<'py>(
    py: Python<'py>,
    signed_sizes: ArrowArray,
) -> PyResult<Bound<'py, PyAny>> {
    let sizes = array(signed_sizes);
    let sizes = values::<Float64Type>("signed_sizes", &sizes)?;
    let cvd = py
        .detach(|| indicators::cumulative_volume_delta(sizes))
        .map_err(value_error)?;
    to_pyarrow(py, cvd)
}

/// Validation issues of one primitive given as JSON (`primitive` is a type or table name), as
/// a JSON array of `{code, field}`. Raises `ValueError` on decode errors.
#[pyfunction]
fn validate_primitive_json(primitive: &str, json: &str) -> PyResult<String> {
    let kind = PrimitiveKind::parse(primitive).map_err(value_error)?;
    let issues = validate_json(kind, json).map_err(value_error)?;
    serde_json::to_string(&issues).map_err(value_error)
}

/// The canonical DuckDB DDL.
#[pyfunction]
fn canonical_ddl() -> String {
    schema::canonical_ddl()
}

/// Borrowed bar columns.
struct Bars {
    open: ArrayRef,
    high: ArrayRef,
    low: ArrayRef,
    close: ArrayRef,
    volume: ArrayRef,
    ts: Option<ArrayRef>,
}

impl Bars {
    fn new(
        open: ArrowArray,
        high: ArrowArray,
        low: ArrowArray,
        close: ArrowArray,
        volume: ArrowArray,
        ts_open_ms: Option<ArrowArray>,
    ) -> Self {
        Self {
            open: array(open),
            high: array(high),
            low: array(low),
            close: array(close),
            volume: array(volume),
            ts: ts_open_ms.map(array),
        }
    }

    fn input(&self) -> PyResult<BarInput<'_>> {
        Ok(BarInput {
            open: values::<Float64Type>("open", &self.open)?,
            high: values::<Float64Type>("high", &self.high)?,
            low: values::<Float64Type>("low", &self.low)?,
            close: values::<Float64Type>("close", &self.close)?,
            volume: values::<Float64Type>("volume", &self.volume)?,
            ts_open_ms: self
                .ts
                .as_ref()
                .map(|ts| values::<Int64Type>("ts_open_ms", ts))
                .transpose()?,
        })
    }
}

fn float_rows(name: &str, rows: Vec<ArrowArray>) -> PyResult<Vec<Vec<f64>>> {
    rows.into_iter()
        .map(|row| {
            let row = array(row);
            Ok(values::<Float64Type>(name, &row)?.to_vec())
        })
        .collect()
}

/// The sample strategies as JSON: `[{id, strategy_hash, spec}]`.
#[pyfunction]
fn strategy_samples() -> String {
    api::strategy_samples()
}

/// Checks a strategy specification: `{strategy_hash, canonical, defaults, grid_size}` as JSON.
#[pyfunction]
fn strategy_info(spec_json: &str) -> PyResult<String> {
    api::strategy_info(spec_json).map_err(value_error)
}

/// Backtests a specification on float64 bar columns; `mode` is `bars` or `vectorized`.
#[pyfunction]
#[pyo3(signature = (spec_json, params_json, open, high, low, close, volume, ts_open_ms=None, config_json="", mode="bars"))]
#[allow(clippy::too_many_arguments)]
fn backtest_strategy(
    py: Python<'_>,
    spec_json: &str,
    params_json: &str,
    open: ArrowArray,
    high: ArrowArray,
    low: ArrowArray,
    close: ArrowArray,
    volume: ArrowArray,
    ts_open_ms: Option<ArrowArray>,
    config_json: &str,
    mode: &str,
) -> PyResult<String> {
    let bars = Bars::new(open, high, low, close, volume, ts_open_ms);
    let input = bars.input()?;
    let mode = Mode::parse(mode).map_err(value_error)?;
    py.detach(|| api::backtest(spec_json, params_json, &input, config_json, mode))
        .map_err(value_error)
}

/// Backtests a target-exposure series (one float64 per bar in `[-1, 1]`, `NaN` = flat).
#[pyfunction]
#[pyo3(signature = (open, high, low, close, volume, targets, ts_open_ms=None, config_json=""))]
#[allow(clippy::too_many_arguments)]
fn backtest_targets(
    py: Python<'_>,
    open: ArrowArray,
    high: ArrowArray,
    low: ArrowArray,
    close: ArrowArray,
    volume: ArrowArray,
    targets: ArrowArray,
    ts_open_ms: Option<ArrowArray>,
    config_json: &str,
) -> PyResult<String> {
    let bars = Bars::new(open, high, low, close, volume, ts_open_ms);
    let input = bars.input()?;
    let targets = array(targets);
    let targets = values::<Float64Type>("targets", &targets)?;
    py.detach(|| api::backtest_targets(&input, targets, config_json))
        .map_err(value_error)
}

/// Aggregates trades (int64 epoch ms, float64 price and size) into `timeframe_ms` bars and
/// backtests a specification trade by trade.
#[pyfunction]
#[pyo3(signature = (spec_json, params_json, ts_ms, price, size, timeframe_ms, config_json=""))]
#[allow(clippy::too_many_arguments)]
fn backtest_ticks(
    py: Python<'_>,
    spec_json: &str,
    params_json: &str,
    ts_ms: ArrowArray,
    price: ArrowArray,
    size: ArrowArray,
    timeframe_ms: i64,
    config_json: &str,
) -> PyResult<String> {
    let (ts, price, size) = (array(ts_ms), array(price), array(size));
    let ticks = TickInput {
        ts_ms: values::<Int64Type>("ts_ms", &ts)?,
        price: values::<Float64Type>("price", &price)?,
        size: values::<Float64Type>("size", &size)?,
    };
    py.detach(|| api::backtest_ticks(spec_json, params_json, &ticks, timeframe_ms, config_json))
        .map_err(value_error)
}

/// The full validation settings with defaults filled in (rejects unknown fields), as JSON.
#[pyfunction]
#[pyo3(signature = (config_json=""))]
fn validation_config(config_json: &str) -> PyResult<String> {
    api::validation_config(config_json).map_err(value_error)
}

/// Runs the six graduation checks on a specification: the report as JSON.
#[pyfunction]
#[pyo3(signature = (spec_json, open, high, low, close, volume, ts_open_ms=None, config_json=""))]
#[allow(clippy::too_many_arguments)]
fn validate_strategy(
    py: Python<'_>,
    spec_json: &str,
    open: ArrowArray,
    high: ArrowArray,
    low: ArrowArray,
    close: ArrowArray,
    volume: ArrowArray,
    ts_open_ms: Option<ArrowArray>,
    config_json: &str,
) -> PyResult<String> {
    let bars = Bars::new(open, high, low, close, volume, ts_open_ms);
    let input = bars.input()?;
    py.detach(|| api::validate(spec_json, &input, config_json))
        .map_err(value_error)
}

/// Walk-forward analysis of trial return series (float64 arrays of equal length).
#[pyfunction]
#[pyo3(signature = (trials, periods_per_year, config_json=""))]
fn walk_forward(
    py: Python<'_>,
    trials: Vec<ArrowArray>,
    periods_per_year: f64,
    config_json: &str,
) -> PyResult<String> {
    let trials = float_rows("trials", trials)?;
    py.detach(|| api::walk_forward(&trials, periods_per_year, config_json))
        .map_err(value_error)
}

/// Probability of backtest overfitting (CSCV) of trial return series.
#[pyfunction]
#[pyo3(signature = (trials, config_json=""))]
fn probability_of_overfitting(
    py: Python<'_>,
    trials: Vec<ArrowArray>,
    config_json: &str,
) -> PyResult<String> {
    let trials = float_rows("trials", trials)?;
    py.detach(|| api::pbo(&trials, config_json))
        .map_err(value_error)
}

/// Deflated Sharpe ratio of a return series.
#[pyfunction]
#[pyo3(signature = (returns, trials, trial_sharpe_variance, periods_per_year, config_json=""))]
fn deflated_sharpe(
    returns: ArrowArray,
    trials: usize,
    trial_sharpe_variance: f64,
    periods_per_year: f64,
    config_json: &str,
) -> PyResult<String> {
    let returns = array(returns);
    let returns = values::<Float64Type>("returns", &returns)?;
    api::deflated_sharpe(
        returns,
        trials,
        trial_sharpe_variance,
        periods_per_year,
        config_json,
    )
    .map_err(value_error)
}

/// Monte Carlo resampling of per-trade returns on equity.
#[pyfunction]
#[pyo3(signature = (trade_returns, config_json=""))]
fn monte_carlo(py: Python<'_>, trade_returns: ArrowArray, config_json: &str) -> PyResult<String> {
    let returns = array(trade_returns);
    let returns = values::<Float64Type>("trade_returns", &returns)?;
    py.detach(|| api::monte_carlo(returns, config_json))
        .map_err(value_error)
}

/// Year × month returns and weekday statistics of a close series (int64 epoch ms, float64).
#[pyfunction]
fn seasonals(ts_open_ms: ArrowArray, close: ArrowArray) -> PyResult<String> {
    let (ts, close) = (array(ts_open_ms), array(close));
    api::seasonals(
        values::<Int64Type>("ts_open_ms", &ts)?,
        values::<Float64Type>("close", &close)?,
    )
    .map_err(value_error)
}

/// Trade columns: `[ts_ms, price, size, side]` as float64 arrays (`side` is +1 buy, -1 sell).
struct Tape {
    columns: Vec<ArrayRef>,
}

impl Tape {
    fn new(columns: Vec<ArrowArray>) -> PyResult<Self> {
        if columns.len() != 4 {
            return Err(value_error(format!(
                "trades: expected [ts_ms, price, size, side], got {} arrays",
                columns.len()
            )));
        }
        Ok(Self {
            columns: columns.into_iter().map(array).collect(),
        })
    }

    fn trades(&self) -> PyResult<Trades<'_>> {
        Ok(Trades {
            ts_ms: values::<Float64Type>("trade ts_ms", &self.columns[0])?,
            price: values::<Float64Type>("trade price", &self.columns[1])?,
            size: values::<Float64Type>("trade size", &self.columns[2])?,
            side: values::<Float64Type>("trade side", &self.columns[3])?,
        })
    }
}

/// Book update columns: `[ts_ms, side, price, size, snapshot]` as float64 arrays.
struct Book {
    columns: Vec<ArrayRef>,
}

impl Book {
    fn new(columns: Vec<ArrowArray>) -> PyResult<Self> {
        if columns.len() != 5 {
            return Err(value_error(format!(
                "book: expected [ts_ms, side, price, size, snapshot], got {} arrays",
                columns.len()
            )));
        }
        Ok(Self {
            columns: columns.into_iter().map(array).collect(),
        })
    }

    fn updates(&self) -> PyResult<BookUpdates<'_>> {
        Ok(BookUpdates {
            ts_ms: values::<Float64Type>("book ts_ms", &self.columns[0])?,
            side: values::<Float64Type>("book side", &self.columns[1])?,
            price: values::<Float64Type>("book price", &self.columns[2])?,
            size: values::<Float64Type>("book size", &self.columns[3])?,
            snapshot: values::<Float64Type>("book snapshot", &self.columns[4])?,
        })
    }
}

fn floats(name: &str, data: Option<ArrowArray>) -> PyResult<Vec<f64>> {
    match data {
        Some(d) => Ok(values::<Float64Type>(name, &array(d))?.to_vec()),
        None => Ok(Vec::new()),
    }
}

/// Signs trades by the Lee-Ready quote rule, falling back to the tick test:
/// `{side, rule}` as JSON.
#[pyfunction]
#[pyo3(signature = (price, bid=None, ask=None))]
fn classify_trades(
    price: ArrowArray,
    bid: Option<ArrowArray>,
    ask: Option<ArrowArray>,
) -> PyResult<String> {
    let price = array(price);
    let (bid, ask) = (floats("bid", bid)?, floats("ask", ask)?);
    api::classify_trades(values::<Float64Type>("price", &price)?, &bid, &ask).map_err(value_error)
}

/// Best bid and ask prevailing just before each trade time: `{bid, ask}` as JSON.
#[pyfunction]
fn prevailing_quotes(
    book: Vec<ArrowArray>,
    tick_size: f64,
    trade_ts_ms: ArrowArray,
) -> PyResult<String> {
    let book = Book::new(book)?;
    let ts = array(trade_ts_ms);
    api::prevailing_quotes(
        book.updates()?,
        tick_size,
        values::<Float64Type>("trade_ts_ms", &ts)?,
    )
    .map_err(value_error)
}

/// The best `depth` levels of the book at each requested time, as JSON.
#[pyfunction]
fn book_snapshots(
    py: Python<'_>,
    book: Vec<ArrowArray>,
    tick_size: f64,
    at_ms: ArrowArray,
    depth: usize,
) -> PyResult<String> {
    let book = Book::new(book)?;
    let at = array(at_ms);
    let (updates, at) = (book.updates()?, values::<Float64Type>("at_ms", &at)?);
    py.detach(|| api::book_snapshots(updates, tick_size, at, depth))
        .map_err(value_error)
}

/// Footprint bars with imbalances and stacked imbalance zones, as JSON.
#[pyfunction]
#[pyo3(signature = (trades, tick_size, config_json=""))]
fn footprint(
    py: Python<'_>,
    trades: Vec<ArrowArray>,
    tick_size: f64,
    config_json: &str,
) -> PyResult<String> {
    let tape = Tape::new(trades)?;
    let trades = tape.trades()?;
    py.detach(|| api::footprint(&trades, tick_size, config_json))
        .map_err(value_error)
}

/// Volume profile of trades on the tick grid, split by aggressor, as JSON.
#[pyfunction]
#[pyo3(signature = (trades, tick_size, row_ticks=1, value_area=0.7))]
fn trade_profile(
    trades: Vec<ArrowArray>,
    tick_size: f64,
    row_ticks: i64,
    value_area: f64,
) -> PyResult<String> {
    let tape = Tape::new(trades)?;
    api::trade_profile(&tape.trades()?, tick_size, row_ticks, value_area).map_err(value_error)
}

/// Cumulative volume delta candles, as JSON.
#[pyfunction]
#[pyo3(signature = (trades, timeframe_ms, reset_ms=None))]
fn delta_bars(
    trades: Vec<ArrowArray>,
    timeframe_ms: i64,
    reset_ms: Option<ArrowArray>,
) -> PyResult<String> {
    let tape = Tape::new(trades)?;
    let resets = floats("reset_ms", reset_ms)?;
    api::delta_bars(&tape.trades()?, timeframe_ms, &resets).map_err(value_error)
}

/// Iceberg orders found by replaying book updates and trades, as JSON.
#[pyfunction]
#[pyo3(signature = (book, trades, tick_size, config_json=""))]
fn icebergs(
    py: Python<'_>,
    book: Vec<ArrowArray>,
    trades: Vec<ArrowArray>,
    tick_size: f64,
    config_json: &str,
) -> PyResult<String> {
    let (book, tape) = (Book::new(book)?, Tape::new(trades)?);
    let (updates, trades) = (book.updates()?, tape.trades()?);
    py.detach(|| api::icebergs(updates, &trades, tick_size, config_json))
        .map_err(value_error)
}

/// Absorption events in trades, as JSON.
#[pyfunction]
#[pyo3(signature = (trades, tick_size, config_json=""))]
fn absorption(trades: Vec<ArrowArray>, tick_size: f64, config_json: &str) -> PyResult<String> {
    let tape = Tape::new(trades)?;
    api::absorption(&tape.trades()?, tick_size, config_json).map_err(value_error)
}

/// Default footprint, DOM and session settings, as JSON.
#[pyfunction]
fn orderflow_defaults() -> String {
    api::orderflow_defaults()
}

/// Session VWAP, bands, initial balance, profiles and events, as JSON.
#[pyfunction]
#[pyo3(signature = (ts_open_ms, high, low, close, volume, windows_json, config_json=""))]
#[allow(clippy::too_many_arguments)]
fn session_analytics(
    ts_open_ms: ArrowArray,
    high: ArrowArray,
    low: ArrowArray,
    close: ArrowArray,
    volume: ArrowArray,
    windows_json: &str,
    config_json: &str,
) -> PyResult<String> {
    let (ts, high, low, close, volume) = (
        array(ts_open_ms),
        array(high),
        array(low),
        array(close),
        array(volume),
    );
    api::session_analytics(
        values::<Int64Type>("ts_open_ms", &ts)?,
        values::<Float64Type>("high", &high)?,
        values::<Float64Type>("low", &low)?,
        values::<Float64Type>("close", &close)?,
        values::<Float64Type>("volume", &volume)?,
        windows_json,
        config_json,
    )
    .map_err(value_error)
}

/// Compiles an English screener query to a DuckDB plan, as JSON.
#[pyfunction]
#[pyo3(signature = (query, options_json=""))]
fn screener_compile(query: &str, options_json: &str) -> PyResult<String> {
    api::screener_compile(query, options_json).map_err(value_error)
}

/// Parses a chart-to-backtest request against the chart context: the plan as JSON.
#[pyfunction]
#[pyo3(signature = (request, context_json=""))]
fn agent_plan(request: &str, context_json: &str) -> PyResult<String> {
    api::agent_plan(request, context_json).map_err(value_error)
}

/// The lake instrument a request's symbol stands for, as JSON (`null` when none).
#[pyfunction]
fn agent_resolve(
    query: &str,
    venue: &str,
    timeframe: &str,
    instruments_json: &str,
) -> PyResult<String> {
    api::agent_resolve(query, venue, timeframe, instruments_json).map_err(value_error)
}

/// Step 3 alone: the plan's strategy, hash, settings and Python script, as JSON.
#[pyfunction]
#[pyo3(signature = (plan_json, source_json, options_json=""))]
fn agent_compile(plan_json: &str, source_json: &str, options_json: &str) -> PyResult<String> {
    api::agent_compile(plan_json, source_json, options_json).map_err(value_error)
}

/// Step 2 alone: pattern occurrences, regimes and forward returns, as JSON.
#[pyfunction]
#[allow(clippy::too_many_arguments)]
fn agent_detect(
    py: Python<'_>,
    plan_json: &str,
    open: ArrowArray,
    high: ArrowArray,
    low: ArrowArray,
    close: ArrowArray,
    volume: ArrowArray,
    ts_open_ms: ArrowArray,
) -> PyResult<String> {
    let bars = Bars::new(open, high, low, close, volume, Some(ts_open_ms));
    let input = bars.input()?;
    py.detach(|| api::agent_detect(plan_json, &input))
        .map_err(value_error)
}

/// Steps 2 to 6 of a chart-to-backtest plan on its bars, as JSON.
#[pyfunction]
#[pyo3(signature = (plan_json, open, high, low, close, volume, ts_open_ms, source_json, options_json=""))]
#[allow(clippy::too_many_arguments)]
fn agent_run(
    py: Python<'_>,
    plan_json: &str,
    open: ArrowArray,
    high: ArrowArray,
    low: ArrowArray,
    close: ArrowArray,
    volume: ArrowArray,
    ts_open_ms: ArrowArray,
    source_json: &str,
    options_json: &str,
) -> PyResult<String> {
    let bars = Bars::new(open, high, low, close, volume, Some(ts_open_ms));
    let input = bars.input()?;
    py.detach(|| api::agent_run(plan_json, &input, source_json, options_json))
        .map_err(value_error)
}

/// Compiles an English alert rule to its expression tree, as JSON.
#[pyfunction]
#[pyo3(signature = (text, default_timeframe="1h"))]
fn alert_compile(text: &str, default_timeframe: &str) -> PyResult<String> {
    api::alert_compile(text, default_timeframe).map_err(value_error)
}

/// Evaluates a compiled alert rule on bars (float64 columns; funding and open interest may be
/// absent, with NaN where a bar has none), as JSON.
#[pyfunction]
#[pyo3(signature = (rule_json, ts_open_ms, open, high, low, close, volume, funding=None, open_interest=None, trigger="edge"))]
#[allow(clippy::too_many_arguments)]
fn alert_evaluate(
    rule_json: &str,
    ts_open_ms: ArrowArray,
    open: ArrowArray,
    high: ArrowArray,
    low: ArrowArray,
    close: ArrowArray,
    volume: ArrowArray,
    funding: Option<ArrowArray>,
    open_interest: Option<ArrowArray>,
    trigger: &str,
) -> PyResult<String> {
    let (ts, open, high, low, close, volume) = (
        array(ts_open_ms),
        array(open),
        array(high),
        array(low),
        array(close),
        array(volume),
    );
    let funding = floats("funding", funding)?;
    let open_interest = floats("open_interest", open_interest)?;
    api::alert_evaluate(
        rule_json,
        values::<Int64Type>("ts_open_ms", &ts)?,
        values::<Float64Type>("open", &open)?,
        values::<Float64Type>("high", &high)?,
        values::<Float64Type>("low", &low)?,
        values::<Float64Type>("close", &close)?,
        values::<Float64Type>("volume", &volume)?,
        &funding,
        &open_interest,
        trigger,
    )
    .map_err(value_error)
}

/// The portfolio risk report, as JSON.
#[pyfunction]
#[pyo3(signature = (input_json, config_json=""))]
fn risk_report(py: Python<'_>, input_json: &str, config_json: &str) -> PyResult<String> {
    py.detach(|| api::risk_report(input_json, config_json))
        .map_err(value_error)
}

/// The built-in stress scenarios, as JSON.
#[pyfunction]
fn risk_scenarios() -> String {
    api::risk_scenarios()
}

/// Reads a chart script: settings, plots, alert conditions and diagnostics, as JSON.
#[pyfunction]
fn script_check(py: Python<'_>, source: &str) -> String {
    py.detach(|| api::script_check(source))
}

/// The language of chart scripts: functions, variables and constants with their help, as JSON.
#[pyfunction]
fn script_reference() -> String {
    api::script_reference()
}

/// Runs a chart script over bars. Returns the summary as JSON, the number columns of all plots
/// one after the other (float64) and the colour columns (uint32, `0xRRGGBBAA`).
#[pyfunction]
#[allow(clippy::too_many_arguments)]
fn script_run<'py>(
    py: Python<'py>,
    source: &str,
    options_json: &str,
    ts_open_ms: ArrowArray,
    open: ArrowArray,
    high: ArrowArray,
    low: ArrowArray,
    close: ArrowArray,
    volume: ArrowArray,
) -> PyResult<(String, Bound<'py, PyAny>, Bound<'py, PyAny>)> {
    let (ts, open, high, low, close, volume) = (
        array(ts_open_ms),
        array(open),
        array(high),
        array(low),
        array(close),
        array(volume),
    );
    let bars = ScriptBars {
        ts: values::<Int64Type>("ts_open_ms", &ts)?,
        open: values::<Float64Type>("open", &open)?,
        high: values::<Float64Type>("high", &high)?,
        low: values::<Float64Type>("low", &low)?,
        close: values::<Float64Type>("close", &close)?,
        volume: values::<Float64Type>("volume", &volume)?,
    };
    let run = py
        .detach(|| api::script_run(source, options_json, &bars))
        .map_err(value_error)?;
    let colors = UInt32Array::from(run.colors).into_data().to_pyarrow(py)?;
    Ok((run.summary, to_pyarrow(py, run.numbers)?, colors))
}

/// Loads and checks a marketplace module: manifest, hash, size and exports, as JSON.
#[pyfunction]
#[pyo3(signature = (module_bytes, limits_json=""))]
fn sandbox_inspect(py: Python<'_>, module_bytes: &[u8], limits_json: &str) -> PyResult<String> {
    py.detach(|| api::sandbox_inspect(module_bytes, limits_json))
        .map_err(value_error)
}

/// Runs an indicator module on bars: its outputs and the fuel used, as JSON.
#[pyfunction]
#[pyo3(signature = (module_bytes, open, high, low, close, volume, params_json="", limits_json=""))]
#[allow(clippy::too_many_arguments)]
fn sandbox_indicator(
    py: Python<'_>,
    module_bytes: &[u8],
    open: ArrowArray,
    high: ArrowArray,
    low: ArrowArray,
    close: ArrowArray,
    volume: ArrowArray,
    params_json: &str,
    limits_json: &str,
) -> PyResult<String> {
    let bars = Bars::new(open, high, low, close, volume, None);
    let input = bars.input()?;
    py.detach(|| api::sandbox_indicator(module_bytes, params_json, &input, limits_json))
        .map_err(value_error)
}

/// Determinism and repaint audit of an indicator module, as JSON.
#[pyfunction]
#[pyo3(signature = (module_bytes, open, high, low, close, volume, params_json="", limits_json=""))]
#[allow(clippy::too_many_arguments)]
fn sandbox_audit_indicator(
    py: Python<'_>,
    module_bytes: &[u8],
    open: ArrowArray,
    high: ArrowArray,
    low: ArrowArray,
    close: ArrowArray,
    volume: ArrowArray,
    params_json: &str,
    limits_json: &str,
) -> PyResult<String> {
    let bars = Bars::new(open, high, low, close, volume, None);
    let input = bars.input()?;
    py.detach(|| api::sandbox_audit_indicator(module_bytes, params_json, &input, limits_json))
        .map_err(value_error)
}

/// Backtests a strategy module: the backtest and the fuel used, as JSON.
#[pyfunction]
#[pyo3(signature = (module_bytes, open, high, low, close, volume, ts_open_ms=None, params_json="", config_json="", limits_json=""))]
#[allow(clippy::too_many_arguments)]
fn sandbox_backtest(
    py: Python<'_>,
    module_bytes: &[u8],
    open: ArrowArray,
    high: ArrowArray,
    low: ArrowArray,
    close: ArrowArray,
    volume: ArrowArray,
    ts_open_ms: Option<ArrowArray>,
    params_json: &str,
    config_json: &str,
    limits_json: &str,
) -> PyResult<String> {
    let bars = Bars::new(open, high, low, close, volume, ts_open_ms);
    let input = bars.input()?;
    py.detach(|| api::sandbox_backtest(module_bytes, params_json, &input, config_json, limits_json))
        .map_err(value_error)
}

/// Runs the six checks on a strategy module: the validation report, as JSON.
#[pyfunction]
#[pyo3(signature = (module_bytes, open, high, low, close, volume, ts_open_ms=None, config_json="", limits_json=""))]
#[allow(clippy::too_many_arguments)]
fn sandbox_validate(
    py: Python<'_>,
    module_bytes: &[u8],
    open: ArrowArray,
    high: ArrowArray,
    low: ArrowArray,
    close: ArrowArray,
    volume: ArrowArray,
    ts_open_ms: Option<ArrowArray>,
    config_json: &str,
    limits_json: &str,
) -> PyResult<String> {
    let bars = Bars::new(open, high, low, close, volume, ts_open_ms);
    let input = bars.input()?;
    py.detach(|| api::sandbox_validate(module_bytes, &input, config_json, limits_json))
        .map_err(value_error)
}

/// An author's reputation from resolved calls, as JSON.
#[pyfunction]
#[pyo3(signature = (input_json, config_json=""))]
fn social_reputation(input_json: &str, config_json: &str) -> PyResult<String> {
    api::social_reputation(input_json, config_json).map_err(value_error)
}

/// Leave-one-out Sharpe contributions of R multiples, as JSON.
#[pyfunction]
fn social_sharpe_contributions(r: Vec<f64>) -> String {
    api::social_sharpe_contributions(&r)
}

/// Screens a call for spam and pump-and-dump patterns, as JSON.
#[pyfunction]
#[pyo3(signature = (post_json, config_json=""))]
fn social_screen(post_json: &str, config_json: &str) -> PyResult<String> {
    api::social_screen(post_json, config_json).map_err(value_error)
}

/// Performance of an account history, as JSON.
#[pyfunction]
fn track_record(points_json: &str) -> PyResult<String> {
    api::track_record(points_json).map_err(value_error)
}

#[pymodule]
fn quantterminal_core(module: &Bound<'_, PyModule>) -> PyResult<()> {
    module.add_function(wrap_pyfunction!(script_check, module)?)?;
    module.add_function(wrap_pyfunction!(script_reference, module)?)?;
    module.add_function(wrap_pyfunction!(script_run, module)?)?;
    module.add_function(wrap_pyfunction!(sandbox_inspect, module)?)?;
    module.add_function(wrap_pyfunction!(sandbox_indicator, module)?)?;
    module.add_function(wrap_pyfunction!(sandbox_audit_indicator, module)?)?;
    module.add_function(wrap_pyfunction!(sandbox_backtest, module)?)?;
    module.add_function(wrap_pyfunction!(sandbox_validate, module)?)?;
    module.add_function(wrap_pyfunction!(social_reputation, module)?)?;
    module.add_function(wrap_pyfunction!(social_sharpe_contributions, module)?)?;
    module.add_function(wrap_pyfunction!(social_screen, module)?)?;
    module.add_function(wrap_pyfunction!(track_record, module)?)?;
    module.add_function(wrap_pyfunction!(indicator_catalog, module)?)?;
    module.add_function(wrap_pyfunction!(compute_indicator, module)?)?;
    module.add_function(wrap_pyfunction!(volume_profile, module)?)?;
    module.add_function(wrap_pyfunction!(cumulative_volume_delta, module)?)?;
    module.add_function(wrap_pyfunction!(validate_primitive_json, module)?)?;
    module.add_function(wrap_pyfunction!(canonical_ddl, module)?)?;
    module.add_function(wrap_pyfunction!(strategy_samples, module)?)?;
    module.add_function(wrap_pyfunction!(strategy_info, module)?)?;
    module.add_function(wrap_pyfunction!(backtest_strategy, module)?)?;
    module.add_function(wrap_pyfunction!(backtest_targets, module)?)?;
    module.add_function(wrap_pyfunction!(backtest_ticks, module)?)?;
    module.add_function(wrap_pyfunction!(validation_config, module)?)?;
    module.add_function(wrap_pyfunction!(validate_strategy, module)?)?;
    module.add_function(wrap_pyfunction!(walk_forward, module)?)?;
    module.add_function(wrap_pyfunction!(probability_of_overfitting, module)?)?;
    module.add_function(wrap_pyfunction!(deflated_sharpe, module)?)?;
    module.add_function(wrap_pyfunction!(monte_carlo, module)?)?;
    module.add_function(wrap_pyfunction!(seasonals, module)?)?;
    module.add_function(wrap_pyfunction!(classify_trades, module)?)?;
    module.add_function(wrap_pyfunction!(prevailing_quotes, module)?)?;
    module.add_function(wrap_pyfunction!(book_snapshots, module)?)?;
    module.add_function(wrap_pyfunction!(footprint, module)?)?;
    module.add_function(wrap_pyfunction!(trade_profile, module)?)?;
    module.add_function(wrap_pyfunction!(delta_bars, module)?)?;
    module.add_function(wrap_pyfunction!(icebergs, module)?)?;
    module.add_function(wrap_pyfunction!(absorption, module)?)?;
    module.add_function(wrap_pyfunction!(orderflow_defaults, module)?)?;
    module.add_function(wrap_pyfunction!(session_analytics, module)?)?;
    module.add_function(wrap_pyfunction!(screener_compile, module)?)?;
    module.add_function(wrap_pyfunction!(agent_plan, module)?)?;
    module.add_function(wrap_pyfunction!(agent_resolve, module)?)?;
    module.add_function(wrap_pyfunction!(agent_compile, module)?)?;
    module.add_function(wrap_pyfunction!(agent_detect, module)?)?;
    module.add_function(wrap_pyfunction!(agent_run, module)?)?;
    module.add_function(wrap_pyfunction!(alert_compile, module)?)?;
    module.add_function(wrap_pyfunction!(alert_evaluate, module)?)?;
    module.add_function(wrap_pyfunction!(risk_report, module)?)?;
    module.add_function(wrap_pyfunction!(risk_scenarios, module)?)?;
    Ok(())
}
