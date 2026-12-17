//! Walk-forward analysis.
//!
//! The bars are split into `windows` consecutive in-sample/out-of-sample pairs. In each window
//! the trial with the best in-sample Sharpe ratio is selected and then traded on the following
//! out-of-sample stretch; the out-of-sample stretches never overlap and together cover the most
//! recent bars. Rolling windows (the default) keep a fixed in-sample length; anchored windows
//! grow from the first bar.
//!
//! **Walk-forward efficiency** (Pardo) compares what the selected parameters earned out of
//! sample with what they earned in sample, both annualized:
//! `WFE = Σ annualized OOS return / Σ annualized IS return` over the windows. It is undefined
//! (and the check fails) when the in-sample returns are not positive.
//!
//! Trials are evaluated on their full-history return series, sliced to each window, so every
//! window starts with indicators already warmed up and with the position the parameters held
//! at that point, which is what switching parameters at the window boundary would trade.

use serde::{Deserialize, Serialize};

use super::{CheckError, Gate, Result, sharpe_or_zero};
use crate::stats;

/// Settings of the walk-forward check.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct WfaConfig {
    /// Number of in-sample/out-of-sample windows.
    pub windows: usize,
    /// In-sample length as a multiple of the out-of-sample length.
    pub in_sample_ratio: f64,
    /// Grow the in-sample period from the first bar instead of rolling it.
    pub anchored: bool,
    /// Gate: walk-forward efficiency must exceed this.
    pub min_efficiency: f64,
}

impl Default for WfaConfig {
    fn default() -> Self {
        Self {
            windows: 6,
            in_sample_ratio: 4.0,
            anchored: false,
            min_efficiency: 0.6,
        }
    }
}

/// One in-sample/out-of-sample pair.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WfaWindow {
    /// First in-sample bar.
    pub is_start: usize,
    /// One past the last in-sample bar (= first out-of-sample bar).
    pub is_end: usize,
    /// One past the last out-of-sample bar.
    pub oos_end: usize,
    /// Index of the selected trial.
    pub trial: usize,
    /// In-sample Sharpe ratio (annualized) of the selected trial.
    pub is_sharpe: f64,
    /// Out-of-sample Sharpe ratio (annualized).
    pub oos_sharpe: f64,
    /// In-sample mean return, annualized.
    pub is_return: f64,
    /// Out-of-sample mean return, annualized.
    pub oos_return: f64,
}

/// What the walk-forward check found.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WfaResult {
    /// The windows in time order.
    pub windows: Vec<WfaWindow>,
    /// Walk-forward efficiency.
    pub efficiency: f64,
    /// Threshold it was held to.
    pub min_efficiency: f64,
    /// Share of windows with a positive out-of-sample return.
    pub profitable_windows: f64,
    /// Annualized Sharpe ratio of the stitched out-of-sample returns.
    pub oos_sharpe: f64,
    /// Compounded return of the stitched out-of-sample returns.
    pub oos_total_return: f64,
    /// Whether `efficiency > min_efficiency`.
    pub passed: bool,
}

impl Gate for WfaResult {
    fn passed(&self) -> bool {
        self.passed
    }
}

/// Runs walk-forward selection over `trials[n][t]` (per-bar returns of each trial).
pub fn walk_forward(
    trials: &[Vec<f64>],
    periods_per_year: f64,
    config: &WfaConfig,
) -> Result<WfaResult> {
    if config.windows == 0 || config.in_sample_ratio.is_nan() || config.in_sample_ratio <= 0.0 {
        return Err(CheckError::InvalidConfig(
            "windows must be positive and in_sample_ratio above zero".into(),
        ));
    }
    let Some(t) = trials.first().map(Vec::len) else {
        return Err(CheckError::Insufficient(
            "walk-forward analysis needs trials".into(),
        ));
    };
    if trials.iter().any(|r| r.len() != t) {
        return Err(CheckError::InvalidConfig(
            "trial series differ in length".into(),
        ));
    }
    let k = config.windows;
    let oos = (t as f64 / (config.in_sample_ratio + k as f64)).floor() as usize;
    let is_len = (config.in_sample_ratio * oos as f64).floor() as usize;
    if oos < 5 || is_len < 10 {
        return Err(CheckError::Insufficient(format!(
            "{t} bars are too few for {k} windows (each out-of-sample stretch needs 5 bars)"
        )));
    }
    let offset = t - (is_len + k * oos);
    let mut windows = Vec::with_capacity(k);
    let mut stitched = Vec::with_capacity(k * oos);
    for w in 0..k {
        let is_end = offset + is_len + w * oos;
        let is_start = if config.anchored {
            offset
        } else {
            is_end - is_len
        };
        let oos_end = is_end + oos;
        let mut best = 0;
        let mut best_sharpe = f64::NEG_INFINITY;
        for (n, r) in trials.iter().enumerate() {
            let s = sharpe_or_zero(&r[is_start..is_end]);
            if s > best_sharpe {
                best_sharpe = s;
                best = n;
            }
        }
        let r = &trials[best];
        let (is_r, oos_r) = (&r[is_start..is_end], &r[is_end..oos_end]);
        stitched.extend_from_slice(oos_r);
        let ann = periods_per_year.sqrt();
        windows.push(WfaWindow {
            is_start,
            is_end,
            oos_end,
            trial: best,
            is_sharpe: sharpe_or_zero(is_r) * ann,
            oos_sharpe: sharpe_or_zero(oos_r) * ann,
            is_return: stats::mean(is_r) * periods_per_year,
            oos_return: stats::mean(oos_r) * periods_per_year,
        });
    }
    let is_sum: f64 = windows.iter().map(|w| w.is_return).sum();
    let oos_sum: f64 = windows.iter().map(|w| w.oos_return).sum();
    let efficiency = if is_sum > 0.0 {
        oos_sum / is_sum
    } else {
        f64::NAN
    };
    let profitable = windows.iter().filter(|w| w.oos_return > 0.0).count() as f64 / k as f64;
    let oos_total_return = stitched.iter().fold(1.0, |e, r| e * (1.0 + r)) - 1.0;
    Ok(WfaResult {
        oos_sharpe: sharpe_or_zero(&stitched) * periods_per_year.sqrt(),
        oos_total_return,
        windows,
        efficiency,
        min_efficiency: config.min_efficiency,
        profitable_windows: profitable,
        passed: efficiency > config.min_efficiency,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_tile_the_most_recent_bars() {
        let trials = vec![vec![0.001; 1_003], vec![0.0; 1_003]];
        let result = walk_forward(&trials, 252.0, &WfaConfig::default()).unwrap();
        // 1003 / (4 + 6) -> 100-bar OOS, 400-bar IS, 3 leading bars unused.
        let w = &result.windows;
        assert_eq!((w[0].is_start, w[0].is_end, w[0].oos_end), (3, 403, 503));
        assert_eq!(w[5].oos_end, 1_003);
        assert!(w.windows(2).all(|p| p[0].oos_end == p[1].is_end));
        // A constant return has no dispersion: Sharpe counts as zero for both, the first wins.
        assert_eq!(w[0].trial, 0);
        assert!((result.efficiency - 1.0).abs() < 1e-12);
        assert!(result.passed);
    }

    #[test]
    fn anchored_windows_start_at_the_first_used_bar() {
        let trials = vec![vec![0.001; 1_000]];
        let config = WfaConfig {
            anchored: true,
            ..WfaConfig::default()
        };
        let result = walk_forward(&trials, 252.0, &config).unwrap();
        assert!(result.windows.iter().all(|w| w.is_start == 0));
    }

    #[test]
    fn decaying_edge_has_low_efficiency() {
        // Returns shrink linearly over time, so each out-of-sample stretch earns less than
        // the in-sample stretch before it.
        let r: Vec<f64> = (0..2_000)
            .map(|i| 0.002 * (1.0 - i as f64 / 2_000.0) * if i % 3 == 0 { -0.5 } else { 1.0 })
            .collect();
        let result = walk_forward(&[r], 252.0, &WfaConfig::default()).unwrap();
        assert!(result.efficiency < 1.0);
        assert!(walk_forward(&[vec![0.0; 40]], 252.0, &WfaConfig::default()).is_err());
    }
}
