//! Scenario stress tests.
//!
//! A scenario gives returns for some factors (`shocks`, fractions) and optionally a parallel
//! yield change (`rates_bp`); historical scenarios also give the window they were measured on.
//!
//! 1. **Factor shocks.** Factors in the model without a given shock get their conditional
//!    expectation given the shocked ones under the sample factor covariance,
//!    `s_m = Σ_mg Σ_gg⁻¹ s_g` (zero when none is shocked), and are marked implied.
//! 2. **Holdings**, in order of preference:
//!    * `historical`: the scenario has a window and the holding's own series has closes within
//!      5 days at or before both ends; its return over the window is used as it happened.
//!    * `direct`: the holding is a factor (`BTCUSDT`, `BTC-USD` or `BTC/USDT` is `BTC`); it
//!      moves by the factor shock.
//!    * `factor`: its loadings on the orthogonalized factors times the orthogonalized shocks,
//!      `Σ_j β⊥_j (s_j − Σ_m γ_jm s_m)` (no intercept).
//!    * `uncovered`: none of these apply; the holding is left unchanged and the scenario reports
//!      the share of gross exposure it covered.
//!
//!    Returns are floored at −100 %. Holdings with a duration `D` (and convexity `C`) add
//!    `−D Δy + ½ C Δy²` for the yield change `Δy` except under `historical`, whose return
//!    already contains it.
//! 3. **P&L** is exposure times return, per holding and in total.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::{FactorReport, RiskConfig, RiskInput, linalg};
use crate::agent::plan::date_ms;

/// A stress scenario.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Scenario {
    /// Stable id.
    pub id: String,
    /// Display name.
    pub name: String,
    /// `historical`, `synthetic` or `custom`.
    pub kind: String,
    /// First date of a historical window (`YYYY-MM-DD`).
    #[serde(default)]
    pub start: Option<String>,
    /// Last date of a historical window.
    #[serde(default)]
    pub end: Option<String>,
    /// Factor returns (fractions), by factor name.
    #[serde(default)]
    pub shocks: BTreeMap<String, f64>,
    /// Parallel yield change in basis points.
    #[serde(default)]
    pub rates_bp: Option<f64>,
    /// What the scenario is.
    #[serde(default)]
    pub description: String,
    /// Where its numbers come from.
    #[serde(default)]
    pub source: String,
}

/// The built-in scenarios: 2008 GFC, March 2020 COVID, +100 bp, −60 % crypto winter.
pub fn scenarios() -> Vec<Scenario> {
    serde_json::from_str(include_str!("scenarios.json")).expect("built-in scenarios parse")
}

/// A factor's move in a scenario.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FactorShock {
    /// Factor name.
    pub name: String,
    /// Return (fraction).
    pub shock: f64,
    /// Whether it was implied from the others.
    pub implied: bool,
}

/// A holding's move in a scenario.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct HoldingShock {
    /// Symbol.
    pub symbol: String,
    /// `historical`, `direct`, `factor` or `uncovered`.
    pub method: &'static str,
    /// Price return (fraction).
    pub price_return: f64,
    /// Return from the yield change.
    pub rates_return: f64,
    /// P&L in currency.
    pub pnl: f64,
}

/// A scenario's outcome.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ScenarioResult {
    /// The scenario.
    #[serde(flatten)]
    pub scenario: Scenario,
    /// Factor moves used.
    pub factor_shocks: Vec<FactorShock>,
    /// Per holding.
    pub holdings: Vec<HoldingShock>,
    /// Total P&L.
    pub pnl: f64,
    /// Total P&L over gross exposure.
    pub pnl_pct: f64,
    /// Share of gross exposure not `uncovered`.
    pub coverage: f64,
}

const QUOTES: &[&str] = &["USDT", "USD", "USDC", "PERP", "BUSD", "FDUSD"];
const DAY: i64 = 86_400_000;

/// Whether `symbol` is the factor `name` (`BTCUSDT`, `BTC-USD`, `BTC/USDT`, `BTC-PERP` are
/// `BTC`).
pub fn is_factor(symbol: &str, name: &str) -> bool {
    let s = symbol.to_uppercase();
    let n = name.to_uppercase();
    if s == n {
        return true;
    }
    s.strip_prefix(&n).is_some_and(|rest| {
        let rest = rest.trim_start_matches(['-', '/', '_', ':']);
        QUOTES.contains(&rest)
    })
}

fn close_at(ts: &[i64], close: &[f64], at: i64) -> Option<f64> {
    let i = match ts.binary_search(&at) {
        Ok(i) => i,
        Err(0) => return None,
        Err(i) => i - 1,
    };
    (at - ts[i] <= 5 * DAY).then_some(close[i])
}

/// Factor shocks for `scenario`: given ones, then conditional expectations for the model's
/// other factors.
pub fn factor_shocks(scenario: &Scenario, model: Option<&FactorReport>) -> Vec<FactorShock> {
    let mut out: Vec<FactorShock> = Vec::new();
    if let Some(m) = model {
        let given: Vec<usize> = (0..m.factors.len())
            .filter(|i| scenario.shocks.contains_key(&m.factors[*i]))
            .collect();
        let s_g: Vec<f64> = given
            .iter()
            .map(|i| scenario.shocks[&m.factors[*i]])
            .collect();
        let sgg: Vec<Vec<f64>> = given
            .iter()
            .map(|i| given.iter().map(|j| m.covariance[*i][*j]).collect())
            .collect();
        let w = if given.is_empty() {
            None
        } else {
            linalg::solve(&sgg, &s_g)
        };
        for (i, name) in m.factors.iter().enumerate() {
            if let Some(v) = scenario.shocks.get(name) {
                out.push(FactorShock {
                    name: name.clone(),
                    shock: *v,
                    implied: false,
                });
            } else {
                let shock = w.as_ref().map_or(0.0, |w| {
                    given
                        .iter()
                        .zip(w)
                        .map(|(g, wg)| m.covariance[i][*g] * wg)
                        .sum()
                });
                out.push(FactorShock {
                    name: name.clone(),
                    shock,
                    implied: true,
                });
            }
        }
    }
    for (name, v) in &scenario.shocks {
        if !out.iter().any(|f| &f.name == name) {
            out.push(FactorShock {
                name: name.clone(),
                shock: *v,
                implied: false,
            });
        }
    }
    out
}

/// Runs every scenario of `config` (the built-ins when it lists none).
pub fn run(
    input: &RiskInput,
    config: &RiskConfig,
    x: &[f64],
    model: Option<&FactorReport>,
) -> Vec<ScenarioResult> {
    let list = if config.scenarios.is_empty() {
        scenarios()
    } else {
        config.scenarios.clone()
    };
    let gross: f64 = x.iter().map(|v| v.abs()).sum();
    list.into_iter()
        .map(|scenario| {
            let shocks = factor_shocks(&scenario, model);
            let shock_of = |name: &str| shocks.iter().find(|f| f.name == name).map(|f| f.shock);
            // Orthogonalized shocks of the model's factors.
            let ortho: Option<Vec<f64>> = model.map(|m| {
                (0..m.factors.len())
                    .map(|j| {
                        let s = shock_of(&m.factors[j]).unwrap_or(0.0);
                        s - m.gamma[j]
                            .iter()
                            .enumerate()
                            .map(|(k, g)| g * shock_of(&m.factors[k]).unwrap_or(0.0))
                            .sum::<f64>()
                    })
                    .collect()
            });
            let window = match (&scenario.start, &scenario.end) {
                (Some(s), Some(e)) => date_ms(s).zip(date_ms(e)),
                _ => None,
            };
            let dy = scenario.rates_bp.unwrap_or(0.0) / 10_000.0;
            let mut covered = 0.0;
            let holdings: Vec<HoldingShock> = input
                .holdings
                .iter()
                .enumerate()
                .map(|(i, h)| {
                    let series = input.prices.iter().find(|s| s.name == h.symbol);
                    let historical = window.and_then(|(s, e)| {
                        let p = series?;
                        let a = close_at(&p.ts, &p.close, s)?;
                        let b = close_at(&p.ts, &p.close, e)?;
                        (a != 0.0).then(|| b / a - 1.0)
                    });
                    let direct = shocks
                        .iter()
                        .find(|f| is_factor(&h.symbol, &f.name))
                        .map(|f| f.shock);
                    let factor = model.zip(ortho.as_ref()).map(|(m, o)| {
                        m.holdings[i]
                            .orthogonal
                            .iter()
                            .zip(o)
                            .map(|(b, s)| b * s)
                            .sum::<f64>()
                    });
                    let (method, r) = if let Some(r) = historical {
                        ("historical", r)
                    } else if let Some(r) = direct {
                        ("direct", r)
                    } else if let Some(r) = factor {
                        ("factor", r)
                    } else {
                        ("uncovered", 0.0)
                    };
                    let r = r.max(-1.0);
                    let rates_return = if method == "historical" {
                        0.0
                    } else {
                        h.duration.map_or(0.0, |d| {
                            -d * dy + 0.5 * h.convexity.unwrap_or(0.0) * dy * dy
                        })
                    };
                    if method != "uncovered" || rates_return != 0.0 {
                        covered += x[i].abs();
                    }
                    HoldingShock {
                        symbol: h.symbol.clone(),
                        method,
                        price_return: r,
                        rates_return,
                        pnl: x[i] * (r + rates_return),
                    }
                })
                .collect();
            let pnl: f64 = holdings.iter().map(|h| h.pnl).sum();
            ScenarioResult {
                scenario,
                factor_shocks: shocks,
                holdings,
                pnl,
                pnl_pct: pnl / gross,
                coverage: covered / gross,
            }
        })
        .collect()
}
