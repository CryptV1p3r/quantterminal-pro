//! Statistics shared by the backtester and the quant validation checks.
//!
//! Conventions match NumPy/SciPy so the Python reference (`scripts/reference/quant_fixtures.py`)
//! pins them: standard deviation uses `ddof = 1`; skewness and kurtosis are the biased
//! moment ratios (`scipy.stats.skew`, `scipy.stats.kurtosis(fisher=False)`), so a normal
//! distribution has kurtosis 3; percentiles interpolate linearly between order statistics
//! (`numpy.percentile`'s default).
//!
//! Transcendental functions (`pow`, `log`, `exp`, ...) come from the `libm` crate on every target,
//! so the native and WebAssembly builds produce bit-identical numbers.

/// Euler–Mascheroni constant.
pub const EULER_GAMMA: f64 = 0.577_215_664_901_532_9;

/// Arithmetic mean; `NaN` for an empty slice.
pub fn mean(x: &[f64]) -> f64 {
    if x.is_empty() {
        return f64::NAN;
    }
    x.iter().sum::<f64>() / x.len() as f64
}

/// Sample standard deviation (`ddof = 1`); `NaN` below two values.
pub fn std_dev(x: &[f64]) -> f64 {
    if x.len() < 2 {
        return f64::NAN;
    }
    let m = mean(x);
    let ss: f64 = x.iter().map(|v| (v - m) * (v - m)).sum();
    (ss / (x.len() - 1) as f64).sqrt()
}

/// Sample variance (`ddof = 1`); `NaN` below two values.
pub fn variance(x: &[f64]) -> f64 {
    let s = std_dev(x);
    s * s
}

fn central_moments(x: &[f64]) -> (f64, f64, f64) {
    let m = mean(x);
    let n = x.len() as f64;
    let (mut m2, mut m3, mut m4) = (0.0, 0.0, 0.0);
    for v in x {
        let d = v - m;
        let d2 = d * d;
        m2 += d2;
        m3 += d2 * d;
        m4 += d2 * d2;
    }
    (m2 / n, m3 / n, m4 / n)
}

/// Biased sample skewness `m3 / m2^1.5`; `NaN` below three values or with zero variance.
pub fn skewness(x: &[f64]) -> f64 {
    if x.len() < 3 {
        return f64::NAN;
    }
    let (m2, m3, _) = central_moments(x);
    if m2 == 0.0 {
        return f64::NAN;
    }
    m3 / libm::pow(m2, 1.5)
}

/// Biased sample kurtosis `m4 / m2^2` (not excess: 3 for a normal distribution); `NaN` below
/// four values or with zero variance.
pub fn kurtosis(x: &[f64]) -> f64 {
    if x.len() < 4 {
        return f64::NAN;
    }
    let (m2, _, m4) = central_moments(x);
    if m2 == 0.0 {
        return f64::NAN;
    }
    m4 / (m2 * m2)
}

/// Per-period Sharpe ratio `mean / std` (risk-free rate already subtracted by the caller);
/// `NaN` below two values or with zero dispersion.
pub fn sharpe(returns: &[f64]) -> f64 {
    let s = std_dev(returns);
    if s.is_nan() || s <= 0.0 {
        return f64::NAN;
    }
    mean(returns) / s
}

/// Per-period Sortino ratio: mean over the downside deviation `sqrt(mean(min(r, 0)^2))`.
/// `NaN` below two values or without losing periods.
pub fn sortino(returns: &[f64]) -> f64 {
    if returns.len() < 2 {
        return f64::NAN;
    }
    let downside =
        (returns.iter().map(|r| r.min(0.0).powi(2)).sum::<f64>() / returns.len() as f64).sqrt();
    if downside.is_nan() || downside <= 0.0 {
        return f64::NAN;
    }
    mean(returns) / downside
}

/// Largest peak-to-trough decline of an equity curve, as a fraction of the peak (`0.25` is a
/// 25 % drawdown). Values must be positive.
pub fn max_drawdown(equity: &[f64]) -> f64 {
    let mut peak = f64::NEG_INFINITY;
    let mut worst = 0.0_f64;
    for &e in equity {
        if e > peak {
            peak = e;
        }
        if peak > 0.0 {
            worst = worst.max(1.0 - e / peak);
        }
    }
    worst
}

/// Linear-interpolation percentile (`q` in `[0, 100]`) of `sorted`, which must be ascending.
/// `NaN` for an empty slice.
pub fn percentile_sorted(sorted: &[f64], q: f64) -> f64 {
    if sorted.is_empty() {
        return f64::NAN;
    }
    let rank = (q / 100.0).clamp(0.0, 1.0) * (sorted.len() - 1) as f64;
    let lo = rank.floor() as usize;
    let hi = rank.ceil() as usize;
    sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo as f64)
}

/// Percentile of unsorted values (see [`percentile_sorted`]). `NaN`s are not allowed.
pub fn percentile(values: &[f64], q: f64) -> f64 {
    let mut sorted = values.to_vec();
    sorted.sort_by(f64::total_cmp);
    percentile_sorted(&sorted, q)
}

/// Standard normal cumulative distribution function, accurate to double precision.
pub fn norm_cdf(x: f64) -> f64 {
    0.5 * libm::erfc(-x / std::f64::consts::SQRT_2)
}

/// Inverse of the standard normal CDF for `p` in `(0, 1)`; `-inf`/`inf` at 0 and 1, `NaN`
/// outside. Acklam's rational approximation refined with two Halley steps on [`norm_cdf`],
/// accurate to about 1e-15.
pub fn norm_ppf(p: f64) -> f64 {
    if p.is_nan() || !(0.0..=1.0).contains(&p) {
        return f64::NAN;
    }
    if p == 0.0 {
        return f64::NEG_INFINITY;
    }
    if p == 1.0 {
        return f64::INFINITY;
    }
    const A: [f64; 6] = [
        -3.969_683_028_665_376e1,
        2.209_460_984_245_205e2,
        -2.759_285_104_469_687e2,
        1.383_577_518_672_69e2,
        -3.066_479_806_614_716e1,
        2.506_628_277_459_239,
    ];
    const B: [f64; 5] = [
        -5.447_609_879_822_406e1,
        1.615_858_368_580_409e2,
        -1.556_989_798_598_866e2,
        6.680_131_188_771_972e1,
        -1.328_068_155_288_572e1,
    ];
    const C: [f64; 6] = [
        -7.784_894_002_430_293e-3,
        -3.223_964_580_411_365e-1,
        -2.400_758_277_161_838,
        -2.549_732_539_343_734,
        4.374_664_141_464_968,
        2.938_163_982_698_783,
    ];
    const D: [f64; 4] = [
        7.784_695_709_041_462e-3,
        3.224_671_290_700_398e-1,
        2.445_134_137_142_996,
        3.754_408_661_907_416,
    ];
    const P_LOW: f64 = 0.024_25;
    let mut x = if p < P_LOW {
        let q = (-2.0 * libm::log(p)).sqrt();
        (((((C[0] * q + C[1]) * q + C[2]) * q + C[3]) * q + C[4]) * q + C[5])
            / ((((D[0] * q + D[1]) * q + D[2]) * q + D[3]) * q + 1.0)
    } else if p <= 1.0 - P_LOW {
        let q = p - 0.5;
        let r = q * q;
        (((((A[0] * r + A[1]) * r + A[2]) * r + A[3]) * r + A[4]) * r + A[5]) * q
            / (((((B[0] * r + B[1]) * r + B[2]) * r + B[3]) * r + B[4]) * r + 1.0)
    } else {
        let q = (-2.0 * libm::log(1.0 - p)).sqrt();
        -(((((C[0] * q + C[1]) * q + C[2]) * q + C[3]) * q + C[4]) * q + C[5])
            / ((((D[0] * q + D[1]) * q + D[2]) * q + D[3]) * q + 1.0)
    };
    for _ in 0..2 {
        // Halley's method on f(x) = Φ(x) − p, computed on the tail that keeps precision.
        let e = if x < 0.0 {
            norm_cdf(x) - p
        } else {
            (1.0 - p) - 0.5 * libm::erfc(x / std::f64::consts::SQRT_2)
        };
        let u = e * (2.0 * std::f64::consts::PI).sqrt() * libm::exp(x * x / 2.0);
        x -= u / (1.0 + x * u / 2.0);
    }
    x
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn moments_match_scipy_conventions() {
        let x = [1.0, 2.0, 3.0, 4.0, 10.0];
        assert!((mean(&x) - 4.0).abs() < 1e-15);
        // numpy.std(x, ddof=1)
        assert!((std_dev(&x) - 3.535_533_905_932_737_6).abs() < 1e-14);
        // scipy.stats.skew(x), scipy.stats.kurtosis(x, fisher=False)
        assert!((skewness(&x) - 1.138_419_957_660_616_7).abs() < 1e-14);
        assert!((kurtosis(&x) - 2.788_000_000_000_000_3).abs() < 1e-12);
    }

    #[test]
    fn normal_distribution_round_trips() {
        assert!((norm_cdf(0.0) - 0.5).abs() < 1e-16);
        assert!((norm_cdf(1.959_963_984_540_054) - 0.975).abs() < 1e-15);
        for p in [1e-12, 1e-6, 0.01, 0.024_25, 0.3, 0.5, 0.8, 0.975, 0.999_999] {
            let x = norm_ppf(p);
            assert!((norm_cdf(x) - p).abs() <= 1e-15 * p.max(1e-3), "p = {p}");
        }
        assert!((norm_ppf(0.975) - 1.959_963_984_540_054).abs() < 1e-13);
        assert_eq!(norm_ppf(0.0), f64::NEG_INFINITY);
        assert!(norm_ppf(1.5).is_nan());
    }

    #[test]
    fn drawdown_and_percentiles() {
        assert!((max_drawdown(&[100.0, 120.0, 90.0, 130.0, 104.0]) - 0.25).abs() < 1e-15);
        assert_eq!(max_drawdown(&[1.0, 2.0, 3.0]), 0.0);
        let v = [5.0, 1.0, 4.0, 2.0, 3.0];
        assert_eq!(percentile(&v, 50.0), 3.0);
        assert!((percentile(&v, 95.0) - 4.8).abs() < 1e-15);
        assert_eq!(percentile(&v, 100.0), 5.0);
    }

    #[test]
    fn ratios_need_dispersion() {
        assert!(sharpe(&[0.01, 0.01, 0.01]).is_nan());
        assert!(sortino(&[0.01, 0.02]).is_nan());
        let r = [0.01, -0.02, 0.03, 0.005];
        assert!((sharpe(&r) - mean(&r) / std_dev(&r)).abs() < 1e-15);
    }
}
