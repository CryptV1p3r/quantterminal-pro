//! The chart-indicator catalog and its dynamic dispatcher.
//!
//! The UI, the screener and the WebAssembly build address indicators by id with a JSON object
//! of parameters; [`catalog`] describes every id (parameters with defaults and ranges, inputs,
//! outputs) so a client can build its settings dialog without hard-coding anything.
//! Two-series statistics ([`super::beta`], [`super::correl`]) and distributions
//! ([`super::volume_profile`]) are not chart series and are called directly.

use serde::Serialize;
use serde_json::{Map, Value};

use super::{
    Bands, IndicatorError, MaType, PivotKind, PriceSource, Result, Signalled, VwapAnchor, momentum,
    overlap, pattern, pivots, price, ratings, statistic, trend, volatility, volume,
};
use crate::columnar::views::BarColumns;

/// Where an indicator is usually drawn and how it is grouped in the picker.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Category {
    /// Moving averages and bands drawn over price.
    Overlap,
    /// Trend-following overlays (SAR, Supertrend, Ichimoku, Alligator).
    Trend,
    /// Oscillators and directional movement.
    Momentum,
    /// Range and dispersion.
    Volatility,
    /// Volume and money flow.
    Volume,
    /// Regression and rolling statistics.
    Statistic,
    /// Per-bar price transforms.
    Price,
    /// Candlestick patterns (`+100` bullish, `-100` bearish, `0` none).
    Pattern,
}

/// What pins an indicator's numbers in the test suite.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Reference {
    /// Reproduces TA-Lib 0.8.4 (`fixtures/indicators/talib.json`).
    Talib,
    /// Matches a line-by-line implementation of the published formula
    /// (`fixtures/indicators/definitional.json`).
    Definitional,
}

/// A bar field an indicator reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Input {
    /// Open price.
    Open,
    /// High price.
    High,
    /// Low price.
    Low,
    /// Close price.
    Close,
    /// Base volume.
    Volume,
    /// Bar open time (epoch milliseconds).
    Timestamp,
}

/// Type, default and valid range of one parameter.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ParamKind {
    /// Whole number in `[min, max]`.
    Int {
        /// Default value.
        default: i64,
        /// Smallest accepted value.
        min: i64,
        /// Largest accepted value.
        max: i64,
    },
    /// Real number in `[min, max]`.
    Float {
        /// Default value.
        default: f64,
        /// Smallest accepted value.
        min: f64,
        /// Largest accepted value.
        max: f64,
    },
    /// One of a fixed set of names.
    Choice {
        /// Default option.
        default: &'static str,
        /// Accepted options.
        options: &'static [&'static str],
    },
}

/// One named parameter.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct ParamSpec {
    /// Name used in the parameter object.
    pub name: &'static str,
    /// Type, default and range.
    #[serde(flatten)]
    pub kind: ParamKind,
}

/// Catalog entry for one chart indicator.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct IndicatorSpec {
    /// Stable id (`rsi`, `bbands`, ...).
    pub id: &'static str,
    /// Display name.
    pub name: &'static str,
    /// Picker group.
    pub category: Category,
    /// `true` when drawn on the price pane, `false` for its own pane.
    pub overlay: bool,
    /// Bar fields read (besides any `source` choice).
    pub inputs: &'static [Input],
    /// Parameters, in display order.
    pub params: &'static [ParamSpec],
    /// Output series names, in the order [`compute`] returns them.
    pub outputs: &'static [&'static str],
    /// What pins the numbers.
    pub reference: Reference,
}

/// Bar series an indicator is computed from; all slices must have the same length.
#[derive(Debug, Clone, Copy)]
pub struct BarInput<'a> {
    /// Open prices.
    pub open: &'a [f64],
    /// High prices.
    pub high: &'a [f64],
    /// Low prices.
    pub low: &'a [f64],
    /// Close prices.
    pub close: &'a [f64],
    /// Base volume.
    pub volume: &'a [f64],
    /// Bar open times in epoch milliseconds (needed by anchored indicators such as VWAP).
    pub ts_open_ms: Option<&'a [i64]>,
}

impl<'a> BarInput<'a> {
    /// Zero-copy input from canonical bar columns.
    pub fn from_bars(bars: &BarColumns<'a>) -> Self {
        Self {
            open: bars.open,
            high: bars.high,
            low: bars.low,
            close: bars.close,
            volume: bars.volume,
            ts_open_ms: Some(bars.ts_open),
        }
    }

    /// Number of bars.
    pub fn len(&self) -> usize {
        self.close.len()
    }

    /// `true` when there are no bars.
    pub fn is_empty(&self) -> bool {
        self.close.is_empty()
    }

    pub(crate) fn check_lengths(&self) -> Result<()> {
        let expected = self.close.len();
        let named = [
            ("open", self.open.len()),
            ("high", self.high.len()),
            ("low", self.low.len()),
            ("volume", self.volume.len()),
            ("ts_open", self.ts_open_ms.map_or(expected, <[i64]>::len)),
        ];
        for (series, len) in named {
            if len != expected {
                return Err(IndicatorError::LengthMismatch {
                    series,
                    len,
                    reference: "close",
                    expected,
                });
            }
        }
        Ok(())
    }
}

/// One computed series.
#[derive(Debug, Clone, PartialEq)]
pub struct IndicatorOutput {
    /// Output name from [`IndicatorSpec::outputs`].
    pub name: &'static str,
    /// One value per bar (`NaN` during warm-up).
    pub values: Vec<f64>,
    /// Bars to shift the series when drawing: positive draws it to the right (Ichimoku
    /// spans, Alligator), negative to the left (Ichimoku lagging span).
    pub offset: i64,
}

const MAX_PERIOD: i64 = 100_000;
const SOURCES: &[&str] = &[
    "open", "high", "low", "close", "hl2", "hlc3", "ohlc4", "hlcc4",
];
const MA_TYPES: &[&str] = &["sma", "ema"];
const ANCHORS: &[&str] = &["day", "week", "month", "quarter", "year"];
const PIVOT_ANCHORS: &[&str] = &["auto", "day", "week", "month", "quarter", "year"];
const PIVOT_KINDS: &[&str] = &[
    "traditional",
    "fibonacci",
    "woodie",
    "classic",
    "dm",
    "camarilla",
];

const fn int(name: &'static str, default: i64, min: i64) -> ParamSpec {
    ParamSpec {
        name,
        kind: ParamKind::Int {
            default,
            min,
            max: MAX_PERIOD,
        },
    }
}
const fn float(name: &'static str, default: f64, min: f64, max: f64) -> ParamSpec {
    ParamSpec {
        name,
        kind: ParamKind::Float { default, min, max },
    }
}
const fn choice(
    name: &'static str,
    default: &'static str,
    options: &'static [&'static str],
) -> ParamSpec {
    ParamSpec {
        name,
        kind: ParamKind::Choice { default, options },
    }
}
const fn period(default: i64) -> ParamSpec {
    int("period", default, 1)
}
const SOURCE: ParamSpec = choice("source", "close", SOURCES);
const MULT: ParamSpec = float("multiplier", 2.0, 0.0, 1_000.0);

const OHLC: &[Input] = &[Input::Open, Input::High, Input::Low, Input::Close];
const HL: &[Input] = &[Input::High, Input::Low];
const HLC: &[Input] = &[Input::High, Input::Low, Input::Close];
const HLCV: &[Input] = &[Input::High, Input::Low, Input::Close, Input::Volume];
const CV: &[Input] = &[Input::Close, Input::Volume];
const V: &[Input] = &[Input::Volume];
const OHLCT: &[Input] = &[
    Input::Open,
    Input::High,
    Input::Low,
    Input::Close,
    Input::Timestamp,
];
const VALUE: &[&str] = &["value"];
const BANDS: &[&str] = &["upper", "middle", "lower"];
const SIGNALLED: &[&str] = &["value", "signal"];
const WITH_HISTOGRAM: &[&str] = &["value", "signal", "histogram"];

#[allow(clippy::too_many_arguments)]
const fn spec(
    id: &'static str,
    name: &'static str,
    category: Category,
    overlay: bool,
    inputs: &'static [Input],
    params: &'static [ParamSpec],
    outputs: &'static [&'static str],
    reference: Reference,
) -> IndicatorSpec {
    IndicatorSpec {
        id,
        name,
        category,
        overlay,
        inputs,
        params,
        outputs,
        reference,
    }
}

use Category::{Momentum, Overlap, Pattern, Price, Statistic, Trend, Volatility, Volume};
use Reference::{Definitional as Def, Talib};

static CATALOG: &[IndicatorSpec] = &[
    // --- Overlap (TA-Lib) ---
    spec(
        "sma",
        "Simple Moving Average",
        Overlap,
        true,
        OHLC,
        &[SOURCE, period(9)],
        VALUE,
        Talib,
    ),
    spec(
        "ema",
        "Exponential Moving Average",
        Overlap,
        true,
        OHLC,
        &[SOURCE, period(9)],
        VALUE,
        Talib,
    ),
    spec(
        "wma",
        "Weighted Moving Average",
        Overlap,
        true,
        OHLC,
        &[SOURCE, period(9)],
        VALUE,
        Talib,
    ),
    spec(
        "dema",
        "Double Exponential Moving Average",
        Overlap,
        true,
        OHLC,
        &[SOURCE, period(9)],
        VALUE,
        Talib,
    ),
    spec(
        "tema",
        "Triple Exponential Moving Average",
        Overlap,
        true,
        OHLC,
        &[SOURCE, period(9)],
        VALUE,
        Talib,
    ),
    spec(
        "trima",
        "Triangular Moving Average",
        Overlap,
        true,
        OHLC,
        &[SOURCE, period(20)],
        VALUE,
        Talib,
    ),
    spec(
        "kama",
        "Kaufman Adaptive Moving Average",
        Overlap,
        true,
        OHLC,
        &[SOURCE, int("period", 10, 2)],
        VALUE,
        Talib,
    ),
    spec(
        "t3",
        "Tillson T3",
        Overlap,
        true,
        OHLC,
        &[SOURCE, period(5), float("v_factor", 0.7, 0.0, 1.0)],
        VALUE,
        Talib,
    ),
    spec(
        "bbands",
        "Bollinger Bands",
        Overlap,
        true,
        OHLC,
        &[SOURCE, period(20), MULT],
        BANDS,
        Talib,
    ),
    spec(
        "midpoint",
        "Midpoint",
        Overlap,
        true,
        OHLC,
        &[SOURCE, period(14)],
        VALUE,
        Talib,
    ),
    spec(
        "midprice",
        "Midprice",
        Overlap,
        true,
        HL,
        &[period(14)],
        VALUE,
        Talib,
    ),
    spec(
        "accbands",
        "Acceleration Bands",
        Overlap,
        true,
        HLC,
        &[period(20)],
        BANDS,
        Talib,
    ),
    spec(
        "sar",
        "Parabolic SAR",
        Trend,
        true,
        HL,
        &[
            float("acceleration", 0.02, 0.0, 1.0),
            float("maximum", 0.2, 0.0, 1.0),
        ],
        VALUE,
        Talib,
    ),
    // --- Momentum (TA-Lib) ---
    spec(
        "rsi",
        "Relative Strength Index",
        Momentum,
        false,
        OHLC,
        &[SOURCE, period(14)],
        VALUE,
        Talib,
    ),
    spec(
        "macd",
        "MACD",
        Momentum,
        false,
        OHLC,
        &[
            SOURCE,
            int("fast_period", 12, 1),
            int("slow_period", 26, 2),
            int("signal_period", 9, 1),
        ],
        &["macd", "signal", "histogram"],
        Talib,
    ),
    spec(
        "stoch",
        "Stochastic",
        Momentum,
        false,
        HLC,
        &[
            int("k_period", 14, 1),
            int("k_smoothing", 1, 1),
            int("d_period", 3, 1),
        ],
        &["k", "d"],
        Talib,
    ),
    spec(
        "stochrsi",
        "Stochastic RSI",
        Momentum,
        false,
        OHLC,
        &[
            SOURCE,
            int("rsi_period", 14, 1),
            int("stoch_period", 14, 1),
            int("k_smoothing", 3, 1),
            int("d_period", 3, 1),
        ],
        &["k", "d"],
        Talib,
    ),
    spec(
        "adx",
        "Average Directional Index",
        Momentum,
        false,
        HLC,
        &[period(14)],
        VALUE,
        Talib,
    ),
    spec(
        "adxr",
        "Average Directional Movement Rating",
        Momentum,
        false,
        HLC,
        &[period(14)],
        VALUE,
        Talib,
    ),
    spec(
        "dx",
        "Directional Movement Index",
        Momentum,
        false,
        HLC,
        &[period(14)],
        VALUE,
        Talib,
    ),
    spec(
        "plus_di",
        "Plus Directional Indicator",
        Momentum,
        false,
        HLC,
        &[period(14)],
        VALUE,
        Talib,
    ),
    spec(
        "minus_di",
        "Minus Directional Indicator",
        Momentum,
        false,
        HLC,
        &[period(14)],
        VALUE,
        Talib,
    ),
    spec(
        "plus_dm",
        "Plus Directional Movement",
        Momentum,
        false,
        HL,
        &[period(14)],
        VALUE,
        Talib,
    ),
    spec(
        "minus_dm",
        "Minus Directional Movement",
        Momentum,
        false,
        HL,
        &[period(14)],
        VALUE,
        Talib,
    ),
    spec(
        "cci",
        "Commodity Channel Index",
        Momentum,
        false,
        HLC,
        &[period(20)],
        VALUE,
        Talib,
    ),
    spec(
        "cmo",
        "Chande Momentum Oscillator",
        Momentum,
        false,
        OHLC,
        &[SOURCE, period(9)],
        VALUE,
        Talib,
    ),
    spec(
        "mom",
        "Momentum",
        Momentum,
        false,
        OHLC,
        &[SOURCE, period(10)],
        VALUE,
        Talib,
    ),
    spec(
        "roc",
        "Rate of Change",
        Momentum,
        false,
        OHLC,
        &[SOURCE, period(9)],
        VALUE,
        Talib,
    ),
    spec(
        "rocp",
        "Rate of Change (fraction)",
        Momentum,
        false,
        OHLC,
        &[SOURCE, period(10)],
        VALUE,
        Talib,
    ),
    spec(
        "rocr",
        "Rate of Change Ratio",
        Momentum,
        false,
        OHLC,
        &[SOURCE, period(10)],
        VALUE,
        Talib,
    ),
    spec(
        "rocr100",
        "Rate of Change Ratio x100",
        Momentum,
        false,
        OHLC,
        &[SOURCE, period(10)],
        VALUE,
        Talib,
    ),
    spec(
        "willr",
        "Williams %R",
        Momentum,
        false,
        HLC,
        &[period(14)],
        VALUE,
        Talib,
    ),
    spec(
        "mfi",
        "Money Flow Index",
        Volume,
        false,
        HLCV,
        &[period(14)],
        VALUE,
        Talib,
    ),
    spec(
        "aroon",
        "Aroon",
        Momentum,
        false,
        HL,
        &[period(14)],
        &["up", "down"],
        Talib,
    ),
    spec(
        "aroonosc",
        "Aroon Oscillator",
        Momentum,
        false,
        HL,
        &[period(14)],
        VALUE,
        Talib,
    ),
    spec(
        "bop",
        "Balance of Power",
        Momentum,
        false,
        OHLC,
        &[],
        VALUE,
        Talib,
    ),
    spec(
        "ppo",
        "Percentage Price Oscillator",
        Momentum,
        false,
        OHLC,
        &[
            SOURCE,
            int("fast_period", 12, 1),
            int("slow_period", 26, 2),
            choice("ma_type", "ema", MA_TYPES),
        ],
        VALUE,
        Talib,
    ),
    spec(
        "apo",
        "Absolute Price Oscillator",
        Momentum,
        false,
        OHLC,
        &[
            SOURCE,
            int("fast_period", 12, 1),
            int("slow_period", 26, 2),
            choice("ma_type", "ema", MA_TYPES),
        ],
        VALUE,
        Talib,
    ),
    spec(
        "trix",
        "TRIX",
        Momentum,
        false,
        OHLC,
        &[SOURCE, period(18)],
        VALUE,
        Talib,
    ),
    spec(
        "ultosc",
        "Ultimate Oscillator",
        Momentum,
        false,
        HLC,
        &[
            int("period_1", 7, 1),
            int("period_2", 14, 1),
            int("period_3", 28, 1),
        ],
        VALUE,
        Talib,
    ),
    spec(
        "imi",
        "Intraday Momentum Index",
        Momentum,
        false,
        &[Input::Open, Input::Close],
        &[period(14)],
        VALUE,
        Talib,
    ),
    // --- Volatility (TA-Lib) ---
    spec(
        "atr",
        "Average True Range",
        Volatility,
        false,
        HLC,
        &[period(14)],
        VALUE,
        Talib,
    ),
    spec(
        "natr",
        "Normalized Average True Range",
        Volatility,
        false,
        HLC,
        &[period(14)],
        VALUE,
        Talib,
    ),
    spec(
        "trange",
        "True Range",
        Volatility,
        false,
        HLC,
        &[],
        VALUE,
        Talib,
    ),
    spec(
        "stddev",
        "Standard Deviation",
        Volatility,
        false,
        OHLC,
        &[SOURCE, period(20), float("multiplier", 1.0, 0.0, 1_000.0)],
        VALUE,
        Talib,
    ),
    spec(
        "var",
        "Variance",
        Volatility,
        false,
        OHLC,
        &[SOURCE, period(20)],
        VALUE,
        Talib,
    ),
    spec(
        "avgdev",
        "Average Deviation",
        Volatility,
        false,
        OHLC,
        &[SOURCE, period(20)],
        VALUE,
        Talib,
    ),
    // --- Volume (TA-Lib) ---
    spec(
        "obv",
        "On Balance Volume",
        Volume,
        false,
        CV,
        &[],
        VALUE,
        Talib,
    ),
    spec(
        "ad",
        "Accumulation/Distribution",
        Volume,
        false,
        HLCV,
        &[],
        VALUE,
        Talib,
    ),
    spec(
        "adosc",
        "Chaikin Oscillator",
        Volume,
        false,
        HLCV,
        &[int("fast_period", 3, 1), int("slow_period", 10, 2)],
        VALUE,
        Talib,
    ),
    // --- Statistics (TA-Lib) ---
    spec(
        "linearreg",
        "Linear Regression (LSMA)",
        Statistic,
        true,
        OHLC,
        &[SOURCE, int("period", 14, 2)],
        VALUE,
        Talib,
    ),
    spec(
        "linearreg_slope",
        "Linear Regression Slope",
        Statistic,
        false,
        OHLC,
        &[SOURCE, int("period", 14, 2)],
        VALUE,
        Talib,
    ),
    spec(
        "linearreg_intercept",
        "Linear Regression Intercept",
        Statistic,
        true,
        OHLC,
        &[SOURCE, int("period", 14, 2)],
        VALUE,
        Talib,
    ),
    spec(
        "linearreg_angle",
        "Linear Regression Angle",
        Statistic,
        false,
        OHLC,
        &[SOURCE, int("period", 14, 2)],
        VALUE,
        Talib,
    ),
    spec(
        "tsf",
        "Time Series Forecast",
        Statistic,
        true,
        OHLC,
        &[SOURCE, int("period", 14, 2)],
        VALUE,
        Talib,
    ),
    spec(
        "highest",
        "Highest",
        Statistic,
        true,
        OHLC,
        &[choice("source", "high", SOURCES), period(14)],
        VALUE,
        Talib,
    ),
    spec(
        "lowest",
        "Lowest",
        Statistic,
        true,
        OHLC,
        &[choice("source", "low", SOURCES), period(14)],
        VALUE,
        Talib,
    ),
    // --- Price transforms (TA-Lib) ---
    spec(
        "avgprice",
        "Average Price (OHLC4)",
        Price,
        true,
        OHLC,
        &[],
        VALUE,
        Talib,
    ),
    spec(
        "medprice",
        "Median Price (HL2)",
        Price,
        true,
        HL,
        &[],
        VALUE,
        Talib,
    ),
    spec(
        "typprice",
        "Typical Price (HLC3)",
        Price,
        true,
        HLC,
        &[],
        VALUE,
        Talib,
    ),
    spec(
        "wclprice",
        "Weighted Close Price",
        Price,
        true,
        HLC,
        &[],
        VALUE,
        Talib,
    ),
    // --- Definitional (TradingView built-ins beyond TA-Lib) ---
    spec(
        "rma",
        "Smoothed Moving Average (RMA)",
        Overlap,
        true,
        OHLC,
        &[SOURCE, period(14)],
        VALUE,
        Def,
    ),
    spec(
        "hma",
        "Hull Moving Average",
        Overlap,
        true,
        OHLC,
        &[SOURCE, int("period", 9, 2)],
        VALUE,
        Def,
    ),
    spec(
        "vwma",
        "Volume Weighted Moving Average",
        Overlap,
        true,
        &[
            Input::Open,
            Input::High,
            Input::Low,
            Input::Close,
            Input::Volume,
        ],
        &[SOURCE, period(20)],
        VALUE,
        Def,
    ),
    spec(
        "alma",
        "Arnaud Legoux Moving Average",
        Overlap,
        true,
        OHLC,
        &[
            SOURCE,
            period(9),
            float("offset", 0.85, 0.0, 1.0),
            float("sigma", 6.0, 0.001, 1_000.0),
        ],
        VALUE,
        Def,
    ),
    spec(
        "mcginley",
        "McGinley Dynamic",
        Overlap,
        true,
        OHLC,
        &[SOURCE, period(14)],
        VALUE,
        Def,
    ),
    spec(
        "keltner",
        "Keltner Channels",
        Overlap,
        true,
        OHLC,
        &[SOURCE, period(20), MULT, int("atr_period", 10, 1)],
        BANDS,
        Def,
    ),
    spec(
        "donchian",
        "Donchian Channels",
        Overlap,
        true,
        HL,
        &[period(20)],
        BANDS,
        Def,
    ),
    spec(
        "envelopes",
        "Envelopes",
        Overlap,
        true,
        OHLC,
        &[
            SOURCE,
            period(20),
            float("percent", 10.0, 0.0, 100.0),
            choice("ma_type", "sma", MA_TYPES),
        ],
        BANDS,
        Def,
    ),
    spec(
        "supertrend",
        "Supertrend",
        Trend,
        true,
        HLC,
        &[int("atr_period", 10, 1), float("factor", 3.0, 0.0, 1_000.0)],
        &["value", "direction"],
        Def,
    ),
    spec(
        "ichimoku",
        "Ichimoku Cloud",
        Trend,
        true,
        HLC,
        &[
            int("conversion_period", 9, 1),
            int("base_period", 26, 1),
            int("span_b_period", 52, 1),
            int("displacement", 26, 1),
        ],
        &["conversion", "base", "span_a", "span_b", "lagging"],
        Def,
    ),
    spec(
        "alligator",
        "Williams Alligator",
        Trend,
        true,
        HL,
        &[
            int("jaw_period", 13, 1),
            int("teeth_period", 8, 1),
            int("lips_period", 5, 1),
            int("jaw_offset", 8, 0),
            int("teeth_offset", 5, 0),
            int("lips_offset", 3, 0),
        ],
        &["jaw", "teeth", "lips"],
        Def,
    ),
    spec(
        "bb_percent_b",
        "Bollinger Bands %B",
        Volatility,
        false,
        OHLC,
        &[SOURCE, period(20), MULT],
        VALUE,
        Def,
    ),
    spec(
        "bb_bandwidth",
        "Bollinger BandWidth",
        Volatility,
        false,
        OHLC,
        &[SOURCE, period(20), MULT],
        VALUE,
        Def,
    ),
    spec(
        "tsi",
        "True Strength Index",
        Momentum,
        false,
        OHLC,
        &[
            SOURCE,
            int("long_period", 25, 1),
            int("short_period", 13, 1),
            int("signal_period", 13, 1),
        ],
        &["value", "signal"],
        Def,
    ),
    spec(
        "awesome_oscillator",
        "Awesome Oscillator",
        Momentum,
        false,
        HL,
        &[int("fast_period", 5, 1), int("slow_period", 34, 2)],
        VALUE,
        Def,
    ),
    spec(
        "vortex",
        "Vortex Indicator",
        Momentum,
        false,
        HLC,
        &[period(14)],
        &["plus", "minus"],
        Def,
    ),
    spec(
        "cmf",
        "Chaikin Money Flow",
        Volume,
        false,
        HLCV,
        &[period(20)],
        VALUE,
        Def,
    ),
    spec(
        "efi",
        "Elder Force Index",
        Volume,
        false,
        CV,
        &[period(13)],
        VALUE,
        Def,
    ),
    spec(
        "eom",
        "Ease of Movement",
        Volume,
        false,
        &[Input::High, Input::Low, Input::Volume],
        &[period(14), float("divisor", 10_000.0, 1e-9, 1e12)],
        VALUE,
        Def,
    ),
    spec(
        "coppock",
        "Coppock Curve",
        Momentum,
        false,
        OHLC,
        &[
            SOURCE,
            int("wma_period", 10, 1),
            int("long_roc_period", 14, 1),
            int("short_roc_period", 11, 1),
        ],
        VALUE,
        Def,
    ),
    spec(
        "dpo",
        "Detrended Price Oscillator",
        Momentum,
        false,
        OHLC,
        &[SOURCE, period(21)],
        VALUE,
        Def,
    ),
    spec(
        "mass_index",
        "Mass Index",
        Volatility,
        false,
        HL,
        &[int("ema_period", 9, 1), int("sum_period", 25, 1)],
        VALUE,
        Def,
    ),
    spec(
        "choppiness",
        "Choppiness Index",
        Volatility,
        false,
        HLC,
        &[int("period", 14, 2)],
        VALUE,
        Def,
    ),
    spec(
        "ulcer_index",
        "Ulcer Index",
        Volatility,
        false,
        OHLC,
        &[SOURCE, period(14)],
        VALUE,
        Def,
    ),
    spec(
        "historical_volatility",
        "Historical Volatility",
        Volatility,
        false,
        OHLC,
        &[
            SOURCE,
            period(10),
            float("periods_per_year", 365.0, 1e-9, 1e9),
        ],
        VALUE,
        Def,
    ),
    spec(
        "pvt",
        "Price Volume Trend",
        Volume,
        false,
        CV,
        &[],
        VALUE,
        Def,
    ),
    spec(
        "vwap",
        "VWAP (anchored)",
        Volume,
        true,
        &[
            Input::High,
            Input::Low,
            Input::Close,
            Input::Volume,
            Input::Timestamp,
        ],
        &[
            choice("anchor", "day", ANCHORS),
            float("band_multiplier", 1.0, 0.0, 1_000.0),
        ],
        &["upper", "vwap", "lower"],
        Def,
    ),
    spec(
        "connors_rsi",
        "Connors RSI",
        Momentum,
        false,
        OHLC,
        &[
            SOURCE,
            int("rsi_period", 3, 1),
            int("streak_period", 2, 1),
            int("rank_period", 100, 1),
        ],
        VALUE,
        Def,
    ),
    spec(
        "volume_oscillator",
        "Volume Oscillator",
        Volume,
        false,
        &[Input::Volume],
        &[int("short_period", 5, 1), int("long_period", 10, 2)],
        VALUE,
        Def,
    ),
    spec(
        "fisher",
        "Fisher Transform",
        Momentum,
        false,
        HL,
        &[period(9)],
        &["value", "trigger"],
        Def,
    ),
    // --- More TradingView built-ins ---
    spec(
        "median",
        "Moving Median",
        Overlap,
        true,
        OHLC,
        &[SOURCE, period(9)],
        VALUE,
        Def,
    ),
    spec(
        "ma_ribbon",
        "Moving Average Ribbon",
        Overlap,
        true,
        OHLC,
        &[
            SOURCE,
            choice("ma_type", "sma", MA_TYPES),
            int("period_1", 20, 1),
            int("period_2", 50, 1),
            int("period_3", 100, 1),
            int("period_4", 200, 1),
        ],
        &["ma_1", "ma_2", "ma_3", "ma_4"],
        Def,
    ),
    spec(
        "linreg_channel",
        "Linear Regression Channel",
        Overlap,
        true,
        OHLC,
        &[
            SOURCE,
            int("period", 100, 2),
            float("deviations", 2.0, 0.0, 1_000.0),
        ],
        BANDS,
        Def,
    ),
    spec(
        "twap",
        "Time Weighted Average Price",
        Overlap,
        true,
        OHLCT,
        &[
            choice("source", "ohlc4", SOURCES),
            choice("anchor", "day", ANCHORS),
        ],
        VALUE,
        Def,
    ),
    spec(
        "pivot_points",
        "Pivot Points Standard",
        Overlap,
        true,
        OHLCT,
        &[
            choice("kind", "traditional", PIVOT_KINDS),
            choice("anchor", "auto", PIVOT_ANCHORS),
        ],
        &[
            "pivot", "r1", "r2", "r3", "r4", "r5", "s1", "s2", "s3", "s4", "s5",
        ],
        Def,
    ),
    spec(
        "chandelier_exit",
        "Chandelier Exit",
        Trend,
        true,
        HLC,
        &[period(22), float("multiplier", 3.0, 0.0, 1_000.0)],
        &["long", "short"],
        Def,
    ),
    spec(
        "chande_kroll_stop",
        "Chande Kroll Stop",
        Trend,
        true,
        HLC,
        &[
            int("atr_period", 10, 1),
            float("multiplier", 1.0, 0.0, 1_000.0),
            int("stop_period", 9, 1),
        ],
        &["long", "short"],
        Def,
    ),
    spec(
        "volatility_stop",
        "Volatility Stop",
        Trend,
        true,
        OHLC,
        &[SOURCE, period(20), MULT],
        &["value", "direction"],
        Def,
    ),
    spec(
        "williams_fractals",
        "Williams Fractals",
        Trend,
        true,
        HL,
        &[period(2)],
        &["high", "low"],
        Def,
    ),
    spec(
        "pivots_high_low",
        "Pivot Points High Low",
        Trend,
        true,
        HL,
        &[int("left_bars", 10, 1), int("right_bars", 10, 1)],
        &["high", "low"],
        Def,
    ),
    spec(
        "zigzag",
        "Zig Zag",
        Trend,
        true,
        HL,
        &[float("deviation", 5.0, 0.0, 100.0)],
        &["pivot", "pivot_age", "swing", "swing_age"],
        Def,
    ),
    spec(
        "technical_ratings",
        "Technical Ratings",
        Momentum,
        false,
        HLCV,
        &[],
        &["value", "averages", "oscillators"],
        Def,
    ),
    spec(
        "dmi",
        "Directional Movement Index",
        Momentum,
        false,
        HLC,
        &[period(14)],
        &["plus_di", "minus_di", "adx"],
        Talib,
    ),
    spec(
        "accelerator_oscillator",
        "Accelerator Oscillator",
        Momentum,
        false,
        HL,
        &[
            int("fast_period", 5, 1),
            int("slow_period", 34, 2),
            int("signal_period", 5, 1),
        ],
        VALUE,
        Def,
    ),
    spec(
        "bull_bear_power",
        "Bull Bear Power",
        Momentum,
        false,
        HLC,
        &[period(13)],
        VALUE,
        Def,
    ),
    spec(
        "kst",
        "Know Sure Thing",
        Momentum,
        false,
        OHLC,
        &[
            SOURCE,
            int("roc_period_1", 10, 1),
            int("roc_period_2", 15, 1),
            int("roc_period_3", 20, 1),
            int("roc_period_4", 30, 1),
            int("sma_period_1", 10, 1),
            int("sma_period_2", 10, 1),
            int("sma_period_3", 10, 1),
            int("sma_period_4", 15, 1),
            int("signal_period", 9, 1),
        ],
        SIGNALLED,
        Def,
    ),
    spec(
        "stochastic_momentum",
        "Stochastic Momentum Index",
        Momentum,
        false,
        HLC,
        &[
            period(10),
            int("smoothing", 3, 1),
            int("signal_period", 3, 1),
        ],
        SIGNALLED,
        Def,
    ),
    spec(
        "smi_ergodic",
        "SMI Ergodic Oscillator",
        Momentum,
        false,
        OHLC,
        &[
            SOURCE,
            int("long_period", 20, 1),
            int("short_period", 5, 1),
            int("signal_period", 5, 1),
        ],
        WITH_HISTOGRAM,
        Def,
    ),
    spec(
        "relative_vigor",
        "Relative Vigor Index",
        Momentum,
        false,
        OHLC,
        &[period(10)],
        SIGNALLED,
        Def,
    ),
    spec(
        "relative_volatility",
        "Relative Volatility Index",
        Volatility,
        false,
        OHLC,
        &[SOURCE, period(10), int("smoothing", 14, 1)],
        VALUE,
        Def,
    ),
    spec(
        "rank_correlation",
        "Rank Correlation Index",
        Momentum,
        false,
        OHLC,
        &[
            SOURCE,
            int("short_period", 10, 2),
            int("mid_period", 30, 2),
            int("long_period", 50, 2),
        ],
        &["short", "mid", "long"],
        Def,
    ),
    spec(
        "trend_strength",
        "Trend Strength Index",
        Momentum,
        false,
        OHLC,
        &[SOURCE, int("period", 14, 2)],
        VALUE,
        Def,
    ),
    spec(
        "woodies_cci",
        "Woodies CCI",
        Momentum,
        false,
        HLC,
        &[int("cci_period", 14, 1), int("turbo_period", 6, 1)],
        &["cci", "turbo"],
        Def,
    ),
    spec(
        "adr",
        "Average Day Range",
        Volatility,
        false,
        HL,
        &[period(14)],
        VALUE,
        Def,
    ),
    spec(
        "bbtrend",
        "BBTrend",
        Volatility,
        false,
        OHLC,
        &[
            SOURCE,
            int("short_period", 20, 1),
            int("long_period", 50, 1),
            MULT,
        ],
        VALUE,
        Def,
    ),
    spec(
        "klinger",
        "Klinger Oscillator",
        Volume,
        false,
        HLCV,
        &[
            int("fast_period", 34, 1),
            int("slow_period", 55, 2),
            int("signal_period", 13, 1),
        ],
        SIGNALLED,
        Def,
    ),
    spec(
        "pvo",
        "Percentage Volume Oscillator",
        Volume,
        false,
        V,
        &[
            int("fast_period", 12, 1),
            int("slow_period", 26, 2),
            int("signal_period", 9, 1),
        ],
        WITH_HISTOGRAM,
        Def,
    ),
    spec(
        "nvi",
        "Negative Volume Index",
        Volume,
        false,
        CV,
        &[int("signal_period", 255, 1)],
        SIGNALLED,
        Def,
    ),
    spec(
        "pvi",
        "Positive Volume Index",
        Volume,
        false,
        CV,
        &[int("signal_period", 255, 1)],
        SIGNALLED,
        Def,
    ),
    spec(
        "net_volume",
        "Net Volume",
        Volume,
        false,
        CV,
        &[],
        VALUE,
        Def,
    ),
    spec(
        "relative_volume",
        "Relative Volume",
        Volume,
        false,
        V,
        &[period(20)],
        VALUE,
        Def,
    ),
    // --- Candlestick patterns (TA-Lib) ---
    spec(
        "cdl_engulfing",
        "Engulfing",
        Pattern,
        false,
        OHLC,
        &[],
        VALUE,
        Talib,
    ),
    spec(
        "cdl_hammer",
        "Hammer",
        Pattern,
        false,
        OHLC,
        &[],
        VALUE,
        Talib,
    ),
    spec(
        "cdl_hanging_man",
        "Hanging Man",
        Pattern,
        false,
        OHLC,
        &[],
        VALUE,
        Talib,
    ),
    spec(
        "cdl_inverted_hammer",
        "Inverted Hammer",
        Pattern,
        false,
        OHLC,
        &[],
        VALUE,
        Talib,
    ),
    spec(
        "cdl_shooting_star",
        "Shooting Star",
        Pattern,
        false,
        OHLC,
        &[],
        VALUE,
        Talib,
    ),
    spec("cdl_doji", "Doji", Pattern, false, OHLC, &[], VALUE, Talib),
    spec(
        "cdl_morning_star",
        "Morning Star",
        Pattern,
        false,
        OHLC,
        &[float("penetration", 0.3, 0.0, 1_000.0)],
        VALUE,
        Talib,
    ),
    spec(
        "cdl_evening_star",
        "Evening Star",
        Pattern,
        false,
        OHLC,
        &[float("penetration", 0.3, 0.0, 1_000.0)],
        VALUE,
        Talib,
    ),
    spec(
        "cdl_harami",
        "Harami",
        Pattern,
        false,
        OHLC,
        &[],
        VALUE,
        Talib,
    ),
    spec(
        "cdl_piercing",
        "Piercing Line",
        Pattern,
        false,
        OHLC,
        &[],
        VALUE,
        Talib,
    ),
    spec(
        "cdl_dark_cloud_cover",
        "Dark Cloud Cover",
        Pattern,
        false,
        OHLC,
        &[float("penetration", 0.5, 0.0, 1_000.0)],
        VALUE,
        Talib,
    ),
];

/// Every chart indicator, in picker order.
pub fn catalog() -> &'static [IndicatorSpec] {
    CATALOG
}

/// The catalog entry for `id`.
pub fn find(id: &str) -> Option<&'static IndicatorSpec> {
    CATALOG.iter().find(|s| s.id == id)
}

/// Validated parameter values with defaults filled in.
struct Params<'a> {
    spec: &'static IndicatorSpec,
    given: &'a Map<String, Value>,
}

impl<'a> Params<'a> {
    fn new(spec: &'static IndicatorSpec, given: &'a Map<String, Value>) -> Result<Self> {
        for (key, value) in given {
            let Some(param) = spec.params.iter().find(|p| p.name == key) else {
                let names: Vec<&str> = spec.params.iter().map(|p| p.name).collect();
                return Err(IndicatorError::BadParameters(format!(
                    "`{}` takes no parameter `{key}` (it takes: {})",
                    spec.id,
                    if names.is_empty() {
                        "none".to_owned()
                    } else {
                        names.join(", ")
                    },
                )));
            };
            Self::check(param, value)?;
        }
        Ok(Self { spec, given })
    }

    fn check(param: &ParamSpec, value: &Value) -> Result<()> {
        let invalid = |expected: String| IndicatorError::InvalidParameter {
            name: param.name,
            value: value.to_string(),
            expected,
        };
        match param.kind {
            ParamKind::Int { min, max, .. } => {
                let v = as_integer(value).ok_or_else(|| invalid("an integer".to_owned()))?;
                if v < min || v > max {
                    return Err(invalid(format!("an integer in [{min}, {max}]")));
                }
            }
            ParamKind::Float { min, max, .. } => {
                let v = value
                    .as_f64()
                    .ok_or_else(|| invalid("a number".to_owned()))?;
                if !(min..=max).contains(&v) {
                    return Err(invalid(format!("a number in [{min}, {max}]")));
                }
            }
            ParamKind::Choice { options, .. } => {
                let v = value
                    .as_str()
                    .ok_or_else(|| invalid("a string".to_owned()))?;
                if !options.contains(&v) {
                    return Err(invalid(format!("one of {}", options.join(", "))));
                }
            }
        }
        Ok(())
    }

    fn kind(&self, name: &'static str) -> Result<ParamKind> {
        self.spec
            .params
            .iter()
            .find(|p| p.name == name)
            .map(|p| p.kind)
            .ok_or_else(|| {
                IndicatorError::BadParameters(format!(
                    "`{}` has no parameter `{name}`",
                    self.spec.id
                ))
            })
    }

    fn int(&self, name: &'static str) -> Result<usize> {
        let ParamKind::Int { default, .. } = self.kind(name)? else {
            return Err(IndicatorError::BadParameters(format!(
                "`{name}` is not an integer"
            )));
        };
        let v = self.given.get(name).and_then(as_integer).unwrap_or(default);
        usize::try_from(v).map_err(|_| IndicatorError::InvalidParameter {
            name,
            value: v.to_string(),
            expected: "a non-negative integer".to_owned(),
        })
    }

    fn offset(&self, name: &'static str) -> Result<i64> {
        self.int(name).map(|v| i64::try_from(v).unwrap_or(i64::MAX))
    }

    fn float(&self, name: &'static str) -> Result<f64> {
        let ParamKind::Float { default, .. } = self.kind(name)? else {
            return Err(IndicatorError::BadParameters(format!(
                "`{name}` is not a number"
            )));
        };
        Ok(self
            .given
            .get(name)
            .and_then(Value::as_f64)
            .unwrap_or(default))
    }

    fn choice(&self, name: &'static str) -> Result<&'a str> {
        let ParamKind::Choice { default, .. } = self.kind(name)? else {
            return Err(IndicatorError::BadParameters(format!(
                "`{name}` is not a choice"
            )));
        };
        Ok(self
            .given
            .get(name)
            .and_then(Value::as_str)
            .unwrap_or(default))
    }

    fn ma_type(&self) -> Result<MaType> {
        let name = self.choice("ma_type")?;
        MaType::parse(name).ok_or_else(|| IndicatorError::BadParameters(format!("ma_type {name}")))
    }

    fn source<'b>(&self, bars: &BarInput<'b>) -> Result<std::borrow::Cow<'b, [f64]>> {
        let name = self.choice("source")?;
        let src = PriceSource::parse(name)
            .ok_or_else(|| IndicatorError::BadParameters(format!("source {name}")))?;
        src.select(bars.open, bars.high, bars.low, bars.close)
    }
}

fn as_integer(value: &Value) -> Option<i64> {
    value.as_i64().or_else(|| {
        value
            .as_f64()
            .filter(|f| f.fract() == 0.0 && f.abs() < 9.0e15)
            .map(|f| f as i64)
    })
}

fn series(name: &'static str, values: Vec<f64>) -> IndicatorOutput {
    IndicatorOutput {
        name,
        values,
        offset: 0,
    }
}

fn single(values: Vec<f64>) -> Vec<IndicatorOutput> {
    vec![series("value", values)]
}

fn bands(b: Bands) -> Vec<IndicatorOutput> {
    vec![
        series("upper", b.upper),
        series("middle", b.middle),
        series("lower", b.lower),
    ]
}

fn signalled(s: Signalled) -> Vec<IndicatorOutput> {
    vec![series("value", s.value), series("signal", s.signal)]
}

/// A line, its signal and the difference of the two as a histogram.
fn with_histogram(s: Signalled) -> Vec<IndicatorOutput> {
    let histogram = s
        .value
        .iter()
        .zip(&s.signal)
        .map(|(v, signal)| v - signal)
        .collect();
    vec![
        series("value", s.value),
        series("signal", s.signal),
        series("histogram", histogram),
    ]
}

/// Swing points sit on the bar that confirmed them; `back` bars earlier is where they are drawn.
fn swings(s: pivots::Swings, back: i64) -> Vec<IndicatorOutput> {
    [("high", s.high), ("low", s.low)]
        .into_iter()
        .map(|(name, values)| IndicatorOutput {
            name,
            values,
            offset: -back,
        })
        .collect()
}

/// Computes indicator `id` on `bars` with `params` (a JSON object; absent keys take their
/// defaults, unknown keys and out-of-range values are errors). Outputs come back in the
/// order of [`IndicatorSpec::outputs`].
pub fn compute(
    id: &str,
    params: &Map<String, Value>,
    bars: &BarInput<'_>,
) -> Result<Vec<IndicatorOutput>> {
    let spec = find(id).ok_or_else(|| IndicatorError::UnknownIndicator(id.to_owned()))?;
    bars.check_lengths()?;
    let p = Params::new(spec, params)?;
    let (o, h, l, c, v) = (bars.open, bars.high, bars.low, bars.close, bars.volume);
    let n = || p.int("period");
    let times = || {
        bars.ts_open_ms.ok_or_else(|| IndicatorError::MissingInput {
            indicator: spec.id.to_owned(),
            input: "ts_open",
        })
    };
    let anchor = || {
        let name = p.choice("anchor")?;
        VwapAnchor::parse(name)
            .ok_or_else(|| IndicatorError::BadParameters(format!("anchor {name}")))
    };
    Ok(match spec.id {
        "sma" => single(overlap::sma(&p.source(bars)?, n()?)?),
        "ema" => single(overlap::ema(&p.source(bars)?, n()?)?),
        "wma" => single(overlap::wma(&p.source(bars)?, n()?)?),
        "dema" => single(overlap::dema(&p.source(bars)?, n()?)?),
        "tema" => single(overlap::tema(&p.source(bars)?, n()?)?),
        "trima" => single(overlap::trima(&p.source(bars)?, n()?)?),
        "kama" => single(overlap::kama(&p.source(bars)?, n()?)?),
        "t3" => single(overlap::t3(&p.source(bars)?, n()?, p.float("v_factor")?)?),
        "bbands" => bands(overlap::bbands(
            &p.source(bars)?,
            n()?,
            p.float("multiplier")?,
        )?),
        "midpoint" => single(overlap::midpoint(&p.source(bars)?, n()?)?),
        "midprice" => single(overlap::midprice(h, l, n()?)?),
        "accbands" => bands(overlap::accbands(h, l, c, n()?)?),
        "sar" => single(trend::sar(
            h,
            l,
            p.float("acceleration")?,
            p.float("maximum")?,
        )?),
        "rsi" => single(momentum::rsi(&p.source(bars)?, n()?)?),
        "macd" => {
            let m = momentum::macd(
                &p.source(bars)?,
                p.int("fast_period")?,
                p.int("slow_period")?,
                p.int("signal_period")?,
            )?;
            vec![
                series("macd", m.macd),
                series("signal", m.signal),
                series("histogram", m.histogram),
            ]
        }
        "stoch" => {
            let s = momentum::stoch(
                h,
                l,
                c,
                p.int("k_period")?,
                p.int("k_smoothing")?,
                p.int("d_period")?,
            )?;
            vec![series("k", s.k), series("d", s.d)]
        }
        "stochrsi" => {
            let s = momentum::stochrsi(
                &p.source(bars)?,
                p.int("rsi_period")?,
                p.int("stoch_period")?,
                p.int("k_smoothing")?,
                p.int("d_period")?,
            )?;
            vec![series("k", s.k), series("d", s.d)]
        }
        "adx" => single(momentum::adx(h, l, c, n()?)?),
        "adxr" => single(momentum::adxr(h, l, c, n()?)?),
        "dx" => single(momentum::dx(h, l, c, n()?)?),
        "plus_di" => single(momentum::plus_di(h, l, c, n()?)?),
        "minus_di" => single(momentum::minus_di(h, l, c, n()?)?),
        "plus_dm" => single(momentum::plus_dm(h, l, n()?)?),
        "minus_dm" => single(momentum::minus_dm(h, l, n()?)?),
        "cci" => single(momentum::cci(h, l, c, n()?)?),
        "cmo" => single(momentum::cmo(&p.source(bars)?, n()?)?),
        "mom" => single(momentum::mom(&p.source(bars)?, n()?)?),
        "roc" => single(momentum::roc(&p.source(bars)?, n()?)?),
        "rocp" => single(momentum::rocp(&p.source(bars)?, n()?)?),
        "rocr" => single(momentum::rocr(&p.source(bars)?, n()?)?),
        "rocr100" => single(momentum::rocr100(&p.source(bars)?, n()?)?),
        "willr" => single(momentum::willr(h, l, c, n()?)?),
        "mfi" => single(volume::mfi(h, l, c, v, n()?)?),
        "aroon" => {
            let a = momentum::aroon(h, l, n()?)?;
            vec![series("up", a.up), series("down", a.down)]
        }
        "aroonosc" => single(momentum::aroonosc(h, l, n()?)?),
        "bop" => single(momentum::bop(o, h, l, c)?),
        "cdl_engulfing" => single(pattern::engulfing(o, h, l, c)?),
        "cdl_hammer" => single(pattern::hammer(o, h, l, c)?),
        "cdl_hanging_man" => single(pattern::hanging_man(o, h, l, c)?),
        "cdl_inverted_hammer" => single(pattern::inverted_hammer(o, h, l, c)?),
        "cdl_shooting_star" => single(pattern::shooting_star(o, h, l, c)?),
        "cdl_doji" => single(pattern::doji(o, h, l, c)?),
        "cdl_morning_star" => single(pattern::morning_star(o, h, l, c, p.float("penetration")?)?),
        "cdl_evening_star" => single(pattern::evening_star(o, h, l, c, p.float("penetration")?)?),
        "cdl_harami" => single(pattern::harami(o, h, l, c)?),
        "cdl_piercing" => single(pattern::piercing(o, h, l, c)?),
        "cdl_dark_cloud_cover" => single(pattern::dark_cloud_cover(
            o,
            h,
            l,
            c,
            p.float("penetration")?,
        )?),
        "ppo" => single(momentum::ppo(
            &p.source(bars)?,
            p.int("fast_period")?,
            p.int("slow_period")?,
            p.ma_type()?,
        )?),
        "apo" => single(momentum::apo(
            &p.source(bars)?,
            p.int("fast_period")?,
            p.int("slow_period")?,
            p.ma_type()?,
        )?),
        "trix" => single(momentum::trix(&p.source(bars)?, n()?)?),
        "ultosc" => single(momentum::ultosc(
            h,
            l,
            c,
            p.int("period_1")?,
            p.int("period_2")?,
            p.int("period_3")?,
        )?),
        "imi" => single(momentum::imi(o, c, n()?)?),
        "atr" => single(volatility::atr(h, l, c, n()?)?),
        "natr" => single(volatility::natr(h, l, c, n()?)?),
        "trange" => single(volatility::trange(h, l, c)?),
        "stddev" => single(volatility::stddev(
            &p.source(bars)?,
            n()?,
            p.float("multiplier")?,
        )?),
        "var" => single(volatility::var(&p.source(bars)?, n()?)?),
        "avgdev" => single(volatility::avgdev(&p.source(bars)?, n()?)?),
        "obv" => single(volume::obv(c, v)?),
        "ad" => single(volume::ad(h, l, c, v)?),
        "adosc" => single(volume::adosc(
            h,
            l,
            c,
            v,
            p.int("fast_period")?,
            p.int("slow_period")?,
        )?),
        "linearreg" => single(statistic::linearreg(&p.source(bars)?, n()?)?),
        "linearreg_slope" => single(statistic::linearreg_slope(&p.source(bars)?, n()?)?),
        "linearreg_intercept" => single(statistic::linearreg_intercept(&p.source(bars)?, n()?)?),
        "linearreg_angle" => single(statistic::linearreg_angle(&p.source(bars)?, n()?)?),
        "tsf" => single(statistic::tsf(&p.source(bars)?, n()?)?),
        "highest" => single(statistic::highest(&p.source(bars)?, n()?)?),
        "lowest" => single(statistic::lowest(&p.source(bars)?, n()?)?),
        "avgprice" => single(price::avgprice(o, h, l, c)?),
        "medprice" => single(price::medprice(h, l)?),
        "typprice" => single(price::typprice(h, l, c)?),
        "wclprice" => single(price::wclprice(h, l, c)?),
        "rma" => single(overlap::rma(&p.source(bars)?, n()?)?),
        "hma" => single(overlap::hma(&p.source(bars)?, n()?)?),
        "vwma" => single(overlap::vwma(&p.source(bars)?, v, n()?)?),
        "alma" => single(overlap::alma(
            &p.source(bars)?,
            n()?,
            p.float("offset")?,
            p.float("sigma")?,
        )?),
        "mcginley" => single(overlap::mcginley(&p.source(bars)?, n()?)?),
        "keltner" => bands(overlap::keltner(
            &p.source(bars)?,
            h,
            l,
            c,
            n()?,
            p.float("multiplier")?,
            p.int("atr_period")?,
        )?),
        "donchian" => bands(overlap::donchian(h, l, n()?)?),
        "envelopes" => bands(overlap::envelopes(
            &p.source(bars)?,
            n()?,
            p.float("percent")?,
            p.ma_type()?,
        )?),
        "supertrend" => {
            let s = trend::supertrend(h, l, c, p.int("atr_period")?, p.float("factor")?)?;
            vec![series("value", s.value), series("direction", s.direction)]
        }
        "ichimoku" => {
            let shift = p.offset("displacement")? - 1;
            let i = trend::ichimoku(
                h,
                l,
                c,
                p.int("conversion_period")?,
                p.int("base_period")?,
                p.int("span_b_period")?,
            )?;
            vec![
                series("conversion", i.conversion),
                series("base", i.base),
                IndicatorOutput {
                    name: "span_a",
                    values: i.span_a,
                    offset: shift,
                },
                IndicatorOutput {
                    name: "span_b",
                    values: i.span_b,
                    offset: shift,
                },
                IndicatorOutput {
                    name: "lagging",
                    values: i.lagging,
                    offset: -shift,
                },
            ]
        }
        "alligator" => {
            let a = trend::alligator(
                h,
                l,
                p.int("jaw_period")?,
                p.int("teeth_period")?,
                p.int("lips_period")?,
            )?;
            vec![
                IndicatorOutput {
                    name: "jaw",
                    values: a.jaw,
                    offset: p.offset("jaw_offset")?,
                },
                IndicatorOutput {
                    name: "teeth",
                    values: a.teeth,
                    offset: p.offset("teeth_offset")?,
                },
                IndicatorOutput {
                    name: "lips",
                    values: a.lips,
                    offset: p.offset("lips_offset")?,
                },
            ]
        }
        "bb_percent_b" => single(volatility::bb_percent_b(
            &p.source(bars)?,
            n()?,
            p.float("multiplier")?,
        )?),
        "bb_bandwidth" => single(volatility::bb_bandwidth(
            &p.source(bars)?,
            n()?,
            p.float("multiplier")?,
        )?),
        "tsi" => {
            let t = momentum::tsi(
                &p.source(bars)?,
                p.int("long_period")?,
                p.int("short_period")?,
                p.int("signal_period")?,
            )?;
            vec![series("value", t.value), series("signal", t.signal)]
        }
        "awesome_oscillator" => single(momentum::awesome_oscillator(
            h,
            l,
            p.int("fast_period")?,
            p.int("slow_period")?,
        )?),
        "vortex" => {
            let x = momentum::vortex(h, l, c, n()?)?;
            vec![series("plus", x.plus), series("minus", x.minus)]
        }
        "cmf" => single(volume::cmf(h, l, c, v, n()?)?),
        "efi" => single(volume::efi(c, v, n()?)?),
        "eom" => single(volume::eom(h, l, v, n()?, p.float("divisor")?)?),
        "coppock" => single(momentum::coppock(
            &p.source(bars)?,
            p.int("wma_period")?,
            p.int("long_roc_period")?,
            p.int("short_roc_period")?,
        )?),
        "dpo" => single(momentum::dpo(&p.source(bars)?, n()?)?),
        "mass_index" => single(volatility::mass_index(
            h,
            l,
            p.int("ema_period")?,
            p.int("sum_period")?,
        )?),
        "choppiness" => single(volatility::choppiness(h, l, c, n()?)?),
        "ulcer_index" => single(volatility::ulcer_index(&p.source(bars)?, n()?)?),
        "historical_volatility" => single(volatility::historical_volatility(
            &p.source(bars)?,
            n()?,
            p.float("periods_per_year")?,
        )?),
        "pvt" => single(volume::pvt(c, v)?),
        "vwap" => {
            let w = volume::vwap(h, l, c, v, times()?, anchor()?, p.float("band_multiplier")?)?;
            vec![
                series("upper", w.upper),
                series("vwap", w.vwap),
                series("lower", w.lower),
            ]
        }
        "connors_rsi" => single(momentum::connors_rsi(
            &p.source(bars)?,
            p.int("rsi_period")?,
            p.int("streak_period")?,
            p.int("rank_period")?,
        )?),
        "volume_oscillator" => single(volume::volume_oscillator(
            v,
            p.int("short_period")?,
            p.int("long_period")?,
        )?),
        "fisher" => {
            let f = momentum::fisher(h, l, n()?)?;
            vec![series("value", f.value), series("trigger", f.trigger)]
        }
        "median" => single(overlap::median(&p.source(bars)?, n()?)?),
        "ma_ribbon" => {
            let periods = [
                p.int("period_1")?,
                p.int("period_2")?,
                p.int("period_3")?,
                p.int("period_4")?,
            ];
            overlap::ma_ribbon(&p.source(bars)?, periods, p.ma_type()?)?
                .into_iter()
                .zip(spec.outputs)
                .map(|(values, name)| series(name, values))
                .collect()
        }
        "linreg_channel" => bands(overlap::linreg_channel(
            &p.source(bars)?,
            n()?,
            p.float("deviations")?,
        )?),
        "twap" => single(volume::twap(&p.source(bars)?, times()?, anchor()?)?),
        "pivot_points" => {
            let name = p.choice("kind")?;
            let kind = PivotKind::parse(name)
                .ok_or_else(|| IndicatorError::BadParameters(format!("kind {name}")))?;
            let ts = times()?;
            let anchor = if p.choice("anchor")? == "auto" {
                pivots::auto_pivot_anchor(ts)
            } else {
                anchor()?
            };
            let levels = pivots::pivot_points(o, h, l, c, ts, kind, anchor)?;
            std::iter::once(levels.pivot)
                .chain(levels.resistance)
                .chain(levels.support)
                .zip(spec.outputs)
                .map(|(values, name)| series(name, values))
                .collect()
        }
        "chandelier_exit" => {
            let s = trend::chandelier_exit(h, l, c, n()?, p.float("multiplier")?)?;
            vec![series("long", s.long), series("short", s.short)]
        }
        "chande_kroll_stop" => {
            let s = trend::chande_kroll_stop(
                h,
                l,
                c,
                p.int("atr_period")?,
                p.float("multiplier")?,
                p.int("stop_period")?,
            )?;
            vec![series("long", s.long), series("short", s.short)]
        }
        "volatility_stop" => {
            let source = p.source(bars)?;
            let s = trend::volatility_stop(&source, h, l, c, n()?, p.float("multiplier")?)?;
            vec![series("value", s.value), series("direction", s.direction)]
        }
        "williams_fractals" => swings(pivots::williams_fractals(h, l, n()?)?, p.offset("period")?),
        "pivots_high_low" => swings(
            pivots::pivots_high_low(h, l, p.int("left_bars")?, p.int("right_bars")?)?,
            p.offset("right_bars")?,
        ),
        "zigzag" => {
            let z = pivots::zigzag(h, l, p.float("deviation")?)?;
            vec![
                series("pivot", z.pivot),
                series("pivot_age", z.pivot_age),
                series("swing", z.swing),
                series("swing_age", z.swing_age),
            ]
        }
        "technical_ratings" => {
            let r = ratings::technical_ratings(h, l, c, v)?;
            vec![
                series("value", r.value),
                series("averages", r.averages),
                series("oscillators", r.oscillators),
            ]
        }
        "dmi" => {
            let d = momentum::dmi(h, l, c, n()?)?;
            vec![
                series("plus_di", d.plus),
                series("minus_di", d.minus),
                series("adx", d.adx),
            ]
        }
        "accelerator_oscillator" => single(momentum::accelerator_oscillator(
            h,
            l,
            p.int("fast_period")?,
            p.int("slow_period")?,
            p.int("signal_period")?,
        )?),
        "bull_bear_power" => single(momentum::bull_bear_power(h, l, c, n()?)?),
        "kst" => signalled(momentum::kst(
            &p.source(bars)?,
            [
                p.int("roc_period_1")?,
                p.int("roc_period_2")?,
                p.int("roc_period_3")?,
                p.int("roc_period_4")?,
            ],
            [
                p.int("sma_period_1")?,
                p.int("sma_period_2")?,
                p.int("sma_period_3")?,
                p.int("sma_period_4")?,
            ],
            p.int("signal_period")?,
        )?),
        "stochastic_momentum" => signalled(momentum::stochastic_momentum(
            h,
            l,
            c,
            n()?,
            p.int("smoothing")?,
            p.int("signal_period")?,
        )?),
        "smi_ergodic" => with_histogram(momentum::smi_ergodic(
            &p.source(bars)?,
            p.int("long_period")?,
            p.int("short_period")?,
            p.int("signal_period")?,
        )?),
        "relative_vigor" => signalled(momentum::relative_vigor(o, h, l, c, n()?)?),
        "relative_volatility" => single(momentum::relative_volatility(
            &p.source(bars)?,
            n()?,
            p.int("smoothing")?,
        )?),
        "rank_correlation" => {
            let source = p.source(bars)?;
            let line = |period| momentum::rank_correlation(&source, p.int(period)?);
            vec![
                series("short", line("short_period")?),
                series("mid", line("mid_period")?),
                series("long", line("long_period")?),
            ]
        }
        "trend_strength" => single(momentum::trend_strength(&p.source(bars)?, n()?)?),
        "woodies_cci" => vec![
            series("cci", momentum::cci(h, l, c, p.int("cci_period")?)?),
            series("turbo", momentum::cci(h, l, c, p.int("turbo_period")?)?),
        ],
        "adr" => single(volatility::average_day_range(h, l, n()?)?),
        "bbtrend" => single(volatility::bbtrend(
            &p.source(bars)?,
            p.int("short_period")?,
            p.int("long_period")?,
            p.float("multiplier")?,
        )?),
        "klinger" => signalled(volume::klinger(
            h,
            l,
            c,
            v,
            p.int("fast_period")?,
            p.int("slow_period")?,
            p.int("signal_period")?,
        )?),
        "pvo" => with_histogram(volume::pvo(
            v,
            p.int("fast_period")?,
            p.int("slow_period")?,
            p.int("signal_period")?,
        )?),
        "nvi" => signalled(volume::negative_volume_index(
            c,
            v,
            p.int("signal_period")?,
        )?),
        "pvi" => signalled(volume::positive_volume_index(
            c,
            v,
            p.int("signal_period")?,
        )?),
        "net_volume" => single(volume::net_volume(c, v)?),
        "relative_volume" => single(volume::relative_volume(v, n()?)?),
        other => return Err(IndicatorError::UnknownIndicator(other.to_owned())),
    })
}

/// [`compute`] with the parameters given as JSON text (`""` means all defaults).
pub fn compute_json(
    id: &str,
    params_json: &str,
    bars: &BarInput<'_>,
) -> Result<Vec<IndicatorOutput>> {
    let params: Map<String, Value> = if params_json.trim().is_empty() {
        Map::new()
    } else {
        serde_json::from_str(params_json).map_err(|e| {
            IndicatorError::BadParameters(format!("parameters must be a JSON object: {e}"))
        })?
    };
    compute(id, &params, bars)
}
