//! Nearby-parameter sensitivity surface.
//!
//! Every parameter of the live set is moved by each relative step (default ±10 % and ±20 %);
//! integer parameters are rounded and steps that round back to the same value are skipped. With
//! up to `max_points` combinations the full grid of joint moves is evaluated, otherwise each
//! parameter is moved alone. Combinations that break the strategy's constraints are skipped.
//!
//! The metric is the annualized Sharpe ratio. A neighbour that loses more than `max_drop` of
//! the live set's Sharpe ratio (a *cliff edge*) fails the check, as does a live set that is not
//! profitable to begin with: a strategy whose result hangs on one exact parameter value is
//! fitted to noise.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::ParamSpace;
use super::{CheckError, Gate, Result, map_indices};
use crate::backtest::ParamSet;
#[cfg(test)]
use crate::backtest::StrategySpec;

/// Settings of the sensitivity check.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct SensitivityConfig {
    /// Relative moves applied to each parameter (0 is implied).
    pub steps: Vec<f64>,
    /// Gate: no neighbour may lose more than this share of the live Sharpe ratio.
    pub max_drop: f64,
    /// Evaluate the full joint grid up to this many points, else one parameter at a time.
    pub max_points: usize,
}

impl Default for SensitivityConfig {
    fn default() -> Self {
        Self {
            steps: vec![-0.2, -0.1, 0.1, 0.2],
            max_drop: 0.4,
            max_points: 3_125,
        }
    }
}

/// One evaluated neighbour.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SensitivityPoint {
    /// Relative move of each parameter (0 for unmoved).
    pub moves: BTreeMap<String, f64>,
    /// The parameter values.
    pub params: ParamSet,
    /// Annualized Sharpe ratio (`NaN` if the strategy never traded).
    pub sharpe: f64,
    /// Net return.
    pub total_return: f64,
    /// Share of the live Sharpe ratio lost (negative when better).
    pub drop: f64,
}

/// What the sensitivity check found.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SensitivityResult {
    /// `grid` (joint moves) or `axial` (one parameter at a time).
    pub mode: &'static str,
    /// Annualized Sharpe ratio of the live parameters.
    pub base_sharpe: f64,
    /// Every neighbour evaluated.
    pub points: Vec<SensitivityPoint>,
    /// Largest share of Sharpe lost.
    pub worst_drop: f64,
    /// Threshold it was held to.
    pub max_drop: f64,
    /// Whether no neighbour lost more than `max_drop` and the base is profitable.
    pub passed: bool,
}

impl Gate for SensitivityResult {
    fn passed(&self) -> bool {
        self.passed
    }
}

fn moved(value: f64, step: f64, integer: bool) -> f64 {
    let v = value * (1.0 + step);
    if integer { v.round() } else { v }
}

/// A perturbed parameter set: the relative move of each parameter, and the set itself.
pub type Neighbour = (BTreeMap<String, f64>, ParamSet);

/// The neighbour parameter sets of `base` (without `base` itself) and the mode used.
pub fn neighbours(
    spec: &(impl ParamSpace + ?Sized),
    base: &ParamSet,
    config: &SensitivityConfig,
) -> (Vec<Neighbour>, &'static str) {
    let mut steps = vec![0.0];
    steps.extend(config.steps.iter().copied().filter(|s| *s != 0.0));
    let defs = spec.param_defs();
    let names: Vec<&String> = defs.keys().collect();
    // Per parameter: the distinct (move, value) pairs.
    let axes: Vec<Vec<(f64, f64)>> = names
        .iter()
        .map(|name| {
            let def = defs[*name];
            let value = base[*name];
            let mut out: Vec<(f64, f64)> = Vec::new();
            for &s in &steps {
                let v = moved(value, s, def.integer);
                if out.iter().all(|(_, existing)| *existing != v)
                    && (!def.integer || v >= 1.0 || value < 1.0)
                {
                    out.push((s, v));
                }
            }
            out
        })
        .collect();
    let joint: usize = axes.iter().map(Vec::len).product();
    let mut points = Vec::new();
    let mode = if joint <= config.max_points {
        "grid"
    } else {
        "axial"
    };
    if mode == "grid" {
        let mut combos: Vec<Vec<(f64, f64)>> = vec![Vec::new()];
        for axis in &axes {
            let mut next = Vec::new();
            for c in &combos {
                for pair in axis {
                    let mut c2 = c.clone();
                    c2.push(*pair);
                    next.push(c2);
                }
            }
            combos = next;
        }
        for combo in combos {
            if combo.iter().all(|(s, _)| *s == 0.0) {
                continue;
            }
            let mut moves = BTreeMap::new();
            let mut params = base.clone();
            for (name, (s, v)) in names.iter().zip(combo) {
                moves.insert((*name).clone(), s);
                params.insert((*name).clone(), v);
            }
            points.push((moves, params));
        }
    } else {
        for (k, axis) in axes.iter().enumerate() {
            for &(s, v) in axis.iter().filter(|(s, _)| *s != 0.0) {
                let mut moves: BTreeMap<String, f64> =
                    names.iter().map(|n| ((*n).clone(), 0.0)).collect();
                moves.insert(names[k].clone(), s);
                let mut params = base.clone();
                params.insert(names[k].clone(), v);
                points.push((moves, params));
            }
        }
    }
    points.retain(|(_, p)| spec.grid_is_valid(p));
    (points, mode)
}

/// Evaluates the neighbours of `base` with `run`, which returns `(sharpe, total_return)` or an
/// error when the parameters cannot be computed (a neighbour that cannot run counts as a
/// total loss).
pub fn sensitivity<F>(
    spec: &(impl ParamSpace + ?Sized),
    base: &ParamSet,
    base_metrics: (f64, f64),
    config: &SensitivityConfig,
    run: F,
) -> Result<SensitivityResult>
where
    F: Fn(&ParamSet) -> Option<(f64, f64)> + Sync + Send,
{
    if config.max_drop.is_nan() || config.max_drop <= 0.0 {
        return Err(CheckError::InvalidConfig(
            "max_drop must be positive".into(),
        ));
    }
    if spec.param_defs().is_empty() {
        return Err(CheckError::Insufficient(
            "the strategy has no parameters to perturb".into(),
        ));
    }
    let (candidates, mode) = neighbours(spec, base, config);
    if candidates.is_empty() {
        return Err(CheckError::Insufficient(
            "no valid neighbouring parameter set".into(),
        ));
    }
    let base_sharpe = base_metrics.0;
    let evaluated = map_indices(candidates.len(), |k| run(&candidates[k].1));
    let mut points = Vec::with_capacity(candidates.len());
    for ((moves, params), metrics) in candidates.into_iter().zip(evaluated) {
        let (sharpe, total_return) = metrics.unwrap_or((f64::NAN, f64::NAN));
        let value = if sharpe.is_finite() { sharpe } else { 0.0 };
        let drop = if base_sharpe > 0.0 {
            (base_sharpe - value) / base_sharpe
        } else {
            f64::NAN
        };
        points.push(SensitivityPoint {
            moves,
            params,
            sharpe,
            total_return,
            drop,
        });
    }
    let worst_drop = points
        .iter()
        .map(|p| p.drop)
        .fold(
            f64::NEG_INFINITY,
            |a, b| if b.is_nan() { a } else { a.max(b) },
        );
    let passed = base_sharpe > 0.0 && worst_drop <= config.max_drop;
    Ok(SensitivityResult {
        mode,
        base_sharpe,
        points,
        worst_drop: if base_sharpe > 0.0 {
            worst_drop
        } else {
            f64::NAN
        },
        max_drop: config.max_drop,
        passed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec() -> StrategySpec {
        StrategySpec::from_json(crate::backtest::spec::samples()[0].1).unwrap()
    }

    #[test]
    fn integer_moves_round_and_dedupe() {
        let spec = spec();
        let base = spec.defaults(); // fast 12, slow 26, stop_atr 3
        let (points, mode) = neighbours(&spec, &base, &SensitivityConfig::default());
        assert_eq!(mode, "grid");
        // fast: 12 -> 10, 11, 13, 14; slow: 26 -> 21, 23, 29, 31; stop: 2.4, 2.7, 3.3, 3.6.
        assert_eq!(points.len(), 5 * 5 * 5 - 1);
        assert!(
            points
                .iter()
                .any(|(_, p)| p["fast"] == 10.0 && p["slow"] == 31.0)
        );
        let axial = SensitivityConfig {
            max_points: 10,
            ..SensitivityConfig::default()
        };
        let (points, mode) = neighbours(&spec, &base, &axial);
        assert_eq!(mode, "axial");
        assert_eq!(points.len(), 12);
    }

    #[test]
    fn a_cliff_fails_and_a_plateau_passes() {
        let spec = spec();
        let base = spec.defaults();
        let plateau = sensitivity(
            &spec,
            &base,
            (1.5, 0.2),
            &SensitivityConfig::default(),
            |_| Some((1.2, 0.15)),
        )
        .unwrap();
        assert!(plateau.passed);
        assert!((plateau.worst_drop - 0.2).abs() < 1e-12);
        let cliff = sensitivity(
            &spec,
            &base,
            (1.5, 0.2),
            &SensitivityConfig::default(),
            |p| {
                Some(if p["fast"] == 10.0 {
                    (0.5, 0.01)
                } else {
                    (1.4, 0.2)
                })
            },
        )
        .unwrap();
        assert!(!cliff.passed);
        let unprofitable = sensitivity(
            &spec,
            &base,
            (-0.1, -0.02),
            &SensitivityConfig::default(),
            |_| Some((1.0, 0.1)),
        )
        .unwrap();
        assert!(!unprofitable.passed);
    }
}
