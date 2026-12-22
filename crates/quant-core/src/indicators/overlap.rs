//! Moving averages and price-overlay bands.

use super::kernels::{
    ema_from, max_from, mean, min_from, nan_vec, pvariance, rolling_apply, sma_from, wilder_from,
    wma_from, zip_map,
};
use super::{
    Bands, MaType, Result, check_inputs, check_period, check_range, statistic, volatility,
};

/// Simple moving average. Warm-up `period - 1`. *TA-Lib `SMA`.*
pub fn sma(input: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_inputs(&[("input", input)])?;
    Ok(sma_from(input, period, 0))
}

/// Exponential moving average, `alpha = 2 / (period + 1)`, seeded with the SMA of the first
/// `period` values. Warm-up `period - 1`. *TA-Lib `EMA`.*
pub fn ema(input: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_inputs(&[("input", input)])?;
    Ok(ema_from(input, period, 0))
}

/// Linearly weighted moving average (newest value weighs `period`). Warm-up `period - 1`.
/// *TA-Lib `WMA`.*
pub fn wma(input: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_inputs(&[("input", input)])?;
    Ok(wma_from(input, period, 0))
}

/// Double EMA, `2 EMA - EMA(EMA)`. Warm-up `2 (period - 1)`. *TA-Lib `DEMA`.*
pub fn dema(input: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_inputs(&[("input", input)])?;
    let e1 = ema_from(input, period, 0);
    let e2 = ema_from(&e1, period, period - 1);
    Ok(zip_map(&e1, &e2, |a, b| 2.0 * a - b))
}

/// Triple EMA, `3 EMA - 3 EMA(EMA) + EMA(EMA(EMA))`. Warm-up `3 (period - 1)`.
/// *TA-Lib `TEMA`.*
pub fn tema(input: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_inputs(&[("input", input)])?;
    let e1 = ema_from(input, period, 0);
    let e2 = ema_from(&e1, period, period - 1);
    let e3 = ema_from(&e2, period, 2 * (period - 1));
    let inner = zip_map(&e1, &e2, |a, b| 3.0 * a - 3.0 * b);
    Ok(zip_map(&e3, &inner, |c, i| c + i))
}

/// Triangular moving average: an SMA of an SMA whose lengths sum to `period + 1`
/// (`(n+1)/2` twice when odd; `n/2` then `n/2 + 1` when even). Warm-up `period - 1`.
/// *TA-Lib `TRIMA`.*
pub fn trima(input: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_inputs(&[("input", input)])?;
    let (a, b) = if period % 2 == 1 {
        (period.div_ceil(2), period.div_ceil(2))
    } else {
        (period / 2, period / 2 + 1)
    };
    let first = sma_from(input, a, 0);
    Ok(sma_from(&first, b, a - 1))
}

/// Kaufman adaptive moving average with fast/slow constants 2 and 30. The efficiency ratio
/// is `|x[t] - x[t-n]| / sum |x[i] - x[i-1]|` over `n` changes; the first value starts from
/// the previous close. Warm-up `period`. *TA-Lib `KAMA`.*
pub fn kama(input: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 2)?;
    let len = check_inputs(&[("input", input)])?;
    let x = input;
    let n = period;
    let mut out = nan_vec(len);
    if len <= n {
        return Ok(out);
    }
    let slow = 2.0 / 31.0;
    let diff = 2.0 / 3.0 - slow;
    let smoothing = |period_roc: f64, sum_roc: f64| {
        let er = if sum_roc <= period_roc || sum_roc == 0.0 {
            1.0
        } else {
            (period_roc / sum_roc).abs()
        };
        let sc = er * diff + slow;
        sc * sc
    };
    let mut sum_roc: f64 = (0..n).map(|i| (x[i] - x[i + 1]).abs()).sum();
    let mut prev = x[n - 1];
    let sc = smoothing(x[n] - x[0], sum_roc);
    prev = (x[n] - prev) * sc + prev;
    out[n] = prev;
    for t in n + 1..len {
        sum_roc -= (x[t - n - 1] - x[t - n]).abs();
        sum_roc += (x[t] - x[t - 1]).abs();
        let sc = smoothing(x[t] - x[t - n], sum_roc);
        prev = (x[t] - prev) * sc + prev;
        out[t] = prev;
    }
    Ok(out)
}

/// Tillson T3: six chained EMAs combined with the volume factor `v`
/// (`c1 e6 + c2 e5 + c3 e4 + c4 e3`). Warm-up `6 (period - 1)`. *TA-Lib `T3`.*
pub fn t3(input: &[f64], period: usize, v_factor: f64) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_range("v_factor", v_factor, 0.0, 1.0)?;
    check_inputs(&[("input", input)])?;
    let lag = period - 1;
    let e1 = ema_from(input, period, 0);
    let e2 = ema_from(&e1, period, lag);
    let e3 = ema_from(&e2, period, 2 * lag);
    let e4 = ema_from(&e3, period, 3 * lag);
    let e5 = ema_from(&e4, period, 4 * lag);
    let e6 = ema_from(&e5, period, 5 * lag);
    let a = v_factor;
    let a2 = a * a;
    let c1 = -a2 * a;
    let c2 = 3.0 * (a2 - c1);
    let c3 = -6.0 * a2 - 3.0 * (a - c1);
    let c4 = 1.0 + 3.0 * a - c1 + 3.0 * a2;
    let mut out = nan_vec(input.len());
    for t in 0..input.len() {
        if !e6[t].is_nan() {
            out[t] = c1 * e6[t] + c2 * e5[t] + c3 * e4[t] + c4 * e3[t];
        }
    }
    Ok(out)
}

/// Bollinger Bands: SMA middle, `middle +/- multiplier * population standard deviation`.
/// Warm-up `period - 1`. *TA-Lib `BBANDS` with an SMA basis.*
pub fn bbands(input: &[f64], period: usize, multiplier: f64) -> Result<Bands> {
    check_period("period", period, 1)?;
    check_range("multiplier", multiplier, 0.0, 1e6)?;
    check_inputs(&[("input", input)])?;
    let middle = sma_from(input, period, 0);
    let dev = rolling_apply(input, period, |w| pvariance(w).sqrt());
    Ok(Bands {
        upper: zip_map(&middle, &dev, |m, d| m + d * multiplier),
        lower: zip_map(&middle, &dev, |m, d| m - d * multiplier),
        middle,
    })
}

/// `(highest + lowest) / 2` of one series over `period`. Warm-up `period - 1`.
/// *TA-Lib `MIDPOINT`.*
pub fn midpoint(input: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_inputs(&[("input", input)])?;
    let hi = max_from(input, period, 0);
    let lo = min_from(input, period, 0);
    Ok(zip_map(&hi, &lo, |h, l| (h + l) / 2.0))
}

/// `(highest high + lowest low) / 2` over `period`. Warm-up `period - 1`. *TA-Lib `MIDPRICE`.*
pub fn midprice(high: &[f64], low: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_inputs(&[("high", high), ("low", low)])?;
    let hi = max_from(high, period, 0);
    let lo = min_from(low, period, 0);
    Ok(zip_map(&hi, &lo, |h, l| (h + l) / 2.0))
}

/// Acceleration Bands (Headley): SMAs of `high (1 + 4 (h-l)/(h+l))`, of the close, and of
/// `low (1 - 4 (h-l)/(h+l))`; bars with `h + l = 0` contribute their raw high and low.
/// Warm-up `period - 1`. *TA-Lib `ACCBANDS`.*
pub fn accbands(high: &[f64], low: &[f64], close: &[f64], period: usize) -> Result<Bands> {
    check_period("period", period, 1)?;
    check_inputs(&[("high", high), ("low", low), ("close", close)])?;
    let (raw_upper, raw_lower): (Vec<f64>, Vec<f64>) = high
        .iter()
        .zip(low)
        .map(|(&h, &l)| {
            let s = h + l;
            if s == 0.0 {
                (h, l)
            } else {
                let r = 4.0 * (h - l) / s;
                (h * (1.0 + r), l * (1.0 - r))
            }
        })
        .unzip();
    Ok(Bands {
        upper: sma_from(&raw_upper, period, 0),
        middle: sma_from(close, period, 0),
        lower: sma_from(&raw_lower, period, 0),
    })
}

/// Wilder's moving average (RMA / SMMA, Pine `ta.rma`): `alpha = 1 / period`, seeded with the
/// SMA of the first `period` values. Warm-up `period - 1`.
pub fn rma(input: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_inputs(&[("input", input)])?;
    Ok(wilder_from(input, period, 0))
}

/// Hull moving average: `WMA(2 WMA(n/2) - WMA(n), floor(sqrt n))`.
/// Warm-up `period - 1 + floor(sqrt period) - 1`.
pub fn hma(input: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 2)?;
    check_inputs(&[("input", input)])?;
    let half = wma_from(input, period / 2, 0);
    let full = wma_from(input, period, 0);
    let raw = zip_map(&half, &full, |h, f| 2.0 * h - f);
    Ok(wma_from(&raw, period.isqrt(), period - 1))
}

/// Volume-weighted moving average `sum(x v) / sum(v)`; `NaN` where the window's volume is
/// zero. Warm-up `period - 1`.
pub fn vwma(input: &[f64], volume: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    let len = check_inputs(&[("input", input), ("volume", volume)])?;
    let mut out = nan_vec(len);
    for (t, slot) in out.iter_mut().enumerate().skip(period.saturating_sub(1)) {
        let w = t + 1 - period..=t;
        let sv: f64 = volume[w.clone()].iter().sum();
        if sv != 0.0 {
            let num: f64 = w.map(|i| input[i] * volume[i]).sum();
            *slot = num / sv;
        }
    }
    Ok(out)
}

/// Arnaud Legoux moving average: Gaussian weights centred at `offset (n - 1)` (0 = oldest)
/// with width `n / sigma`. Warm-up `period - 1`.
pub fn alma(input: &[f64], period: usize, offset: f64, sigma: f64) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_range("offset", offset, 0.0, 1.0)?;
    check_range("sigma", sigma, f64::MIN_POSITIVE, 1e6)?;
    check_inputs(&[("input", input)])?;
    let m = offset * (period - 1) as f64;
    let s = period as f64 / sigma;
    let weights: Vec<f64> = (0..period)
        .map(|i| libm::exp(-(i as f64 - m).powi(2) / (2.0 * s * s)))
        .collect();
    let norm: f64 = weights.iter().sum();
    Ok(rolling_apply(input, period, |w| {
        w.iter().zip(&weights).map(|(v, k)| v * k).sum::<f64>() / norm
    }))
}

/// McGinley Dynamic: starts at the SMA of the first `period` values, then
/// `md += (x - md) / (period (x / md)^4)`. Becomes `NaN` if the line ever reaches exactly zero.
/// Warm-up `period - 1`.
pub fn mcginley(input: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    let len = check_inputs(&[("input", input)])?;
    let mut out = nan_vec(len);
    if period > len {
        return Ok(out);
    }
    let n = period as f64;
    let mut prev = mean(&input[..period]);
    out[period - 1] = prev;
    for t in period..len {
        prev += (input[t] - prev) / (n * (input[t] / prev).powi(4));
        out[t] = prev;
    }
    Ok(out)
}

/// Moving-average envelopes: `basis (1 +/- percent / 100)`. Warm-up `period - 1`.
pub fn envelopes(input: &[f64], period: usize, percent: f64, ma: MaType) -> Result<Bands> {
    check_period("period", period, 1)?;
    check_range("percent", percent, 0.0, 100.0)?;
    check_inputs(&[("input", input)])?;
    let middle = match ma {
        MaType::Sma => sma_from(input, period, 0),
        MaType::Ema => ema_from(input, period, 0),
    };
    let k = percent / 100.0;
    Ok(Bands {
        upper: middle.iter().map(|b| b * (1.0 + k)).collect(),
        lower: middle.iter().map(|b| b * (1.0 - k)).collect(),
        middle,
    })
}

/// Keltner Channels as TradingView draws them by default: `EMA(source, period)` basis,
/// `basis +/- multiplier * ATR(atr_period)` (Wilder ATR, see [`volatility::atr`]).
/// Warm-up `max(period - 1, atr_period)`.
pub fn keltner(
    source: &[f64],
    high: &[f64],
    low: &[f64],
    close: &[f64],
    period: usize,
    multiplier: f64,
    atr_period: usize,
) -> Result<Bands> {
    check_period("period", period, 1)?;
    check_range("multiplier", multiplier, 0.0, 1e6)?;
    check_inputs(&[
        ("source", source),
        ("high", high),
        ("low", low),
        ("close", close),
    ])?;
    let middle = ema_from(source, period, 0);
    let range = volatility::atr(high, low, close, atr_period)?;
    Ok(Bands {
        upper: zip_map(&middle, &range, |b, r| b + multiplier * r),
        lower: zip_map(&middle, &range, |b, r| b - multiplier * r),
        middle,
    })
}

/// Donchian Channels: highest high, lowest low and their midpoint over `period`.
/// Warm-up `period - 1`.
pub fn donchian(high: &[f64], low: &[f64], period: usize) -> Result<Bands> {
    check_period("period", period, 1)?;
    check_inputs(&[("high", high), ("low", low)])?;
    let upper = max_from(high, period, 0);
    let lower = min_from(low, period, 0);
    Ok(Bands {
        middle: zip_map(&upper, &lower, |u, l| (u + l) / 2.0),
        upper,
        lower,
    })
}

/// Moving median: the middle value of the last `period` bars, the mean of the middle two when
/// `period` is even. Warm-up `period - 1`.
pub fn median(input: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_inputs(&[("input", input)])?;
    let mut sorted: Vec<f64> = Vec::with_capacity(period);
    Ok(rolling_apply(input, period, |w| {
        sorted.clear();
        sorted.extend_from_slice(w);
        sorted.sort_by(f64::total_cmp);
        (sorted[(period - 1) / 2] + sorted[period / 2]) / 2.0
    }))
}

/// Moving-average ribbon: four averages of one kind. Warm-up: each line's own period minus one.
pub fn ma_ribbon(input: &[f64], periods: [usize; 4], ma: MaType) -> Result<[Vec<f64>; 4]> {
    const NAMES: [&str; 4] = ["period_1", "period_2", "period_3", "period_4"];
    for (name, period) in NAMES.into_iter().zip(periods) {
        check_period(name, period, 1)?;
    }
    check_inputs(&[("input", input)])?;
    Ok(periods.map(|n| match ma {
        MaType::Sma => sma_from(input, n, 0),
        MaType::Ema => ema_from(input, n, 0),
    }))
}

/// Linear regression channel: the end point of the `period`-bar least-squares line, with bands
/// `deviations` standard deviations of the closes around that line away. Each bar uses only the
/// bars up to it, so the channel never repaints. Warm-up `period - 1`.
pub fn linreg_channel(input: &[f64], period: usize, deviations: f64) -> Result<Bands> {
    check_range("deviations", deviations, 0.0, 1e6)?;
    let middle = statistic::linearreg(input, period)?;
    let slope = statistic::linearreg_slope(input, period)?;
    let len = input.len();
    let mut spread = nan_vec(len);
    for t in period - 1..len {
        let squares: f64 = (0..period)
            .map(|back| (input[t - back] - (middle[t] - slope[t] * back as f64)).powi(2))
            .sum();
        spread[t] = deviations * (squares / period as f64).sqrt();
    }
    Ok(Bands {
        upper: zip_map(&middle, &spread, |m, s| m + s),
        lower: zip_map(&middle, &spread, |m, s| m - s),
        middle,
    })
}
