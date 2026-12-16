//! Candlestick patterns, as TA-Lib 0.8.4 recognizes them.
//!
//! Every function returns `+100` (bullish), `-100` (bearish), `±80` where TA-Lib reports a
//! weaker form of the pattern (an engulfing or harami whose real bodies share an end), or `0`,
//! as `f64`, with `NaN` over TA-Lib's lookback.
//!
//! "Long", "short" and "near" compare a candle part with an average of the same part over the
//! candles before it, using TA-Lib's default candle settings:
//!
//! | Setting | Measures | Average of | Factor |
//! | --- | --- | --- | --- |
//! | body long | real body | previous 10 real bodies | 1.0 |
//! | body short | real body | previous 10 real bodies | 1.0 |
//! | body doji | real body | previous 10 high-low ranges | 0.1 |
//! | shadow long | shadow | the candle's own real body | 1.0 |
//! | shadow very short | shadow | previous 10 high-low ranges | 0.1 |
//! | near | distance | previous 5 high-low ranges | 0.2 |
//!
//! The running sums are kept exactly as TA-Lib keeps them (summed in order, then updated with
//! `total += new − old`), so averages round the same way.

use super::kernels::nan_vec;
use super::{Result, check_inputs};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Range {
    RealBody,
    HighLow,
}

#[derive(Debug, Clone, Copy)]
struct Setting {
    range: Range,
    period: usize,
    factor: f64,
}

const BODY_LONG: Setting = Setting {
    range: Range::RealBody,
    period: 10,
    factor: 1.0,
};
const BODY_SHORT: Setting = Setting {
    range: Range::RealBody,
    period: 10,
    factor: 1.0,
};
const BODY_DOJI: Setting = Setting {
    range: Range::HighLow,
    period: 10,
    factor: 0.1,
};
const SHADOW_LONG: Setting = Setting {
    range: Range::RealBody,
    period: 0,
    factor: 1.0,
};
const SHADOW_VERY_SHORT: Setting = Setting {
    range: Range::HighLow,
    period: 10,
    factor: 0.1,
};
const NEAR: Setting = Setting {
    range: Range::HighLow,
    period: 5,
    factor: 0.2,
};

struct Candles<'a> {
    open: &'a [f64],
    high: &'a [f64],
    low: &'a [f64],
    close: &'a [f64],
}

impl Candles<'_> {
    fn body(&self, i: usize) -> f64 {
        (self.close[i] - self.open[i]).abs()
    }

    fn top(&self, i: usize) -> f64 {
        self.close[i].max(self.open[i])
    }

    fn bottom(&self, i: usize) -> f64 {
        self.close[i].min(self.open[i])
    }

    fn upper_shadow(&self, i: usize) -> f64 {
        self.high[i] - self.top(i)
    }

    fn lower_shadow(&self, i: usize) -> f64 {
        self.bottom(i) - self.low[i]
    }

    fn white(&self, i: usize) -> bool {
        self.close[i] >= self.open[i]
    }

    /// `+1` for a white (or flat) candle, `-1` for a black one.
    fn color(&self, i: usize) -> f64 {
        if self.white(i) { 1.0 } else { -1.0 }
    }

    fn range(&self, range: Range, i: usize) -> f64 {
        match range {
            Range::RealBody => self.body(i),
            Range::HighLow => self.high[i] - self.low[i],
        }
    }
}

/// The running sum behind one candle setting, for the candle `lag` bars before the one being
/// tested: it covers the `period` candles before that candle.
struct Total {
    setting: Setting,
    lag: usize,
    sum: f64,
    trailing: usize,
}

impl Total {
    fn new(setting: Setting, lag: usize, candles: &Candles<'_>, start: usize) -> Self {
        let trailing = start - lag - setting.period;
        let mut sum = 0.0;
        for k in trailing..start - lag {
            sum += candles.range(setting.range, k);
        }
        Self {
            setting,
            lag,
            sum,
            trailing,
        }
    }

    /// The setting's threshold for candle `i - lag`.
    fn average(&self, candles: &Candles<'_>, i: usize) -> f64 {
        let s = self.setting;
        let base = if s.period != 0 {
            self.sum / s.period as f64
        } else {
            candles.range(s.range, i - self.lag)
        };
        s.factor * base
    }

    fn advance(&mut self, candles: &Candles<'_>, i: usize) {
        let r = self.setting.range;
        self.sum += candles.range(r, i - self.lag) - candles.range(r, self.trailing);
        self.trailing += 1;
    }
}

/// Runs `test` from the lookback on, with the running totals of `settings` (`(setting, lag)`).
fn scan<const N: usize>(
    open: &[f64],
    high: &[f64],
    low: &[f64],
    close: &[f64],
    lookback: usize,
    settings: [(Setting, usize); N],
    mut test: impl FnMut(&Candles<'_>, &[Total; N], usize) -> f64,
) -> Result<Vec<f64>> {
    let len = check_inputs(&[
        ("open", open),
        ("high", high),
        ("low", low),
        ("close", close),
    ])?;
    let mut out = nan_vec(len);
    if len <= lookback {
        return Ok(out);
    }
    let candles = Candles {
        open,
        high,
        low,
        close,
    };
    let mut totals = settings.map(|(s, lag)| Total::new(s, lag, &candles, lookback));
    for (i, slot) in out.iter_mut().enumerate().skip(lookback) {
        *slot = test(&candles, &totals, i);
        for t in &mut totals {
            t.advance(&candles, i);
        }
    }
    Ok(out)
}

fn flag(hit: bool, value: f64) -> f64 {
    if hit { value } else { 0.0 }
}

/// Engulfing: the second real body engulfs the first, of the opposite color. `±100` when
/// neither end of the bodies matches, `±80` when one does. Lookback 2. *TA-Lib `CDLENGULFING`.*
pub fn engulfing(open: &[f64], high: &[f64], low: &[f64], close: &[f64]) -> Result<Vec<f64>> {
    scan(open, high, low, close, 2, [], |c, _, i| {
        let (o, cl, po, pc) = (c.open[i], c.close[i], c.open[i - 1], c.close[i - 1]);
        let white_engulfs =
            c.white(i) && !c.white(i - 1) && ((cl >= po && o < pc) || (cl > po && o <= pc));
        let black_engulfs =
            !c.white(i) && c.white(i - 1) && ((o >= pc && cl < po) || (o > pc && cl <= po));
        if !(white_engulfs || black_engulfs) {
            return 0.0;
        }
        c.color(i) * if o != pc && cl != po { 100.0 } else { 80.0 }
    })
}

/// Hammer: small real body, lower shadow longer than the body, almost no upper shadow, body
/// near or below the previous low. `+100`. Lookback 11. *TA-Lib `CDLHAMMER`.*
pub fn hammer(open: &[f64], high: &[f64], low: &[f64], close: &[f64]) -> Result<Vec<f64>> {
    scan(
        open,
        high,
        low,
        close,
        11,
        [
            (BODY_SHORT, 0),
            (SHADOW_LONG, 0),
            (SHADOW_VERY_SHORT, 0),
            (NEAR, 1),
        ],
        |c, [body, shadow_long, very_short, near], i| {
            let near_low = c.low[i - 1] + near.average(c, i);
            flag(
                c.body(i) < body.average(c, i)
                    && c.lower_shadow(i) > shadow_long.average(c, i)
                    && c.upper_shadow(i) < very_short.average(c, i)
                    && (c.close[i] <= near_low || c.open[i] <= near_low),
                100.0,
            )
        },
    )
}

/// Hanging man: a hammer shape whose body sits near or above the previous high. `-100`.
/// Lookback 11. *TA-Lib `CDLHANGINGMAN`.*
pub fn hanging_man(open: &[f64], high: &[f64], low: &[f64], close: &[f64]) -> Result<Vec<f64>> {
    scan(
        open,
        high,
        low,
        close,
        11,
        [
            (BODY_SHORT, 0),
            (SHADOW_LONG, 0),
            (SHADOW_VERY_SHORT, 0),
            (NEAR, 1),
        ],
        |c, [body, shadow_long, very_short, near], i| {
            let near_high = c.high[i - 1] - near.average(c, i);
            flag(
                c.body(i) < body.average(c, i)
                    && c.lower_shadow(i) > shadow_long.average(c, i)
                    && c.upper_shadow(i) < very_short.average(c, i)
                    && c.close[i] >= near_high
                    && c.open[i] >= near_high,
                -100.0,
            )
        },
    )
}

/// Shooting star: after a real-body gap up, a small body with an upper shadow longer than the
/// body and almost no lower shadow. `-100`. Lookback 11. *TA-Lib `CDLSHOOTINGSTAR`.*
pub fn shooting_star(open: &[f64], high: &[f64], low: &[f64], close: &[f64]) -> Result<Vec<f64>> {
    scan(
        open,
        high,
        low,
        close,
        11,
        [(BODY_SHORT, 0), (SHADOW_LONG, 0), (SHADOW_VERY_SHORT, 0)],
        |c, [body, shadow_long, very_short], i| {
            if c.bottom(i) <= c.top(i - 1) {
                return 0.0;
            }
            flag(
                c.body(i) < body.average(c, i)
                    && c.upper_shadow(i) > shadow_long.average(c, i)
                    && c.lower_shadow(i) < very_short.average(c, i),
                -100.0,
            )
        },
    )
}

/// Inverted hammer: after a real-body gap down, a small body with a long upper shadow and
/// almost no lower shadow. `+100`. Lookback 11. *TA-Lib `CDLINVERTEDHAMMER`.*
pub fn inverted_hammer(open: &[f64], high: &[f64], low: &[f64], close: &[f64]) -> Result<Vec<f64>> {
    scan(
        open,
        high,
        low,
        close,
        11,
        [(BODY_SHORT, 0), (SHADOW_LONG, 0), (SHADOW_VERY_SHORT, 0)],
        |c, [body, shadow_long, very_short], i| {
            if c.top(i) >= c.bottom(i - 1) {
                return 0.0;
            }
            flag(
                c.body(i) < body.average(c, i)
                    && c.upper_shadow(i) > shadow_long.average(c, i)
                    && c.lower_shadow(i) < very_short.average(c, i),
                100.0,
            )
        },
    )
}

/// Doji: a real body no larger than 10 % of the average high-low range of the previous 10
/// candles. `+100`. Lookback 10. *TA-Lib `CDLDOJI`.*
pub fn doji(open: &[f64], high: &[f64], low: &[f64], close: &[f64]) -> Result<Vec<f64>> {
    scan(
        open,
        high,
        low,
        close,
        10,
        [(BODY_DOJI, 0)],
        |c, [doji], i| flag(c.body(i) <= doji.average(c, i), 100.0),
    )
}

/// Morning star: a long black body, a short body gapping below it, then a white body closing
/// above `close + penetration × body` of the first candle. `+100`. Lookback 12.
/// *TA-Lib `CDLMORNINGSTAR`.*
pub fn morning_star(
    open: &[f64],
    high: &[f64],
    low: &[f64],
    close: &[f64],
    penetration: f64,
) -> Result<Vec<f64>> {
    scan(
        open,
        high,
        low,
        close,
        12,
        [(BODY_LONG, 2), (BODY_SHORT, 1), (BODY_SHORT, 0)],
        |c, [long, short, third], i| {
            if c.white(i - 2) || !c.white(i) || c.top(i - 1) >= c.bottom(i - 2) {
                return 0.0;
            }
            flag(
                c.close[i] > libm::fma(c.body(i - 2), penetration, c.close[i - 2])
                    && c.body(i - 2) > long.average(c, i)
                    && c.body(i - 1) <= short.average(c, i)
                    && c.body(i) > third.average(c, i),
                100.0,
            )
        },
    )
}

/// Evening star: a long white body, a short body gapping above it, then a black body closing
/// below `close − penetration × body` of the first candle. `-100`. Lookback 12.
/// *TA-Lib `CDLEVENINGSTAR`.*
pub fn evening_star(
    open: &[f64],
    high: &[f64],
    low: &[f64],
    close: &[f64],
    penetration: f64,
) -> Result<Vec<f64>> {
    scan(
        open,
        high,
        low,
        close,
        12,
        [(BODY_LONG, 2), (BODY_SHORT, 1), (BODY_SHORT, 0)],
        |c, [long, short, third], i| {
            if !c.white(i - 2) || c.white(i) || c.bottom(i - 1) <= c.top(i - 2) {
                return 0.0;
            }
            flag(
                c.close[i] < c.close[i - 2] - c.body(i - 2) * penetration
                    && c.body(i - 2) > long.average(c, i)
                    && c.body(i - 1) <= short.average(c, i)
                    && c.body(i) > third.average(c, i),
                -100.0,
            )
        },
    )
}

/// Harami: a long body followed by a short body inside it. `∓100` against the first candle's
/// color when strictly inside, `∓80` when one end matches. Lookback 11. *TA-Lib `CDLHARAMI`.*
pub fn harami(open: &[f64], high: &[f64], low: &[f64], close: &[f64]) -> Result<Vec<f64>> {
    scan(
        open,
        high,
        low,
        close,
        11,
        [(BODY_LONG, 1), (BODY_SHORT, 0)],
        |c, [long, short], i| {
            if !(c.body(i - 1) > long.average(c, i) && c.body(i) <= short.average(c, i)) {
                return 0.0;
            }
            let (top, bottom) = (c.top(i - 1), c.bottom(i - 1));
            let sign = -c.color(i - 1);
            if c.top(i) < top && c.bottom(i) > bottom {
                sign * 100.0
            } else if c.top(i) <= top && c.bottom(i) >= bottom {
                sign * 80.0
            } else {
                0.0
            }
        },
    )
}

/// Piercing line: a long black body, then a long white body opening below its low and closing
/// above its midpoint but below its open. `+100`. Lookback 11. *TA-Lib `CDLPIERCING`.*
pub fn piercing(open: &[f64], high: &[f64], low: &[f64], close: &[f64]) -> Result<Vec<f64>> {
    scan(
        open,
        high,
        low,
        close,
        11,
        [(BODY_LONG, 1), (BODY_LONG, 0)],
        |c, [first, second], i| {
            if c.white(i - 1) || !c.white(i) || c.open[i] >= c.low[i - 1] {
                return 0.0;
            }
            flag(
                c.body(i - 1) > first.average(c, i)
                    && c.body(i) > second.average(c, i)
                    && c.close[i] < c.open[i - 1]
                    && c.close[i] > libm::fma(c.body(i - 1), 0.5, c.close[i - 1]),
                100.0,
            )
        },
    )
}

/// Dark cloud cover: a long white body, then a black body opening above its high and closing
/// below `close − penetration × body` but above its open. `-100`. Lookback 11.
/// *TA-Lib `CDLDARKCLOUDCOVER`.*
pub fn dark_cloud_cover(
    open: &[f64],
    high: &[f64],
    low: &[f64],
    close: &[f64],
    penetration: f64,
) -> Result<Vec<f64>> {
    scan(
        open,
        high,
        low,
        close,
        11,
        [(BODY_LONG, 1)],
        |c, [long], i| {
            if !c.white(i - 1) || c.white(i) || c.open[i] <= c.high[i - 1] {
                return 0.0;
            }
            flag(
                c.body(i - 1) > long.average(c, i)
                    && c.close[i] > c.open[i - 1]
                    && c.close[i] < c.close[i - 1] - c.body(i - 1) * penetration,
                -100.0,
            )
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn engulfing_reads_two_candles() {
        // black, then a white body engulfing it from below to above.
        let open = [10.0, 10.0, 10.5, 9.4];
        let close = [10.2, 10.4, 9.8, 10.8];
        let high = [10.3, 10.5, 10.6, 10.9];
        let low = [9.9, 9.9, 9.7, 9.3];
        let out = engulfing(&open, &high, &low, &close).unwrap();
        assert!(out[0].is_nan() && out[1].is_nan());
        // the black body of candle 2 engulfs the white body of candle 1
        assert_eq!(out[2], -100.0);
        assert_eq!(out[3], 100.0);
        // a matching end is the weaker form
        let open = [10.0, 10.0, 10.5, 9.8];
        let out = engulfing(&open, &high, &low, &close).unwrap();
        assert_eq!(out[3], 80.0);
    }

    #[test]
    fn short_series_are_warm_up() {
        let x = [1.0; 5];
        assert!(hammer(&x, &x, &x, &x).unwrap().iter().all(|v| v.is_nan()));
        assert!(
            doji(&[1.0, f64::NAN], &[1.0; 2], &[1.0; 2], &[1.0; 2]).is_err(),
            "non-finite input is refused"
        );
    }
}
