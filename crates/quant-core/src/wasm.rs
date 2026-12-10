//! wasm-bindgen exports for the browser and mobile build.
//!
//! Values cross the boundary as JSON text in the canonical wire format, so the browser runs the
//! exact validation code that the native conformance tests exercise. Indicator series cross as
//! `Float64Array`s.

use wasm_bindgen::prelude::*;

use crate::indicators::{self, BarInput, IndicatorOutput};
use crate::primitives::PrimitiveKind;
use crate::schema;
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
        .map(|ts| {
            ts.iter()
                .map(|&t| {
                    // Exact integers up to 2^53 ms (year 287,396) survive the f64 round trip.
                    if t.is_finite() && t.fract() == 0.0 && t.abs() <= 9_007_199_254_740_992.0 {
                        Ok(t as i64)
                    } else {
                        Err(JsError::new(&format!(
                            "ts_open_ms value {t} is not an integer"
                        )))
                    }
                })
                .collect()
        })
        .transpose()?;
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
