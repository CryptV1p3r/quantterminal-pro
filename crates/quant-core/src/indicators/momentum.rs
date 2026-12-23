//! Momentum oscillators and directional-movement indicators.

use super::kernels::{
    ema_alpha, ema_from, ema_seeded, max_from, mean, min_from, nan_vec, pvariance, rolling_apply,
    rolling_extreme, same, sma_from, true_range_at, wma_from, zip_map,
};
use super::{MaType, Result, Signalled, check_fast_slow, check_inputs, check_period, price};

/// Wilder-smoothed average gain and loss of `x`, both starting at index `period`.
fn gain_loss(x: &[f64], period: usize) -> (Vec<f64>, Vec<f64>) {
    let len = x.len();
    let mut gains = nan_vec(len);
    let mut losses = nan_vec(len);
    if len <= period {
        return (gains, losses);
    }
    let n = period as f64;
    let (mut g, mut l) = (0.0, 0.0);
    for t in 1..=period {
        let d = x[t] - x[t - 1];
        if d < 0.0 {
            l -= d;
        } else {
            g += d;
        }
    }
    g /= n;
    l /= n;
    gains[period] = g;
    losses[period] = l;
    for t in period + 1..len {
        let d = x[t] - x[t - 1];
        g *= n - 1.0;
        l *= n - 1.0;
        if d < 0.0 {
            l -= d;
        } else {
            g += d;
        }
        g /= n;
        l /= n;
        gains[t] = g;
        losses[t] = l;
    }
    (gains, losses)
}

/// Relative Strength Index (Wilder): `100 g / (g + l)` of the smoothed average gain and loss;
/// the neutral `50` when there was no movement at all. Warm-up `period`. *TA-Lib `RSI`.*
pub fn rsi(input: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_inputs(&[("input", input)])?;
    let (g, l) = gain_loss(input, period);
    Ok(zip_map(&g, &l, |g, l| {
        // In a long flat stretch both only decay; below the normal doubles their ratio is noise.
        if g + l < f64::MIN_POSITIVE {
            50.0
        } else {
            100.0 * (g / (g + l))
        }
    }))
}

/// Chande Momentum Oscillator, Wilder-smoothed as TA-Lib computes it:
/// `100 (g - l) / (g + l)`; `0` without movement. Warm-up `period`. *TA-Lib `CMO`.*
pub fn cmo(input: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_inputs(&[("input", input)])?;
    let (g, l) = gain_loss(input, period);
    Ok(zip_map(&g, &l, |g, l| {
        if g + l == 0.0 {
            0.0
        } else {
            100.0 * ((g - l) / (g + l))
        }
    }))
}

/// MACD line, signal line and histogram.
#[derive(Debug, Clone, PartialEq)]
pub struct Macd {
    /// Fast EMA minus slow EMA.
    pub macd: Vec<f64>,
    /// EMA of the MACD line.
    pub signal: Vec<f64>,
    /// MACD minus signal.
    pub histogram: Vec<f64>,
}

/// Fast and slow moving averages, each seeded on its own first window.
fn fast_slow(input: &[f64], fast: usize, slow: usize, ma: MaType) -> (Vec<f64>, Vec<f64>) {
    match ma {
        MaType::Sma => (sma_from(input, fast, 0), sma_from(input, slow, 0)),
        MaType::Ema => (ema_from(input, fast, 0), ema_from(input, slow, 0)),
    }
}

/// Moving Average Convergence/Divergence. The fast EMA starts on the slow EMA's first bar,
/// seeded with the SMA of the `fast` values ending there (TA-Lib's alignment), and all three
/// outputs start once the signal EMA does.
/// Warm-up `slow - 1 + signal - 1`. *TA-Lib `MACD`.*
pub fn macd(input: &[f64], fast: usize, slow: usize, signal: usize) -> Result<Macd> {
    check_fast_slow(fast, slow)?;
    check_period("signal_period", signal, 1)?;
    check_inputs(&[("input", input)])?;
    let f = ema_seeded(input, fast, ema_alpha(fast), slow - 1);
    let s = ema_from(input, slow, 0);
    let mut line = zip_map(&f, &s, |a, b| a - b);
    let sig = ema_from(&line, signal, slow - 1);
    for (l, s) in line.iter_mut().zip(&sig) {
        if s.is_nan() {
            *l = f64::NAN;
        }
    }
    let histogram = zip_map(&line, &sig, |m, s| m - s);
    Ok(Macd {
        macd: line,
        signal: sig,
        histogram,
    })
}

/// Absolute Price Oscillator, fast MA minus slow MA. Warm-up `slow - 1`. *TA-Lib `APO`.*
pub fn apo(input: &[f64], fast: usize, slow: usize, ma: MaType) -> Result<Vec<f64>> {
    check_fast_slow(fast, slow)?;
    check_inputs(&[("input", input)])?;
    let (f, s) = fast_slow(input, fast, slow, ma);
    Ok(zip_map(&f, &s, |a, b| a - b))
}

/// Percentage Price Oscillator, `100 (fast - slow) / slow`; `0` where the slow MA is zero.
/// Warm-up `slow - 1`. *TA-Lib `PPO`.*
pub fn ppo(input: &[f64], fast: usize, slow: usize, ma: MaType) -> Result<Vec<f64>> {
    check_fast_slow(fast, slow)?;
    check_inputs(&[("input", input)])?;
    let (f, s) = fast_slow(input, fast, slow, ma);
    Ok(zip_map(&f, &s, |a, b| {
        if b == 0.0 { 0.0 } else { ((a - b) / b) * 100.0 }
    }))
}

/// Stochastic %K and %D.
#[derive(Debug, Clone, PartialEq)]
pub struct Stochastic {
    /// %K (smoothed when `k_smoothing > 1`).
    pub k: Vec<f64>,
    /// %D, the SMA of %K.
    pub d: Vec<f64>,
}

fn stoch_core(
    high: &[f64],
    low: &[f64],
    close: &[f64],
    start: usize,
    k_period: usize,
    k_smoothing: usize,
    d_period: usize,
) -> Stochastic {
    let len = close.len();
    let hh = max_from(high, k_period, start);
    let ll = min_from(low, k_period, start);
    let mut raw = nan_vec(len);
    for t in 0..len {
        if !hh[t].is_nan() {
            // A flat RSI wobbles in its last bits, which would read as anything from 0 to 100.
            raw[t] = if same(hh[t], ll[t]) {
                0.0
            } else {
                (close[t] - ll[t]) / ((hh[t] - ll[t]) / 100.0)
            };
        }
    }
    let k_start = start + k_period - 1;
    let mut k = sma_from(&raw, k_smoothing, k_start);
    let d = sma_from(&k, d_period, k_start + k_smoothing - 1);
    for (kv, dv) in k.iter_mut().zip(&d) {
        if dv.is_nan() {
            *kv = f64::NAN;
        }
    }
    Stochastic { k, d }
}

/// Stochastic oscillator: raw `%K = 100 (c - LL) / (HH - LL)` over `k_period` (`0` for a flat
/// range), smoothed by an SMA of `k_smoothing` (1 = fast stochastic), `%D = SMA(%K, d_period)`.
/// Both start on the same bar. Warm-up `k_period + k_smoothing + d_period - 3`.
/// *TA-Lib `STOCH` / `STOCHF` with SMA smoothing.*
pub fn stoch(
    high: &[f64],
    low: &[f64],
    close: &[f64],
    k_period: usize,
    k_smoothing: usize,
    d_period: usize,
) -> Result<Stochastic> {
    check_period("k_period", k_period, 1)?;
    check_period("k_smoothing", k_smoothing, 1)?;
    check_period("d_period", d_period, 1)?;
    check_inputs(&[("high", high), ("low", low), ("close", close)])?;
    Ok(stoch_core(
        high,
        low,
        close,
        0,
        k_period,
        k_smoothing,
        d_period,
    ))
}

/// Stochastic RSI: the stochastic oscillator applied to `RSI(rsi_period)`.
/// `k_smoothing = 1` is TA-Lib's `STOCHRSI`; TradingView's default is `(14, 14, 3, 3)`.
/// Warm-up `rsi_period + stoch_period + k_smoothing + d_period - 3`.
pub fn stochrsi(
    input: &[f64],
    rsi_period: usize,
    stoch_period: usize,
    k_smoothing: usize,
    d_period: usize,
) -> Result<Stochastic> {
    check_period("stoch_period", stoch_period, 1)?;
    check_period("k_smoothing", k_smoothing, 1)?;
    check_period("d_period", d_period, 1)?;
    let r = rsi(input, rsi_period)?;
    Ok(stoch_core(
        &r,
        &r,
        &r,
        rsi_period,
        stoch_period,
        k_smoothing,
        d_period,
    ))
}

/// Wilder's directional-movement state shared by the DM, DI, DX, ADX and ADXR functions.
struct Directional {
    plus_dm: Vec<f64>,
    minus_dm: Vec<f64>,
    tr: Vec<f64>,
}

impl Directional {
    /// Per-bar +DM, -DM and true range (index 0 has no previous bar and holds zeros).
    fn raw(high: &[f64], low: &[f64], close: &[f64]) -> Self {
        let len = high.len();
        let mut d = Self {
            plus_dm: vec![0.0; len],
            minus_dm: vec![0.0; len],
            tr: vec![0.0; len],
        };
        for t in 1..len {
            let up = high[t] - high[t - 1];
            let down = low[t - 1] - low[t];
            if down > 0.0 && up < down {
                d.minus_dm[t] = down;
            } else if up > 0.0 && up > down {
                d.plus_dm[t] = up;
            }
            if !close.is_empty() {
                d.tr[t] = true_range_at(high[t], low[t], close[t - 1]);
            }
        }
        d
    }

    /// TA-Lib's smoothing: the sum of the first `n - 1` raw values (bars `1..n`) sits on bar
    /// `n - 1`, then `s = s - s / n + raw`.
    fn smooth(raw: &[f64], n: usize) -> Vec<f64> {
        let len = raw.len();
        let mut out = nan_vec(len);
        if len < n || n == 0 {
            return out;
        }
        let nf = n as f64;
        let mut s: f64 = raw[1..n].iter().sum();
        out[n - 1] = s;
        for t in n..len {
            s = s - s / nf + raw[t];
            out[t] = s;
        }
        out
    }

    /// `(+DI, -DI)` from bar `n` on.
    fn di(&self, n: usize) -> (Vec<f64>, Vec<f64>) {
        let p = Self::smooth(&self.plus_dm, n);
        let m = Self::smooth(&self.minus_dm, n);
        let tr = Self::smooth(&self.tr, n);
        let len = self.tr.len();
        let (mut plus, mut minus) = (nan_vec(len), nan_vec(len));
        for t in n..len {
            if tr[t] == 0.0 {
                plus[t] = 0.0;
                minus[t] = 0.0;
            } else {
                plus[t] = 100.0 * (p[t] / tr[t]);
                minus[t] = 100.0 * (m[t] / tr[t]);
            }
        }
        (plus, minus)
    }

    /// DX from bar `n` on; `None` where it is undefined (no directional movement at all).
    fn dx(&self, n: usize) -> Vec<Option<f64>> {
        let (plus, minus) = self.di(n);
        plus.iter()
            .zip(&minus)
            .map(|(&p, &m)| {
                let sum = p + m;
                (!sum.is_nan() && sum != 0.0).then(|| 100.0 * ((m - p).abs() / sum))
            })
            .collect()
    }
}

fn hlc_checked(high: &[f64], low: &[f64], close: &[f64], period: usize) -> Result<Directional> {
    check_period("period", period, 1)?;
    check_inputs(&[("high", high), ("low", low), ("close", close)])?;
    Ok(Directional::raw(high, low, close))
}

fn dm(high: &[f64], low: &[f64], period: usize, plus: bool) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_inputs(&[("high", high), ("low", low)])?;
    let d = Directional::raw(high, low, &[]);
    let raw = if plus { d.plus_dm } else { d.minus_dm };
    if period == 1 {
        let mut out = raw;
        if let Some(first) = out.first_mut() {
            *first = f64::NAN;
        }
        return Ok(out);
    }
    Ok(Directional::smooth(&raw, period))
}

/// Smoothed plus directional movement. Warm-up `period - 1` (1 when `period = 1`).
/// *TA-Lib `PLUS_DM`.*
pub fn plus_dm(high: &[f64], low: &[f64], period: usize) -> Result<Vec<f64>> {
    dm(high, low, period, true)
}

/// Smoothed minus directional movement. Warm-up `period - 1` (1 when `period = 1`).
/// *TA-Lib `MINUS_DM`.*
pub fn minus_dm(high: &[f64], low: &[f64], period: usize) -> Result<Vec<f64>> {
    dm(high, low, period, false)
}

/// Plus directional indicator, `100 +DM_s / TR_s`. Warm-up `period`. *TA-Lib `PLUS_DI`.*
pub fn plus_di(high: &[f64], low: &[f64], close: &[f64], period: usize) -> Result<Vec<f64>> {
    Ok(hlc_checked(high, low, close, period)?.di(period).0)
}

/// Minus directional indicator, `100 -DM_s / TR_s`. Warm-up `period`. *TA-Lib `MINUS_DI`.*
pub fn minus_di(high: &[f64], low: &[f64], close: &[f64], period: usize) -> Result<Vec<f64>> {
    Ok(hlc_checked(high, low, close, period)?.di(period).1)
}

/// Directional movement index `100 |+DI - -DI| / (+DI + -DI)`. Where both DIs are zero the
/// previous value is held (`0` on the first bar). Warm-up `period`. *TA-Lib `DX`.*
pub fn dx(high: &[f64], low: &[f64], close: &[f64], period: usize) -> Result<Vec<f64>> {
    let raw = hlc_checked(high, low, close, period)?.dx(period);
    let mut out = nan_vec(raw.len());
    let mut held = 0.0;
    for t in period..raw.len() {
        if let Some(v) = raw[t] {
            held = v;
        }
        out[t] = held;
    }
    Ok(out)
}

/// Average directional index: the mean of the first `period` DX values, then Wilder-smoothed;
/// bars without directional movement leave it unchanged. Warm-up `2 period - 1`.
/// *TA-Lib `ADX`.*
pub fn adx(high: &[f64], low: &[f64], close: &[f64], period: usize) -> Result<Vec<f64>> {
    let raw = hlc_checked(high, low, close, period)?.dx(period);
    let len = raw.len();
    let mut out = nan_vec(len);
    let first = 2 * period - 1;
    if first >= len {
        return Ok(out);
    }
    let n = period as f64;
    let mut value = raw[period..=first]
        .iter()
        .map(|v| v.unwrap_or(0.0))
        .sum::<f64>()
        / n;
    out[first] = value;
    for t in first + 1..len {
        if let Some(dx) = raw[t] {
            value = (value * (n - 1.0) + dx) / n;
        }
        out[t] = value;
    }
    Ok(out)
}

/// Average directional movement rating, `(ADX[t] + ADX[t - (period - 1)]) / 2`.
/// Warm-up `3 period - 2`. *TA-Lib `ADXR`.*
pub fn adxr(high: &[f64], low: &[f64], close: &[f64], period: usize) -> Result<Vec<f64>> {
    let a = adx(high, low, close, period)?;
    let lag = period - 1;
    let mut out = nan_vec(a.len());
    for t in lag..a.len() {
        if !a[t - lag].is_nan() {
            out[t] = (a[t] + a[t - lag]) / 2.0;
        }
    }
    Ok(out)
}

/// Commodity Channel Index on the typical price:
/// `(tp - mean) / (0.015 * mean absolute deviation)`; `0` when the window holds one price, up to
/// rounding.
/// Warm-up `period - 1`. *TA-Lib `CCI`.*
pub fn cci(high: &[f64], low: &[f64], close: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_inputs(&[("high", high), ("low", low), ("close", close)])?;
    let tp = price::hlc3(high, low, close);
    Ok(rolling_apply(&tp, period, |w| {
        // The mean of equal prices can miss them by a rounding error, which would read as +-66.7.
        if w.iter().all(|v| *v == w[0]) {
            return 0.0;
        }
        let avg = mean(w);
        let dev = w.iter().map(|v| (v - avg).abs()).sum::<f64>() / w.len() as f64;
        let last = w[w.len() - 1] - avg;
        let band = 1e-14 * avg.abs();
        if last.abs() <= band || dev <= band {
            0.0
        } else {
            last / (0.015 * dev)
        }
    }))
}

fn lagged(input: &[f64], period: usize, f: impl Fn(f64, f64) -> f64) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    let len = check_inputs(&[("input", input)])?;
    let mut out = nan_vec(len);
    for t in period..len {
        out[t] = f(input[t], input[t - period]);
    }
    Ok(out)
}

/// Momentum, `x[t] - x[t - period]`. Warm-up `period`. *TA-Lib `MOM`.*
pub fn mom(input: &[f64], period: usize) -> Result<Vec<f64>> {
    lagged(input, period, |x, p| x - p)
}

/// Rate of change in percent, `(x / x[t-n] - 1) 100`; `0` where the old value is zero.
/// Warm-up `period`. *TA-Lib `ROC`.*
pub fn roc(input: &[f64], period: usize) -> Result<Vec<f64>> {
    lagged(input, period, |x, p| {
        if p == 0.0 {
            0.0
        } else {
            ((x / p) - 1.0) * 100.0
        }
    })
}

/// Rate of change as a fraction, `(x - x[t-n]) / x[t-n]`. Warm-up `period`. *TA-Lib `ROCP`.*
pub fn rocp(input: &[f64], period: usize) -> Result<Vec<f64>> {
    lagged(
        input,
        period,
        |x, p| if p == 0.0 { 0.0 } else { (x - p) / p },
    )
}

/// Rate of change ratio, `x / x[t-n]`. Warm-up `period`. *TA-Lib `ROCR`.*
pub fn rocr(input: &[f64], period: usize) -> Result<Vec<f64>> {
    lagged(input, period, |x, p| if p == 0.0 { 0.0 } else { x / p })
}

/// Rate of change ratio times 100. Warm-up `period`. *TA-Lib `ROCR100`.*
pub fn rocr100(input: &[f64], period: usize) -> Result<Vec<f64>> {
    lagged(
        input,
        period,
        |x, p| if p == 0.0 { 0.0 } else { (x / p) * 100.0 },
    )
}

/// Williams %R, `-100 (HH - c) / (HH - LL)`; `0` for a flat range. Warm-up `period - 1`.
/// *TA-Lib `WILLR`.*
pub fn willr(high: &[f64], low: &[f64], close: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_inputs(&[("high", high), ("low", low), ("close", close)])?;
    let hh = max_from(high, period, 0);
    let ll = min_from(low, period, 0);
    Ok((0..close.len())
        .map(|t| {
            if hh[t].is_nan() {
                return f64::NAN;
            }
            if same(hh[t], ll[t]) {
                0.0
            } else {
                (hh[t] - close[t]) / ((hh[t] - ll[t]) * -0.01)
            }
        })
        .collect())
}

/// Aroon up and down.
#[derive(Debug, Clone, PartialEq)]
pub struct Aroon {
    /// `100 (n - bars since the highest high) / n`.
    pub up: Vec<f64>,
    /// `100 (n - bars since the lowest low) / n`.
    pub down: Vec<f64>,
}

fn aroon_extremes(high: &[f64], low: &[f64], period: usize) -> Result<(Vec<usize>, Vec<usize>)> {
    check_period("period", period, 1)?;
    check_inputs(&[("high", high), ("low", low)])?;
    let (_, hi) = rolling_extreme(high, period + 1, 0, true);
    let (_, lo) = rolling_extreme(low, period + 1, 0, false);
    Ok((hi, lo))
}

/// Aroon over windows of `period + 1` bars; ties resolve to the most recent bar.
/// Warm-up `period`. *TA-Lib `AROON`.*
pub fn aroon(high: &[f64], low: &[f64], period: usize) -> Result<Aroon> {
    let (hi, lo) = aroon_extremes(high, low, period)?;
    let factor = 100.0 / period as f64;
    let n = period as f64;
    let score = |idx: usize, t: usize| {
        if idx == usize::MAX {
            f64::NAN
        } else {
            factor * (n - (t - idx) as f64)
        }
    };
    Ok(Aroon {
        up: (0..hi.len()).map(|t| score(hi[t], t)).collect(),
        down: (0..lo.len()).map(|t| score(lo[t], t)).collect(),
    })
}

/// Aroon oscillator, up minus down. Warm-up `period`. *TA-Lib `AROONOSC`.*
pub fn aroonosc(high: &[f64], low: &[f64], period: usize) -> Result<Vec<f64>> {
    let (hi, lo) = aroon_extremes(high, low, period)?;
    let factor = 100.0 / period as f64;
    Ok(hi
        .iter()
        .zip(&lo)
        .map(|(&h, &l)| {
            if h == usize::MAX {
                f64::NAN
            } else {
                factor * (h as f64 - l as f64)
            }
        })
        .collect())
}

/// Balance of power, `(close - open) / (high - low)`; `0` for a bar without range.
/// *TA-Lib `BOP`.*
pub fn bop(open: &[f64], high: &[f64], low: &[f64], close: &[f64]) -> Result<Vec<f64>> {
    check_inputs(&[
        ("open", open),
        ("high", high),
        ("low", low),
        ("close", close),
    ])?;
    Ok((0..close.len())
        .map(|t| {
            let range = high[t] - low[t];
            if range <= 0.0 {
                0.0
            } else {
                (close[t] - open[t]) / range
            }
        })
        .collect())
}

/// TRIX: one-bar rate of change (percent) of a triple EMA. Warm-up `3 (period - 1) + 1`.
/// *TA-Lib `TRIX`.*
pub fn trix(input: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    let len = check_inputs(&[("input", input)])?;
    let lag = period - 1;
    let e1 = ema_from(input, period, 0);
    let e2 = ema_from(&e1, period, lag);
    let e3 = ema_from(&e2, period, 2 * lag);
    let mut out = nan_vec(len);
    for t in 1..len {
        let (cur, prev) = (e3[t], e3[t - 1]);
        if !prev.is_nan() {
            out[t] = if prev == 0.0 {
                0.0
            } else {
                ((cur / prev) - 1.0) * 100.0
            };
        }
    }
    Ok(out)
}

/// Ultimate Oscillator (Williams): weighted average (4:2:1) of buying pressure over true range
/// across three windows, `period_1 <= period_2 <= period_3`. Warm-up `period_3`.
/// *TA-Lib `ULTOSC`.*
pub fn ultosc(
    high: &[f64],
    low: &[f64],
    close: &[f64],
    period_1: usize,
    period_2: usize,
    period_3: usize,
) -> Result<Vec<f64>> {
    check_period("period_1", period_1, 1)?;
    check_period("period_2", period_2, period_1)?;
    check_period("period_3", period_3, period_2)?;
    let len = check_inputs(&[("high", high), ("low", low), ("close", close)])?;
    let mut bp = vec![0.0; len];
    let mut tr = vec![0.0; len];
    for t in 1..len {
        let true_low = low[t].min(close[t - 1]);
        bp[t] = close[t] - true_low;
        tr[t] = true_range_at(high[t], low[t], close[t - 1]);
    }
    let mut out = nan_vec(len);
    if len <= period_3 {
        return Ok(out);
    }
    let window = |p: usize, t: usize| -> f64 {
        let b: f64 = bp[t + 1 - p..=t].iter().sum();
        let r: f64 = tr[t + 1 - p..=t].iter().sum();
        if r == 0.0 { 0.0 } else { b / r }
    };
    for (t, slot) in out.iter_mut().enumerate().skip(period_3) {
        let total = 4.0 * window(period_1, t) + 2.0 * window(period_2, t) + window(period_3, t);
        *slot = 100.0 * (total / 7.0);
    }
    Ok(out)
}

/// Intraday Momentum Index: `100 up / (up + down)` of candle bodies over `period` bars;
/// `0` when every body is empty. Warm-up `period - 1`. *TA-Lib `IMI`.*
pub fn imi(open: &[f64], close: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    let len = check_inputs(&[("open", open), ("close", close)])?;
    let mut out = nan_vec(len);
    for (t, slot) in out.iter_mut().enumerate().skip(period.saturating_sub(1)) {
        let (mut up, mut down) = (0.0, 0.0);
        for i in t + 1 - period..=t {
            if close[i] > open[i] {
                up += close[i] - open[i];
            } else {
                down += open[i] - close[i];
            }
        }
        *slot = if up + down == 0.0 {
            50.0
        } else {
            100.0 * (up / (up + down))
        };
    }
    Ok(out)
}

/// True Strength Index and its signal line.
#[derive(Debug, Clone, PartialEq)]
pub struct Tsi {
    /// `100 EMA(EMA(change)) / EMA(EMA(|change|))`.
    pub value: Vec<f64>,
    /// EMA of the TSI.
    pub signal: Vec<f64>,
}

/// True Strength Index (Blau) as TradingView draws it: double-smoothed (`long`, then
/// `short`) price change over double-smoothed absolute change, times 100 (`0` when there was
/// no change), plus an EMA signal. Warm-up `long + short - 1`; signal `+ signal - 1`.
pub fn tsi(input: &[f64], long: usize, short: usize, signal: usize) -> Result<Tsi> {
    check_period("long_period", long, 1)?;
    check_period("short_period", short, 1)?;
    check_period("signal_period", signal, 1)?;
    let len = check_inputs(&[("input", input)])?;
    let mut change = nan_vec(len);
    let mut abs_change = nan_vec(len);
    for t in 1..len {
        change[t] = input[t] - input[t - 1];
        abs_change[t] = change[t].abs();
    }
    let smooth = |x: &[f64]| ema_from(&ema_from(x, long, 1), short, long);
    let ds = smooth(&change);
    let ads = smooth(&abs_change);
    let value = zip_map(&ds, &ads, |d, a| if a == 0.0 { 0.0 } else { 100.0 * d / a });
    let signal = ema_from(&value, signal, long + short - 1);
    Ok(Tsi { value, signal })
}

/// Awesome Oscillator (Williams), `SMA(hl2, fast) - SMA(hl2, slow)`. Warm-up `slow - 1`.
pub fn awesome_oscillator(high: &[f64], low: &[f64], fast: usize, slow: usize) -> Result<Vec<f64>> {
    check_fast_slow(fast, slow)?;
    check_inputs(&[("high", high), ("low", low)])?;
    let mid = price::hl2(high, low);
    Ok(zip_map(
        &sma_from(&mid, fast, 0),
        &sma_from(&mid, slow, 0),
        |a, b| a - b,
    ))
}

/// Vortex indicator lines.
#[derive(Debug, Clone, PartialEq)]
pub struct Vortex {
    /// `sum |high - low[t-1]| / sum TR`.
    pub plus: Vec<f64>,
    /// `sum |low - high[t-1]| / sum TR`.
    pub minus: Vec<f64>,
}

/// Vortex indicator over `period` bars; `NaN` where the summed true range is zero.
/// Warm-up `period`.
pub fn vortex(high: &[f64], low: &[f64], close: &[f64], period: usize) -> Result<Vortex> {
    check_period("period", period, 1)?;
    let len = check_inputs(&[("high", high), ("low", low), ("close", close)])?;
    let (mut plus, mut minus) = (nan_vec(len), nan_vec(len));
    for t in period..len {
        let (mut tr, mut vp, mut vm) = (0.0, 0.0, 0.0);
        for i in t + 1 - period..=t {
            tr += true_range_at(high[i], low[i], close[i - 1]);
            vp += (high[i] - low[i - 1]).abs();
            vm += (low[i] - high[i - 1]).abs();
        }
        if tr != 0.0 {
            plus[t] = vp / tr;
            minus[t] = vm / tr;
        }
    }
    Ok(Vortex { plus, minus })
}

/// Coppock curve, `WMA(ROC(long) + ROC(short), wma_period)` with ROC in percent.
/// Warm-up `max(long, short) + wma_period - 1`.
pub fn coppock(
    input: &[f64],
    wma_period: usize,
    long_roc: usize,
    short_roc: usize,
) -> Result<Vec<f64>> {
    check_period("wma_period", wma_period, 1)?;
    let a = roc(input, long_roc)?;
    let b = roc(input, short_roc)?;
    let sum = zip_map(&a, &b, |x, y| x + y);
    Ok(wma_from(&sum, wma_period, long_roc.max(short_roc)))
}

/// Detrended Price Oscillator, TradingView's non-centred form:
/// `close - SMA(close, period)[t - (period / 2 + 1)]`. Warm-up `period - 1 + period / 2 + 1`.
pub fn dpo(input: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    let len = check_inputs(&[("input", input)])?;
    let back = period / 2 + 1;
    let ma = sma_from(input, period, 0);
    let mut out = nan_vec(len);
    for t in back..len {
        if !ma[t - back].is_nan() {
            out[t] = input[t] - ma[t - back];
        }
    }
    Ok(out)
}

/// Connors RSI: the mean of `RSI(close, rsi_period)`, `RSI(up/down streak, streak_period)`
/// and the percent rank of the one-bar ROC among the previous `rank_period` values (share of
/// them that are `<=` the current one). The streak starts at 0 on the first bar.
/// Warm-up `max(rsi_period, streak_period, rank_period + 1)`.
pub fn connors_rsi(
    input: &[f64],
    rsi_period: usize,
    streak_period: usize,
    rank_period: usize,
) -> Result<Vec<f64>> {
    check_period("rank_period", rank_period, 1)?;
    let len = check_inputs(&[("input", input)])?;
    let price_rsi = rsi(input, rsi_period)?;
    let mut streak = vec![0.0; len];
    for t in 1..len {
        let prev = streak[t - 1];
        streak[t] = if input[t] > input[t - 1] {
            if prev >= 0.0 { prev + 1.0 } else { 1.0 }
        } else if input[t] < input[t - 1] {
            if prev <= 0.0 { prev - 1.0 } else { -1.0 }
        } else {
            0.0
        };
    }
    let streak_rsi = rsi(&streak, streak_period)?;
    let change = roc(input, 1)?;
    let mut out = nan_vec(len);
    for t in (rank_period + 1)..len {
        let current = change[t];
        let below = change[t - rank_period..t]
            .iter()
            .filter(|&&v| v <= current)
            .count();
        let rank = 100.0 * below as f64 / rank_period as f64;
        if !price_rsi[t].is_nan() && !streak_rsi[t].is_nan() {
            out[t] = (price_rsi[t] + streak_rsi[t] + rank) / 3.0;
        }
    }
    Ok(out)
}

/// Fisher transform and its trigger line.
#[derive(Debug, Clone, PartialEq)]
pub struct Fisher {
    /// The transform.
    pub value: Vec<f64>,
    /// The transform one bar earlier.
    pub trigger: Vec<f64>,
}

/// Ehlers Fisher transform of `hl2` as TradingView computes it: the position inside the
/// `period` range (`0` for a flat range) is smoothed
/// `v = 0.66 (pos - 0.5) + 0.67 v[t-1]`, clamped to `+/-0.999` beyond `+/-0.99`, then
/// `f = 0.5 ln((1 + v) / (1 - v)) + 0.5 f[t-1]`. Warm-up `period - 1` (trigger `period`).
pub fn fisher(high: &[f64], low: &[f64], period: usize) -> Result<Fisher> {
    check_period("period", period, 1)?;
    let len = check_inputs(&[("high", high), ("low", low)])?;
    let src = price::hl2(high, low);
    let hh = max_from(&src, period, 0);
    let ll = min_from(&src, period, 0);
    let (mut value, mut trigger) = (nan_vec(len), nan_vec(len));
    let (mut v, mut prev) = (0.0_f64, 0.0_f64);
    for t in period.saturating_sub(1)..len {
        let span = hh[t] - ll[t];
        let pos = if span == 0.0 {
            0.0
        } else {
            (src[t] - ll[t]) / span - 0.5
        };
        v = 0.66 * pos + 0.67 * v;
        v = if v > 0.99 {
            0.999
        } else if v < -0.99 {
            -0.999
        } else {
            v
        };
        let f = 0.5 * libm::log((1.0 + v) / (1.0 - v)) + 0.5 * prev;
        value[t] = f;
        if t + 1 > period {
            trigger[t] = prev;
        }
        prev = f;
    }
    Ok(Fisher { value, trigger })
}

/// Directional Movement Index: the two directional indicators and their ADX, together.
#[derive(Debug, Clone, PartialEq)]
pub struct Dmi {
    /// `+DI`, see [`plus_di`].
    pub plus: Vec<f64>,
    /// `-DI`, see [`minus_di`].
    pub minus: Vec<f64>,
    /// ADX, see [`adx`].
    pub adx: Vec<f64>,
}

/// Directional Movement Index (Wilder). Warm-up `period` for the directional indicators,
/// `2 period - 1` for the ADX. *TA-Lib `PLUS_DI`, `MINUS_DI`, `ADX`.*
pub fn dmi(high: &[f64], low: &[f64], close: &[f64], period: usize) -> Result<Dmi> {
    let (plus, minus) = hlc_checked(high, low, close, period)?.di(period);
    Ok(Dmi {
        plus,
        minus,
        adx: adx(high, low, close, period)?,
    })
}

/// Accelerator Oscillator (Williams), `AO - SMA(AO, signal)` with
/// `AO = SMA(hl2, fast) - SMA(hl2, slow)`. Warm-up `slow + signal - 2`.
pub fn accelerator_oscillator(
    high: &[f64],
    low: &[f64],
    fast: usize,
    slow: usize,
    signal: usize,
) -> Result<Vec<f64>> {
    check_period("signal_period", signal, 1)?;
    let ao = awesome_oscillator(high, low, fast, slow)?;
    let average = sma_from(&ao, signal, slow - 1);
    Ok(zip_map(&ao, &average, |a, m| a - m))
}

/// Know Sure Thing (Pring): `sum(k * SMA(ROC(roc_periods[k-1]), sma_periods[k-1]))` for
/// `k = 1..=4` with ROC in percent, and its SMA signal. Warm-up: the largest
/// `roc_period + sma_period - 1` of the four; signal `+ signal - 1`.
pub fn kst(
    input: &[f64],
    roc_periods: [usize; 4],
    sma_periods: [usize; 4],
    signal: usize,
) -> Result<Signalled> {
    const ROC: [&str; 4] = [
        "roc_period_1",
        "roc_period_2",
        "roc_period_3",
        "roc_period_4",
    ];
    const SMA: [&str; 4] = [
        "sma_period_1",
        "sma_period_2",
        "sma_period_3",
        "sma_period_4",
    ];
    check_period("signal_period", signal, 1)?;
    let mut value = vec![0.0; check_inputs(&[("input", input)])?];
    let mut start = 0;
    for k in 0..4 {
        check_period(ROC[k], roc_periods[k], 1)?;
        check_period(SMA[k], sma_periods[k], 1)?;
        let smooth = sma_from(&roc(input, roc_periods[k])?, sma_periods[k], roc_periods[k]);
        let weight = (k + 1) as f64;
        value = zip_map(&value, &smooth, |v, s| v + weight * s);
        start = start.max(roc_periods[k] + sma_periods[k] - 1);
    }
    let signal = sma_from(&value, signal, start);
    Ok(Signalled { value, signal })
}

/// Stochastic Momentum Index (Blau): the close's distance from the middle of the `period`-bar
/// range, over that range, both smoothed by an EMA of an EMA of `smoothing` bars, times 200
/// (`0` when the smoothed range is zero), and its EMA signal.
/// Warm-up `period + 2 smoothing - 3`; signal `+ signal - 1`.
pub fn stochastic_momentum(
    high: &[f64],
    low: &[f64],
    close: &[f64],
    period: usize,
    smoothing: usize,
    signal: usize,
) -> Result<Signalled> {
    check_period("period", period, 1)?;
    check_period("smoothing", smoothing, 1)?;
    check_period("signal_period", signal, 1)?;
    check_inputs(&[("high", high), ("low", low), ("close", close)])?;
    let hh = max_from(high, period, 0);
    let ll = min_from(low, period, 0);
    let middle = zip_map(&hh, &ll, |h, l| (h + l) / 2.0);
    let first = period - 1;
    let smooth = |x: &[f64]| {
        ema_from(
            &ema_from(x, smoothing, first),
            smoothing,
            first + smoothing - 1,
        )
    };
    let distance = smooth(&zip_map(close, &middle, |c, m| c - m));
    let range = smooth(&zip_map(&hh, &ll, |h, l| h - l));
    let value = zip_map(&distance, &range, |d, r| {
        if r == 0.0 { 0.0 } else { 200.0 * (d / r) }
    });
    let signal = ema_from(&value, signal, first + 2 * (smoothing - 1));
    Ok(Signalled { value, signal })
}

/// SMI Ergodic (Blau): the true strength index as a ratio in `[-1, 1]` and its EMA signal; the
/// oscillator is the difference of the two. Warm-up `long + short - 1`, signal `+ signal - 1`.
pub fn smi_ergodic(input: &[f64], long: usize, short: usize, signal: usize) -> Result<Signalled> {
    let t = tsi(input, long, short, signal)?;
    let ratio = |x: Vec<f64>| x.into_iter().map(|v| v / 100.0).collect();
    Ok(Signalled {
        value: ratio(t.value),
        signal: ratio(t.signal),
    })
}

/// Four-bar symmetrically weighted average, `(x + 2 x[1] + 2 x[2] + x[3]) / 6`.
fn swma(x: &[f64]) -> Vec<f64> {
    rolling_apply(x, 4, |w| (w[0] + 2.0 * w[1] + 2.0 * w[2] + w[3]) / 6.0)
}

/// Relative Vigor Index (Ehlers): symmetrically weighted `close - open` summed over `period`
/// bars, over the same sum of `high - low` (`0` when that is zero), and its symmetrically
/// weighted signal. Warm-up `period + 2`; signal `+ 3`.
pub fn relative_vigor(
    open: &[f64],
    high: &[f64],
    low: &[f64],
    close: &[f64],
    period: usize,
) -> Result<Signalled> {
    check_period("period", period, 1)?;
    check_inputs(&[
        ("open", open),
        ("high", high),
        ("low", low),
        ("close", close),
    ])?;
    let sum = |x: Vec<f64>| rolling_apply(&swma(&x), period, |w| w.iter().sum());
    let body = sum(zip_map(close, open, |c, o| c - o));
    let range = sum(zip_map(high, low, |h, l| h - l));
    let value = zip_map(&body, &range, |b, r| if r == 0.0 { 0.0 } else { b / r });
    let signal = swma(&value);
    Ok(Signalled { value, signal })
}

/// Relative Volatility Index (Dorsey): the RSI of the `period`-bar standard deviation, i.e.
/// `100 EMA(up) / (EMA(up) + EMA(down))`, where a bar's deviation counts as `up` when the price
/// rose and as `down` otherwise (`0` when neither moved). Warm-up
/// `max(period - 1, 1) + smoothing - 1`.
pub fn relative_volatility(input: &[f64], period: usize, smoothing: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_period("smoothing", smoothing, 1)?;
    let len = check_inputs(&[("input", input)])?;
    let dev = rolling_apply(input, period, |w| pvariance(w).sqrt());
    let start = (period - 1).max(1);
    let (mut up, mut down) = (nan_vec(len), nan_vec(len));
    for t in start..len {
        let rose = input[t] > input[t - 1];
        up[t] = if rose { dev[t] } else { 0.0 };
        down[t] = if rose { 0.0 } else { dev[t] };
    }
    Ok(zip_map(
        &ema_from(&up, smoothing, start),
        &ema_from(&down, smoothing, start),
        |u, d| {
            if u + d == 0.0 {
                0.0
            } else {
                100.0 * u / (u + d)
            }
        },
    ))
}

/// Bull Bear Power (Elder), `(high - EMA) + (low - EMA)` with the EMA of the close.
/// Warm-up `period - 1`.
pub fn bull_bear_power(
    high: &[f64],
    low: &[f64],
    close: &[f64],
    period: usize,
) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_inputs(&[("high", high), ("low", low), ("close", close)])?;
    let average = ema_from(close, period, 0);
    Ok((0..close.len())
        .map(|t| (high[t] - average[t]) + (low[t] - average[t]))
        .collect())
}

/// Rank Correlation Index: Spearman's rank correlation of the price with time over `period`
/// bars, times 100. Equal prices share the mean of their ranks; a window of one price is `0`.
/// Warm-up `period - 1`.
pub fn rank_correlation(input: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 2)?;
    check_inputs(&[("input", input)])?;
    let center = (period as f64 + 1.0) / 2.0;
    let mut order: Vec<usize> = Vec::with_capacity(period);
    Ok(rolling_apply(input, period, |w| {
        order.clear();
        order.extend(0..w.len());
        order.sort_by(|&a, &b| w[a].total_cmp(&w[b]));
        let (mut cross, mut ranks, mut times) = (0.0, 0.0, 0.0);
        let mut first = 0;
        while first < order.len() {
            let tied = order[first..]
                .iter()
                .take_while(|&&i| w[i] == w[order[first]])
                .count();
            // The mean of the ranks `first + 1 ..= first + tied`.
            let rank = first as f64 + (tied as f64 + 1.0) / 2.0 - center;
            for &i in &order[first..first + tied] {
                let time = i as f64 + 1.0 - center;
                cross += rank * time;
                ranks += rank * rank;
                times += time * time;
            }
            first += tied;
        }
        if ranks == 0.0 {
            0.0
        } else {
            100.0 * cross / (ranks * times).sqrt()
        }
    }))
}

/// Trend Strength Index: Pearson correlation of the price with the bar number over `period`
/// bars, `+1` for a straight rise (`0` for a constant price). Warm-up `period - 1`.
pub fn trend_strength(input: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 2)?;
    check_inputs(&[("input", input)])?;
    let center = (period as f64 - 1.0) / 2.0;
    let times: f64 = (0..period).map(|i| (i as f64 - center).powi(2)).sum();
    Ok(rolling_apply(input, period, |w| {
        let m = mean(w);
        let (mut cross, mut spread) = (0.0, 0.0);
        for (i, v) in w.iter().enumerate() {
            cross += (i as f64 - center) * (v - m);
            spread += (v - m) * (v - m);
        }
        if spread == 0.0 {
            0.0
        } else {
            cross / (times * spread).sqrt()
        }
    }))
}
