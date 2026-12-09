//! Python bindings of `quant-core`, importable as `quantterminal_core`.
//!
//! Series cross the boundary as Arrow arrays through the Arrow C data interface, so prices are
//! read straight from pyarrow's buffers and results are handed back without a copy. Inputs must
//! already have the right type (`float64`, `int64` epoch milliseconds) and no nulls: this layer
//! never converts values, it only borrows them. The GIL is released while indicators compute.

use arrow_array::cast::AsArray;
use arrow_array::types::{Float64Type, Int64Type};
use arrow_array::{Array, ArrayRef, Float64Array, make_array};
use arrow_data::ArrayData;
use arrow_pyarrow::{PyArrowType, ToPyArrow};
use pyo3::exceptions::{PyTypeError, PyValueError};
use pyo3::prelude::*;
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

#[pymodule]
fn quantterminal_core(module: &Bound<'_, PyModule>) -> PyResult<()> {
    module.add_function(wrap_pyfunction!(indicator_catalog, module)?)?;
    module.add_function(wrap_pyfunction!(compute_indicator, module)?)?;
    module.add_function(wrap_pyfunction!(volume_profile, module)?)?;
    module.add_function(wrap_pyfunction!(cumulative_volume_delta, module)?)?;
    module.add_function(wrap_pyfunction!(validate_primitive_json, module)?)?;
    module.add_function(wrap_pyfunction!(canonical_ddl, module)?)?;
    Ok(())
}
