//! Author reputation from resolved calls.
//!
//! For the realized R multiples `r_1..r_n` of an author's resolved calls, in resolution order:
//!
//! * `mean_r = Σr / n`;
//! * `sortino = mean_r / sqrt(Σ min(r, 0)² / n)` (`+∞` with no losing call and a positive
//!   mean, `0` with neither);
//! * `calmar = (Σr / years) / max_drawdown_r`, the cumulative R curve's largest fall from a
//!   peak (the curve starts at 0), over `years = max(span, floor_days) / 365.25` where the span
//!   runs from the first entry to the last resolution (`+∞` without a drawdown and a positive
//!   total, `0` otherwise);
//! * each is squashed into `(-1, 1)` with `tanh(x / scale)` and the weighted mean is `raw`;
//! * `skill = raw · n / (n + prior_calls)` shrinks small samples toward neutral;
//! * `decay = 0.5^(max(0, inactive_days − grace_days) / half_life_days)`, where
//!   `inactive_days` counts from the author's last publication or resolution;
//! * `score = 50 + 50 · skill · decay` when `skill > 0`, else `50 + 50 · skill`: earned
//!   reputation fades while an author is inactive, a poor record does not heal by going quiet.

use serde::{Deserialize, Serialize};

use crate::stats;

const DAY_MS: f64 = 86_400_000.0;

/// One resolved call.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResolvedCall {
    /// Entry time, epoch ms.
    pub entry_ts: i64,
    /// Resolution time, epoch ms.
    pub resolution_ts: i64,
    /// Realized R multiple (profit over the initial risk; `0` for a call cancelled unfilled).
    pub r_multiple: f64,
}

/// Weights, scales and time constants of the score.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct ReputationConfig {
    /// Weight of the mean R multiple.
    pub weight_r: f64,
    /// Weight of the Sortino ratio.
    pub weight_sortino: f64,
    /// Weight of the Calmar ratio.
    pub weight_calmar: f64,
    /// Mean R mapped to `tanh(1)`.
    pub scale_r: f64,
    /// Sortino mapped to `tanh(1)`.
    pub scale_sortino: f64,
    /// Calmar mapped to `tanh(1)`.
    pub scale_calmar: f64,
    /// Pseudo-count of neutral calls the record is shrunk toward.
    pub prior_calls: f64,
    /// Inactivity before decay starts, in days.
    pub grace_days: f64,
    /// Half-life of earned reputation once decaying, in days.
    pub half_life_days: f64,
    /// Shortest span the Calmar ratio annualizes over, in days.
    pub calmar_floor_days: f64,
}

impl Default for ReputationConfig {
    fn default() -> Self {
        Self {
            weight_r: 0.4,
            weight_sortino: 0.3,
            weight_calmar: 0.3,
            scale_r: 1.0,
            scale_sortino: 2.0,
            scale_calmar: 5.0,
            prior_calls: 10.0,
            grace_days: 7.0,
            half_life_days: 30.0,
            calmar_floor_days: 90.0,
        }
    }
}

impl ReputationConfig {
    fn check(&self) -> Result<(), String> {
        let w = [self.weight_r, self.weight_sortino, self.weight_calmar];
        if w.iter().any(|v| !(v.is_finite() && *v >= 0.0)) || w.iter().sum::<f64>() <= 0.0 {
            return Err("weights must be non-negative with a positive sum".into());
        }
        let positive = [
            self.scale_r,
            self.scale_sortino,
            self.scale_calmar,
            self.half_life_days,
            self.calmar_floor_days,
        ];
        if positive.iter().any(|v| !(v.is_finite() && *v > 0.0)) {
            return Err("scales, half-life and Calmar floor must be positive".into());
        }
        if !(self.prior_calls.is_finite() && self.prior_calls >= 0.0)
            || !(self.grace_days.is_finite() && self.grace_days >= 0.0)
        {
            return Err("prior_calls and grace_days must be non-negative".into());
        }
        Ok(())
    }
}

/// An author's reputation and its parts.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Reputation {
    /// Score in `[0, 100]`; 50 is neutral.
    pub score: f64,
    /// Resolved calls.
    pub calls: usize,
    /// Mean realized R multiple (`NaN` without calls).
    pub mean_r: f64,
    /// Sum of realized R.
    pub total_r: f64,
    /// Share of calls with positive R.
    pub win_rate: f64,
    /// Sortino ratio of the R series.
    pub sortino: f64,
    /// Calmar ratio of the cumulative R curve.
    pub calmar: f64,
    /// Largest fall of the cumulative R curve.
    pub max_drawdown_r: f64,
    /// Weighted squashed components, in `[-1, 1]`.
    pub raw: f64,
    /// `n / (n + prior_calls)`.
    pub confidence: f64,
    /// Days since the last publication or resolution.
    pub inactive_days: f64,
    /// Multiplier of earned reputation, in `(0, 1]`.
    pub decay: f64,
}

fn squash(x: f64, scale: f64) -> f64 {
    if x.is_nan() {
        0.0
    } else if x == f64::INFINITY {
        1.0
    } else if x == f64::NEG_INFINITY {
        -1.0
    } else {
        libm::tanh(x / scale)
    }
}

/// Scores the resolved `calls` of an author last active at `last_activity_ts`, as of `now_ts`
/// (all epoch ms; see the module documentation for the formula).
pub fn reputation(
    calls: &[ResolvedCall],
    last_activity_ts: i64,
    now_ts: i64,
    config: &ReputationConfig,
) -> Result<Reputation, String> {
    config.check()?;
    for c in calls {
        if !c.r_multiple.is_finite() {
            return Err("R multiples must be finite".into());
        }
        if c.resolution_ts < c.entry_ts {
            return Err("a call resolves before its entry".into());
        }
    }
    let mut ordered = calls.to_vec();
    ordered.sort_by_key(|c| (c.resolution_ts, c.entry_ts));
    let r: Vec<f64> = ordered.iter().map(|c| c.r_multiple).collect();
    let n = r.len();
    let inactive_days = ((now_ts - last_activity_ts) as f64 / DAY_MS).max(0.0);
    let decay = libm::pow(
        0.5,
        (inactive_days - config.grace_days).max(0.0) / config.half_life_days,
    );
    if n == 0 {
        return Ok(Reputation {
            score: 50.0,
            calls: 0,
            mean_r: f64::NAN,
            total_r: 0.0,
            win_rate: f64::NAN,
            sortino: f64::NAN,
            calmar: f64::NAN,
            max_drawdown_r: 0.0,
            raw: 0.0,
            confidence: 0.0,
            inactive_days,
            decay,
        });
    }
    let nf = n as f64;
    let total_r: f64 = r.iter().sum();
    let mean_r = total_r / nf;
    let downside = (r.iter().map(|x| x.min(0.0) * x.min(0.0)).sum::<f64>() / nf).sqrt();
    let sortino = if downside > 0.0 {
        mean_r / downside
    } else if mean_r > 0.0 {
        f64::INFINITY
    } else {
        0.0
    };
    let (mut curve, mut peak, mut max_dd) = (0.0_f64, 0.0_f64, 0.0_f64);
    for x in &r {
        curve += x;
        peak = peak.max(curve);
        max_dd = max_dd.max(peak - curve);
    }
    let first_entry = ordered.iter().map(|c| c.entry_ts).min().unwrap_or(0);
    let last_resolution = ordered.iter().map(|c| c.resolution_ts).max().unwrap_or(0);
    let span_days = (last_resolution - first_entry) as f64 / DAY_MS;
    let years = span_days.max(config.calmar_floor_days) / 365.25;
    let annual_r = total_r / years;
    let calmar = if max_dd > 0.0 {
        annual_r / max_dd
    } else if annual_r > 0.0 {
        f64::INFINITY
    } else {
        0.0
    };
    let weights = config.weight_r + config.weight_sortino + config.weight_calmar;
    let raw = (config.weight_r * squash(mean_r, config.scale_r)
        + config.weight_sortino * squash(sortino, config.scale_sortino)
        + config.weight_calmar * squash(calmar, config.scale_calmar))
        / weights;
    let confidence = nf / (nf + config.prior_calls);
    let skill = raw * confidence;
    let score = if skill > 0.0 {
        50.0 + 50.0 * skill * decay
    } else {
        50.0 + 50.0 * skill
    };
    Ok(Reputation {
        score,
        calls: n,
        mean_r,
        total_r,
        win_rate: r.iter().filter(|x| **x > 0.0).count() as f64 / nf,
        sortino,
        calmar,
        max_drawdown_r: max_dd,
        raw,
        confidence,
        inactive_days,
        decay,
    })
}

/// Each call's contribution to its author's Sharpe ratio of R multiples: the ratio with every
/// call minus the ratio without it (`None` where either is undefined: fewer than two calls
/// left, or no dispersion). `r` is in resolution order.
pub fn sharpe_contributions(r: &[f64]) -> Vec<Option<f64>> {
    let all = stats::sharpe(r);
    (0..r.len())
        .map(|i| {
            let rest: Vec<f64> = r
                .iter()
                .enumerate()
                .filter(|(k, _)| *k != i)
                .map(|(_, v)| *v)
                .collect();
            let without = stats::sharpe(&rest);
            let d = all - without;
            d.is_finite().then_some(d)
        })
        .collect()
}
