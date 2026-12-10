//! The Deflated Sharpe Ratio (Bailey and López de Prado, "The Deflated Sharpe Ratio:
//! Correcting for Selection Bias, Backtest Overfitting and Non-Normality", 2014).
//!
//! * The **Probabilistic Sharpe Ratio** `PSR(SR*)` is the probability that the true Sharpe
//!   ratio exceeds `SR*`, given the estimate `SR` from `T` returns with skewness `γ3` and
//!   kurtosis `γ4`:
//!   `Φ((SR − SR*) √(T − 1) / √(1 − γ3 SR + (γ4 − 1) / 4 SR²))`.
//! * With `N` trials whose Sharpe ratios have variance `V`, the best of them is expected to
//!   reach `SR* = √V ((1 − γ) Φ⁻¹(1 − 1/N) + γ Φ⁻¹(1 − 1/(N e)))` (γ: Euler–Mascheroni) even
//!   if every trial is worthless.
//! * The **DSR** is `PSR(SR*)`; its p-value is `1 − DSR`.
//!
//! All Sharpe ratios above are per bar. The gate requires both a significant result
//! (`p < 0.05`) and an economically meaningful one: the **deflated Sharpe ratio**, the
//! annualized excess `(SR − SR*) √periods_per_year`, must exceed 1.0.

use serde::{Deserialize, Serialize};

use super::{CheckError, Gate, Result};
use crate::stats::{self, EULER_GAMMA, norm_cdf, norm_ppf};

/// Settings of the DSR check.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct DsrConfig {
    /// Gate: the annualized deflated Sharpe ratio must exceed this.
    pub min_deflated_sharpe: f64,
    /// Gate: the p-value `1 − DSR` must be below this.
    pub max_p_value: f64,
}

impl Default for DsrConfig {
    fn default() -> Self {
        Self {
            min_deflated_sharpe: 1.0,
            max_p_value: 0.05,
        }
    }
}

/// What the DSR check found.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct DsrResult {
    /// Observed Sharpe ratio per bar.
    pub sharpe: f64,
    /// Observed Sharpe ratio, annualized.
    pub sharpe_annualized: f64,
    /// Skewness of the returns.
    pub skewness: f64,
    /// Kurtosis of the returns (3 for normal).
    pub kurtosis: f64,
    /// Number of returns `T`.
    pub observations: usize,
    /// Number of trials `N`.
    pub trials: usize,
    /// Variance of the trials' per-bar Sharpe ratios `V`.
    pub trial_sharpe_variance: f64,
    /// Expected maximum per-bar Sharpe ratio of `N` worthless trials, `SR*`.
    pub expected_max_sharpe: f64,
    /// `(SR − SR*) √periods_per_year`.
    pub deflated_sharpe: f64,
    /// `PSR(SR*)`: probability that the true Sharpe ratio beats `SR*`.
    pub dsr: f64,
    /// `1 − DSR`.
    pub p_value: f64,
    /// `PSR(0)`: probability that the true Sharpe ratio is positive (no deflation).
    pub psr: f64,
    /// Gate on the deflated Sharpe ratio.
    pub min_deflated_sharpe: f64,
    /// Gate on the p-value.
    pub max_p_value: f64,
    /// Whether both gates passed.
    pub passed: bool,
}

impl Gate for DsrResult {
    fn passed(&self) -> bool {
        self.passed
    }
}

/// Probabilistic Sharpe Ratio of a per-bar estimate `sharpe` against `benchmark`.
pub fn probabilistic_sharpe(
    sharpe: f64,
    benchmark: f64,
    observations: usize,
    skewness: f64,
    kurtosis: f64,
) -> f64 {
    let denom = 1.0 - skewness * sharpe + (kurtosis - 1.0) / 4.0 * sharpe * sharpe;
    if denom.is_nan() || denom <= 0.0 || observations < 2 {
        return f64::NAN;
    }
    norm_cdf((sharpe - benchmark) * ((observations - 1) as f64).sqrt() / denom.sqrt())
}

/// Expected maximum Sharpe ratio of `trials` independent worthless strategies whose Sharpe
/// ratios have variance `variance` (zero for a single trial).
pub fn expected_max_sharpe(trials: usize, variance: f64) -> f64 {
    if trials < 2 || variance.is_nan() || variance <= 0.0 {
        return 0.0;
    }
    let n = trials as f64;
    variance.sqrt()
        * ((1.0 - EULER_GAMMA) * norm_ppf(1.0 - 1.0 / n)
            + EULER_GAMMA * norm_ppf(1.0 - 1.0 / (n * std::f64::consts::E)))
}

/// Deflated Sharpe ratio of `returns` (per-bar) selected among `trials` with per-bar Sharpe
/// variance `trial_sharpe_variance`.
pub fn deflated_sharpe(
    returns: &[f64],
    trials: usize,
    trial_sharpe_variance: f64,
    periods_per_year: f64,
    config: &DsrConfig,
) -> Result<DsrResult> {
    if returns.len() < 30 {
        return Err(CheckError::Insufficient(
            "the deflated Sharpe ratio needs at least 30 returns".into(),
        ));
    }
    if trials == 0 {
        return Err(CheckError::InvalidConfig(
            "trials must be at least 1".into(),
        ));
    }
    let sharpe = stats::sharpe(returns);
    let skewness = stats::skewness(returns);
    let kurtosis = stats::kurtosis(returns);
    if !(sharpe.is_finite() && skewness.is_finite() && kurtosis.is_finite()) {
        return Err(CheckError::Insufficient(
            "the returns have no dispersion (the strategy never traded)".into(),
        ));
    }
    let variance = if trial_sharpe_variance.is_finite() {
        trial_sharpe_variance.max(0.0)
    } else {
        0.0
    };
    let sr_star = expected_max_sharpe(trials, variance);
    let observations = returns.len();
    let dsr = probabilistic_sharpe(sharpe, sr_star, observations, skewness, kurtosis);
    let psr = probabilistic_sharpe(sharpe, 0.0, observations, skewness, kurtosis);
    let ann = periods_per_year.sqrt();
    let deflated = (sharpe - sr_star) * ann;
    let p_value = 1.0 - dsr;
    Ok(DsrResult {
        sharpe,
        sharpe_annualized: sharpe * ann,
        skewness,
        kurtosis,
        observations,
        trials,
        trial_sharpe_variance: variance,
        expected_max_sharpe: sr_star,
        deflated_sharpe: deflated,
        dsr,
        p_value,
        psr,
        min_deflated_sharpe: config.min_deflated_sharpe,
        max_p_value: config.max_p_value,
        passed: deflated > config.min_deflated_sharpe && p_value < config.max_p_value,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expected_max_grows_with_trials() {
        assert_eq!(expected_max_sharpe(1, 0.5), 0.0);
        let a = expected_max_sharpe(10, 1.0);
        let b = expected_max_sharpe(1_000, 1.0);
        assert!(b > a && a > 1.0);
        // scipy: sqrt(V) * ((1 - γ) norm.ppf(1 - 1/N) + γ norm.ppf(1 - 1/(N e))).
        assert!((b - 3.255_121_513_652_723).abs() < 1e-12, "{b}");
        assert!((a - 1.574_598_301_345_75).abs() < 1e-12, "{a}");
    }

    #[test]
    fn psr_matches_the_closed_form_for_normal_returns() {
        // Normal returns (skew 0, kurtosis 3): PSR = Φ((SR − SR*) √(T − 1) / √(1 + SR²/2)).
        let (sr, t) = (0.1, 251);
        let expected = norm_cdf(sr * (250.0_f64).sqrt() / (1.0 + sr * sr / 2.0).sqrt());
        assert!((probabilistic_sharpe(sr, 0.0, t, 0.0, 3.0) - expected).abs() < 1e-15);
    }

    #[test]
    fn needs_enough_returns() {
        assert!(deflated_sharpe(&[0.01; 10], 5, 0.1, 252.0, &DsrConfig::default()).is_err());
        assert!(deflated_sharpe(&[0.0; 50], 5, 0.1, 252.0, &DsrConfig::default()).is_err());
    }
}
