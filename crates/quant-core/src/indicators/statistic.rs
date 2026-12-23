//! Rolling regression, extremes and two-series statistics.

use std::f64::consts::PI;

use super::kernels::{max_from, min_from, nan_vec, rolling_apply};
use super::{Result, check_inputs, check_period};

/// Least-squares line through a window, TA-Lib style: `(slope, value at the oldest bar)`.
fn regression(w: &[f64]) -> (f64, f64) {
    let n = w.len() as f64;
    let sum_x = n * (n - 1.0) * 0.5;
    let sum_x2 = n * (n - 1.0) * (2.0 * n - 1.0) / 6.0;
    let divisor = sum_x * sum_x - n * sum_x2;
    let (mut sum_xy, mut sum_y) = (0.0, 0.0);
    for (j, &y) in w.iter().enumerate() {
        // TA-Lib numbers bars backwards from the newest (x = 0) to the oldest (x = n - 1).
        let x = (w.len() - 1 - j) as f64;
        sum_y += y;
        sum_xy += x * y;
    }
    let m = (n * sum_xy - sum_x * sum_y) / divisor;
    let b = (sum_y - m * sum_x) / n;
    (m, b)
}

fn regression_series(
    input: &[f64],
    period: usize,
    f: impl Fn(f64, f64, f64) -> f64,
) -> Result<Vec<f64>> {
    check_period("period", period, 2)?;
    check_inputs(&[("input", input)])?;
    let n = period as f64;
    Ok(rolling_apply(input, period, |w| {
        let (m, b) = regression(w);
        f(m, b, n)
    }))
}

/// End point of the `period`-bar least-squares line. Warm-up `period - 1`.
/// *TA-Lib `LINEARREG`.*
pub fn linearreg(input: &[f64], period: usize) -> Result<Vec<f64>> {
    regression_series(input, period, |m, b, n| b + m * (n - 1.0))
}

/// Slope of the `period`-bar least-squares line (price per bar). Warm-up `period - 1`.
/// *TA-Lib `LINEARREG_SLOPE`.*
pub fn linearreg_slope(input: &[f64], period: usize) -> Result<Vec<f64>> {
    regression_series(input, period, |m, _, _| m)
}

/// Value of the least-squares line at the oldest bar of the window. Warm-up `period - 1`.
/// *TA-Lib `LINEARREG_INTERCEPT`.*
pub fn linearreg_intercept(input: &[f64], period: usize) -> Result<Vec<f64>> {
    regression_series(input, period, |_, b, _| b)
}

/// Angle of the least-squares slope in degrees, `atan(slope) * 180 / pi`.
/// Warm-up `period - 1`. *TA-Lib `LINEARREG_ANGLE`.*
pub fn linearreg_angle(input: &[f64], period: usize) -> Result<Vec<f64>> {
    regression_series(input, period, |m, _, _| libm::atan(m) * (180.0 / PI))
}

/// Time-series forecast: the least-squares line extended one bar ahead.
/// Warm-up `period - 1`. *TA-Lib `TSF`.*
pub fn tsf(input: &[f64], period: usize) -> Result<Vec<f64>> {
    regression_series(input, period, |m, b, n| b + m * n)
}

/// Highest value over `period` bars. Warm-up `period - 1`. *TA-Lib `MAX`.*
pub fn highest(input: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_inputs(&[("input", input)])?;
    Ok(max_from(input, period, 0))
}

/// Lowest value over `period` bars. Warm-up `period - 1`. *TA-Lib `MIN`.*
pub fn lowest(input: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_inputs(&[("input", input)])?;
    Ok(min_from(input, period, 0))
}

/// One-bar simple returns, `0` after a zero price; index 0 has none and is `NaN`.
fn simple_returns(x: &[f64]) -> Vec<f64> {
    let mut out = nan_vec(x.len());
    for t in 1..x.len() {
        out[t] = if x[t - 1] == 0.0 {
            0.0
        } else {
            (x[t] - x[t - 1]) / x[t - 1]
        };
    }
    out
}

/// Rolling beta of `asset` against `benchmark` on one-bar simple returns:
/// `cov(r_asset, r_bench) / var(r_bench)` over `period` returns; `0` when the benchmark did
/// not move. Warm-up `period`. *TA-Lib `BETA(benchmark, asset)`.*
pub fn beta(asset: &[f64], benchmark: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    let len = check_inputs(&[("asset", asset), ("benchmark", benchmark)])?;
    let ra = simple_returns(asset);
    let rb = simple_returns(benchmark);
    let n = period as f64;
    let mut out = nan_vec(len);
    for (t, slot) in out.iter_mut().enumerate().skip(period) {
        let (mut sx, mut sy, mut sxx, mut sxy) = (0.0, 0.0, 0.0, 0.0);
        for i in t + 1 - period..=t {
            let (x, y) = (rb[i], ra[i]);
            sx += x;
            sy += y;
            sxx += x * x;
            sxy += x * y;
        }
        let denom = n * sxx - sx * sx;
        *slot = if denom == 0.0 {
            0.0
        } else {
            (n * sxy - sx * sy) / denom
        };
    }
    Ok(out)
}

/// Rolling Pearson correlation of two series' levels; `0` when either is constant up to rounding.
/// Warm-up `period - 1`. *TA-Lib `CORREL`.*
pub fn correl(a: &[f64], b: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    let len = check_inputs(&[("a", a), ("b", b)])?;
    let mut out = nan_vec(len);
    for (t, slot) in out.iter_mut().enumerate().skip(period.saturating_sub(1)) {
        // Measured from the last value, a constant window is exactly zero throughout.
        let w = t + 1 - period..=t;
        let (mut sa, mut sb) = (0.0, 0.0);
        for i in w.clone() {
            sa += a[i] - a[t];
            sb += b[i] - b[t];
        }
        let (ma, mb) = (sa / period as f64, sb / period as f64);
        let (mut sab, mut saa, mut sbb) = (0.0, 0.0, 0.0);
        let (mut a2, mut b2) = (0.0, 0.0);
        for i in w {
            let (xa, xb) = (a[i] - a[t], b[i] - b[t]);
            let (da, db) = (xa - ma, xb - mb);
            a2 += xa * xa;
            b2 += xb * xb;
            sab += da * db;
            saa += da * da;
            sbb += db * db;
        }
        let denom = saa * sbb;
        *slot = if saa > 1e-14 * a2 && sbb > 1e-14 * b2 && denom > 0.0 {
            sab / denom.sqrt()
        } else {
            0.0
        };
    }
    Ok(out)
}
