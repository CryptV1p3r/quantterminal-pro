//! Turning points and the levels drawn from them: standard pivot points, swing highs and lows,
//! Williams fractals and the zig zag.
//!
//! A turning point is only known some bars after it happened. Every function here writes it on
//! the bar that *confirms* it, so nothing looks ahead: a strategy that reads bar `t` sees what
//! was known at bar `t`. How far back the point lies is part of the result (a fixed drawing
//! offset, or an age per point for the zig zag).

use super::kernels::nan_vec;
use super::volume::check_times;
use super::{Result, VwapAnchor, check_inputs, check_period, check_range};

/// How standard pivot points turn a period's prices into levels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PivotKind {
    /// Floor-trader pivots with five levels a side.
    Traditional,
    /// Fibonacci fractions of the range around the pivot; three levels a side.
    Fibonacci,
    /// Pivot weighted with the new period's open; four levels a side.
    Woodie,
    /// Whole multiples of the range around the pivot; four levels a side.
    Classic,
    /// `DeMark` pivots; one level a side.
    Dm,
    /// Fractions of the range around the close; five levels a side.
    Camarilla,
}

impl PivotKind {
    /// Every kind, in catalog order.
    pub const ALL: [Self; 6] = [
        Self::Traditional,
        Self::Fibonacci,
        Self::Woodie,
        Self::Classic,
        Self::Dm,
        Self::Camarilla,
    ];

    /// Catalog name.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Traditional => "traditional",
            Self::Fibonacci => "fibonacci",
            Self::Woodie => "woodie",
            Self::Classic => "classic",
            Self::Dm => "dm",
            Self::Camarilla => "camarilla",
        }
    }

    /// Parses a catalog name.
    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|k| k.as_str() == name)
    }

    /// `(pivot, resistances, supports)` from the period before and the new period's open;
    /// levels the kind does not have are `NaN`.
    fn levels(self, before: Period, open: f64) -> (f64, [f64; 5], [f64; 5]) {
        const NONE: f64 = f64::NAN;
        let Period {
            open: o,
            high: h,
            low: l,
            close: c,
        } = before;
        let range = h - l;
        let mean = (h + l + c) / 3.0;
        let around = |mid: f64, steps: [f64; 5]| {
            (
                steps.map(|k| mid + k * range),
                steps.map(|k| mid - k * range),
            )
        };
        match self {
            Self::Traditional => {
                let p = mean;
                let up = |k: f64| k * p + (h - k * l);
                let down = |k: f64| k * p - (k * h - l);
                (
                    p,
                    [2.0 * p - l, p + range, up(2.0), up(3.0), up(4.0)],
                    [2.0 * p - h, p - range, down(2.0), down(3.0), down(4.0)],
                )
            }
            Self::Fibonacci => {
                let (r, s) = around(mean, [0.382, 0.618, 1.0, NONE, NONE]);
                (mean, r, s)
            }
            Self::Woodie => {
                let p = (h + l + 2.0 * open) / 4.0;
                let (r3, s3) = (h + 2.0 * (p - l), l - 2.0 * (h - p));
                (
                    p,
                    [2.0 * p - l, p + range, r3, r3 + range, NONE],
                    [2.0 * p - h, p - range, s3, s3 - range, NONE],
                )
            }
            Self::Classic => {
                let (mut r, mut s) = around(mean, [NONE, 1.0, 2.0, 3.0, NONE]);
                r[0] = 2.0 * mean - l;
                s[0] = 2.0 * mean - h;
                (mean, r, s)
            }
            Self::Dm => {
                let x = if c > o {
                    2.0 * h + l + c
                } else if c < o {
                    2.0 * l + h + c
                } else {
                    h + l + 2.0 * c
                };
                (
                    x / 4.0,
                    [x / 2.0 - l, NONE, NONE, NONE, NONE],
                    [x / 2.0 - h, NONE, NONE, NONE, NONE],
                )
            }
            Self::Camarilla => {
                let (mut r, mut s) = around(c, [1.1 / 12.0, 1.1 / 6.0, 1.1 / 4.0, 1.1 / 2.0, NONE]);
                if l != 0.0 {
                    r[4] = h / l * c;
                    s[4] = c - (r[4] - c);
                }
                (mean, r, s)
            }
        }
    }
}

/// Prices of one calendar period.
#[derive(Debug, Clone, Copy)]
struct Period {
    open: f64,
    high: f64,
    low: f64,
    close: f64,
}

/// Standard pivot points: a level per output, constant through each period.
#[derive(Debug, Clone, PartialEq)]
pub struct PivotPoints {
    /// The pivot.
    pub pivot: Vec<f64>,
    /// `R1` to `R5`; all `NaN` for levels the kind does not have.
    pub resistance: [Vec<f64>; 5],
    /// `S1` to `S5`.
    pub support: [Vec<f64>; 5],
}

/// Period TradingView's "auto" picks for a chart: days up to 15-minute bars, weeks below daily
/// bars, months from there on. The bar length is the shortest step between two bars.
pub fn auto_pivot_anchor(ts_open_ms: &[i64]) -> VwapAnchor {
    let step = ts_open_ms.windows(2).map(|w| w[1] - w[0]).min();
    match step {
        Some(ms) if ms <= 15 * 60_000 => VwapAnchor::Day,
        Some(ms) if ms < 86_400_000 => VwapAnchor::Week,
        _ => VwapAnchor::Month,
    }
}

/// Standard pivot points from the previous `anchor` period (UTC). Warm-up: until the first
/// period that the bars cover from its start is over; a period the bars only join halfway does
/// not count, because its high, low and open are not known.
pub fn pivot_points(
    open: &[f64],
    high: &[f64],
    low: &[f64],
    close: &[f64],
    ts_open_ms: &[i64],
    kind: PivotKind,
    anchor: VwapAnchor,
) -> Result<PivotPoints> {
    let len = check_inputs(&[
        ("open", open),
        ("high", high),
        ("low", low),
        ("close", close),
    ])?;
    check_times(ts_open_ms, len)?;
    let mut out = PivotPoints {
        pivot: nan_vec(len),
        resistance: std::array::from_fn(|_| nan_vec(len)),
        support: std::array::from_fn(|_| nan_vec(len)),
    };
    // The period being built, and whether the bars cover it from its start.
    let mut current: Option<Period> = None;
    let mut whole = ts_open_ms
        .first()
        .is_some_and(|&ts| anchor.period_key(ts) != anchor.period_key(ts - 1));
    let mut levels = None;
    for t in 0..len {
        let new = t > 0 && anchor.period_key(ts_open_ms[t]) != anchor.period_key(ts_open_ms[t - 1]);
        if new && let Some(before) = current.take() {
            levels = whole.then(|| kind.levels(before, open[t]));
            whole = true;
        }
        current = Some(match current {
            None => Period {
                open: open[t],
                high: high[t],
                low: low[t],
                close: close[t],
            },
            Some(p) => Period {
                open: p.open,
                high: p.high.max(high[t]),
                low: p.low.min(low[t]),
                close: close[t],
            },
        });
        if let Some((pivot, resistance, support)) = levels {
            out.pivot[t] = pivot;
            for k in 0..5 {
                out.resistance[k][t] = resistance[k];
                out.support[k][t] = support[k];
            }
        }
    }
    Ok(out)
}

/// Turning points in the highs and in the lows, each on the bar that confirms it.
#[derive(Debug, Clone, PartialEq)]
pub struct Swings {
    /// Price of the high confirmed on this bar, `NaN` on the other bars.
    pub high: Vec<f64>,
    /// Price of the low confirmed on this bar.
    pub low: Vec<f64>,
}

/// The pivot at `t - right` when `above(it, other)` holds against the `right` bars after it
/// and nothing in the `left` bars before it is beyond it.
fn swing(x: &[f64], t: usize, left: usize, right: usize, above: impl Fn(f64, f64) -> bool) -> f64 {
    let at = t - right;
    let v = x[at];
    let holds = x[at + 1..=t].iter().all(|&after| above(v, after))
        && x[at - left..at].iter().all(|&before| !above(before, v));
    if holds { v } else { f64::NAN }
}

/// Pivot highs and lows: a high with no higher one in the `left` bars before it and only lower
/// ones in the `right` bars after it, and the mirror for lows; of equal highs the last counts.
/// Each stands on the bar that confirms it, `right` bars after the point.
pub fn pivots_high_low(high: &[f64], low: &[f64], left: usize, right: usize) -> Result<Swings> {
    check_period("left_bars", left, 1)?;
    check_period("right_bars", right, 1)?;
    let len = check_inputs(&[("high", high), ("low", low)])?;
    let mut out = Swings {
        high: nan_vec(len),
        low: nan_vec(len),
    };
    for t in left + right..len {
        out.high[t] = swing(high, t, left, right, |a, b| a > b);
        out.low[t] = swing(low, t, left, right, |a, b| a < b);
    }
    Ok(out)
}

/// Whether the bar at `at` is a Williams fractal of `x`: beyond the `n` bars after it, and
/// beyond the `n` bars before a run of at most four bars that reach no further than it does.
fn fractal(x: &[f64], at: usize, n: usize, above: impl Fn(f64, f64) -> bool) -> bool {
    let v = x[at];
    if !x[at + 1..=at + n].iter().all(|&after| above(v, after)) {
        return false;
    }
    (0..=4).any(|run| {
        at >= run + n
            && x[at - run..at].iter().all(|&b| !above(b, v))
            && x[at - run - n..at - run].iter().all(|&b| above(v, b))
    })
}

/// Williams fractals: a high above the `period` highs on each side (up fractal) and a low below
/// them (down fractal); up to four bars as high as the fractal, or lower, may stand between it
/// and the bars before. Each stands on the bar that confirms it, `period` bars after the point.
/// Warm-up `2 period`.
pub fn williams_fractals(high: &[f64], low: &[f64], period: usize) -> Result<Swings> {
    check_period("period", period, 1)?;
    let len = check_inputs(&[("high", high), ("low", low)])?;
    let mut out = Swings {
        high: nan_vec(len),
        low: nan_vec(len),
    };
    for t in 2 * period..len {
        let at = t - period;
        if fractal(high, at, period, |a, b| a > b) {
            out.high[t] = high[at];
        }
        if fractal(low, at, period, |a, b| a < b) {
            out.low[t] = low[at];
        }
    }
    Ok(out)
}

/// The zig zag as it was known on every bar.
#[derive(Debug, Clone, PartialEq)]
pub struct ZigZag {
    /// Price of the turning point confirmed on this bar, `NaN` on the other bars.
    pub pivot: Vec<f64>,
    /// How many bars ago that point was.
    pub pivot_age: Vec<f64>,
    /// The furthest price of the leg under way.
    pub swing: Vec<f64>,
    /// How many bars ago that was.
    pub swing_age: Vec<f64>,
}

/// Zig zag: the high of a rise is a turning point once a low is `deviation` percent below it,
/// and the low of a fall once a high is `deviation` percent above it. The first turning point is
/// whichever of the two comes first. On a bar that both extends the leg and reverses it, the
/// leg is extended.
pub fn zigzag(high: &[f64], low: &[f64], deviation: f64) -> Result<ZigZag> {
    check_range("deviation", deviation, 0.0, 1e6)?;
    let len = check_inputs(&[("high", high), ("low", low)])?;
    let mut out = ZigZag {
        pivot: nan_vec(len),
        pivot_age: nan_vec(len),
        swing: nan_vec(len),
        swing_age: nan_vec(len),
    };
    if len == 0 {
        return Ok(out);
    }
    let share = deviation / 100.0;
    let fell = |from: f64, to: f64| from - to >= share * from.abs() && to < from;
    let rose = |from: f64, to: f64| to - from >= share * from.abs() && to > from;
    // Where the highest high and the lowest low of the current leg are.
    let (mut top, mut bottom) = (0, 0);
    let mut up: Option<bool> = None;
    for t in 0..len {
        let mut confirmed = None;
        match up {
            Some(true) if high[t] >= high[top] => top = t,
            Some(true) if fell(high[top], low[t]) => {
                confirmed = Some((high[top], top));
                (up, bottom) = (Some(false), t);
            }
            Some(false) if low[t] <= low[bottom] => bottom = t,
            Some(false) if rose(low[bottom], high[t]) => {
                confirmed = Some((low[bottom], bottom));
                (up, top) = (Some(true), t);
            }
            Some(_) => {}
            None => {
                if high[t] >= high[top] {
                    top = t;
                }
                if low[t] <= low[bottom] {
                    bottom = t;
                }
                if top < t && fell(high[top], low[t]) {
                    confirmed = Some((high[top], top));
                    (up, bottom) = (Some(false), t);
                } else if bottom < t && rose(low[bottom], high[t]) {
                    confirmed = Some((low[bottom], bottom));
                    (up, top) = (Some(true), t);
                }
            }
        }
        if let Some((price, at)) = confirmed {
            out.pivot[t] = price;
            out.pivot_age[t] = (t - at) as f64;
        }
        if let Some(rising) = up {
            let (price, at) = if rising {
                (high[top], top)
            } else {
                (low[bottom], bottom)
            };
            out.swing[t] = price;
            out.swing_age[t] = (t - at) as f64;
        }
    }
    Ok(out)
}
