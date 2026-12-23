//! Technical indicator library shared by charts, the screener, backtests and alerts.
//!
//! # Conventions
//!
//! * **Same length out as in.** Every series function returns vectors as long as its input.
//!   Bars before the first computable value (the *warm-up*, or lookback) hold `NaN`; after the
//!   warm-up an output is `NaN` only where the formula is undefined and the function says so.
//! * **Finite input only.** Inputs must be finite (canonical bars are validated finite before
//!   they reach the lake); a `NaN` or infinity is refused with
//!   [`IndicatorError::NonFiniteInput`] instead of silently poisoning a recursive average.
//! * **TA-Lib family is TA-Lib.** The indicators TA-Lib ships reproduce TA-Lib 0.8.4 called
//!   from index 0 (its Python API), including its seeding rules: EMAs start from the SMA of
//!   their first `n` values; Wilder averages (RSI, ATR, ADX) seed the same way; MACD seeds its
//!   fast EMA on the bar where the slow EMA starts; the Chaikin oscillator seeds both EMAs with
//!   the first A/D value. `fixtures/indicators/talib.json` pins every one, and
//!   `tests/indicators_talib.rs` compares every one with TA-Lib over more periods and
//!   series; its `differs` lists where they differ.
//!   One deliberate difference: TA-Lib treats values within `1e-8` of zero as zero, which
//!   breaks low-priced assets (a token at `1e-6` has ranges below that). quant-core only
//!   treats exact zero as zero.
//! * **The rest follow their published formulas.** TradingView built-ins that TA-Lib lacks
//!   (Supertrend, Ichimoku, Keltner, VWAP, ...) follow the formulas documented on each function,
//!   pinned by `fixtures/indicators/definitional.json`, which a plain line-by-line Python
//!   implementation generates (`scripts/reference/indicator_fixtures.py`).
//! * **Parameters are checked.** Out-of-range parameters return
//!   [`IndicatorError::InvalidParameter`]; series shorter than the warm-up are not an error and
//!   simply produce all-`NaN` output.
//!
//! [`registry`] exposes the chart indicators by id with typed parameters, which is what the
//! WebAssembly build and the UI use.

pub(crate) mod kernels;
pub mod momentum;
pub mod overlap;
pub mod pattern;
pub mod pivots;
pub mod price;
pub mod profile;
pub mod ratings;
pub mod registry;
pub mod statistic;
pub mod trend;
pub mod volatility;
pub mod volume;

use std::borrow::Cow;

pub use momentum::*;
pub use overlap::*;
pub use pivots::*;
pub use price::*;
pub use profile::{VolumeProfile, cumulative_volume_delta, value_area_rows, volume_profile};
pub use ratings::*;
pub use registry::{BarInput, IndicatorOutput, IndicatorSpec, catalog, compute};
pub use statistic::*;
pub use trend::*;
pub use volatility::*;
pub use volume::*;

/// Result alias for indicator functions.
pub type Result<T, E = IndicatorError> = std::result::Result<T, E>;

/// Why an indicator could not be computed.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum IndicatorError {
    /// A parameter is outside its valid range.
    #[error("parameter `{name}` = {value} is invalid: expected {expected}")]
    InvalidParameter {
        /// Parameter name.
        name: &'static str,
        /// The rejected value, rendered as text.
        value: String,
        /// What would have been accepted.
        expected: String,
    },
    /// Two input series that must align have different lengths.
    #[error("input `{series}` has {len} values but `{reference}` has {expected}")]
    LengthMismatch {
        /// The offending series.
        series: &'static str,
        /// Its length.
        len: usize,
        /// The series it was compared with.
        reference: &'static str,
        /// That series' length.
        expected: usize,
    },
    /// An input value is `NaN` or infinite.
    #[error("input `{series}` has a non-finite value at index {index}")]
    NonFiniteInput {
        /// The offending series.
        series: &'static str,
        /// Index of the first non-finite value.
        index: usize,
    },
    /// The registry has no indicator with this id.
    #[error("unknown indicator `{0}`")]
    UnknownIndicator(String),
    /// A parameter name the indicator does not take, or a value of the wrong type.
    #[error("{0}")]
    BadParameters(String),
    /// The indicator needs an input the caller did not provide (e.g. timestamps for VWAP).
    #[error("indicator `{indicator}` needs the `{input}` input")]
    MissingInput {
        /// Indicator id.
        indicator: String,
        /// Name of the missing input.
        input: &'static str,
    },
}

/// Which price a single-series indicator reads from a bar, as in TradingView's `source` input.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PriceSource {
    /// Open.
    Open,
    /// High.
    High,
    /// Low.
    Low,
    /// Close.
    Close,
    /// `(high + low) / 2`.
    Hl2,
    /// `(high + low + close) / 3`.
    Hlc3,
    /// `(open + high + low + close) / 4`.
    Ohlc4,
    /// `(high + low + close + close) / 4`.
    Hlcc4,
}

impl PriceSource {
    /// Every source, in catalog order.
    pub const ALL: [Self; 8] = [
        Self::Open,
        Self::High,
        Self::Low,
        Self::Close,
        Self::Hl2,
        Self::Hlc3,
        Self::Ohlc4,
        Self::Hlcc4,
    ];

    /// Catalog name (`close`, `hl2`, ...).
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::High => "high",
            Self::Low => "low",
            Self::Close => "close",
            Self::Hl2 => "hl2",
            Self::Hlc3 => "hlc3",
            Self::Ohlc4 => "ohlc4",
            Self::Hlcc4 => "hlcc4",
        }
    }

    /// Parses a catalog name.
    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|s| s.as_str() == name)
    }

    /// The selected series; borrowed for the raw fields, computed for the composites.
    ///
    /// Fails when the four series differ in length or hold a non-finite value.
    pub fn select<'a>(
        self,
        open: &'a [f64],
        high: &'a [f64],
        low: &'a [f64],
        close: &'a [f64],
    ) -> Result<Cow<'a, [f64]>> {
        check_inputs(&[
            ("open", open),
            ("high", high),
            ("low", low),
            ("close", close),
        ])?;
        Ok(match self {
            Self::Open => Cow::Borrowed(open),
            Self::High => Cow::Borrowed(high),
            Self::Low => Cow::Borrowed(low),
            Self::Close => Cow::Borrowed(close),
            Self::Hl2 => Cow::Owned(price::hl2(high, low)),
            Self::Hlc3 => Cow::Owned(price::hlc3(high, low, close)),
            Self::Ohlc4 => Cow::Owned(price::ohlc4(open, high, low, close)),
            Self::Hlcc4 => Cow::Owned(price::hlcc4(high, low, close)),
        })
    }
}

/// Moving-average flavour for indicators that let the user choose one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MaType {
    /// Simple moving average.
    Sma,
    /// Exponential moving average.
    Ema,
}

impl MaType {
    /// Catalog name.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Sma => "sma",
            Self::Ema => "ema",
        }
    }

    /// Parses a catalog name.
    pub fn parse(name: &str) -> Option<Self> {
        [Self::Sma, Self::Ema]
            .into_iter()
            .find(|m| m.as_str() == name)
    }
}

/// Checks that every named series is finite and as long as the first one; returns that length.
pub(crate) fn check_inputs(series: &[(&'static str, &[f64])]) -> Result<usize> {
    let Some(&(first_name, first)) = series.first() else {
        return Ok(0);
    };
    for &(name, values) in series {
        if values.len() != first.len() {
            return Err(IndicatorError::LengthMismatch {
                series: name,
                len: values.len(),
                reference: first_name,
                expected: first.len(),
            });
        }
        if let Some(index) = values.iter().position(|v| !v.is_finite()) {
            return Err(IndicatorError::NonFiniteInput {
                series: name,
                index,
            });
        }
    }
    Ok(first.len())
}

/// Rejects a period below `min`.
pub(crate) fn check_period(name: &'static str, value: usize, min: usize) -> Result<()> {
    if value < min {
        return Err(IndicatorError::InvalidParameter {
            name,
            value: value.to_string(),
            expected: format!("an integer >= {min}"),
        });
    }
    Ok(())
}

/// Rejects a fast/slow pair unless `1 <= fast < slow`.
pub(crate) fn check_fast_slow(fast: usize, slow: usize) -> Result<()> {
    check_period("fast_period", fast, 1)?;
    check_period("slow_period", slow, 2)?;
    if fast >= slow {
        return Err(IndicatorError::InvalidParameter {
            name: "fast_period",
            value: fast.to_string(),
            expected: format!("an integer below slow_period ({slow})"),
        });
    }
    Ok(())
}

/// Rejects a float outside `[min, max]` (or a non-finite one).
pub(crate) fn check_range(name: &'static str, value: f64, min: f64, max: f64) -> Result<()> {
    if !value.is_finite() || value < min || value > max {
        return Err(IndicatorError::InvalidParameter {
            name,
            value: value.to_string(),
            expected: format!("a number in [{min}, {max}]"),
        });
    }
    Ok(())
}

/// Upper / middle / lower band triple (Bollinger, Keltner, Donchian, envelopes, ...).
#[derive(Debug, Clone, PartialEq)]
pub struct Bands {
    /// Upper band.
    pub upper: Vec<f64>,
    /// Middle line (basis).
    pub middle: Vec<f64>,
    /// Lower band.
    pub lower: Vec<f64>,
}

/// A line and the average it is read against (KST, SMI, Klinger, volume indices, ...).
#[derive(Debug, Clone, PartialEq)]
pub struct Signalled {
    /// The indicator line.
    pub value: Vec<f64>,
    /// Its signal line.
    pub signal: Vec<f64>,
}
