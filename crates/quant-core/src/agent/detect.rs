//! Step 2: find a candlestick pattern, classify the market regime at each occurrence and
//! measure what followed.
//!
//! * **Occurrences**: bars where the pattern's catalog indicator is non-zero (`> 0` bullish,
//!   `< 0` bearish), kept when they match the plan's direction.
//! * **Regime** at bar `t`, from ADX(14), the 10-bar slope of EMA(50) and the percentile rank
//!   of the Bollinger Band (20, 2) width `(upper - lower) / middle` among the last 120 bars
//!   (share of those widths at or below today's):
//!   `trend_up` when ADX ≥ 25 and the slope is positive, `trend_down` when ADX ≥ 25 and it is
//!   negative, `squeeze` when ADX < 25 and the width rank is at most 0.2, `range` when ADX < 20,
//!   otherwise `transition`; `warm_up` while any input is still undefined.
//! * **Event study**: for horizons of 1, 5 and 10 bars, the return from the signal bar's close
//!   to the close `h` bars later, signed by the occurrence's direction (a bearish occurrence
//!   that is followed by a fall counts as a gain), with its mean, median and hit rate (share
//!   above zero). The baseline is the same statistic over every bar, signed by the plan's
//!   direction (long for `both`), so an edge reads as the difference between the two.

use serde::Serialize;

use super::plan::{AgentPlan, Direction};
use super::{AgentError, fmt_pct};
use crate::indicators::registry::{self, BarInput};
use crate::indicators::{adx, bbands, ema};

/// Forward horizons of the event study, in bars.
pub const HORIZONS: [usize; 3] = [1, 5, 10];

const ADX_PERIOD: usize = 14;
const EMA_PERIOD: usize = 50;
const SLOPE_BARS: usize = 10;
const BB_PERIOD: usize = 20;
const BB_WIDTH: f64 = 2.0;
const WIDTH_LOOKBACK: usize = 120;

/// Market regime at a bar.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Regime {
    /// ADX ≥ 25 with a rising EMA(50).
    TrendUp,
    /// ADX ≥ 25 with a falling EMA(50).
    TrendDown,
    /// ADX < 25 and Bollinger width in the lowest fifth of the last 120 bars.
    Squeeze,
    /// ADX < 20.
    Range,
    /// Anything else.
    Transition,
    /// Not enough history yet.
    WarmUp,
}

const REGIMES: [Regime; 6] = [
    Regime::TrendUp,
    Regime::TrendDown,
    Regime::Squeeze,
    Regime::Range,
    Regime::Transition,
    Regime::WarmUp,
];

impl Regime {
    fn label(self) -> &'static str {
        match self {
            Self::TrendUp => "uptrend",
            Self::TrendDown => "downtrend",
            Self::Squeeze => "volatility squeeze",
            Self::Range => "range",
            Self::Transition => "transition",
            Self::WarmUp => "warm-up",
        }
    }
}

/// Regime of every bar (see the module documentation).
pub fn regimes(bars: &BarInput<'_>) -> Result<Vec<Regime>, AgentError> {
    let err = |e: crate::indicators::IndicatorError| AgentError::new(e.to_string());
    let n = bars.close.len();
    let a = adx(bars.high, bars.low, bars.close, ADX_PERIOD).map_err(err)?;
    let e = ema(bars.close, EMA_PERIOD).map_err(err)?;
    let bb = bbands(bars.close, BB_PERIOD, BB_WIDTH).map_err(err)?;
    let width: Vec<f64> = (0..n)
        .map(|i| {
            let m = bb.middle[i];
            if m != 0.0 {
                (bb.upper[i] - bb.lower[i]) / m.abs()
            } else {
                f64::NAN
            }
        })
        .collect();
    Ok((0..n)
        .map(|i| {
            if i < SLOPE_BARS || i + 1 < WIDTH_LOOKBACK {
                return Regime::WarmUp;
            }
            let window = &width[i + 1 - WIDTH_LOOKBACK..=i];
            let (adx_i, now, before) = (a[i], e[i], e[i - SLOPE_BARS]);
            if !adx_i.is_finite()
                || !now.is_finite()
                || !before.is_finite()
                || window.iter().any(|w| !w.is_finite())
            {
                return Regime::WarmUp;
            }
            let rank =
                window.iter().filter(|w| **w <= width[i]).count() as f64 / WIDTH_LOOKBACK as f64;
            let slope = now - before;
            if adx_i >= 25.0 && slope > 0.0 {
                Regime::TrendUp
            } else if adx_i >= 25.0 && slope < 0.0 {
                Regime::TrendDown
            } else if adx_i < 25.0 && rank <= 0.2 {
                Regime::Squeeze
            } else if adx_i < 20.0 {
                Regime::Range
            } else {
                Regime::Transition
            }
        })
        .collect())
}

/// One bar where the pattern printed.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Occurrence {
    /// Bar index.
    pub index: usize,
    /// Bar open time, epoch ms.
    pub ts: i64,
    /// `bullish` or `bearish`.
    pub direction: &'static str,
    /// Indicator value (`±100`, or `±80` for the weaker engulfing and harami forms).
    pub strength: f64,
    /// Close of the signal bar.
    pub close: f64,
    /// Regime at the signal bar.
    pub regime: Regime,
    /// Direction-signed forward return at each of [`HORIZONS`] (`None` past the last bar).
    pub forward: Vec<Option<f64>>,
}

/// Forward-return statistics at one horizon.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct HorizonStat {
    /// Bars ahead.
    pub bars: usize,
    /// Observations.
    pub count: usize,
    /// Mean signed return.
    pub mean: f64,
    /// Median signed return.
    pub median: f64,
    /// Share of signed returns above zero.
    pub hit_rate: f64,
}

/// Occurrences and their mean 5-bar signed return in one regime.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RegimeStat {
    /// The regime.
    pub regime: Regime,
    /// Occurrences in it.
    pub count: usize,
    /// Mean signed return 5 bars later (`NaN` serialized as `null` when none).
    pub mean_forward_5: Option<f64>,
    /// Hit rate 5 bars later.
    pub hit_rate_5: Option<f64>,
}

/// What step 2 found.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Detection {
    /// Catalog id of the pattern.
    pub pattern: String,
    /// Its display name.
    pub name: String,
    /// Direction the plan trades.
    pub direction: Direction,
    /// Bars scanned.
    pub bars: usize,
    /// Bullish prints (before the direction filter).
    pub bullish: usize,
    /// Bearish prints (before the direction filter).
    pub bearish: usize,
    /// Occurrences kept, in time order.
    pub occurrences: Vec<Occurrence>,
    /// Event study of the occurrences.
    pub horizons: Vec<HorizonStat>,
    /// The same statistics over every bar.
    pub baseline: Vec<HorizonStat>,
    /// Occurrences by regime (every regime listed).
    pub by_regime: Vec<RegimeStat>,
    /// Regime at the last bar.
    pub regime_now: Regime,
    /// What the numbers suggest, for people.
    pub hypothesis: String,
}

impl Detection {
    /// One-line summary.
    pub fn summary(&self) -> String {
        format!(
            "{} {} prints studied ({} bullish and {} bearish in all); the last bar is in a {} regime",
            self.occurrences.len(),
            self.name,
            self.bullish,
            self.bearish,
            self.regime_now.label()
        )
    }
}

fn median(sorted: &[f64]) -> f64 {
    let n = sorted.len();
    if n == 0 {
        f64::NAN
    } else if n % 2 == 1 {
        sorted[n / 2]
    } else {
        (sorted[n / 2 - 1] + sorted[n / 2]) / 2.0
    }
}

fn stat(bars: usize, values: &mut [f64]) -> HorizonStat {
    let count = values.len();
    values.sort_by(f64::total_cmp);
    let (mean, hit) = if count == 0 {
        (f64::NAN, f64::NAN)
    } else {
        (
            values.iter().sum::<f64>() / count as f64,
            values.iter().filter(|v| **v > 0.0).count() as f64 / count as f64,
        )
    };
    HorizonStat {
        bars,
        count,
        mean,
        median: median(values),
        hit_rate: hit,
    }
}

fn forward(close: &[f64], i: usize, h: usize, sign: f64) -> Option<f64> {
    let later = *close.get(i + h)?;
    let now = close[i];
    (now != 0.0).then(|| sign * (later / now - 1.0))
}

/// Runs step 2 for `plan` on `bars` (`ts_open_ms` required).
pub fn detect(plan: &AgentPlan, bars: &BarInput<'_>) -> Result<Detection, AgentError> {
    let spec = registry::find(&plan.pattern)
        .ok_or_else(|| AgentError::new(format!("unknown pattern {}", plan.pattern)))?;
    let ts = bars
        .ts_open_ms
        .ok_or_else(|| AgentError::new("bars need their open times"))?;
    let values = registry::compute(&plan.pattern, &serde_json::Map::new(), bars)
        .map_err(|e| AgentError::new(e.to_string()))?
        .remove(0)
        .values;
    let regime = regimes(bars)?;
    let n = bars.close.len();
    let (mut bullish, mut bearish) = (0, 0);
    let mut occurrences = Vec::new();
    for (i, v) in values.iter().enumerate() {
        if !(v.is_finite() && *v != 0.0) {
            continue;
        }
        let bull = *v > 0.0;
        if bull {
            bullish += 1;
        } else {
            bearish += 1;
        }
        let keep = match plan.direction {
            Direction::Long => bull,
            Direction::Short => !bull,
            Direction::Both => true,
        };
        if !keep {
            continue;
        }
        let sign = if bull { 1.0 } else { -1.0 };
        occurrences.push(Occurrence {
            index: i,
            ts: ts[i],
            direction: if bull { "bullish" } else { "bearish" },
            strength: *v,
            close: bars.close[i],
            regime: regime[i],
            forward: HORIZONS
                .iter()
                .map(|h| forward(bars.close, i, *h, sign))
                .collect(),
        });
    }
    let horizons: Vec<HorizonStat> = HORIZONS
        .iter()
        .enumerate()
        .map(|(k, h)| {
            let mut v: Vec<f64> = occurrences.iter().filter_map(|o| o.forward[k]).collect();
            stat(*h, &mut v)
        })
        .collect();
    let base_sign = if plan.direction == Direction::Short {
        -1.0
    } else {
        1.0
    };
    let baseline: Vec<HorizonStat> = HORIZONS
        .iter()
        .map(|h| {
            let mut v: Vec<f64> = (0..n)
                .filter_map(|i| forward(bars.close, i, *h, base_sign))
                .collect();
            stat(*h, &mut v)
        })
        .collect();
    let five = HORIZONS.iter().position(|h| *h == 5).unwrap_or(0);
    let by_regime: Vec<RegimeStat> = REGIMES
        .iter()
        .map(|r| {
            let mut v: Vec<f64> = occurrences
                .iter()
                .filter(|o| o.regime == *r)
                .filter_map(|o| o.forward[five])
                .collect();
            let count = occurrences.iter().filter(|o| o.regime == *r).count();
            let s = stat(5, &mut v);
            RegimeStat {
                regime: *r,
                count,
                mean_forward_5: (s.count > 0).then_some(s.mean),
                hit_rate_5: (s.count > 0).then_some(s.hit_rate),
            }
        })
        .collect();
    let regime_now = regime.last().copied().unwrap_or(Regime::WarmUp);
    let hypothesis = hypothesis(spec.name, &horizons[five], &baseline[five], &by_regime);
    Ok(Detection {
        pattern: plan.pattern.clone(),
        name: spec.name.to_owned(),
        direction: plan.direction,
        bars: n,
        bullish,
        bearish,
        occurrences,
        horizons,
        baseline,
        by_regime,
        regime_now,
        hypothesis,
    })
}

fn hypothesis(name: &str, pattern: &HorizonStat, base: &HorizonStat, by: &[RegimeStat]) -> String {
    if pattern.count < 10 {
        return format!(
            "Only {} {name} occurrences have 5 bars of follow-through: too few to read an edge; \
             widen the range or use a lower timeframe.",
            pattern.count
        );
    }
    let edge = pattern.mean - base.mean;
    let best = by
        .iter()
        // A warm-up "regime" is only the start of the data, not a market condition.
        .filter(|r| r.regime != Regime::WarmUp && r.count >= 5 && r.mean_forward_5.is_some())
        .max_by(|a, b| {
            a.mean_forward_5
                .unwrap_or(f64::NAN)
                .total_cmp(&b.mean_forward_5.unwrap_or(f64::NAN))
        });
    let verdict = if edge > 0.0 && pattern.hit_rate > base.hit_rate {
        "beats"
    } else if edge > 0.0 {
        "has a higher mean than (but no better hit rate than)"
    } else {
        "does not beat"
    };
    let mut text = format!(
        "Over {} occurrences the {name} {verdict} the unconditional 5-bar return: {} vs {} \
         (hit rate {:.0}% vs {:.0}%).",
        pattern.count,
        fmt_pct(pattern.mean),
        fmt_pct(base.mean),
        pattern.hit_rate * 100.0,
        base.hit_rate * 100.0
    );
    if let Some(r) = best {
        text.push_str(&format!(
            " It works best in a {} regime ({} prints, {} mean 5-bar return).",
            r.regime.label(),
            r.count,
            fmt_pct(r.mean_forward_5.unwrap_or(f64::NAN))
        ));
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::plan::{ChartContext, plan};

    type Columns = (Vec<f64>, Vec<f64>, Vec<f64>, Vec<f64>, Vec<f64>, Vec<i64>);

    fn series(n: usize) -> Columns {
        let mut state = 7_u64;
        let mut next = || {
            state = state
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            ((state >> 11) as f64 / (1_u64 << 53) as f64) - 0.5
        };
        let (mut o, mut h, mut l, mut c) = (vec![], vec![], vec![], vec![]);
        let mut price = 100.0;
        for _ in 0..n {
            let open = price * (1.0 + 0.004 * next());
            let close = open * (1.0 + 0.02 * next());
            o.push(open);
            c.push(close);
            h.push(open.max(close) * (1.0 + 0.004 * (next() + 0.5)));
            l.push(open.min(close) * (1.0 - 0.004 * (next() + 0.5)));
            price = close;
        }
        let ts = (0..n as i64).map(|i| i * 3_600_000).collect();
        (o, h, l, c, vec![1.0; n], ts)
    }

    #[test]
    fn finds_engulfing_prints_and_signs_returns() {
        let (o, h, l, c, v, ts) = series(1_500);
        let bars = BarInput {
            open: &o,
            high: &h,
            low: &l,
            close: &c,
            volume: &v,
            ts_open_ms: Some(&ts),
        };
        let p = plan("fetch X 1h -> find engulfing", &ChartContext::default()).unwrap();
        let d = detect(&p, &bars).unwrap();
        let raw = crate::indicators::pattern::engulfing(&o, &h, &l, &c).unwrap();
        assert_eq!(d.bullish, raw.iter().filter(|x| **x > 0.0).count());
        assert_eq!(d.bearish, raw.iter().filter(|x| **x < 0.0).count());
        assert_eq!(d.occurrences.len(), d.bullish + d.bearish);
        assert!(d.occurrences.len() > 50);
        for occ in &d.occurrences {
            let sign = if occ.strength > 0.0 { 1.0 } else { -1.0 };
            if let Some(f) = occ.forward[1] {
                assert_eq!(f, sign * (c[occ.index + 5] / c[occ.index] - 1.0));
            }
        }
        assert_eq!(
            d.by_regime.iter().map(|r| r.count).sum::<usize>(),
            d.occurrences.len()
        );
        assert_eq!(d.baseline[0].count, 1_499);
        let bull = plan(
            "fetch X 1h -> find bullish engulfing",
            &ChartContext::default(),
        )
        .unwrap();
        let d = detect(&bull, &bars).unwrap();
        assert!(d.occurrences.iter().all(|o| o.direction == "bullish"));
    }

    #[test]
    fn regimes_follow_their_definitions() {
        let (o, h, l, c, v, ts) = series(600);
        let bars = BarInput {
            open: &o,
            high: &h,
            low: &l,
            close: &c,
            volume: &v,
            ts_open_ms: Some(&ts),
        };
        let r = regimes(&bars).unwrap();
        // The first Bollinger width is at bar 19; 120 of them are needed.
        let first = BB_PERIOD - 1 + WIDTH_LOOKBACK - 1;
        assert!(r[..first].iter().all(|x| *x == Regime::WarmUp));
        let a = adx(&h, &l, &c, 14).unwrap();
        let e = ema(&c, 50).unwrap();
        for i in first..600 {
            match r[i] {
                Regime::TrendUp => assert!(a[i] >= 25.0 && e[i] > e[i - 10]),
                Regime::TrendDown => assert!(a[i] >= 25.0 && e[i] < e[i - 10]),
                Regime::Range => assert!(a[i] < 20.0),
                Regime::Squeeze => assert!(a[i] < 25.0),
                Regime::Transition => assert!((20.0..25.0).contains(&a[i]) || a[i] >= 25.0),
                Regime::WarmUp => panic!("bar {i} still warming up"),
            }
        }
    }
}
