//! Volume-based indicators.

use super::kernels::{ema_from, mean, nan_vec, rolling_apply, same, zip_map};
use super::{
    IndicatorError, Result, Signalled, check_fast_slow, check_inputs, check_period, check_range,
    price,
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
        // Two sums of the same prices in another order can differ in the last bit: no move.
        if same(tp[t], tp[t - 1]) {
            continue;
        }
        if tp[t] > tp[t - 1] {
            pos[t] = flow;
        } else {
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

/// Percentage Volume Oscillator, `100 (EMA(v, fast) - EMA(v, slow)) / EMA(v, slow)` (`0` where
/// the slow EMA is zero), and its EMA signal. Warm-up `slow - 1`; signal `+ signal - 1`.
pub fn pvo(volume: &[f64], fast: usize, slow: usize, signal: usize) -> Result<Signalled> {
    check_fast_slow(fast, slow)?;
    check_period("signal_period", signal, 1)?;
    check_inputs(&[("volume", volume)])?;
    let value = zip_map(
        &ema_from(volume, fast, 0),
        &ema_from(volume, slow, 0),
        |f, s| if s == 0.0 { 0.0 } else { 100.0 * (f - s) / s },
    );
    let signal = ema_from(&value, signal, slow - 1);
    Ok(Signalled { value, signal })
}

/// Klinger volume oscillator in TradingView's form: `EMA(sv, fast) - EMA(sv, slow)` where `sv`
/// is the volume, negative on bars whose `hlc3` fell by more than rounding, and its EMA signal.
/// Warm-up `slow`; signal `+ signal - 1`.
pub fn klinger(
    high: &[f64],
    low: &[f64],
    close: &[f64],
    volume: &[f64],
    fast: usize,
    slow: usize,
    signal: usize,
) -> Result<Signalled> {
    check_fast_slow(fast, slow)?;
    check_period("signal_period", signal, 1)?;
    let len = check_inputs(&[
        ("high", high),
        ("low", low),
        ("close", close),
        ("volume", volume),
    ])?;
    let tp = price::hlc3(high, low, close);
    let mut signed = nan_vec(len);
    for t in 1..len {
        signed[t] = if tp[t] >= tp[t - 1] || same(tp[t], tp[t - 1]) {
            volume[t]
        } else {
            -volume[t]
        };
    }
    let value = zip_map(
        &ema_from(&signed, fast, 1),
        &ema_from(&signed, slow, 1),
        |f, s| f - s,
    );
    let signal = ema_from(&value, signal, slow);
    Ok(Signalled { value, signal })
}

/// Volume index that starts at 1,000 and compounds the close's return on the bars `counts`
/// picks by their volume and the volume before.
fn volume_index(
    close: &[f64],
    volume: &[f64],
    signal: usize,
    counts: impl Fn(f64, f64) -> bool,
) -> Result<Signalled> {
    check_period("signal_period", signal, 1)?;
    let len = check_inputs(&[("close", close), ("volume", volume)])?;
    let mut value = Vec::with_capacity(len);
    let mut index = 1_000.0;
    for t in 0..len {
        if t > 0 && counts(volume[t], volume[t - 1]) && close[t - 1] != 0.0 {
            index += index * (close[t] - close[t - 1]) / close[t - 1];
        }
        value.push(index);
    }
    let signal = ema_from(&value, signal, 0);
    Ok(Signalled { value, signal })
}

/// Negative Volume Index (Fosback): 1,000 compounded with the close's return on bars whose
/// volume fell, and its EMA. Warm-up 0; signal `signal - 1`.
pub fn negative_volume_index(close: &[f64], volume: &[f64], signal: usize) -> Result<Signalled> {
    volume_index(close, volume, signal, |v, before| v < before)
}

/// Positive Volume Index: 1,000 compounded with the close's return on bars whose volume rose,
/// and its EMA. Warm-up 0; signal `signal - 1`.
pub fn positive_volume_index(close: &[f64], volume: &[f64], signal: usize) -> Result<Signalled> {
    volume_index(close, volume, signal, |v, before| v > before)
}

/// Net volume: the bar's volume with the sign of the close's change (`0` when it did not
/// change). Warm-up 1.
pub fn net_volume(close: &[f64], volume: &[f64]) -> Result<Vec<f64>> {
    let len = check_inputs(&[("close", close), ("volume", volume)])?;
    let mut out = nan_vec(len);
    for t in 1..len {
        out[t] = if close[t] > close[t - 1] {
            volume[t]
        } else if close[t] < close[t - 1] {
            -volume[t]
        } else {
            0.0
        };
    }
    Ok(out)
}

/// Relative volume: the bar's volume over the mean of the `period` bars before it, as the
/// screener and the alerts read it; `NaN` where nothing traded before. Warm-up `period`.
pub fn relative_volume(volume: &[f64], period: usize) -> Result<Vec<f64>> {
    check_period("period", period, 1)?;
    let len = check_inputs(&[("volume", volume)])?;
    let mut out = nan_vec(len);
    for t in period..len {
        let before = mean(&volume[t - period..t]);
        if before > 0.0 {
            out[t] = volume[t] / before;
        }
    }
    Ok(out)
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
    /// Every calendar quarter.
    Quarter,
    /// Every calendar year.
    Year,
}

impl VwapAnchor {
    /// Catalog name.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Day => "day",
            Self::Week => "week",
            Self::Month => "month",
            Self::Quarter => "quarter",
            Self::Year => "year",
        }
    }

    /// Parses a catalog name.
    pub fn parse(name: &str) -> Option<Self> {
        [
            Self::Day,
            Self::Week,
            Self::Month,
            Self::Quarter,
            Self::Year,
        ]
        .into_iter()
        .find(|a| a.as_str() == name)
    }

    /// Identifier of the period containing `ts_ms`; a change marks a reset.
    pub(crate) fn period_key(self, ts_ms: i64) -> i64 {
        let days = ts_ms.div_euclid(86_400_000);
        match self {
            Self::Day => days,
            // 1970-01-01 was a Thursday; +3 moves week boundaries to Monday.
            Self::Week => (days + 3).div_euclid(7),
            Self::Month => {
                let (year, month) = civil_year_month(days);
                year * 12 + i64::from(month)
            }
            Self::Quarter => {
                let (year, month) = civil_year_month(days);
                year * 4 + i64::from((month - 1) / 3)
            }
            Self::Year => civil_year_month(days).0,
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
    check_times(ts_open_ms, len)?;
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

/// Checks that `ts_open_ms` has one time per bar.
pub(crate) fn check_times(ts_open_ms: &[i64], len: usize) -> Result<()> {
    if ts_open_ms.len() == len {
        return Ok(());
    }
    Err(IndicatorError::LengthMismatch {
        series: "ts_open",
        len: ts_open_ms.len(),
        reference: "high",
        expected: len,
    })
}

/// Time-weighted average price: the plain mean of `input` since `ts_open_ms` entered the
/// current `anchor` period. No warm-up.
pub fn twap(input: &[f64], ts_open_ms: &[i64], anchor: VwapAnchor) -> Result<Vec<f64>> {
    let len = check_inputs(&[("input", input)])?;
    check_times(ts_open_ms, len)?;
    let (mut sum, mut count) = (0.0, 0.0);
    Ok((0..len)
        .map(|t| {
            if t > 0 && anchor.period_key(ts_open_ms[t]) != anchor.period_key(ts_open_ms[t - 1]) {
                (sum, count) = (0.0, 0.0);
            }
            sum += input[t];
            count += 1.0;
            sum / count
        })
        .collect())
}
