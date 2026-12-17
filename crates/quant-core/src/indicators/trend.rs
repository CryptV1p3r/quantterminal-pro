//! Trend-following overlays: Parabolic SAR, Supertrend, Ichimoku and the Alligator.

use super::kernels::{max_from, min_from, nan_vec, wilder_from, zip_map};
use super::{Result, check_inputs, check_period, check_range, price, volatility};

/// Parabolic SAR (Wilder). The first trend is short when bar 1 has positive minus directional
/// movement, long otherwise; the acceleration factor starts at `acceleration`, grows by it on
/// every new extreme and is capped at `maximum`. Warm-up 1. *TA-Lib `SAR`.*
pub fn sar(high: &[f64], low: &[f64], acceleration: f64, maximum: f64) -> Result<Vec<f64>> {
    check_range("maximum", maximum, 0.0, 1e6)?;
    check_range("acceleration", acceleration, 0.0, maximum)?;
    let len = check_inputs(&[("high", high), ("low", low)])?;
    let mut out = nan_vec(len);
    if len < 2 {
        return Ok(out);
    }
    let up = high[1] - high[0];
    let down = low[0] - low[1];
    let mut long = !(down > 0.0 && up < down);
    let mut af = acceleration;
    let (mut ep, mut sar) = if long {
        (high[1], low[0])
    } else {
        (low[1], high[0])
    };
    let (mut new_low, mut new_high) = (low[1], high[1]);
    for t in 1..len {
        let (prev_low, prev_high) = (new_low, new_high);
        new_low = low[t];
        new_high = high[t];
        if long {
            if new_low <= sar {
                long = false;
                sar = ep.max(prev_high).max(new_high);
                out[t] = sar;
                af = acceleration;
                ep = new_low;
                sar += af * (ep - sar);
                sar = sar.max(prev_high).max(new_high);
            } else {
                out[t] = sar;
                if new_high > ep {
                    ep = new_high;
                    af = (af + acceleration).min(maximum);
                }
                sar += af * (ep - sar);
                sar = sar.min(prev_low).min(new_low);
            }
        } else if new_high >= sar {
            long = true;
            sar = ep.min(prev_low).min(new_low);
            out[t] = sar;
            af = acceleration;
            ep = new_high;
            sar += af * (ep - sar);
            sar = sar.min(prev_low).min(new_low);
        } else {
            out[t] = sar;
            if new_low < ep {
                ep = new_low;
                af = (af + acceleration).min(maximum);
            }
            sar += af * (ep - sar);
            sar = sar.max(prev_high).max(new_high);
        }
    }
    Ok(out)
}

/// Supertrend line and direction.
#[derive(Debug, Clone, PartialEq)]
pub struct Supertrend {
    /// The trailing line: the lower band in an uptrend, the upper band in a downtrend.
    pub value: Vec<f64>,
    /// `1.0` in an uptrend, `-1.0` in a downtrend.
    pub direction: Vec<f64>,
}

/// Supertrend (TradingView `ta.supertrend`): bands `hl2 +/- factor * ATR(atr_period)` that only
/// tighten while the previous close stays inside them; the trend flips when the close crosses
/// the active band. Starts in a downtrend on the first ATR bar. Warm-up `atr_period`.
pub fn supertrend(
    high: &[f64],
    low: &[f64],
    close: &[f64],
    atr_period: usize,
    factor: f64,
) -> Result<Supertrend> {
    check_range("factor", factor, 0.0, 1e6)?;
    let atr = volatility::atr(high, low, close, atr_period)?;
    let len = close.len();
    let src = price::hl2(high, low);
    let (mut value, mut direction) = (nan_vec(len), nan_vec(len));
    let (mut upper, mut lower) = (f64::NAN, f64::NAN);
    for t in 0..len {
        if atr[t].is_nan() {
            continue;
        }
        let up_raw = src[t] + factor * atr[t];
        let dn_raw = src[t] - factor * atr[t];
        if t == 0 || atr[t - 1].is_nan() {
            upper = up_raw;
            lower = dn_raw;
            value[t] = up_raw;
            direction[t] = -1.0;
            continue;
        }
        let (prev_lower, prev_upper) = (lower, upper);
        lower = if dn_raw > prev_lower || close[t - 1] < prev_lower {
            dn_raw
        } else {
            prev_lower
        };
        upper = if up_raw < prev_upper || close[t - 1] > prev_upper {
            up_raw
        } else {
            prev_upper
        };
        let dir = if value[t - 1] == prev_upper {
            if close[t] > upper { 1.0 } else { -1.0 }
        } else if close[t] < lower {
            -1.0
        } else {
            1.0
        };
        direction[t] = dir;
        value[t] = if dir == 1.0 { lower } else { upper };
    }
    Ok(Supertrend { value, direction })
}

/// Ichimoku Kinko Hyo lines, *unshifted*: each value is the one computed on its own bar.
/// Charts draw `span_a` and `span_b` `displacement - 1` bars to the right and `lagging`
/// `displacement - 1` bars to the left (the registry reports these offsets).
#[derive(Debug, Clone, PartialEq)]
pub struct Ichimoku {
    /// Tenkan-sen, the `conversion_period` Donchian midpoint.
    pub conversion: Vec<f64>,
    /// Kijun-sen, the `base_period` Donchian midpoint.
    pub base: Vec<f64>,
    /// Senkou span A, `(conversion + base) / 2`.
    pub span_a: Vec<f64>,
    /// Senkou span B, the `span_b_period` Donchian midpoint.
    pub span_b: Vec<f64>,
    /// Chikou span, the close.
    pub lagging: Vec<f64>,
}

/// Ichimoku Kinko Hyo (defaults 9 / 26 / 52). Warm-up: each line's own period minus one.
pub fn ichimoku(
    high: &[f64],
    low: &[f64],
    close: &[f64],
    conversion_period: usize,
    base_period: usize,
    span_b_period: usize,
) -> Result<Ichimoku> {
    check_period("conversion_period", conversion_period, 1)?;
    check_period("base_period", base_period, 1)?;
    check_period("span_b_period", span_b_period, 1)?;
    check_inputs(&[("high", high), ("low", low), ("close", close)])?;
    let mid = |n: usize| {
        zip_map(&max_from(high, n, 0), &min_from(low, n, 0), |h, l| {
            (h + l) / 2.0
        })
    };
    let conversion = mid(conversion_period);
    let base = mid(base_period);
    Ok(Ichimoku {
        span_a: zip_map(&conversion, &base, |a, b| (a + b) / 2.0),
        span_b: mid(span_b_period),
        lagging: close.to_vec(),
        conversion,
        base,
    })
}

/// Williams Alligator lines, *unshifted* (charts draw them `jaw_offset`, `teeth_offset` and
/// `lips_offset` bars to the right).
#[derive(Debug, Clone, PartialEq)]
pub struct Alligator {
    /// Slowest SMMA of `hl2`.
    pub jaw: Vec<f64>,
    /// Middle SMMA.
    pub teeth: Vec<f64>,
    /// Fastest SMMA.
    pub lips: Vec<f64>,
}

/// Williams Alligator: three Wilder (SMMA) averages of `hl2` (defaults 13 / 8 / 5).
pub fn alligator(
    high: &[f64],
    low: &[f64],
    jaw_period: usize,
    teeth_period: usize,
    lips_period: usize,
) -> Result<Alligator> {
    check_period("jaw_period", jaw_period, 1)?;
    check_period("teeth_period", teeth_period, 1)?;
    check_period("lips_period", lips_period, 1)?;
    check_inputs(&[("high", high), ("low", low)])?;
    let src = price::hl2(high, low);
    Ok(Alligator {
        jaw: wilder_from(&src, jaw_period, 0),
        teeth: wilder_from(&src, teeth_period, 0),
        lips: wilder_from(&src, lips_period, 0),
    })
}
