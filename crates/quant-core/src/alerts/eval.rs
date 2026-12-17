//! Bar-by-bar evaluation of alert rules in three-valued logic (see the module documentation).

use std::collections::HashMap;

use serde::Serialize;

use super::{AlertError, AlertRule, Cmp, Expr, Operand, Series, Trigger};
use crate::indicators::{atr, ema, rsi, sma};

/// The bars an alert is evaluated on, oldest first.
#[derive(Debug, Clone, Copy)]
pub struct AlertBars<'a> {
    /// Bar open times, epoch ms.
    pub ts: &'a [i64],
    /// Opens.
    pub open: &'a [f64],
    /// Highs.
    pub high: &'a [f64],
    /// Lows.
    pub low: &'a [f64],
    /// Closes.
    pub close: &'a [f64],
    /// Base volumes.
    pub volume: &'a [f64],
    /// Funding rates (`NaN` where the venue reported none).
    pub funding: Option<&'a [f64]>,
    /// Open interest (`NaN` where missing).
    pub open_interest: Option<&'a [f64]>,
}

/// A node's value at the last bar, with its children, for "why did (not) it fire".
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct NodeState {
    /// `and`, `or`, `not`, `sequence`, `compare` or `cross`.
    pub op: &'static str,
    /// The node in words.
    pub label: String,
    /// `true`, `false` or `null` (unknown) at the last bar.
    pub value: Option<bool>,
    /// Children in order.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<NodeState>,
}

/// What [`evaluate`] found.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Evaluation {
    /// Bars evaluated.
    pub bars: usize,
    /// Rule value per bar: `1` true, `0` false, `-1` unknown.
    pub values: Vec<i8>,
    /// Bars where the alert fires.
    pub fired: Vec<usize>,
    /// Their open times, epoch ms.
    pub fired_ts: Vec<i64>,
    /// Whether the alert fires on the last bar.
    pub fires_now: bool,
    /// The tree at the last bar.
    pub last: Option<NodeState>,
    /// Series the rule reads that the bars do not carry (their conditions stay unknown).
    pub missing: Vec<String>,
}

const T: i8 = 1;
const F: i8 = 0;
const U: i8 = -1;

struct Ctx<'a> {
    bars: AlertBars<'a>,
    cache: HashMap<Series, Vec<f64>>,
}

fn prior<F: Fn(&[f64]) -> f64>(values: &[f64], period: usize, f: F) -> Vec<f64> {
    (0..values.len())
        .map(|t| {
            if t < period {
                f64::NAN
            } else {
                f(&values[t - period..t])
            }
        })
        .collect()
}

fn change(values: &[f64], bars: usize) -> Vec<f64> {
    (0..values.len())
        .map(|t| {
            if t < bars || values[t - bars] == 0.0 {
                f64::NAN
            } else {
                values[t] / values[t - bars] - 1.0
            }
        })
        .collect()
}

impl Ctx<'_> {
    fn series(&mut self, s: &Series) -> Result<&[f64], AlertError> {
        if !self.cache.contains_key(s) {
            let b = self.bars;
            let n = b.close.len();
            let err = |e: crate::indicators::IndicatorError| AlertError::at(e.to_string(), 0, 0);
            let nan = || vec![f64::NAN; n];
            let values = match *s {
                Series::Open => b.open.to_vec(),
                Series::High => b.high.to_vec(),
                Series::Low => b.low.to_vec(),
                Series::Close => b.close.to_vec(),
                Series::Volume => b.volume.to_vec(),
                Series::Funding => b.funding.map_or_else(nan, <[f64]>::to_vec),
                Series::OpenInterest => b.open_interest.map_or_else(nan, <[f64]>::to_vec),
                Series::Sma { period } => sma(b.close, period as usize).map_err(err)?,
                Series::Ema { period } => ema(b.close, period as usize).map_err(err)?,
                Series::Rsi { period } => rsi(b.close, period as usize).map_err(err)?,
                Series::Atr { period } => {
                    atr(b.high, b.low, b.close, period as usize).map_err(err)?
                }
                Series::AvgVolume { period } => prior(b.volume, period as usize, |w| {
                    w.iter().sum::<f64>() / w.len() as f64
                }),
                Series::RelVolume { period } => {
                    let avg = prior(b.volume, period as usize, |w| {
                        w.iter().sum::<f64>() / w.len() as f64
                    });
                    (0..n)
                        .map(|t| {
                            if avg[t] > 0.0 {
                                b.volume[t] / avg[t]
                            } else {
                                f64::NAN
                            }
                        })
                        .collect()
                }
                Series::Change { bars } => change(b.close, bars as usize),
                Series::OiChange { bars } => match b.open_interest {
                    Some(oi) => change(oi, bars as usize),
                    None => nan(),
                },
                Series::PriorHigh { period } => prior(b.high, period as usize, |w| {
                    w.iter().copied().fold(f64::NEG_INFINITY, f64::max)
                }),
                Series::PriorLow { period } => prior(b.low, period as usize, |w| {
                    w.iter().copied().fold(f64::INFINITY, f64::min)
                }),
            };
            self.cache.insert(s.clone(), values);
        }
        Ok(self.cache[s].as_slice())
    }

    fn operand(&mut self, o: &Operand) -> Result<Vec<f64>, AlertError> {
        let n = self.bars.close.len();
        Ok(match o {
            Operand::Number(x) => vec![*x; n],
            Operand::Series(s) => self.series(s)?.to_vec(),
            Operand::Scaled { factor, series } => {
                self.series(series)?.iter().map(|v| factor * v).collect()
            }
        })
    }

    fn eval(&mut self, e: &Expr) -> Result<Vec<i8>, AlertError> {
        let n = self.bars.close.len();
        Ok(match e {
            Expr::And { args } => {
                let mut out = vec![T; n];
                for a in args {
                    let v = self.eval(a)?;
                    for t in 0..n {
                        out[t] = match (out[t], v[t]) {
                            (F, _) | (_, F) => F,
                            (U, _) | (_, U) => U,
                            _ => T,
                        };
                    }
                }
                out
            }
            Expr::Or { args } => {
                let mut out = vec![F; n];
                for a in args {
                    let v = self.eval(a)?;
                    for t in 0..n {
                        out[t] = match (out[t], v[t]) {
                            (T, _) | (_, T) => T,
                            (U, _) | (_, U) => U,
                            _ => F,
                        };
                    }
                }
                out
            }
            Expr::Not { arg } => self
                .eval(arg)?
                .into_iter()
                .map(|v| match v {
                    T => F,
                    F => T,
                    _ => U,
                })
                .collect(),
            Expr::Sequence { steps, within } => {
                let vals: Vec<Vec<i8>> = steps
                    .iter()
                    .map(|s| self.eval(s))
                    .collect::<Result<_, _>>()?;
                sequence(&vals, *within as usize)
            }
            Expr::Compare { left, cmp, right } => {
                let (l, r) = (self.operand(left)?, self.operand(right)?);
                (0..n)
                    .map(|t| {
                        if l[t].is_finite() && r[t].is_finite() {
                            i8::from(cmp.holds(l[t], r[t]))
                        } else {
                            U
                        }
                    })
                    .collect()
            }
            Expr::Cross { left, above, right } => {
                let (l, r) = (self.operand(left)?, self.operand(right)?);
                (0..n)
                    .map(|t| {
                        if t == 0 {
                            return U;
                        }
                        let vals = [l[t - 1], r[t - 1], l[t], r[t]];
                        if vals.iter().any(|v| !v.is_finite()) {
                            return U;
                        }
                        let crossed = if *above {
                            Cmp::Le.holds(l[t - 1], r[t - 1]) && Cmp::Gt.holds(l[t], r[t])
                        } else {
                            Cmp::Ge.holds(l[t - 1], r[t - 1]) && Cmp::Lt.holds(l[t], r[t])
                        };
                        i8::from(crossed)
                    })
                    .collect()
            }
        })
    }

    fn state(&mut self, e: &Expr, last: usize) -> Result<NodeState, AlertError> {
        let value = match self.eval(e)?[last] {
            T => Some(true),
            F => Some(false),
            _ => None,
        };
        let (op, children): (&'static str, Vec<&Expr>) = match e {
            Expr::And { args } => ("and", args.iter().collect()),
            Expr::Or { args } => ("or", args.iter().collect()),
            Expr::Not { arg } => ("not", vec![arg.as_ref()]),
            Expr::Sequence { steps, .. } => ("sequence", steps.iter().collect()),
            Expr::Compare { .. } => ("compare", vec![]),
            Expr::Cross { .. } => ("cross", vec![]),
        };
        let children = children
            .into_iter()
            .map(|c| self.state(c, last))
            .collect::<Result<_, _>>()?;
        Ok(NodeState {
            op,
            label: e.explain(),
            value,
            children,
        })
    }
}

/// `SEQUENCE(S1..Sk; within w)` per bar: `best[i]` is the latest bar where a chain ending in
/// step `i` started, among chains completed on earlier bars; a later start is always at least
/// as good, so keeping the latest is enough.
fn sequence(steps: &[Vec<i8>], within: usize) -> Vec<i8> {
    let k = steps.len();
    let n = steps.first().map_or(0, Vec::len);
    let mut best: Vec<Option<usize>> = vec![None; k];
    let mut out = vec![F; n];
    for t in 0..n {
        let mut next = best.clone();
        if steps[0][t] == T {
            next[0] = Some(t);
        }
        for i in 1..k {
            if steps[i][t] == T
                && let Some(start) = best[i - 1]
                && t - start <= within
            {
                next[i] = Some(next[i].map_or(start, |s| s.max(start)));
            }
        }
        out[t] = if k == 1 {
            steps[0][t]
        } else if steps[k - 1][t] == T && best[k - 2].is_some_and(|s| t - s <= within) {
            T
        } else if steps[k - 1][t] == U {
            U
        } else {
            F
        };
        // Chains that can no longer finish in time are dropped.
        for slot in &mut next {
            if slot.is_some_and(|s| t + 1 - s > within) {
                *slot = None;
            }
        }
        best = next;
    }
    out
}

/// Evaluates `rule` on `bars`.
pub fn evaluate(
    rule: &AlertRule,
    bars: &AlertBars<'_>,
    trigger: Trigger,
) -> Result<Evaluation, AlertError> {
    let n = bars.close.len();
    let same = [
        bars.ts.len(),
        bars.open.len(),
        bars.high.len(),
        bars.low.len(),
        bars.volume.len(),
    ]
    .iter()
    .all(|l| *l == n)
        && bars.funding.is_none_or(|f| f.len() == n)
        && bars.open_interest.is_none_or(|f| f.len() == n);
    if !same {
        return Err(AlertError::at("bar columns differ in length", 0, 0));
    }
    if [bars.open, bars.high, bars.low, bars.close, bars.volume]
        .iter()
        .any(|c| c.iter().any(|v| !v.is_finite()))
    {
        return Err(AlertError::at(
            "bar prices and volumes must be finite",
            0,
            0,
        ));
    }
    let mut missing = Vec::new();
    for s in &rule.series {
        let absent = match s {
            Series::Funding => bars.funding.is_none(),
            Series::OpenInterest | Series::OiChange { .. } => bars.open_interest.is_none(),
            _ => false,
        };
        if absent && !missing.contains(&s.label()) {
            missing.push(s.label());
        }
    }
    let mut ctx = Ctx {
        bars: *bars,
        cache: HashMap::new(),
    };
    let values = ctx.eval(&rule.expr)?;
    let fired: Vec<usize> = (0..n)
        .filter(|&t| {
            values[t] == T
                && match trigger {
                    Trigger::EveryBar => true,
                    Trigger::Edge => t == 0 || values[t - 1] != T,
                }
        })
        .collect();
    let last = if n > 0 {
        Some(ctx.state(&rule.expr, n - 1)?)
    } else {
        None
    };
    Ok(Evaluation {
        bars: n,
        fires_now: fired.last().is_some_and(|t| *t + 1 == n),
        fired_ts: fired.iter().map(|t| bars.ts[*t]).collect(),
        fired,
        values,
        last,
        missing,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sequence_needs_order_and_window() {
        let a = vec![T, F, F, F, T, F, F, F];
        let b = vec![F, F, T, F, F, F, F, T];
        // A at 0 then B at 2 (2 bars apart); A at 4 then B at 7 (3 apart).
        assert_eq!(
            sequence(&[a.clone(), b.clone()], 3),
            [F, F, T, F, F, F, F, T]
        );
        assert_eq!(
            sequence(&[a.clone(), b.clone()], 2),
            [F, F, T, F, F, F, F, F]
        );
        // B on the same bar as A does not complete a chain started on that bar.
        let same = vec![F, T, F];
        assert_eq!(sequence(&[same.clone(), same], 5), [F, F, F]);
        // Three steps, the latest start wins.
        let s1 = vec![T, F, T, F, F, F];
        let s2 = vec![F, T, F, T, F, F];
        let s3 = vec![F, F, F, F, T, F];
        assert_eq!(
            sequence(&[s1.clone(), s2.clone(), s3.clone()], 2),
            [F, F, F, F, T, F]
        );
        assert_eq!(sequence(&[s1, s2, s3], 1), [F; 6]);
    }
}
