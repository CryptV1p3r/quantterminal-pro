//! Volume-based indicators.

use super::kernels::{ema_from, mean, nan_vec, rolling_apply, zip_map};
use super::{
    IndicatorError, Result, check_fast_slow, check_inputs, check_period, check_range, price,
};

/// On-balance volume, starting at the first bar's volume. *TA-Lib `OBV`.*
pub fn obv(close: &[f64], volume: &[f64]) -> Result<Vec<f64>> {
    let len = check_inputs(&[("close", close), ("volume", volume)])?;
    let mut out = Vec::with_capacity(len);
    let Some(&first) = volume.first() else {
        return Ok(out);
    };
    let mut total = first;
    let mut prev = close[0];
    for t in 0..len {
        if close[t] > prev {
            total += volume[t];
        } else if close[t] < prev {
            total -= volume[t];
        }
        out.push(total);
        prev = close[t];
    }
    Ok(out)
}

fn ad_line(high: &[f64], low: &[f64], close: &[f64], volume: &[f64]) -> Vec<f64> {
    let mut total = 0.0;
    (0..close.len())
        .map(|t| {
            let range = high[t] - low[t];
            if range > 0.0 {
                total += (((close[t] - low[t]) - (high[t] - close[t])) / range) * volume[t];
            }
            total
        })
        .collect()
}

/// Chaikin accumulation/distribution line; bars without range add nothing. *TA-Lib `AD`.*
pub fn ad(high: &[f64], low: &[f64], close: &[f64], volume: &[f64]) -> Result<Vec<f64>> {
    check_inputs(&[
        ("high", high),
        ("low", low),
        ("close", close),
        ("volume", volume),
    ])?;
    Ok(ad_line(high, low, close, volume))
}

/// Chaikin A/D oscillator, `EMA(AD, fast) - EMA(AD, slow)` with both EMAs seeded on the first
/// A/D value (TA-Lib's convention). Warm-up `slow - 1`. *TA-Lib `ADOSC`.*
pub fn adosc(
    high: &[f64],
    low: &[f64],
    close: &[f64],
    volume: &[f64],
    fast: usize,
    slow: usize,
) -> Result<Vec<f64>> {
    check_fast_slow(fast, slow)?;
    let len = check_inputs(&[
        ("high", high),
        ("low", low),
        ("close", close),
        ("volume", volume),
    ])?;
    let line = ad_line(high, low, close, volume);
    let mut out = nan_vec(len);
    let Some(&first) = line.first() else {
        return Ok(out);
    };
    let fk = 2.0 / (fast as f64 + 1.0);
    let sk = 2.0 / (slow as f64 + 1.0);
    let (mut f, mut s) = (first, first);
    for t in 1..len {
        f = fk * line[t] + (1.0 - fk) * f;
        s = sk * line[t] + (1.0 - sk) * s;
        if t + 1 >= slow {
            out[t] = f - s;
        }
    }
    Ok(out)
}

/// Money Flow Index: `100 positive / (positive + negative)` typical-price money flow over
/// `period` bars (a bar's flow is positive when its typical price rose, negative when it
/// fell); `0` without flow. Warm-up `period`. *TA-Lib `MFI`.*
pub fn mfi(
    high: &[f64],
    low: &[f64],
    close: &[f64],
    volume: &[f64],
    period: usize,
) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    let len = check_inputs(&[
        ("high", high),
        ("low", low),
        ("close", close),
        ("volume", volume),
    ])?;
    let tp = price::hlc3(high, low, close);
    let mut pos = vec![0.0; len];
    let mut neg = vec![0.0; len];
    for t in 1..len {
        let flow = tp[t] * volume[t];
        if tp[t] > tp[t - 1] {
            pos[t] = flow;
        } else if tp[t] < tp[t - 1] {
            neg[t] = flow;
        }
    }
    let mut out = nan_vec(len);
    for t in period..len {
        let p: f64 = pos[t + 1 - period..=t].iter().sum();
        let n: f64 = neg[t + 1 - period..=t].iter().sum();
        out[t] = if p + n == 0.0 {
            0.0
        } else {
            100.0 * (p / (p + n))
        };
    }
    Ok(out)
}

/// Close-location value `((c - l) - (h - c)) / (h - l)`, `0` for a bar without range.
fn money_flow_multiplier(high: f64, low: f64, close: f64) -> f64 {
    if high == low {
        0.0
    } else {
        ((close - low) - (high - close)) / (high - low)
    }
}

/// Chaikin Money Flow, `sum(CLV * volume) / sum(volume)` over `period`; `NaN` without volume.
/// Warm-up `period - 1`.
pub fn cmf(
    high: &[f64],
    low: &[f64],
    close: &[f64],
    volume: &[f64],
    period: usize,
) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    let len = check_inputs(&[
        ("high", high),
        ("low", low),
        ("close", close),
        ("volume", volume),
    ])?;
    let mut out = nan_vec(len);
    for (t, slot) in out.iter_mut().enumerate().skip(period.saturating_sub(1)) {
        let w = t + 1 - period..=t;
        let sv: f64 = volume[w.clone()].iter().sum();
        if sv != 0.0 {
            let mfv: f64 = w
                .map(|i| money_flow_multiplier(high[i], low[i], close[i]) * volume[i])
                .sum();
            *slot = mfv / sv;
        }
    }
    Ok(out)
}

/// Elder's Force Index, `EMA((c - c[t-1]) * volume, period)`. Warm-up `period`.
pub fn efi(close: &[f64], volume: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    let len = check_inputs(&[("close", close), ("volume", volume)])?;
    let mut raw = nan_vec(len);
    for t in 1..len {
        raw[t] = (close[t] - close[t - 1]) * volume[t];
    }
    Ok(ema_from(&raw, period, 1))
}

/// Ease of Movement as TradingView computes it:
/// `SMA(divisor * change(hl2) * (high - low) / volume, period)`; windows containing a
/// zero-volume bar are `NaN`. Warm-up `period`.
pub fn eom(
    high: &[f64],
    low: &[f64],
    volume: &[f64],
    period: usize,
    divisor: f64,
) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    check_range("divisor", divisor, f64::MIN_POSITIVE, 1e12)?;
    let len = check_inputs(&[("high", high), ("low", low), ("volume", volume)])?;
    let mid = price::hl2(high, low);
    let mut raw = nan_vec(len);
    for t in 1..len {
        if volume[t] != 0.0 {
            raw[t] = divisor * (mid[t] - mid[t - 1]) * (high[t] - low[t]) / volume[t];
        }
    }
    Ok(rolling_apply(&raw, period, mean))
}

/// Price-volume trend, `cumulative (c - c[t-1]) / c[t-1] * volume` from 0 (a zero previous
/// close adds nothing).
pub fn pvt(close: &[f64], volume: &[f64]) -> Result<Vec<f64>> {
    let len = check_inputs(&[("close", close), ("volume", volume)])?;
    let mut out = Vec::with_capacity(len);
    let mut total = 0.0;
    for t in 0..len {
        if t > 0 && close[t - 1] != 0.0 {
            total += (close[t] - close[t - 1]) / close[t - 1] * volume[t];
        }
        out.push(total);
    }
    Ok(out)
}

/// Volume oscillator, `100 (EMA(v, short) - EMA(v, long)) / EMA(v, long)`; `NaN` where the
/// long EMA is zero. Warm-up `long - 1`.
pub fn volume_oscillator(volume: &[f64], short: usize, long: usize) -> Result<Vec<f64>> {
    check_fast_slow(short, long).map_err(|e| rename_fast_slow(e, "short_period"))?;
    check_inputs(&[("volume", volume)])?;
    let s = ema_from(volume, short, 0);
    let l = ema_from(volume, long, 0);
    Ok(zip_map(&s, &l, |a, b| {
        if b == 0.0 {
            f64::NAN
        } else {
            100.0 * (a - b) / b
        }
    }))
}

fn rename_fast_slow(e: IndicatorError, fast_name: &'static str) -> IndicatorError {
    match e {
        IndicatorError::InvalidParameter {
            name: "fast_period",
            value,
            expected,
        } => IndicatorError::InvalidParameter {
            name: fast_name,
            value,
            expected,
        },
        other => other,
    }
}

/// Calendar period at whose start an anchored VWAP resets (UTC).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum VwapAnchor {
    /// Every UTC day.
    Day,
    /// Every ISO week (Monday 00:00 UTC).
    Week,
    /// Every calendar month.
    Month,
}

impl VwapAnchor {
    /// Catalog name.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Day => "day",
            Self::Week => "week",
            Self::Month => "month",
        }
    }

    /// Parses a catalog name.
    pub fn parse(name: &str) -> Option<Self> {
        [Self::Day, Self::Week, Self::Month]
            .into_iter()
            .find(|a| a.as_str() == name)
    }

    /// Identifier of the period containing `ts_ms`; a change marks a reset.
    fn period_key(self, ts_ms: i64) -> i64 {
        let days = ts_ms.div_euclid(86_400_000);
        match self {
            Self::Day => days,
            // 1970-01-01 was a Thursday; +3 moves week boundaries to Monday.
            Self::Week => (days + 3).div_euclid(7),
            Self::Month => {
                let (year, month) = civil_year_month(days);
                year * 12 + i64::from(month)
            }
        }
    }
}

/// `(year, month)` of a day count since 1970-01-01 (proleptic Gregorian, H. Hinnant's
/// `civil_from_days`).
fn civil_year_month(days: i64) -> (i64, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, u32::try_from(month).unwrap_or(1))
}

/// Anchored VWAP of `hlc3` with volume-weighted standard deviation bands.
#[derive(Debug, Clone, PartialEq)]
pub struct Vwap {
    /// `vwap + band_multiplier * sd`.
    pub upper: Vec<f64>,
    /// `sum(v tp) / sum(v)` since the anchor.
    pub vwap: Vec<f64>,
    /// `vwap - band_multiplier * sd`.
    pub lower: Vec<f64>,
}

/// Anchored VWAP (TradingView's VWAP with bands): resets when `ts_open_ms` enters a new
/// `anchor` period; `sd = sqrt(sum(v (tp - vwap)^2) / sum(v))`. `NaN` until the period has
/// traded volume.
pub fn vwap(
    high: &[f64],
    low: &[f64],
    close: &[f64],
    volume: &[f64],
    ts_open_ms: &[i64],
    anchor: VwapAnchor,
    band_multiplier: f64,
) -> Result<Vwap> {
    check_range("band_multiplier", band_multiplier, 0.0, 1e6)?;
    let len = check_inputs(&[
        ("high", high),
        ("low", low),
        ("close", close),
        ("volume", volume),
    ])?;
    if ts_open_ms.len() != len {
        return Err(IndicatorError::LengthMismatch {
            series: "ts_open",
            len: ts_open_ms.len(),
            reference: "high",
            expected: len,
        });
    }
    let tp = price::hlc3(high, low, close);
    let (mut upper, mut mid, mut lower) = (nan_vec(len), nan_vec(len), nan_vec(len));
    let (mut weight, mut avg, mut m2) = (0.0_f64, 0.0_f64, 0.0_f64);
    for t in 0..len {
        if t > 0 && anchor.period_key(ts_open_ms[t]) != anchor.period_key(ts_open_ms[t - 1]) {
            (weight, avg, m2) = (0.0, 0.0, 0.0);
        }
        let v = volume[t];
        if v != 0.0 {
            weight += v;
            let delta = tp[t] - avg;
            avg += (v / weight) * delta;
            m2 += v * delta * (tp[t] - avg);
        }
        if weight != 0.0 {
            let sd = (m2 / weight).max(0.0).sqrt();
            mid[t] = avg;
            upper[t] = avg + band_multiplier * sd;
            lower[t] = avg - band_multiplier * sd;
        }
    }
    Ok(Vwap {
        upper,
        vwap: mid,
        lower,
    })
}
