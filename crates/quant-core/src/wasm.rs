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
