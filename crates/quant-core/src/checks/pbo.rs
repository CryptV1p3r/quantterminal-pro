//! Probability of Backtest Overfitting by Combinatorially Symmetric Cross-Validation
//! (Bailey, Borwein, López de Prado and Zhu, "The Probability of Backtest Overfitting", 2014).
//!
//! The `T x N` matrix of per-bar returns of `N` trials is cut into `S` contiguous blocks of
//! equal length (the oldest `T mod S` bars are dropped). For every way of choosing `S / 2`
//! blocks as the in-sample set (the rest is out-of-sample):
//!
//! 1. the trial with the best in-sample Sharpe ratio is selected;
//! 2. its out-of-sample Sharpe ratio is ranked among all trials (average rank on ties),
//!    `ω = rank / (N + 1)`, and its logit `λ = ln(ω / (1 − ω))` is recorded.
//!
//! PBO is the share of combinations with `λ ≤ 0`: how often the in-sample winner is at or
//! below the out-of-sample median. Sharpe ratios are `mean / std` (ddof = 1) of the rows in
//! the set; a trial without dispersion there counts as zero.

use serde::{Deserialize, Serialize};

use super::{CheckError, Gate, Result, map_indices};

/// Settings of the PBO check.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct PboConfig {
    /// Number of blocks `S` (even, at least 4). 16 gives 12,870 combinations.
    pub partitions: usize,
    /// Gate: PBO must be below this.
    pub max_pbo: f64,
}

impl Default for PboConfig {
    fn default() -> Self {
        Self {
            partitions: 16,
            max_pbo: 0.25,
        }
    }
}

/// Count of logits in one histogram bin `[lo, hi)`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct LogitBin {
    /// Lower edge.
    pub lo: f64,
    /// Upper edge.
    pub hi: f64,
    /// Combinations whose logit falls in the bin.
    pub count: usize,
}

/// What the PBO check found.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PboResult {
    /// Probability of backtest overfitting.
    pub pbo: f64,
    /// Threshold it was held to.
    pub max_pbo: f64,
    /// Number of trials `N`.
    pub trials: usize,
    /// Number of blocks `S`.
    pub partitions: usize,
    /// Bars per block.
    pub block_bars: usize,
    /// Number of in-sample/out-of-sample splits evaluated, `C(S, S/2)`.
    pub combinations: usize,
    /// Median logit `λ`.
    pub median_logit: f64,
    /// Share of splits in which the selected trial lost money out of sample (Sharpe < 0).
    pub probability_of_loss: f64,
    /// Slope of out-of-sample on in-sample Sharpe of the selected trial across splits
    /// (performance degradation; negative means in-sample success predicts nothing).
    pub degradation_slope: f64,
    /// Histogram of the logits.
    pub logits: Vec<LogitBin>,
    /// Whether `pbo < max_pbo`.
    pub passed: bool,
}

impl Gate for PboResult {
    fn passed(&self) -> bool {
        self.passed
    }
}

/// Per-block sums used to get the Sharpe ratio of any union of blocks in O(blocks).
struct BlockSums {
    sum: Vec<f64>,
    sum_sq: Vec<f64>,
}

fn sharpe_of(blocks: &BlockSums, chosen: &[usize], block_bars: usize) -> f64 {
    let (mut s, mut ss) = (0.0, 0.0);
    for &b in chosen {
        s += blocks.sum[b];
        ss += blocks.sum_sq[b];
    }
    let n = (chosen.len() * block_bars) as f64;
    let mean = s / n;
    let var = (ss - s * s / n) / (n - 1.0);
    if var > 1e-30 && mean.is_finite() {
        mean / var.sqrt()
    } else {
        0.0
    }
}

/// All `k`-subsets of `0..n`, in lexicographic order.
pub(crate) fn combinations(n: usize, k: usize) -> Vec<Vec<usize>> {
    let mut out = Vec::new();
    if k > n {
        return out;
    }
    let mut idx: Vec<usize> = (0..k).collect();
    loop {
        out.push(idx.clone());
        // The rightmost position that can still move right.
        let mut i = k;
        while i > 0 && idx[i - 1] == i - 1 + n - k {
            i -= 1;
        }
        if i == 0 {
            return out;
        }
        idx[i - 1] += 1;
        for j in i..k {
            idx[j] = idx[j - 1] + 1;
        }
    }
}

/// Runs CSCV on `trials[n][t]` (each inner vector is one trial's return series; all the same
/// length).
pub fn pbo(trials: &[Vec<f64>], config: &PboConfig) -> Result<PboResult> {
    let s = config.partitions;
    if s < 4 || s % 2 != 0 || s > 24 {
        return Err(CheckError::InvalidConfig(
            "partitions must be even and between 4 and 24".into(),
        ));
    }
    let n = trials.len();
    if n < 2 {
        return Err(CheckError::Insufficient(
            "PBO needs at least two trials".into(),
        ));
    }
    let t = trials[0].len();
    if trials.iter().any(|r| r.len() != t) {
        return Err(CheckError::InvalidConfig(
            "trial series differ in length".into(),
        ));
    }
    let block_bars = t / s;
    if block_bars < 2 {
        return Err(CheckError::Insufficient(format!(
            "{t} bars cannot fill {s} blocks of at least two bars"
        )));
    }
    let skip = t - block_bars * s;
    let sums: Vec<BlockSums> = trials
        .iter()
        .map(|r| {
            let mut sum = vec![0.0; s];
            let mut sum_sq = vec![0.0; s];
            for b in 0..s {
                for v in &r[skip + b * block_bars..skip + (b + 1) * block_bars] {
                    sum[b] += v;
                    sum_sq[b] += v * v;
                }
            }
            BlockSums { sum, sum_sq }
        })
        .collect();
    let splits = combinations(s, s / 2);
    let outcomes: Vec<(f64, f64, f64)> = map_indices(splits.len(), |c| {
        let is = &splits[c];
        let oos: Vec<usize> = (0..s).filter(|b| !is.contains(b)).collect();
        let mut best = 0;
        let mut best_is = f64::NEG_INFINITY;
        for (k, trial) in sums.iter().enumerate() {
            let sr = sharpe_of(trial, is, block_bars);
            if sr > best_is {
                best_is = sr;
                best = k;
            }
        }
        let oos_sr: Vec<f64> = sums
            .iter()
            .map(|trial| sharpe_of(trial, &oos, block_bars))
            .collect();
        let selected = oos_sr[best];
        let below = oos_sr.iter().filter(|v| **v < selected).count() as f64;
        let equal = oos_sr.iter().filter(|v| **v == selected).count() as f64;
        let rank = below + (equal + 1.0) / 2.0;
        let omega = rank / (n as f64 + 1.0);
        (libm::log(omega / (1.0 - omega)), best_is, selected)
    });
    let combos = outcomes.len() as f64;
    let mut logits: Vec<f64> = outcomes.iter().map(|o| o.0).collect();
    let pbo = logits.iter().filter(|l| **l <= 0.0).count() as f64 / combos;
    let loss = outcomes.iter().filter(|o| o.2 < 0.0).count() as f64 / combos;
    let xs: Vec<f64> = outcomes.iter().map(|o| o.1).collect();
    let ys: Vec<f64> = outcomes.iter().map(|o| o.2).collect();
    logits.sort_by(f64::total_cmp);
    Ok(PboResult {
        pbo,
        max_pbo: config.max_pbo,
        trials: n,
        partitions: s,
        block_bars,
        combinations: outcomes.len(),
        median_logit: crate::stats::percentile_sorted(&logits, 50.0),
        probability_of_loss: loss,
        degradation_slope: slope(&xs, &ys),
        logits: histogram(&logits, 20),
        passed: pbo < config.max_pbo,
    })
}

fn slope(x: &[f64], y: &[f64]) -> f64 {
    let mx = crate::stats::mean(x);
    let my = crate::stats::mean(y);
    let (mut sxy, mut sxx) = (0.0, 0.0);
    for (a, b) in x.iter().zip(y) {
        sxy += (a - mx) * (b - my);
        sxx += (a - mx) * (a - mx);
    }
    if sxx > 0.0 { sxy / sxx } else { f64::NAN }
}

fn histogram(sorted: &[f64], bins: usize) -> Vec<LogitBin> {
    let (lo, hi) = (sorted[0], sorted[sorted.len() - 1]);
    if hi.is_nan() || lo.is_nan() || hi <= lo {
        return vec![LogitBin {
            lo,
            hi,
            count: sorted.len(),
        }];
    }
    let width = (hi - lo) / bins as f64;
    let mut out: Vec<LogitBin> = (0..bins)
        .map(|b| LogitBin {
            lo: lo + b as f64 * width,
            hi: lo + (b + 1) as f64 * width,
            count: 0,
        })
        .collect();
    for v in sorted {
        let b = (((v - lo) / width) as usize).min(bins - 1);
        out[b].count += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rng::Xoshiro256;

    #[test]
    fn enumerates_combinations() {
        let c = combinations(4, 2);
        assert_eq!(
            c,
            vec![
                vec![0, 1],
                vec![0, 2],
                vec![0, 3],
                vec![1, 2],
                vec![1, 3],
                vec![2, 3]
            ]
        );
        assert_eq!(combinations(16, 8).len(), 12_870);
    }

    fn noise(trials: usize, t: usize, seed: u64) -> Vec<Vec<f64>> {
        (0..trials)
            .map(|k| {
                let mut rng = Xoshiro256::stream(seed, k as u64);
                (0..t).map(|_| rng.unit() - 0.5).collect()
            })
            .collect()
    }

    #[test]
    fn pure_noise_is_overfit_about_half_the_time() {
        let result = pbo(&noise(40, 1_600, 11), &PboConfig::default()).unwrap();
        assert_eq!(result.combinations, 12_870);
        assert!(!result.passed, "pbo = {}", result.pbo);
        // One realization varies widely (the splits share data); the mean over many is 1/2.
        let config = PboConfig {
            partitions: 10,
            ..PboConfig::default()
        };
        let mean = (0..40)
            .map(|seed| pbo(&noise(20, 400, 100 + seed), &config).unwrap().pbo)
            .sum::<f64>()
            / 40.0;
        assert!((0.4..0.6).contains(&mean), "mean pbo = {mean}");
    }

    #[test]
    fn a_genuinely_better_trial_is_not_overfit() {
        let mut trials = noise(20, 1_600, 5);
        for v in &mut trials[7] {
            *v += 0.2;
        }
        let result = pbo(&trials, &PboConfig::default()).unwrap();
        assert_eq!(result.pbo, 0.0);
        assert!(result.passed);
        assert!(result.median_logit > 2.0);
    }

    #[test]
    fn rejects_bad_settings() {
        let trials = noise(3, 100, 1);
        let odd = PboConfig {
            partitions: 5,
            ..PboConfig::default()
        };
        assert!(pbo(&trials, &odd).is_err());
        assert!(pbo(&trials[..1], &PboConfig::default()).is_err());
        assert!(pbo(&noise(3, 20, 1), &PboConfig::default()).is_err());
    }
}
