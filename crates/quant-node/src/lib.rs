//! Node.js bindings of `quant-core` (N-API through napi-rs), wrapped by
//! `@quantterminal/quant-node`. The surface matches the WebAssembly build so Node services run
//! the exact indicator code the chart runs: catalog and values cross as JSON text, series as
//! `Float64Array`s read in place.

use napi::bindgen_prelude::{Float64Array, Float64ArraySlice};
use napi::{Error, Result};
use napi_derive::napi;
use quant_core::indicators::{self, BarInput};
use quant_core::primitives::PrimitiveKind;
use quant_core::schema;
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
