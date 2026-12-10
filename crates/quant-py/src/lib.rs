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
use arrow_array::{Array, ArrayRef, Float64Array, make_array};
use arrow_data::ArrayData;
use arrow_pyarrow::{PyArrowType, ToPyArrow};
use pyo3::exceptions::{PyTypeError, PyValueError};
use pyo3::prelude::*;
use quant_core::api::{self, Mode};
use quant_core::backtest::TickInput;
use quant_core::indicators::{self, BarInput};
use quant_core::primitives::PrimitiveKind;
use quant_core::schema;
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

#[pymodule]
fn quantterminal_core(module: &Bound<'_, PyModule>) -> PyResult<()> {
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
    Ok(())
}
