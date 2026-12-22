//! Volatility and dispersion indicators.

use super::kernels::{
    ema_from, max_from, mean, min_from, nan_vec, pvariance, rolling_apply, sma_from, sum_from,
    true_range, wilder_from, zip_map,
};
use super::{Result, check_inputs, check_period, check_range, overlap};

/// True range `max(h - l, |h - c[t-1]|, |l - c[t-1]|)`. Warm-up 1. *TA-Lib `TRANGE`.*
pub fn trange(high: &[f64], low: &[f64], close: &[f64]) -> Result<Vec<f64>> {
    check_inputs(&[("high", high), ("low", low), ("close", close)])?;
    Ok(true_range(high, low, close))
}

/// Average true range: Wilder average of the true range, seeded with the mean of its first
/// `period` values. Warm-up `period`. *TA-Lib `ATR`.*
pub fn atr(high: &[f64], low: &[f64], close: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_inputs(&[("high", high), ("low", low), ("close", close)])?;
    Ok(wilder_from(&true_range(high, low, close), period, 1))
}

/// ATR as a percentage of the close (`0` where the close is zero). Warm-up `period`.
/// *TA-Lib `NATR`.*
pub fn natr(high: &[f64], low: &[f64], close: &[f64], period: usize) -> Result<Vec<f64>> {
    let a = atr(high, low, close, period)?;
    Ok(a.iter()
        .zip(close)
        .map(|(&v, &c)| {
            if v.is_nan() {
                f64::NAN
            } else if c == 0.0 {
                0.0
            } else {
                (v / c) * 100.0
            }
        })
        .collect())
}

/// Population standard deviation times `multiplier`. Warm-up `period - 1`.
/// *TA-Lib `STDDEV`.*
pub fn stddev(input: &[f64], period: usize, multiplier: f64) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_range("multiplier", multiplier, 0.0, 1e6)?;
    check_inputs(&[("input", input)])?;
    Ok(rolling_apply(input, period, |w| {
        pvariance(w).sqrt() * multiplier
    }))
}

/// Population variance. Warm-up `period - 1`. *TA-Lib `VAR`.*
pub fn var(input: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_inputs(&[("input", input)])?;
    Ok(rolling_apply(input, period, pvariance))
}

/// Mean absolute deviation around the window mean. Warm-up `period - 1`. *TA-Lib `AVGDEV`.*
pub fn avgdev(input: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_inputs(&[("input", input)])?;
    Ok(rolling_apply(input, period, |w| {
        let m = mean(w);
        w.iter().map(|v| (v - m).abs()).sum::<f64>() / w.len() as f64
    }))
}

/// Bollinger %B, `(x - lower) / (upper - lower)`; `NaN` where the bands have zero width.
/// Warm-up `period - 1`.
pub fn bb_percent_b(input: &[f64], period: usize, multiplier: f64) -> Result<Vec<f64>> {
    let b = overlap::bbands(input, period, multiplier)?;
    Ok((0..input.len())
        .map(|t| {
            let width = b.upper[t] - b.lower[t];
            if width.is_nan() || width == 0.0 {
                f64::NAN
            } else {
                (input[t] - b.lower[t]) / width
            }
        })
        .collect())
}

/// Bollinger BandWidth as a fraction of the middle band, `(upper - lower) / middle`; `NaN`
/// where the middle band is zero. Warm-up `period - 1`.
pub fn bb_bandwidth(input: &[f64], period: usize, multiplier: f64) -> Result<Vec<f64>> {
    let b = overlap::bbands(input, period, multiplier)?;
    Ok((0..input.len())
        .map(|t| {
            let m = b.middle[t];
            if m.is_nan() || m == 0.0 {
                f64::NAN
            } else {
                (b.upper[t] - b.lower[t]) / m
            }
        })
        .collect())
}

/// Mass Index (Dorsey): `sum(EMA(h - l) / EMA(EMA(h - l)), sum_period)`; a bar whose double
/// EMA is zero (no range at all yet) contributes a neutral `1`.
/// Warm-up `2 (ema_period - 1) + sum_period - 1`.
pub fn mass_index(
    high: &[f64],
    low: &[f64],
    ema_period: usize,
    sum_period: usize,
) -> Result<Vec<f64>> {
    check_period("ema_period", ema_period, 1)?;
    check_period("sum_period", sum_period, 1)?;
    check_inputs(&[("high", high), ("low", low)])?;
    let span: Vec<f64> = high.iter().zip(low).map(|(h, l)| h - l).collect();
    let e1 = ema_from(&span, ema_period, 0);
    let e2 = ema_from(&e1, ema_period, ema_period - 1);
    let ratio: Vec<f64> = e1
        .iter()
        .zip(&e2)
        .map(|(&a, &b)| {
            if b.is_nan() {
                f64::NAN
            } else if b == 0.0 {
                1.0
            } else {
                a / b
            }
        })
        .collect();
    Ok(sum_from(&ratio, sum_period, 2 * (ema_period - 1)))
}

/// Choppiness Index: `100 log10(sum TR / (highest high - lowest low)) / log10(period)` over
/// `period` bars; `NaN` where the range is zero. Warm-up `period`.
pub fn choppiness(high: &[f64], low: &[f64], close: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 2)?;
    let len = check_inputs(&[("high", high), ("low", low), ("close", close)])?;
    let tr_sum = sum_from(&true_range(high, low, close), period, 1);
    let hh = max_from(high, period, 0);
    let ll = min_from(low, period, 0);
    let scale = libm::log10(period as f64);
    let mut out = nan_vec(len);
    for t in 0..len {
        let range = hh[t] - ll[t];
        if !tr_sum[t].is_nan() && range != 0.0 {
            out[t] = 100.0 * libm::log10(tr_sum[t] / range) / scale;
        }
    }
    Ok(out)
}

/// Ulcer Index: `sqrt(SMA(drawdown^2, period))` where the drawdown is the percentage below the
/// highest close of the last `period` bars. Warm-up `2 (period - 1)`.
pub fn ulcer_index(close: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_inputs(&[("close", close)])?;
    let hh = max_from(close, period, 0);
    let dd2: Vec<f64> = close
        .iter()
        .zip(&hh)
        .map(|(&c, &m)| {
            if m.is_nan() || m == 0.0 {
                f64::NAN
            } else {
                let d = 100.0 * (c - m) / m;
                d * d
            }
        })
        .collect();
    Ok(rolling_apply(&dd2, period, mean)
        .into_iter()
        .map(f64::sqrt)
        .collect())
}

/// Historical (close-to-close) volatility in percent:
/// `100 * population stdev(ln(c[t] / c[t-1]), period) * sqrt(periods_per_year)`.
/// Windows holding a non-positive price are `NaN`. Warm-up `period`.
pub fn historical_volatility(
    close: &[f64],
    period: usize,
    periods_per_year: f64,
) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_range("periods_per_year", periods_per_year, f64::MIN_POSITIVE, 1e9)?;
    let len = check_inputs(&[("close", close)])?;
    let mut returns = nan_vec(len);
    for t in 1..len {
        if close[t] > 0.0 && close[t - 1] > 0.0 {
            returns[t] = libm::log(close[t] / close[t - 1]);
        }
    }
    let annual = periods_per_year.sqrt();
    Ok(rolling_apply(&returns, period, |w| {
        100.0 * pvariance(w).sqrt() * annual
    }))
}

/// Average day range: the mean of `high - low` over `period` bars (days on a daily chart).
/// Warm-up `period - 1`.
pub fn average_day_range(high: &[f64], low: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_inputs(&[("high", high), ("low", low)])?;
    Ok(sma_from(&zip_map(high, low, |h, l| h - l), period, 0))
}

/// BBTrend (Bollinger): how far a short Bollinger band reaches past a long one,
/// `100 (|lower_s - lower_l| - |upper_s - upper_l|) / middle_s`; `NaN` where the short average
/// is zero. Warm-up `max(short, long) - 1`.
pub fn bbtrend(input: &[f64], short: usize, long: usize, multiplier: f64) -> Result<Vec<f64>> {
    check_period("short_period", short, 1)?;
    check_period("long_period", long, 1)?;
    let s = overlap::bbands(input, short, multiplier)?;
    let l = overlap::bbands(input, long, multiplier)?;
    Ok((0..input.len())
        .map(|t| {
            if s.middle[t] == 0.0 {
                return f64::NAN;
            }
            let below = (s.lower[t] - l.lower[t]).abs();
            let above = (s.upper[t] - l.upper[t]).abs();
            100.0 * (below - above) / s.middle[t]
        })
        .collect())
}
