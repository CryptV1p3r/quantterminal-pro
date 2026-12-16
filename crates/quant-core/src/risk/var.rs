//! Value at risk and expected shortfall (see the module documentation of [`super`]).

use serde::Serialize;

use super::RiskConfig;
use super::linalg::{cholesky, dot, mat_vec};
use crate::rng::Xoshiro256;
use crate::stats;

/// A holding's share of the parametric VaR.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ComponentVar {
    /// Component VaR in currency.
    pub component: f64,
    /// Its share of the parametric VaR before the mean term.
    pub share: f64,
    /// Change of that VaR per unit of extra exposure (`z √h (Σx)_i / σ_p`).
    pub marginal: f64,
}

/// VaR and ES at one confidence level.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct VarResult {
    /// Confidence level.
    pub confidence: f64,
    /// Parametric VaR.
    pub parametric_var: f64,
    /// Parametric expected shortfall.
    pub parametric_es: f64,
    /// Historical VaR.
    pub historical_var: f64,
    /// Historical expected shortfall.
    pub historical_es: f64,
    /// Monte Carlo VaR.
    pub monte_carlo_var: f64,
    /// Monte Carlo expected shortfall.
    pub monte_carlo_es: f64,
    /// Parametric components, per holding.
    pub components: Vec<ComponentVar>,
}

/// `(VaR, ES)` of P&L outcomes: minus the `1 − α` quantile, and minus the mean of the outcomes
/// at or below it.
pub fn empirical(pnl: &[f64], alpha: f64) -> (f64, f64) {
    let mut sorted = pnl.to_vec();
    sorted.sort_by(f64::total_cmp);
    let q = stats::percentile_sorted(&sorted, (1.0 - alpha) * 100.0);
    let tail: Vec<f64> = sorted.iter().copied().filter(|v| *v <= q).collect();
    let es = -tail.iter().sum::<f64>() / tail.len() as f64;
    (-q, es)
}

/// Simulated one-horizon P&L: `x · (μ h + √h L z)` per path.
pub fn simulate(x: &[f64], means: &[f64], cov: &[Vec<f64>], config: &RiskConfig) -> Vec<f64> {
    let k = x.len();
    let l = cholesky(cov);
    let h = config.horizon_days;
    let sqrt_h = libm::sqrt(h);
    // P&L = x·μ h + √h (Lᵀx)·z.
    let lt_x: Vec<f64> = (0..k)
        .map(|j| (0..k).map(|i| l[i][j] * x[i]).sum())
        .collect();
    let drift = dot(x, means) * h;
    let mut z = vec![0.0; k + 1];
    (0..config.mc_paths)
        .map(|p| {
            let mut rng = Xoshiro256::stream(config.seed, p as u64);
            let mut i = 0;
            while i < k {
                let u1 = 1.0 - rng.unit();
                let u2 = rng.unit();
                let r = libm::sqrt(-2.0 * libm::log(u1));
                let angle = 2.0 * std::f64::consts::PI * u2;
                z[i] = r * libm::cos(angle);
                z[i + 1] = r * libm::sin(angle);
                i += 2;
            }
            drift + sqrt_h * dot(&lt_x, &z[..k])
        })
        .collect()
}

/// VaR and ES at every configured confidence level.
pub fn var_results(
    x: &[f64],
    means: &[f64],
    cov: &[Vec<f64>],
    pnl: &[f64],
    config: &RiskConfig,
) -> Vec<VarResult> {
    let h = config.horizon_days;
    let sqrt_h = libm::sqrt(h);
    let sigma_x = mat_vec(cov, x);
    let sigma_p = libm::sqrt(dot(x, &sigma_x).max(0.0));
    let mu_p = dot(x, means);
    let simulated = simulate(x, means, cov, config);
    config
        .confidence
        .iter()
        .map(|&alpha| {
            let z = stats::norm_ppf(alpha);
            let pdf = libm::exp(-0.5 * z * z) / libm::sqrt(2.0 * std::f64::consts::PI);
            let (hv, hes) = empirical(pnl, alpha);
            let (mv, mes) = empirical(&simulated, alpha);
            let total = z * sigma_p * sqrt_h;
            let components = x
                .iter()
                .zip(&sigma_x)
                .map(|(xi, sx)| {
                    let (component, marginal) = if sigma_p > 0.0 {
                        (z * sqrt_h * xi * sx / sigma_p, z * sqrt_h * sx / sigma_p)
                    } else {
                        (0.0, 0.0)
                    };
                    ComponentVar {
                        component,
                        share: if total > 0.0 {
                            component / total
                        } else {
                            f64::NAN
                        },
                        marginal,
                    }
                })
                .collect();
            VarResult {
                confidence: alpha,
                parametric_var: total - mu_p * h,
                parametric_es: sigma_p * sqrt_h * pdf / (1.0 - alpha) - mu_p * h,
                historical_var: hv * sqrt_h,
                historical_es: hes * sqrt_h,
                monte_carlo_var: mv,
                monte_carlo_es: mes,
                components,
            }
        })
        .collect()
}
