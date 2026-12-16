//! The small dense linear algebra the risk module needs (matrices are `Vec<Vec<f64>>`, row
//! major, a few dozen rows at most).

// Index loops mirror the textbook formulas of these small dense matrices.
#![allow(clippy::needless_range_loop)]

/// Sample covariance (`ddof = 1`) of series of equal length, and their means.
pub fn covariance(series: &[Vec<f64>]) -> (Vec<Vec<f64>>, Vec<f64>) {
    let k = series.len();
    let n = series.first().map_or(0, Vec::len);
    let means: Vec<f64> = series
        .iter()
        .map(|s| s.iter().sum::<f64>() / n as f64)
        .collect();
    let mut cov = vec![vec![0.0; k]; k];
    for i in 0..k {
        for j in 0..=i {
            let mut acc = 0.0;
            for t in 0..n {
                acc += (series[i][t] - means[i]) * (series[j][t] - means[j]);
            }
            let v = acc / (n as f64 - 1.0);
            cov[i][j] = v;
            cov[j][i] = v;
        }
    }
    (cov, means)
}

/// Correlation matrix from a covariance matrix (`NaN` where a variance is zero).
pub fn correlation(cov: &[Vec<f64>]) -> Vec<Vec<f64>> {
    let k = cov.len();
    let sd: Vec<f64> = (0..k).map(|i| libm::sqrt(cov[i][i])).collect();
    (0..k)
        .map(|i| {
            (0..k)
                .map(|j| {
                    if i == j {
                        if sd[i] > 0.0 { 1.0 } else { f64::NAN }
                    } else if sd[i] > 0.0 && sd[j] > 0.0 {
                        (cov[i][j] / (sd[i] * sd[j])).clamp(-1.0, 1.0)
                    } else {
                        f64::NAN
                    }
                })
                .collect()
        })
        .collect()
}

/// Lower Cholesky factor of a positive semi-definite matrix. A pivot that is not positive
/// (relative to the largest diagonal entry) is treated as zero and its column left at zero, so
/// a singular covariance (two identical assets) still factors, and `L Lᵀ` reproduces it.
pub fn cholesky(a: &[Vec<f64>]) -> Vec<Vec<f64>> {
    let k = a.len();
    let scale = (0..k).map(|i| a[i][i].abs()).fold(0.0, f64::max);
    let tol = scale * 1e-12;
    let mut l = vec![vec![0.0; k]; k];
    for j in 0..k {
        let mut d = a[j][j];
        for m in 0..j {
            d -= l[j][m] * l[j][m];
        }
        if d <= tol {
            continue;
        }
        let ljj = libm::sqrt(d);
        l[j][j] = ljj;
        for i in j + 1..k {
            let mut s = a[i][j];
            for m in 0..j {
                s -= l[i][m] * l[j][m];
            }
            l[i][j] = s / ljj;
        }
    }
    l
}

/// Solves `A x = b` by Gaussian elimination with partial pivoting; `None` when `A` is
/// singular.
pub fn solve(a: &[Vec<f64>], b: &[f64]) -> Option<Vec<f64>> {
    let n = a.len();
    let mut m: Vec<Vec<f64>> = a
        .iter()
        .zip(b)
        .map(|(row, bi)| {
            let mut r = row.clone();
            r.push(*bi);
            r
        })
        .collect();
    let scale = a
        .iter()
        .flatten()
        .fold(0.0_f64, |acc, v| acc.max(v.abs()))
        .max(f64::MIN_POSITIVE);
    for col in 0..n {
        let pivot = (col..n).max_by(|&i, &j| m[i][col].abs().total_cmp(&m[j][col].abs()))?;
        if m[pivot][col].abs() <= scale * 1e-13 {
            return None;
        }
        m.swap(col, pivot);
        for row in col + 1..n {
            let f = m[row][col] / m[col][col];
            if f != 0.0 {
                for c in col..=n {
                    m[row][c] -= f * m[col][c];
                }
            }
        }
    }
    let mut x = vec![0.0; n];
    for row in (0..n).rev() {
        let mut s = m[row][n];
        for c in row + 1..n {
            s -= m[row][c] * x[c];
        }
        x[row] = s / m[row][row];
    }
    Some(x)
}

/// Ordinary least squares of `y` on an intercept and `xs` (each a series as long as `y`):
/// `(intercept, coefficients, residuals)`; `None` when the regressors are collinear.
pub fn ols(y: &[f64], xs: &[&[f64]]) -> Option<(f64, Vec<f64>, Vec<f64>)> {
    let n = y.len();
    let k = xs.len() + 1;
    let col = |j: usize, t: usize| if j == 0 { 1.0 } else { xs[j - 1][t] };
    let mut xtx = vec![vec![0.0; k]; k];
    let mut xty = vec![0.0; k];
    for t in 0..n {
        for i in 0..k {
            xty[i] += col(i, t) * y[t];
            for j in 0..=i {
                xtx[i][j] += col(i, t) * col(j, t);
            }
        }
    }
    for i in 0..k {
        for j in 0..i {
            xtx[j][i] = xtx[i][j];
        }
    }
    let beta = solve(&xtx, &xty)?;
    let resid = (0..n)
        .map(|t| y[t] - (0..k).map(|j| beta[j] * col(j, t)).sum::<f64>())
        .collect();
    Some((beta[0], beta[1..].to_vec(), resid))
}

/// `A x`.
pub fn mat_vec(a: &[Vec<f64>], x: &[f64]) -> Vec<f64> {
    a.iter()
        .map(|row| row.iter().zip(x).map(|(a, b)| a * b).sum())
        .collect()
}

/// `x · y`.
pub fn dot(x: &[f64], y: &[f64]) -> f64 {
    x.iter().zip(y).map(|(a, b)| a * b).sum()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cholesky_reproduces_singular_matrices() {
        let a = vec![
            vec![4.0, 2.0, 4.0],
            vec![2.0, 2.0, 2.0],
            vec![4.0, 2.0, 4.0],
        ];
        let l = cholesky(&a);
        for i in 0..3 {
            for j in 0..3 {
                let v: f64 = (0..3).map(|m| l[i][m] * l[j][m]).sum();
                assert!((v - a[i][j]).abs() < 1e-12, "{i},{j}: {v}");
            }
        }
        assert_eq!(l[2][2], 0.0);
    }

    #[test]
    fn solves_and_regresses() {
        let x = solve(&[vec![0.0, 2.0], vec![3.0, 1.0]], &[4.0, 5.0]).unwrap();
        assert!((x[0] - 1.0).abs() < 1e-15 && (x[1] - 2.0).abs() < 1e-15);
        assert!(solve(&[vec![1.0, 2.0], vec![2.0, 4.0]], &[1.0, 2.0]).is_none());
        let f = [0.1, -0.2, 0.3, 0.05, -0.1];
        let y: Vec<f64> = f.iter().map(|v| 0.5 + 2.0 * v).collect();
        let (a, b, e) = ols(&y, &[&f]).unwrap();
        assert!((a - 0.5).abs() < 1e-12 && (b[0] - 2.0).abs() < 1e-12);
        assert!(e.iter().all(|r| r.abs() < 1e-12));
    }
}
