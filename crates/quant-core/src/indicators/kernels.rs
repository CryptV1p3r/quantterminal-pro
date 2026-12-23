//! Building blocks shared by the indicator modules.
//!
//! Sliding kernels (`*_from`) assume their input is finite from `start` on; the public
//! functions check that before calling them. Window kernels (`rolling_apply`) tolerate `NaN`
//! and yield `NaN` for any window that contains one. Every kernel returns a vector as long as
//! its input, `NaN` before its first value. Arithmetic follows TA-Lib's order of operations
//! where TA-Lib has the same computation, so results agree to the last few ulps.

use std::collections::VecDeque;

/// A vector of `len` NaNs.
pub(crate) fn nan_vec(len: usize) -> Vec<f64> {
    vec![f64::NAN; len]
}

/// Index of the first value of a series whose first `n` values from `start` exist, i.e. the
/// bar a window of `n` starting at `start` completes on; `None` when the series is too short.
pub(crate) fn window_end(len: usize, start: usize, n: usize) -> Option<usize> {
    let end = start.checked_add(n)?.checked_sub(1)?;
    (end < len).then_some(end)
}

/// Simple moving average of `x[start..]` with a sliding sum.
pub(crate) fn sma_from(x: &[f64], n: usize, start: usize) -> Vec<f64> {
    let mut out = nan_vec(x.len());
    let Some(first) = window_end(x.len(), start, n) else {
        return out;
    };
    let mut sum: f64 = x[start..first].iter().sum();
    let nf = n as f64;
    for t in first..x.len() {
        sum += x[t];
        out[t] = sum / nf;
        sum -= x[t + 1 - n];
    }
    out
}

/// Rolling sum of `x[start..]` over `n` values.
pub(crate) fn sum_from(x: &[f64], n: usize, start: usize) -> Vec<f64> {
    let mut out = nan_vec(x.len());
    let Some(first) = window_end(x.len(), start, n) else {
        return out;
    };
    let mut sum: f64 = x[start..first].iter().sum();
    for t in first..x.len() {
        sum += x[t];
        out[t] = sum;
        sum -= x[t + 1 - n];
    }
    out
}

/// The EMA smoothing factor `2 / (n + 1)`.
pub(crate) fn ema_alpha(n: usize) -> f64 {
    2.0 / (n as f64 + 1.0)
}

/// EMA-family recursion whose first value, at `seed_end`, is the mean of the `n` values ending
/// there; afterwards `out[t] = (x[t] - out[t-1]) * alpha + out[t-1]`.
pub(crate) fn ema_seeded(x: &[f64], n: usize, alpha: f64, seed_end: usize) -> Vec<f64> {
    let mut out = nan_vec(x.len());
    if n == 0 || seed_end >= x.len() || seed_end + 1 < n {
        return out;
    }
    let mut prev = x[seed_end + 1 - n..=seed_end].iter().sum::<f64>() / n as f64;
    out[seed_end] = prev;
    for t in seed_end + 1..x.len() {
        prev = (x[t] - prev) * alpha + prev;
        out[t] = prev;
    }
    out
}

/// Standard EMA of `x[start..]`: seeded with the SMA of its first `n` values.
pub(crate) fn ema_from(x: &[f64], n: usize, start: usize) -> Vec<f64> {
    match window_end(x.len(), start, n) {
        Some(seed_end) => ema_seeded(x, n, ema_alpha(n), seed_end),
        None => nan_vec(x.len()),
    }
}

/// Wilder smoothing of `x[start..]` (RMA / SMMA): seeded with the SMA of the first `n` values,
/// then `out[t] = (out[t-1] * (n - 1) + x[t]) / n`.
pub(crate) fn wilder_from(x: &[f64], n: usize, start: usize) -> Vec<f64> {
    let mut out = nan_vec(x.len());
    let Some(seed_end) = window_end(x.len(), start, n) else {
        return out;
    };
    let nf = n as f64;
    let mut prev = x[start..=seed_end].iter().sum::<f64>() / nf;
    out[seed_end] = prev;
    for t in seed_end + 1..x.len() {
        prev = (prev * (nf - 1.0) + x[t]) / nf;
        out[t] = prev;
    }
    out
}

/// Linearly weighted moving average (weights `1..=n`, newest heaviest) of `x[start..]`.
pub(crate) fn wma_from(x: &[f64], n: usize, start: usize) -> Vec<f64> {
    let mut out = nan_vec(x.len());
    let Some(first) = window_end(x.len(), start, n) else {
        return out;
    };
    let divider = (n * (n + 1) / 2) as f64;
    let nf = n as f64;
    let mut plain = 0.0;
    let mut weighted = 0.0;
    for (i, &v) in x[start..first].iter().enumerate() {
        plain += v;
        weighted += v * (i + 1) as f64;
    }
    let mut trailing = 0.0;
    for t in first..x.len() {
        plain += x[t];
        plain -= trailing;
        weighted += x[t] * nf;
        trailing = x[t + 1 - n];
        out[t] = weighted / divider;
        weighted -= plain;
    }
    out
}

/// Rolling extreme of `x[start..]` over windows of `n` values, with the index it occurred at.
/// Ties resolve to the most recent bar, as TA-Lib's AROON does.
pub(crate) fn rolling_extreme(
    x: &[f64],
    n: usize,
    start: usize,
    max: bool,
) -> (Vec<f64>, Vec<usize>) {
    let mut values = nan_vec(x.len());
    let mut indices = vec![usize::MAX; x.len()];
    if window_end(x.len(), start, n).is_none() {
        return (values, indices);
    }
    let dominated = |old: f64, new: f64| if max { old <= new } else { old >= new };
    let mut deque: VecDeque<usize> = VecDeque::with_capacity(n);
    for t in start..x.len() {
        while deque.back().is_some_and(|&i| dominated(x[i], x[t])) {
            deque.pop_back();
        }
        deque.push_back(t);
        if deque.front().is_some_and(|&i| i + n <= t) {
            deque.pop_front();
        }
        if t + 1 >= start + n
            && let Some(&i) = deque.front()
        {
            values[t] = x[i];
            indices[t] = i;
        }
    }
    (values, indices)
}

/// Rolling maximum of `x[start..]`.
pub(crate) fn max_from(x: &[f64], n: usize, start: usize) -> Vec<f64> {
    rolling_extreme(x, n, start, true).0
}

/// Rolling minimum of `x[start..]`.
pub(crate) fn min_from(x: &[f64], n: usize, start: usize) -> Vec<f64> {
    rolling_extreme(x, n, start, false).0
}

/// Applies `f` to every complete window of `n` values; windows holding a non-finite value
/// yield `NaN`.
pub(crate) fn rolling_apply(x: &[f64], n: usize, mut f: impl FnMut(&[f64]) -> f64) -> Vec<f64> {
    let mut out = nan_vec(x.len());
    if n == 0 || n > x.len() {
        return out;
    }
    // Index of the most recent non-finite value seen so far.
    let mut last_bad: Option<usize> = None;
    for t in 0..x.len() {
        if !x[t].is_finite() {
            last_bad = Some(t);
        }
        if t + 1 >= n && last_bad.is_none_or(|b| b + n <= t) {
            out[t] = f(&x[t + 1 - n..=t]);
        }
    }
    out
}

/// Whether two values are the same up to rounding: `|a - b| <= 1e-14 (|a| + |b|)`, TA-Lib's own
/// band. `(0.3 + 0.1 + 0.2) / 3` and `(0.1 + 0.2 + 0.3) / 3` differ in the last bit and are one
/// price. The band is relative, so it is as narrow for a coin at `1e-6` as for one at `1e5`.
pub(crate) fn same(a: f64, b: f64) -> bool {
    (a - b).abs() <= 1e-14 * (a.abs() + b.abs())
}

/// Arithmetic mean of a window.
pub(crate) fn mean(w: &[f64]) -> f64 {
    w.iter().sum::<f64>() / w.len() as f64
}

/// Population variance of a window (two-pass, so constant windows give exactly zero spread).
pub(crate) fn pvariance(w: &[f64]) -> f64 {
    let m = mean(w);
    w.iter().map(|v| (v - m) * (v - m)).sum::<f64>() / w.len() as f64
}

/// True range; index 0 has no previous close and is `NaN`.
pub(crate) fn true_range(high: &[f64], low: &[f64], close: &[f64]) -> Vec<f64> {
    let mut out = nan_vec(close.len());
    for t in 1..close.len() {
        out[t] = true_range_at(high[t], low[t], close[t - 1]);
    }
    out
}

/// True range of one bar given the previous close.
pub(crate) fn true_range_at(high: f64, low: f64, prev_close: f64) -> f64 {
    let mut tr = high - low;
    let up = (high - prev_close).abs();
    if up > tr {
        tr = up;
    }
    let down = (low - prev_close).abs();
    if down > tr {
        tr = down;
    }
    tr
}

/// `a op b` element-wise, `NaN` wherever either side is `NaN`.
pub(crate) fn zip_map(a: &[f64], b: &[f64], f: impl Fn(f64, f64) -> f64) -> Vec<f64> {
    a.iter()
        .zip(b)
        .map(|(&x, &y)| {
            if x.is_nan() || y.is_nan() {
                f64::NAN
            } else {
                f(x, y)
            }
        })
        .collect()
}
