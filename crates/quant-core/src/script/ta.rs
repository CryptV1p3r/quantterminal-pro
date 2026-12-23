//! `ta.*` and the other functions that remember earlier bars.
//!
//! Every written call has a [`Site`] of its own. A function called again on the same bar (in a
//! loop) starts over from where the bar began, so only the last call of a bar counts. Unless a
//! function says otherwise, `na` values of its source are left out of its window, and its first
//! value stands on the bar that completes the window, as in [`crate::indicators`].

use std::cell::Cell;

use super::value::Value;
use crate::indicators::VwapAnchor;
use crate::indicators::kernels::{ema_alpha, same, true_range_at};

/// The bars a script runs on.
#[derive(Debug, Clone, Default)]
pub struct Market {
    /// Open of each bar.
    pub open: Vec<f64>,
    /// High of each bar.
    pub high: Vec<f64>,
    /// Low of each bar.
    pub low: Vec<f64>,
    /// Close of each bar.
    pub close: Vec<f64>,
    /// Volume of each bar.
    pub volume: Vec<f64>,
    /// When each bar opens, epoch milliseconds.
    pub time: Vec<i64>,
    /// When each bar closes.
    pub time_close: Vec<i64>,
    /// The bar the script is on.
    pub at: usize,
}

impl Market {
    /// `column[back]`: the value `back` bars ago.
    fn past(&self, column: &[f64], back: usize) -> f64 {
        self.at.checked_sub(back).map_or(f64::NAN, |i| column[i])
    }

    fn hlc3(&self, back: usize) -> f64 {
        (self.past(&self.high, back) + self.past(&self.low, back) + self.past(&self.close, back))
            / 3.0
    }

    /// True range of the bar; without a bar before it the high less the low, or `NaN`.
    fn true_range(&self, first: bool) -> f64 {
        let (high, low) = (self.high[self.at], self.low[self.at]);
        match self.at.checked_sub(1) {
            Some(before) => true_range_at(high, low, self.close[before]),
            None if first => high - low,
            None => f64::NAN,
        }
    }
}

const CELLS: usize = 12;

/// What one written call remembers.
#[derive(Debug, Clone, Default)]
pub struct Site {
    bar: Option<usize>,
    cells: [f64; CELLS],
    before: [f64; CELLS],
    past: Vec<f64>,
    kept: usize,
    read: Cell<usize>,
}

impl Site {
    /// Starts a call on `bar`, undoing an earlier one on the same bar.
    fn enter(&mut self, bar: usize) {
        if self.bar == Some(bar) {
            self.cells = self.before;
            self.past.truncate(self.kept);
        } else {
            self.bar = Some(bar);
            self.before = self.cells;
            self.kept = self.past.len();
        }
    }

    /// The newest `n` remembered values, oldest first, once there are that many.
    fn window(&self, n: usize) -> Option<&[f64]> {
        let from = self.past.len().checked_sub(n)?;
        self.read.set(self.read.get() + n);
        Some(&self.past[from..])
    }

    /// How many values were looked at since the last time this was asked.
    pub fn taken(&self) -> usize {
        self.read.take()
    }
}

/// A function with memory: its site, the bars and its arguments.
pub type SiteFn = fn(&mut Site, &Market, &[Value]) -> Result<Value, String>;

type Answer = Result<Value, String>;

const NA: Answer = Ok(Value::Num(f64::NAN));

fn ok(x: f64) -> Answer {
    Ok(Value::Num(x))
}

fn tuple(values: &[f64]) -> Answer {
    Ok(Value::Tuple(
        values.iter().map(|x| Value::Num(*x)).collect(),
    ))
}

/// Argument `i` as a number.
fn num(args: &[Value], i: usize) -> f64 {
    args.get(i).map_or(f64::NAN, Value::num)
}

/// A window length; `None` when it is `na`.
fn length(args: &[Value], i: usize) -> Result<Option<usize>, String> {
    let n = num(args, i);
    if n.is_nan() {
        return Ok(None);
    }
    if n < 1.0 {
        return Err(format!("The length must be at least 1, but it is {n}"));
    }
    // Longer than any chart; the cast is exact.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    Ok(Some(n.min(1e7) as usize))
}

/// A length that has to be there for the function to have a value.
macro_rules! length {
    ($args:expr, $i:expr) => {
        match length($args, $i)? {
            Some(n) => n,
            None => return NA,
        }
    };
}

/// Seeds with the mean of the first `n` values, then `value += alpha * (x - value)`.
/// `cell` holds the average (or the sum so far) and how many values were seen.
fn smooth(cell: &mut [f64], x: f64, n: usize, alpha: f64) -> f64 {
    if !x.is_nan() {
        cell[1] += 1.0;
        let nf = n as f64;
        if cell[1] <= nf {
            cell[0] += x;
            if cell[1] == nf {
                cell[0] /= nf;
            }
        } else {
            cell[0] = alpha * x + (1.0 - alpha) * cell[0];
        }
    }
    if cell[1] >= n as f64 {
        cell[0]
    } else {
        f64::NAN
    }
}

fn ema_step(cell: &mut [f64], x: f64, n: usize) -> f64 {
    smooth(cell, x, n, ema_alpha(n))
}

fn rma_step(cell: &mut [f64], x: f64, n: usize) -> f64 {
    smooth(cell, x, n, 1.0 / n as f64)
}

/// Sum of the newest `n` values of `past`, kept running: `cell` holds the sum of the newest
/// `n - 1` after each bar, and `n`.
fn sum_step(cell: &mut [f64], past: &[f64], n: usize, added: bool) -> f64 {
    let Some(from) = past.len().checked_sub(n) else {
        return f64::NAN;
    };
    let window = &past[from..];
    let nf = n as f64;
    let sum = if added && cell[1] == nf {
        cell[0] + window[n - 1]
    } else {
        window.iter().sum()
    };
    cell[..2].copy_from_slice(&[sum - window[0], nf]);
    sum
}

fn mean(w: &[f64]) -> f64 {
    w.iter().sum::<f64>() / w.len() as f64
}

/// Sum of squared distances from the mean.
fn squares(w: &[f64]) -> f64 {
    let m = mean(w);
    w.iter().map(|x| (x - m) * (x - m)).sum()
}

fn deviation(w: &[f64], biased: bool) -> f64 {
    let n = w.len() as f64;
    libm::sqrt(squares(w) / if biased { n } else { n - 1.0 })
}

fn wma_of(w: &[f64]) -> f64 {
    let n = w.len() as f64;
    let sum: f64 = w.iter().enumerate().map(|(i, x)| x * (i + 1) as f64).sum();
    sum / (n * (n + 1.0) / 2.0)
}

fn highest_of(w: &[f64]) -> f64 {
    w.iter().copied().fold(f64::NEG_INFINITY, f64::max)
}

fn lowest_of(w: &[f64]) -> f64 {
    w.iter().copied().fold(f64::INFINITY, f64::min)
}

/// Remembers the source (the first argument) and gives its newest values, as many as argument
/// `at` says and `more` besides. The source is remembered on bars whose length is `na` too.
fn window<'a>(
    site: &'a mut Site,
    bars: &Market,
    args: &[Value],
    at: usize,
    more: usize,
) -> Result<Option<&'a [f64]>, String> {
    remember(site, bars, num(args, 0));
    Ok(length(args, at)?.and_then(|n| site.window(n + more)))
}

fn remember(site: &mut Site, bars: &Market, x: f64) {
    site.enter(bars.at);
    if !x.is_nan() {
        site.past.push(x);
    }
}

/// What `of` makes of the window, `na` until it is full.
fn over(site: &mut Site, bars: &Market, args: &[Value], of: impl Fn(&[f64]) -> f64) -> Answer {
    ok(window(site, bars, args, 1, 0)?.map_or(f64::NAN, of))
}

/// `ta.sma(source, length)`
pub fn sma(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    remember(site, bars, num(args, 0));
    let n = length!(args, 1);
    ok(sum_step(&mut site.cells, &site.past, n, !args[0].is_na()) / n as f64)
}

/// `math.sum(source, length)`
pub fn sum(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    remember(site, bars, num(args, 0));
    let n = length!(args, 1);
    ok(sum_step(&mut site.cells, &site.past, n, !args[0].is_na()))
}

/// `ta.ema(source, length)`
pub fn ema(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let n = length!(args, 1);
    site.enter(bars.at);
    ok(ema_step(&mut site.cells, num(args, 0), n))
}

/// `ta.rma(source, length)`
pub fn rma(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let n = length!(args, 1);
    site.enter(bars.at);
    ok(rma_step(&mut site.cells, num(args, 0), n))
}

/// `ta.wma(source, length)`
pub fn wma(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    over(site, bars, args, wma_of)
}

/// `ta.vwma(source, length)`
pub fn vwma(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let x = num(args, 0);
    site.enter(bars.at);
    if !x.is_nan() {
        site.past.extend([x, bars.volume[bars.at]]);
    }
    let n = length!(args, 1);
    let Some(w) = site.window(2 * n) else {
        return NA;
    };
    let (sum, volume) = w.chunks_exact(2).fold((0.0, 0.0), |(s, v), pair| {
        (s + pair[0] * pair[1], v + pair[1])
    });
    ok(sum / volume)
}

/// `ta.swma(source)`
pub fn swma(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    remember(site, bars, num(args, 0));
    ok(site
        .window(4)
        .map_or(f64::NAN, |w| (w[0] + 2.0 * w[1] + 2.0 * w[2] + w[3]) / 6.0))
}

/// `ta.hma(source, length)`: the averages of the source, then the average of their difference.
pub fn hma(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let (x, n) = (num(args, 0), length!(args, 1));
    site.enter(bars.at);
    // Pairs: the source, and the difference of its two averages.
    if x.is_nan() {
        return NA;
    }
    site.past.extend([x, f64::NAN]);
    let weighted = |past: &[f64], n: usize, part: usize| {
        let count = past.len() / 2;
        let from = count.checked_sub(n)?;
        let sum: f64 = (0..n)
            .map(|i| past[2 * (from + i) + part] * (i + 1) as f64)
            .sum();
        Some(sum / (n * (n + 1) / 2) as f64)
    };
    let half = (n / 2).max(1);
    site.read.set(2 * n.min(site.past.len()));
    let (Some(fast), Some(slow)) = (weighted(&site.past, half, 0), weighted(&site.past, n, 0))
    else {
        return NA;
    };
    let last = site.past.len() - 1;
    site.past[last] = 2.0 * fast - slow;
    ok(weighted(&site.past, n.isqrt().max(1), 1).unwrap_or(f64::NAN))
}

/// `ta.alma(source, length, offset, sigma)`
pub fn alma(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let (offset, sigma) = (num(args, 2), num(args, 3));
    let floor = args.get(4).is_some_and(Value::truth);
    let Some(w) = window(site, bars, args, 1, 0)? else {
        return NA;
    };
    let n = w.len();
    let center = offset * (n as f64 - 1.0);
    let center = if floor { libm::floor(center) } else { center };
    let width = n as f64 / sigma;
    let (mut sum, mut norm) = (0.0, 0.0);
    for (i, x) in w.iter().enumerate() {
        let d = i as f64 - center;
        let weight = libm::exp(-(d * d) / (2.0 * width * width));
        sum += x * weight;
        norm += weight;
    }
    ok(sum / norm)
}

/// `ta.linreg(source, length, offset)`
pub fn linreg(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let offset = num(args, 2);
    let Some(w) = window(site, bars, args, 1, 0)? else {
        return NA;
    };
    let nf = w.len() as f64;
    if w.len() == 1 {
        return ok(w[0]);
    }
    let middle = (nf - 1.0) / 2.0;
    let average = mean(w);
    let spread = nf * (nf * nf - 1.0) / 12.0;
    let slope = w
        .iter()
        .enumerate()
        .map(|(i, y)| (i as f64 - middle) * (y - average))
        .sum::<f64>()
        / spread;
    ok(average + slope * (nf - 1.0 - offset - middle))
}

/// `ta.stdev(source, length, biased)`
pub fn stdev(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let biased = args.get(2).is_none_or(Value::truth);
    over(site, bars, args, |w| deviation(w, biased))
}

/// `ta.variance(source, length, biased)`
pub fn variance(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let less = if args.get(2).is_none_or(Value::truth) {
        0.0
    } else {
        1.0
    };
    over(site, bars, args, |w| squares(w) / (w.len() as f64 - less))
}

/// `ta.dev(source, length)`: mean distance from the mean.
pub fn dev(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    over(site, bars, args, mean_deviation)
}

fn mean_deviation(w: &[f64]) -> f64 {
    let m = mean(w);
    w.iter().map(|x| (x - m).abs()).sum::<f64>() / w.len() as f64
}

/// `ta.cci(source, length)`
pub fn cci(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    over(site, bars, args, |w| {
        let (middle, deviation) = (mean(w), mean_deviation(w));
        let distance = w[w.len() - 1] - middle;
        let band = 1e-14 * middle.abs();
        if distance.abs() <= band || deviation <= band || w.iter().all(|x| *x == w[0]) {
            0.0
        } else {
            distance / (0.015 * deviation)
        }
    })
}

fn sorted(w: &[f64]) -> Vec<f64> {
    let mut sorted = w.to_vec();
    sorted.sort_by(f64::total_cmp);
    sorted
}

/// The value `share` (0–1) of the way through sorted values, between two when it falls there.
pub fn percentile_linear(sorted: &[f64], share: f64) -> f64 {
    let at = (sorted.len() as f64 * share - 0.5).clamp(0.0, sorted.len() as f64 - 1.0);
    let below = libm::floor(at);
    // Within the slice after the clamp.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let i = below as usize;
    let next = sorted.get(i + 1).copied().unwrap_or(sorted[i]);
    sorted[i] + (next - sorted[i]) * (at - below)
}

/// The smallest value with at least `share` (0–1) of the values at or below it.
pub fn percentile_nearest(sorted: &[f64], share: f64) -> f64 {
    let rank = libm::ceil(sorted.len() as f64 * share).clamp(1.0, sorted.len() as f64);
    // Within the slice after the clamp.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let i = rank as usize - 1;
    sorted[i]
}

/// The value that occurs most often, the smallest of several.
pub fn mode_of(sorted: &[f64]) -> f64 {
    let (mut best, mut most, mut run) = (f64::NAN, 0, 0);
    for (i, x) in sorted.iter().enumerate() {
        run = if i > 0 && sorted[i - 1] == *x {
            run + 1
        } else {
            1
        };
        if run > most {
            (best, most) = (*x, run);
        }
    }
    best
}

/// The middle value, or the mean of the middle two.
pub fn median_of(sorted: &[f64]) -> f64 {
    let half = sorted.len() / 2;
    if sorted.len() % 2 == 1 {
        sorted[half]
    } else {
        (sorted[half - 1] + sorted[half]) / 2.0
    }
}

/// `ta.median(source, length)`
pub fn median(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    over(site, bars, args, |w| median_of(&sorted(w)))
}

/// `ta.mode(source, length)`
pub fn mode(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    over(site, bars, args, |w| mode_of(&sorted(w)))
}

/// `ta.range(source, length)`
pub fn range(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    over(site, bars, args, |w| highest_of(w) - lowest_of(w))
}

/// `ta.percentile_linear_interpolation(source, length, percentage)`
pub fn percentile_linear_interpolation(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let share = num(args, 2) / 100.0;
    over(site, bars, args, |w| percentile_linear(&sorted(w), share))
}

/// `ta.percentile_nearest_rank(source, length, percentage)`
pub fn percentile_nearest_rank(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let share = num(args, 2) / 100.0;
    over(site, bars, args, |w| percentile_nearest(&sorted(w), share))
}

/// `ta.percentrank(source, length)`: share of the `length` values before that are not larger.
pub fn percentrank(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    ok(window(site, bars, args, 1, 1)?.map_or(f64::NAN, |w| {
        let n = w.len() - 1;
        100.0 * w[..n].iter().filter(|x| **x <= w[n]).count() as f64 / n as f64
    }))
}

/// The extreme of a window that slides with the bars, its position kept in `site.cells[0]` so
/// the window is read again only when the extreme leaves it.
fn extreme(
    site: &mut Site,
    bars: &Market,
    args: &[Value],
    above: fn(f64, f64) -> bool,
) -> Result<Option<(f64, usize)>, String> {
    let Some(n) = window(site, bars, args, 1, 0)?.map(<[f64]>::len) else {
        return Ok(None);
    };
    let count = site.past.len();
    let from = count - n;
    // Position of the extreme (counted from 1, 0 for none yet) and the window it belongs to.
    // Exact: a position in memory is far below 2^53.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let known = site.cells[0] as usize;
    let slid = known > from && site.cells[1] == n as f64;
    let (mut best, start) = if slid {
        (known - 1, count - 1)
    } else {
        (from, from)
    };
    for i in start..count {
        // Of equal values the newest counts.
        if !above(site.past[best], site.past[i]) {
            best = i;
        }
    }
    site.cells[0] = (best + 1) as f64;
    site.cells[1] = n as f64;
    Ok(Some((site.past[best], count - 1 - best)))
}

/// `ta.highest(length)` and `ta.highest(source, length)`
pub fn highest(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    ok(extreme(site, bars, args, |a, b| a > b)?.map_or(f64::NAN, |(x, _)| x))
}

/// `ta.lowest(length)` and `ta.lowest(source, length)`
pub fn lowest(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    ok(extreme(site, bars, args, |a, b| a < b)?.map_or(f64::NAN, |(x, _)| x))
}

/// `ta.highestbars`: how far back the highest is, as a negative number.
pub fn highestbars(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    ok(extreme(site, bars, args, |a, b| a > b)?.map_or(f64::NAN, |(_, back)| 0.0 - back as f64))
}

/// `ta.lowestbars`
pub fn lowestbars(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    ok(extreme(site, bars, args, |a, b| a < b)?.map_or(f64::NAN, |(_, back)| 0.0 - back as f64))
}

/// `ta.max(source)`: the highest value so far.
pub fn max_so_far(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    running(site, bars, num(args, 0), f64::max)
}

/// `ta.min(source)`: the lowest value so far.
pub fn min_so_far(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    running(site, bars, num(args, 0), f64::min)
}

/// `ta.cum(source)`: the sum so far.
pub fn cum(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    running(site, bars, num(args, 0), |a, b| a + b)
}

fn running(site: &mut Site, bars: &Market, x: f64, join: fn(f64, f64) -> f64) -> Answer {
    site.enter(bars.at);
    if !x.is_nan() {
        site.cells[0] = if site.cells[1] == 0.0 {
            x
        } else {
            join(site.cells[0], x)
        };
        site.cells[1] = 1.0;
    }
    ok(if site.cells[1] == 0.0 {
        f64::NAN
    } else {
        site.cells[0]
    })
}

/// Remembers every call, `na` included, and gives the value `back` calls ago.
fn earlier(site: &mut Site, bars: &Market, x: f64, back: Option<usize>) -> f64 {
    site.enter(bars.at);
    site.past.push(x);
    back.and_then(|n| site.past.len().checked_sub(n + 1))
        .map_or(f64::NAN, |i| site.past[i])
}

/// `ta.change(source, length)` of numbers, and `ta.mom`.
pub fn change(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let x = num(args, 0);
    ok(x - earlier(site, bars, x, length(args, 1)?))
}

/// `ta.change(source, length)` of conditions: whether it differs.
pub fn change_bool(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let x = num(args, 0);
    let before = earlier(site, bars, x, length(args, 1)?);
    Ok(Value::Bool(!before.is_nan() && before != x))
}

/// `ta.roc(source, length)`
pub fn roc(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let x = num(args, 0);
    let before = earlier(site, bars, x, length(args, 1)?);
    ok(100.0 * (x - before) / before)
}

/// `ta.rsi(source, length)`
pub fn rsi(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let (x, n) = (num(args, 0), length!(args, 1));
    let step = x - earlier(site, bars, x, Some(1));
    let up = rma_step(
        &mut site.cells[0..2],
        if step.is_nan() { step } else { step.max(0.0) },
        n,
    );
    let down = rma_step(
        &mut site.cells[2..4],
        if step.is_nan() {
            step
        } else {
            (-step).max(0.0)
        },
        n,
    );
    ok(if up.is_nan() {
        f64::NAN
    } else if up + down < f64::MIN_POSITIVE {
        // Nothing moved: TA-Lib and the catalog answer the neutral 50 here.
        50.0
    } else {
        100.0 * up / (up + down)
    })
}

/// `ta.cmo(source, length)`: sums over the window, not smoothed as TA-Lib does.
pub fn cmo(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let Some(w) = window(site, bars, args, 1, 1)? else {
        return NA;
    };
    let (up, down) = w.windows(2).fold((0.0, 0.0), |(up, down), pair| {
        let step = pair[1] - pair[0];
        (up + step.max(0.0), down + (-step).max(0.0))
    });
    ok(100.0 * (up - down) / (up + down))
}

/// `ta.mfi(source, length)`
pub fn mfi(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let x = num(args, 0);
    site.enter(bars.at);
    if !x.is_nan() {
        site.past.extend([x, bars.volume[bars.at]]);
    }
    let n = length!(args, 1);
    let Some(w) = site.window(2 * (n + 1)) else {
        return NA;
    };
    let (mut up, mut down) = (0.0, 0.0);
    for i in 1..=n {
        let (before, now, volume) = (w[2 * i - 2], w[2 * i], w[2 * i + 1]);
        if same(now, before) {
            continue;
        }
        if now > before {
            up += volume * now;
        } else {
            down += volume * now;
        }
    }
    ok(if up + down == 0.0 {
        f64::NAN
    } else {
        100.0 * up / (up + down)
    })
}

/// `ta.stoch(source, high, low, length)`
pub fn stoch(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    position(
        site,
        bars,
        [num(args, 0), num(args, 1), num(args, 2)],
        length(args, 3)?,
    )
}

/// `ta.wpr(length)`
pub fn wpr(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let at = bars.at;
    let from = position(
        site,
        bars,
        [bars.close[at], bars.high[at], bars.low[at]],
        length(args, 0)?,
    )?;
    ok(from.num() - 100.0)
}

/// Where the first value stands between the lowest low and the highest high, in percent.
fn position(site: &mut Site, bars: &Market, values: [f64; 3], n: Option<usize>) -> Answer {
    site.enter(bars.at);
    if values.iter().all(|x| !x.is_nan()) {
        site.past.extend(values);
    }
    let Some(w) = n.and_then(|n| site.window(3 * n)) else {
        return NA;
    };
    let (top, bottom) = w
        .chunks_exact(3)
        .fold((f64::NEG_INFINITY, f64::INFINITY), |(top, bottom), bar| {
            (bar[1].max(top), bar[2].min(bottom))
        });
    // A flat RSI wobbles in its last bits: that is no range to stand in.
    if same(top, bottom) {
        return NA;
    }
    ok(100.0 * (w[w.len() - 3] - bottom) / (top - bottom))
}

/// `ta.cog(source, length)`: centre of gravity.
pub fn cog(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    over(site, bars, args, |w| {
        let weighted: f64 = w
            .iter()
            .rev()
            .enumerate()
            .map(|(i, x)| x * (i + 1) as f64)
            .sum();
        -weighted / w.iter().sum::<f64>()
    })
}

/// `ta.tsi(source, short, long)`
pub fn tsi(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let (x, short, long) = (num(args, 0), length!(args, 1), length!(args, 2));
    let step = x - earlier(site, bars, x, Some(1));
    let mut twice = |from: usize, x: f64| {
        let once = ema_step(&mut site.cells[from..from + 2], x, long);
        ema_step(&mut site.cells[from + 2..from + 4], once, short)
    };
    let (part, whole) = (twice(0, step), twice(4, step.abs()));
    ok(part / whole)
}

/// `ta.macd(source, fast, slow, signal)`
pub fn macd(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let (x, fast, slow, signal) = (
        num(args, 0),
        length!(args, 1),
        length!(args, 2),
        length!(args, 3),
    );
    site.enter(bars.at);
    let line = ema_step(&mut site.cells[0..2], x, fast) - ema_step(&mut site.cells[2..4], x, slow);
    let average = ema_step(&mut site.cells[4..6], line, signal);
    tuple(&[line, average, line - average])
}

/// `ta.bb(source, length, mult)`: middle, upper, lower.
pub fn bb(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let mult = num(args, 2);
    let (middle, spread) = window(site, bars, args, 1, 0)?
        .map_or((f64::NAN, f64::NAN), |w| (mean(w), deviation(w, true)));
    tuple(&[middle, middle + mult * spread, middle - mult * spread])
}

/// `ta.bbw(source, length, mult)`: the width of the band in percent of its middle.
pub fn bbw(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let mult = num(args, 2);
    let (middle, spread) = window(site, bars, args, 1, 0)?
        .map_or((f64::NAN, f64::NAN), |w| (mean(w), deviation(w, true)));
    ok(100.0 * 2.0 * mult * spread / middle)
}

/// `ta.kc(source, length, mult, useTrueRange)`: middle, upper, lower.
pub fn kc(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let (middle, spread) = keltner(site, bars, args)?;
    tuple(&[middle, middle + spread, middle - spread])
}

/// `ta.kcw`: the width of the channel against its middle.
pub fn kcw(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let (middle, spread) = keltner(site, bars, args)?;
    ok(2.0 * spread / middle)
}

fn keltner(site: &mut Site, bars: &Market, args: &[Value]) -> Result<(f64, f64), String> {
    let Some(n) = length(args, 1)? else {
        return Ok((f64::NAN, f64::NAN));
    };
    site.enter(bars.at);
    let span = if args.get(3).is_none_or(Value::truth) {
        bars.true_range(false)
    } else {
        bars.high[bars.at] - bars.low[bars.at]
    };
    let middle = ema_step(&mut site.cells[0..2], num(args, 0), n);
    let spread = ema_step(&mut site.cells[2..4], span, n);
    Ok((middle, num(args, 2) * spread))
}

/// `ta.tr(handle_na)` and the variable `ta.tr`.
pub fn tr(_: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    ok(bars.true_range(args.first().is_some_and(Value::truth)))
}

/// `ta.atr(length)`: the first bar counts with its high less its low.
pub fn atr(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let n = length!(args, 0);
    site.enter(bars.at);
    ok(rma_step(&mut site.cells, bars.true_range(true), n))
}

/// `ta.supertrend(factor, atrPeriod)`: the line, and -1 in a rise or 1 in a fall.
pub fn supertrend(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let (factor, n) = (num(args, 0), length!(args, 1));
    site.enter(bars.at);
    let atr = rma_step(&mut site.cells[0..2], bars.true_range(true), n);
    if atr.is_nan() {
        return tuple(&[f64::NAN, 1.0]);
    }
    let middle = f64::midpoint(bars.high[bars.at], bars.low[bars.at]);
    let (mut upper, mut lower) = (middle + factor * atr, middle - factor * atr);
    let [started, upper_before, lower_before, falling_before] =
        [site.cells[2], site.cells[3], site.cells[4], site.cells[5]];
    let mut falling = true;
    if started != 0.0 {
        let close_before = bars.past(&bars.close, 1);
        if !(lower > lower_before || close_before < lower_before) {
            lower = lower_before;
        }
        if !(upper < upper_before || close_before > upper_before) {
            upper = upper_before;
        }
        let close = bars.close[bars.at];
        falling = if falling_before == 1.0 {
            close <= upper
        } else {
            close < lower
        };
    }
    site.cells[2] = 1.0;
    site.cells[3] = upper;
    site.cells[4] = lower;
    site.cells[5] = f64::from(u8::from(falling));
    tuple(&if falling { [upper, 1.0] } else { [lower, -1.0] })
}

/// `ta.dmi(diLength, adxSmoothing)`: +DI, -DI and ADX.
pub fn dmi(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let (n, smoothing) = (length!(args, 0), length!(args, 1));
    site.enter(bars.at);
    let up = bars.high[bars.at] - bars.past(&bars.high, 1);
    let down = bars.past(&bars.low, 1) - bars.low[bars.at];
    let moved = |a: f64, b: f64| if a <= b || a <= 0.0 { 0.0 } else { a };
    let range = rma_step(&mut site.cells[0..2], bars.true_range(false), n);
    let plus = 100.0 * rma_step(&mut site.cells[2..4], moved(up, down), n) / range;
    let minus = 100.0 * rma_step(&mut site.cells[4..6], moved(down, up), n) / range;
    // A bar without range keeps the values before it.
    let mut keep = |cell: usize, x: f64| {
        if !x.is_nan() {
            site.cells[cell] = x;
            site.cells[8] = 1.0;
        }
        if site.cells[8] == 0.0 {
            f64::NAN
        } else {
            site.cells[cell]
        }
    };
    let (plus, minus) = (keep(6, plus), keep(7, minus));
    let sum = plus + minus;
    let strength = (plus - minus).abs() / if sum == 0.0 { 1.0 } else { sum };
    let adx = 100.0 * rma_step(&mut site.cells[9..11], strength, smoothing);
    tuple(&[plus, minus, adx])
}

/// `ta.sar(start, inc, max)`: parabolic stop and reverse.
pub fn sar(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let (start, inc, max) = (num(args, 0), num(args, 1), num(args, 2));
    site.enter(bars.at);
    let (high, low) = (bars.high[bars.at], bars.low[bars.at]);
    let (high_before, low_before) = (bars.past(&bars.high, 1), bars.past(&bars.low, 1));
    if high_before.is_nan() {
        return NA;
    }
    let [mut stop, mut reach, mut speed, mut rising, started] = [
        site.cells[0],
        site.cells[1],
        site.cells[2],
        site.cells[3],
        site.cells[4],
    ];
    let mut turned = false;
    if started == 0.0 {
        rising = f64::from(u8::from(bars.close[bars.at] > bars.past(&bars.close, 1)));
        (reach, stop) = if rising == 1.0 {
            (high, low_before)
        } else {
            (low, high_before)
        };
        speed = start;
        turned = true;
    }
    stop += speed * (reach - stop);
    if rising == 1.0 && stop > low {
        (rising, stop, reach, speed, turned) = (0.0, high.max(reach), low, start, true);
    } else if rising == 0.0 && stop < high {
        (rising, stop, reach, speed, turned) = (1.0, low.min(reach), high, start, true);
    }
    if !turned
        && (if rising == 1.0 {
            high > reach
        } else {
            low < reach
        })
    {
        reach = if rising == 1.0 { high } else { low };
        speed = (speed + inc).min(max);
    }
    // Never inside the two bars before.
    let (high_2, low_2) = (bars.past(&bars.high, 2), bars.past(&bars.low, 2));
    stop = if rising == 1.0 {
        stop.min(low_before).min(low_2)
    } else {
        stop.max(high_before).max(high_2)
    };
    site.cells[..5].copy_from_slice(&[stop, reach, speed, rising, 1.0]);
    ok(stop)
}

/// `ta.correlation(source1, source2, length)`
pub fn correlation(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let (a, b) = (num(args, 0), num(args, 1));
    site.enter(bars.at);
    if !(a.is_nan() || b.is_nan()) {
        site.past.extend([a, b]);
    }
    let n = length!(args, 2);
    let Some(w) = site.window(2 * n) else {
        return NA;
    };
    let nf = n as f64;
    // Measured from the last pair, a constant window is exactly zero throughout: `na`.
    let (la, lb) = (w[w.len() - 2], w[w.len() - 1]);
    let (sa, sb) = w.chunks_exact(2).fold((0.0, 0.0), |(sa, sb), p| {
        (sa + (p[0] - la), sb + (p[1] - lb))
    });
    let (ma, mb) = (sa / nf, sb / nf);
    let (mut ab, mut aa, mut bb) = (0.0, 0.0, 0.0);
    for p in w.chunks_exact(2) {
        let (da, db) = (p[0] - la - ma, p[1] - lb - mb);
        ab += da * db;
        aa += da * da;
        bb += db * db;
    }
    ok(ab / libm::sqrt(aa * bb))
}

/// Both values of the call before this one.
fn pair_before(site: &mut Site, bars: &Market, args: &[Value]) -> [f64; 4] {
    site.enter(bars.at);
    let (a, b) = (num(args, 0), num(args, 1));
    let before = if site.cells[2] == 0.0 {
        [f64::NAN; 2]
    } else {
        [site.cells[0], site.cells[1]]
    };
    site.cells[..3].copy_from_slice(&[a, b, 1.0]);
    [a, b, before[0], before[1]]
}

/// `ta.crossover(source1, source2)`
pub fn crossover(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let [a, b, a1, b1] = pair_before(site, bars, args);
    Ok(Value::Bool(a > b && a1 <= b1))
}

/// `ta.crossunder(source1, source2)`
pub fn crossunder(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let [a, b, a1, b1] = pair_before(site, bars, args);
    Ok(Value::Bool(a < b && a1 >= b1))
}

/// `ta.cross(source1, source2)`
pub fn cross(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let [a, b, a1, b1] = pair_before(site, bars, args);
    Ok(Value::Bool((a > b && a1 <= b1) || (a < b && a1 >= b1)))
}

/// `ta.rising(source, length)`: above each of the `length` values before.
pub fn rising(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    beyond(site, bars, args, |now, before| now > before)
}

/// `ta.falling(source, length)`
pub fn falling(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    beyond(site, bars, args, |now, before| now < before)
}

fn beyond(site: &mut Site, bars: &Market, args: &[Value], holds: fn(f64, f64) -> bool) -> Answer {
    let found = window(site, bars, args, 1, 1)?.is_some_and(|w| {
        let n = w.len() - 1;
        w[..n].iter().all(|before| holds(w[n], *before))
    });
    Ok(Value::Bool(found))
}

/// `ta.barssince(condition)`
pub fn barssince(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    site.enter(bars.at);
    if args[0].truth() {
        site.cells[0] = bars.at as f64;
        site.cells[1] = 1.0;
    }
    ok(if site.cells[1] == 0.0 {
        f64::NAN
    } else {
        bars.at as f64 - site.cells[0]
    })
}

/// `ta.valuewhen(condition, source, occurrence)`
pub fn valuewhen(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    site.enter(bars.at);
    if args[0].truth() {
        site.past.push(num(args, 1));
    }
    let back = num(args, 2);
    if back < 0.0 {
        return Err("The occurrence must be 0 (the newest) or more".into());
    }
    // Saturates far beyond any chart; NaN becomes 0.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let back = back as usize;
    ok(site
        .past
        .len()
        .checked_sub(back.saturating_add(1))
        .map_or(f64::NAN, |i| site.past[i]))
}

/// `fixnan(source)`: the newest value that is one.
pub fn fixnan(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    running(site, bars, num(args, 0), |_, now| now)
}

fn pivot(site: &mut Site, bars: &Market, args: &[Value], above: fn(f64, f64) -> bool) -> Answer {
    let (x, left, right) = (num(args, 0), num(args, 1), num(args, 2));
    site.enter(bars.at);
    site.past.push(x);
    if !(left >= 0.0 && right >= 0.0) {
        return NA;
    }
    // Not negative; larger than any chart saturates.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let (left, right) = (left as usize, right as usize);
    let Some(w) = site.window(left.saturating_add(right).saturating_add(1)) else {
        return NA;
    };
    let v = w[left];
    let holds = !v.is_nan()
        && w[left + 1..].iter().all(|after| above(v, *after))
        && w[..left].iter().all(|before| !above(*before, v));
    ok(if holds { v } else { f64::NAN })
}

/// `ta.pivothigh(source, leftbars, rightbars)`
pub fn pivothigh(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    pivot(site, bars, args, |a, b| a > b)
}

/// `ta.pivotlow(source, leftbars, rightbars)`
pub fn pivotlow(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    pivot(site, bars, args, |a, b| a < b)
}

/// `ta.vwap(source, anchor, stdev_mult)`: starts over where `anchor` holds, or each UTC day.
pub fn vwap(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let (middle, _) = volume_average(site, bars, args);
    ok(middle)
}

/// `ta.vwap` with a band: middle, upper, lower.
pub fn vwap_bands(site: &mut Site, bars: &Market, args: &[Value]) -> Answer {
    let (middle, spread) = volume_average(site, bars, args);
    let reach = num(args, 2) * spread;
    tuple(&[middle, middle + reach, middle - reach])
}

fn volume_average(site: &mut Site, bars: &Market, args: &[Value]) -> (f64, f64) {
    let (at, x) = (bars.at, num(args, 0));
    site.enter(at);
    let restart = match args.get(1) {
        Some(Value::Na) | None => {
            at > 0
                && VwapAnchor::Day.period_key(bars.time[at])
                    != VwapAnchor::Day.period_key(bars.time[at - 1])
        }
        Some(anchor) => anchor.truth(),
    };
    if restart {
        site.cells[..3].fill(0.0);
    }
    let volume = bars.volume[at];
    if volume != 0.0 && !x.is_nan() {
        site.cells[0] += volume;
        let delta = x - site.cells[1];
        site.cells[1] += volume / site.cells[0] * delta;
        site.cells[2] += volume * delta * (x - site.cells[1]);
    }
    if site.cells[0] == 0.0 {
        return (f64::NAN, f64::NAN);
    }
    (
        site.cells[1],
        libm::sqrt((site.cells[2] / site.cells[0]).max(0.0)),
    )
}

/// Adds one step per bar to a total that starts at `from`.
fn total(site: &mut Site, bars: &Market, from: f64, step: impl Fn(f64) -> f64) -> Answer {
    site.enter(bars.at);
    if site.cells[1] == 0.0 {
        site.cells[..2].copy_from_slice(&[from, 1.0]);
    }
    let next = step(site.cells[0]);
    if !next.is_nan() {
        site.cells[0] = next;
    }
    ok(site.cells[0])
}

/// `ta.obv`
pub fn obv(site: &mut Site, bars: &Market, _: &[Value]) -> Answer {
    let step = bars.close[bars.at] - bars.past(&bars.close, 1);
    let volume = bars.volume[bars.at];
    total(site, bars, 0.0, |sum| {
        sum + if step > 0.0 {
            volume
        } else if step < 0.0 {
            -volume
        } else {
            0.0
        }
    })
}

/// `ta.pvt`
pub fn pvt(site: &mut Site, bars: &Market, _: &[Value]) -> Answer {
    let before = bars.past(&bars.close, 1);
    let step = (bars.close[bars.at] - before) / before * bars.volume[bars.at];
    total(site, bars, 0.0, |sum| sum + step)
}

/// `ta.accdist`
pub fn accdist(site: &mut Site, bars: &Market, _: &[Value]) -> Answer {
    let (high, low, close) = (bars.high[bars.at], bars.low[bars.at], bars.close[bars.at]);
    let share = if high > low {
        ((close - low) - (high - close)) / (high - low)
    } else {
        0.0
    };
    total(site, bars, 0.0, |sum| sum + share * bars.volume[bars.at])
}

fn volume_index(site: &mut Site, bars: &Market, counts: fn(f64, f64) -> bool) -> Answer {
    let (close, before) = (bars.close[bars.at], bars.past(&bars.close, 1));
    let moves = counts(bars.volume[bars.at], bars.past(&bars.volume, 1)) && before != 0.0;
    total(site, bars, 1.0, |index| {
        if moves {
            index + (close - before) / before * index
        } else {
            index
        }
    })
}

/// `ta.nvi`
pub fn nvi(site: &mut Site, bars: &Market, _: &[Value]) -> Answer {
    volume_index(site, bars, |now, before| now < before)
}

/// `ta.pvi`
pub fn pvi(site: &mut Site, bars: &Market, _: &[Value]) -> Answer {
    volume_index(site, bars, |now, before| now > before)
}

/// `ta.iii`: intraday intensity.
pub fn iii(_: &mut Site, bars: &Market, _: &[Value]) -> Answer {
    let (high, low, close) = (bars.high[bars.at], bars.low[bars.at], bars.close[bars.at]);
    ok((2.0 * close - high - low) / ((high - low) * bars.volume[bars.at]))
}

/// `ta.wad`: Williams accumulation and distribution.
pub fn wad(site: &mut Site, bars: &Market, _: &[Value]) -> Answer {
    let (high, low, close, before) = (
        bars.high[bars.at],
        bars.low[bars.at],
        bars.close[bars.at],
        bars.past(&bars.close, 1),
    );
    let gain = if close > before {
        close - low.min(before)
    } else if close < before {
        close - high.max(before)
    } else {
        0.0
    };
    total(site, bars, 0.0, |sum| sum + gain)
}

/// `ta.wvad`: Williams variable accumulation and distribution.
pub fn wvad(_: &mut Site, bars: &Market, _: &[Value]) -> Answer {
    let i = bars.at;
    ok((bars.close[i] - bars.open[i]) / (bars.high[i] - bars.low[i]) * bars.volume[i])
}

/// `ta.vwap` as a variable: of `hlc3`, starting over each UTC day.
pub fn vwap_variable(site: &mut Site, bars: &Market, _: &[Value]) -> Answer {
    vwap(site, bars, &[Value::Num(bars.hlc3(0))])
}

/// `math.random(min, max, seed)`: the same numbers on every run.
pub fn random(site: &mut Site, _: &Market, args: &[Value]) -> Answer {
    // Every call of a bar draws a new number, so nothing is taken back here.
    if site.cells[1] == 0.0 {
        let seed = num(args, 2);
        site.cells[0] = if seed.is_nan() {
            20_240_229.0
        } else {
            seed.abs()
        };
        site.cells[1] = 1.0;
    }
    // Lehmer's generator (Park and Miller), exact in a double.
    let next = |seed: f64| (seed * 48_271.0) % 2_147_483_647.0;
    let mut seed = site.cells[0] % 2_147_483_647.0;
    if seed == 0.0 {
        seed = 1.0;
    }
    seed = next(next(seed));
    site.cells[0] = seed;
    let (low, high) = (num(args, 0), num(args, 1));
    ok(low + (high - low) * (seed / 2_147_483_647.0))
}
