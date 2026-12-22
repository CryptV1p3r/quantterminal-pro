//! Technical ratings: 26 common indicators voted into one number.
//!
//! Every indicator says buy (`1`), sell (`-1`) or neither (`0`) by the published rules of
//! TradingView's Technical Ratings; an indicator that has not warmed up does not vote. Trends in
//! the rules (Stochastic RSI, Bull Bear Power) are read from the close against its 50-bar EMA.

use super::kernels::{ema_from, nan_vec, sma_from};
use super::{Result, check_inputs, momentum, overlap, trend};

/// The three ratings, each in `[-1, 1]`.
///
/// Above `0.5` reads "strong buy", above `0.1` "buy", down to `-0.1` "neutral", down to `-0.5`
/// "sell", and below "strong sell".
#[derive(Debug, Clone, PartialEq)]
pub struct TechnicalRatings {
    /// Mean of the two ratings below.
    pub value: Vec<f64>,
    /// Mean vote of the 15 moving averages.
    pub averages: Vec<f64>,
    /// Mean vote of the 11 oscillators.
    pub oscillators: Vec<f64>,
}

/// Lengths of the simple and exponential averages that vote.
const AVERAGES: [usize; 6] = [10, 20, 30, 50, 100, 200];

/// Mean of the votes cast on each bar.
struct Ballot {
    sum: Vec<f64>,
    count: Vec<f64>,
}

impl Ballot {
    fn new(len: usize) -> Self {
        Self {
            sum: vec![0.0; len],
            count: vec![0.0; len],
        }
    }

    /// Adds one voter: `rule(t)` is `None` while it cannot vote, else whether it says buy and
    /// whether it says sell.
    fn vote(&mut self, rule: impl Fn(usize) -> Option<(bool, bool)>) {
        for t in 0..self.sum.len() {
            if let Some((buy, sell)) = rule(t) {
                self.sum[t] += f64::from(u8::from(buy)) - f64::from(u8::from(sell && !buy));
                self.count[t] += 1.0;
            }
        }
    }

    fn mean(&self) -> Vec<f64> {
        self.sum
            .iter()
            .zip(&self.count)
            .map(|(s, n)| if *n == 0.0 { f64::NAN } else { s / n })
            .collect()
    }
}

/// `x[t - back]`, or `NaN` before the first bar.
fn ago(x: &[f64], t: usize, back: usize) -> f64 {
    t.checked_sub(back).map_or(f64::NAN, |i| x[i])
}

/// Technical ratings of every bar. Warm-up: 9 bars for the moving averages and 10 for the
/// oscillators; every indicator votes from bar 199 on.
pub fn technical_ratings(
    high: &[f64],
    low: &[f64],
    close: &[f64],
    volume: &[f64],
) -> Result<TechnicalRatings> {
    let len = check_inputs(&[
        ("high", high),
        ("low", low),
        ("close", close),
        ("volume", volume),
    ])?;
    let known = |values: &[f64]| values.iter().all(|v| !v.is_nan());

    let mut averages = Ballot::new(len);
    let mut price_above = |line: &[f64]| {
        averages.vote(|t| known(&[line[t]]).then(|| (line[t] < close[t], line[t] > close[t])));
    };
    for n in AVERAGES {
        price_above(&sma_from(close, n, 0));
        price_above(&ema_from(close, n, 0));
    }
    price_above(&overlap::hma(close, 9)?);
    price_above(&overlap::vwma(close, volume, 20)?);
    let cloud = trend::ichimoku(high, low, close, 9, 26, 52)?;
    averages.vote(|t| {
        let (a, b, base, turn, x) = (
            cloud.span_a[t],
            cloud.span_b[t],
            cloud.base[t],
            cloud.conversion[t],
            close[t],
        );
        known(&[a, b, base, turn]).then_some((
            a > b && base > a && turn > base && x > turn,
            a < b && base < a && turn < base && x < turn,
        ))
    });

    let mut oscillators = Ballot::new(len);
    // An oscillator that has left its range and turned back towards it.
    let mut turning = |x: &[f64], low_bound: f64, high_bound: f64| {
        oscillators.vote(|t| {
            let (now, before) = (x[t], ago(x, t, 1));
            known(&[now, before]).then_some((
                now < low_bound && now > before,
                now > high_bound && now < before,
            ))
        });
    };
    turning(&momentum::rsi(close, 14)?, 30.0, 70.0);
    turning(&momentum::cci(high, low, close, 20)?, -100.0, 100.0);
    turning(&momentum::willr(high, low, close, 14)?, -80.0, -20.0);

    let stoch = momentum::stoch(high, low, close, 14, 3, 3)?;
    oscillators.vote(|t| {
        let (k, d) = (stoch.k[t], stoch.d[t]);
        known(&[k, d]).then_some((k < 20.0 && d < 20.0 && k > d, k > 80.0 && d > 80.0 && k < d))
    });

    let dmi = momentum::dmi(high, low, close, 14)?;
    oscillators.vote(|t| {
        let (now, before) = (dmi.adx[t], ago(&dmi.adx, t, 1));
        known(&[now, before]).then(|| {
            let strong = now > 20.0 && now > before;
            (
                strong && dmi.plus[t] > dmi.minus[t],
                strong && dmi.plus[t] < dmi.minus[t],
            )
        })
    });

    let ao = momentum::awesome_oscillator(high, low, 5, 34)?;
    oscillators.vote(|t| {
        let (now, one, two) = (ao[t], ago(&ao, t, 1), ago(&ao, t, 2));
        known(&[now, one, two]).then_some((
            (now > 0.0 && one <= 0.0) || (now > 0.0 && one > 0.0 && now > one && one < two),
            (now < 0.0 && one >= 0.0) || (now < 0.0 && one < 0.0 && now < one && one > two),
        ))
    });

    let mom = momentum::mom(close, 10)?;
    oscillators.vote(|t| {
        let (now, before) = (mom[t], ago(&mom, t, 1));
        known(&[now, before]).then_some((now > before, now < before))
    });

    let macd = momentum::macd(close, 12, 26, 9)?;
    oscillators.vote(|t| {
        let (line, signal) = (macd.macd[t], macd.signal[t]);
        known(&[line, signal]).then_some((line > signal, line < signal))
    });

    let middle = ema_from(close, 50, 0);
    let stoch_rsi = momentum::stochrsi(close, 14, 14, 3, 3)?;
    oscillators.vote(|t| {
        let (k, d) = (stoch_rsi.k[t], stoch_rsi.d[t]);
        known(&[k, d, middle[t]]).then_some((
            close[t] < middle[t] && k < 20.0 && d < 20.0 && k > d,
            close[t] > middle[t] && k > 80.0 && d > 80.0 && k < d,
        ))
    });

    let average = ema_from(close, 13, 0);
    let bull: Vec<f64> = high.iter().zip(&average).map(|(h, a)| h - a).collect();
    let bear: Vec<f64> = low.iter().zip(&average).map(|(l, a)| l - a).collect();
    oscillators.vote(|t| {
        let (bulls, bears) = ((bull[t], ago(&bull, t, 1)), (bear[t], ago(&bear, t, 1)));
        known(&[bulls.1, middle[t]]).then_some((
            close[t] > middle[t] && bears.0 < 0.0 && bears.0 > bears.1,
            close[t] < middle[t] && bulls.0 > 0.0 && bulls.0 < bulls.1,
        ))
    });

    let ultimate = momentum::ultosc(high, low, close, 7, 14, 28)?;
    oscillators.vote(|t| known(&[ultimate[t]]).then(|| (ultimate[t] > 70.0, ultimate[t] < 30.0)));

    let (averages, oscillators) = (averages.mean(), oscillators.mean());
    let mut value = nan_vec(len);
    for t in 0..len {
        value[t] = match (averages[t].is_nan(), oscillators[t].is_nan()) {
            (false, false) => (averages[t] + oscillators[t]) / 2.0,
            (false, true) => averages[t],
            _ => oscillators[t],
        };
    }
    Ok(TechnicalRatings {
        value,
        averages,
        oscillators,
    })
}
