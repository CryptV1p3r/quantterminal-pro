//! Step 6: the artifacts a run leaves behind.
//!
//! * Equity and drawdown curves: equity at every bar close and its decline from the running
//!   peak (`equity / peak - 1`, so `0` at a new high and negative below it).
//! * The parameter sensitivity heatmap: the sensitivity check's Sharpe ratios laid out on its
//!   two parameter axes (`stop_atr` down, `target_r` across), with the moves and the values
//!   they stand for; the centre cell is the base run. Cells the check did not run (axial
//!   mode) are `null`.
//! * The certificate payload: a canonical JSON summary of what was validated (the data snapshot
//!   hash, the strategy hash and settings, each check's verdict and headline figure, and the
//!   SHA-256 of the full report). The host signs this exact text (Ed25519) and ships the
//!   signature with it; anyone can verify the signature and re-run the script to reproduce
//!   every figure.

use serde::Serialize;
use sha2::{Digest, Sha256};

use super::compile::CompiledPlan;
use super::plan::AgentPlan;
use super::{DataSummary, fmt_pct};
use crate::backtest::BacktestResult;
use crate::checks::ValidationReport;

/// Version of the certificate payload format.
pub const CERTIFICATE_VERSION: u32 = 1;
/// `type` of a certificate payload.
pub const CERTIFICATE_TYPE: &str = "quantterminal.validation-certificate";

/// Sharpe ratios of the sensitivity surface on its two axes.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Heatmap {
    /// Row parameter.
    pub y_param: String,
    /// Column parameter.
    pub x_param: String,
    /// Relative moves of the row parameter (`-0.2`, `-0.1`, `0`, ...).
    pub y_moves: Vec<f64>,
    /// Relative moves of the column parameter.
    pub x_moves: Vec<f64>,
    /// Row parameter values.
    pub y_values: Vec<f64>,
    /// Column parameter values.
    pub x_values: Vec<f64>,
    /// Sharpe ratio per cell, rows by columns.
    pub sharpe: Vec<Vec<Option<f64>>>,
    /// Drop from the base Sharpe per cell.
    pub drop: Vec<Vec<Option<f64>>>,
    /// Sharpe at the default parameters.
    pub base_sharpe: f64,
    /// Largest drop the check allows.
    pub max_drop: f64,
}

/// The curves, heatmap and certificate payload of a run.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Artifacts {
    /// Bar open times, epoch ms.
    pub ts: Vec<i64>,
    /// Equity at each bar close.
    pub equity: Vec<f64>,
    /// Drawdown from the running peak at each bar close (`<= 0`).
    pub drawdown: Vec<f64>,
    /// Sensitivity heatmap (absent when the checks were skipped or the check failed to run).
    pub heatmap: Option<Heatmap>,
    /// Canonical certificate payload text to sign (absent when the checks were skipped).
    pub certificate_payload: Option<String>,
    /// The validation report as compact JSON: the exact text of `validation.json`, whose
    /// SHA-256 is the payload's `report_sha256` (absent when the checks were skipped).
    pub validation_json: Option<String>,
    /// Files the host writes, in order.
    pub files: Vec<&'static str>,
}

impl Artifacts {
    /// One-line summary.
    pub fn summary(&self, checked: bool) -> String {
        format!(
            "{} files: {}{}",
            self.files.len(),
            self.files.join(", "),
            if checked {
                ""
            } else {
                " (no certificate without the six checks)"
            }
        )
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// SHA-256 of `text`, lowercase hex.
pub fn sha256_hex(text: &str) -> String {
    hex(&Sha256::digest(text.as_bytes()))
}

/// Drawdown from the running peak.
pub fn drawdown(equity: &[f64]) -> Vec<f64> {
    let mut peak = f64::NEG_INFINITY;
    equity
        .iter()
        .map(|e| {
            peak = peak.max(*e);
            if peak > 0.0 { e / peak - 1.0 } else { 0.0 }
        })
        .collect()
}

fn sorted_unique(values: impl Iterator<Item = f64>) -> Vec<f64> {
    let mut v: Vec<f64> = values.collect();
    v.sort_by(f64::total_cmp);
    v.dedup();
    v
}

/// The sensitivity surface of `report` on the two named parameters.
pub fn heatmap(report: &ValidationReport, y_param: &str, x_param: &str) -> Option<Heatmap> {
    let s = report.checks.sensitivity.result.as_ref()?;
    let mv = |p: &crate::checks::sensitivity::SensitivityPoint, k: &str| {
        p.moves.get(k).copied().unwrap_or(0.0)
    };
    let y_moves = sorted_unique(s.points.iter().map(|p| mv(p, y_param)));
    let x_moves = sorted_unique(s.points.iter().map(|p| mv(p, x_param)));
    let base_y = *report.params.get(y_param)?;
    let base_x = *report.params.get(x_param)?;
    let mut sharpe = vec![vec![None; x_moves.len()]; y_moves.len()];
    let mut drop = vec![vec![None; x_moves.len()]; y_moves.len()];
    for p in &s.points {
        let (Some(r), Some(c)) = (
            y_moves.iter().position(|m| *m == mv(p, y_param)),
            x_moves.iter().position(|m| *m == mv(p, x_param)),
        ) else {
            continue;
        };
        sharpe[r][c] = Some(p.sharpe);
        drop[r][c] = Some(p.drop);
    }
    // The check runs the neighbours only; the centre is the base itself.
    if let (Some(r), Some(c)) = (
        y_moves.iter().position(|m| *m == 0.0),
        x_moves.iter().position(|m| *m == 0.0),
    ) {
        sharpe[r][c] = Some(s.base_sharpe);
        drop[r][c] = Some(0.0);
    }
    Some(Heatmap {
        y_param: y_param.to_owned(),
        x_param: x_param.to_owned(),
        y_values: y_moves.iter().map(|m| base_y * (1.0 + m)).collect(),
        x_values: x_moves.iter().map(|m| base_x * (1.0 + m)).collect(),
        y_moves,
        x_moves,
        sharpe,
        drop,
        base_sharpe: s.base_sharpe,
        max_drop: s.max_drop,
    })
}

#[derive(Serialize)]
struct CheckLine {
    passed: bool,
    metric: &'static str,
    value: Option<f64>,
    threshold: Option<f64>,
}

#[derive(Serialize)]
struct PayloadData<'a> {
    symbol: &'a str,
    venue: &'a str,
    asset_class: &'a str,
    timeframe: &'a str,
    bars: usize,
    first_ts: i64,
    last_ts: i64,
    snapshot_file: &'a str,
    snapshot_sha256: &'a str,
}

#[derive(Serialize)]
struct PayloadStrategy<'a> {
    name: &'a str,
    strategy_hash: &'a str,
    params: &'a crate::backtest::ParamSet,
    initial_equity: f64,
    periods_per_year: f64,
    costs: crate::backtest::Costs,
}

#[derive(Serialize)]
struct PayloadBacktest {
    trades: usize,
    total_return: f64,
    sharpe: f64,
    max_drawdown: f64,
    final_equity: f64,
}

#[derive(Serialize)]
struct PayloadChecks {
    walk_forward: CheckLine,
    pbo: CheckLine,
    deflated_sharpe: CheckLine,
    cost_stress: CheckLine,
    sensitivity: CheckLine,
    monte_carlo: CheckLine,
}

/// The certificate payload (field order is the canonical order).
#[allow(missing_debug_implementations)]
#[derive(Serialize)]
struct CertificatePayload<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    version: u32,
    issued_at: i64,
    request: &'a str,
    data: PayloadData<'a>,
    strategy: PayloadStrategy<'a>,
    backtest: PayloadBacktest,
    checks: PayloadChecks,
    failed: &'a [String],
    report_sha256: String,
    passed: bool,
}

fn line<T>(
    check: &crate::checks::Check<T>,
    metric: &'static str,
    value: impl Fn(&T) -> (f64, f64),
) -> CheckLine {
    let (value, threshold) = match &check.result {
        Some(r) => {
            let (v, t) = value(r);
            (Some(v), Some(t))
        }
        None => (None, None),
    };
    CheckLine {
        passed: check.passed,
        metric,
        value: value.filter(|v| v.is_finite()),
        threshold: threshold.filter(|v| v.is_finite()),
    }
}

/// The validation report as the compact JSON text a certificate covers.
pub fn report_text(report: &ValidationReport) -> String {
    serde_json::to_string(report).expect("a validation report always serializes")
}

/// The canonical certificate payload text for a validated run (`report_json`:
/// [`report_text`] of `report`).
pub fn certificate_payload(
    plan: &AgentPlan,
    data: &DataSummary,
    compiled: &CompiledPlan,
    backtest: &BacktestResult,
    report: &ValidationReport,
    report_json: &str,
    issued_at_ms: i64,
) -> String {
    let c = &report.checks;
    let m = &backtest.metrics;
    let payload = CertificatePayload {
        kind: CERTIFICATE_TYPE,
        version: CERTIFICATE_VERSION,
        issued_at: issued_at_ms,
        request: &plan.request,
        data: PayloadData {
            symbol: &data.source.symbol,
            venue: &data.source.venue,
            asset_class: &data.source.asset_class,
            timeframe: &data.source.timeframe,
            bars: data.bars,
            first_ts: data.first_ts,
            last_ts: data.last_ts,
            snapshot_file: &data.source.snapshot_file,
            snapshot_sha256: &data.source.snapshot_sha256,
        },
        strategy: PayloadStrategy {
            name: &compiled.spec.name,
            strategy_hash: &compiled.strategy_hash,
            params: &report.params,
            initial_equity: compiled.config.initial_equity,
            periods_per_year: compiled.config.periods_per_year,
            costs: compiled.config.costs,
        },
        backtest: PayloadBacktest {
            trades: m.trade_count,
            total_return: m.total_return,
            sharpe: m.sharpe,
            max_drawdown: m.max_drawdown,
            final_equity: m.final_equity,
        },
        checks: PayloadChecks {
            walk_forward: line(&c.walk_forward, "walk_forward_efficiency", |r| {
                (r.efficiency, r.min_efficiency)
            }),
            pbo: line(&c.pbo, "probability_of_overfitting", |r| (r.pbo, r.max_pbo)),
            deflated_sharpe: line(&c.deflated_sharpe, "deflated_sharpe_annualized", |r| {
                (r.deflated_sharpe, r.min_deflated_sharpe)
            }),
            cost_stress: line(&c.cost_stress, "worst_gated_return", |r| {
                (r.worst_gated_return, 0.0)
            }),
            sensitivity: line(&c.sensitivity, "worst_sharpe_drop", |r| {
                (r.worst_drop, r.max_drop)
            }),
            monte_carlo: line(&c.monte_carlo, "ruin_probability", |r| {
                (
                    r.bootstrap
                        .ruin_probability
                        .max(r.reshuffle.ruin_probability),
                    r.max_ruin_probability,
                )
            }),
        },
        failed: &report.failed,
        report_sha256: sha256_hex(report_json),
        passed: report.passed,
    };
    serde_json::to_string(&payload).expect("a certificate payload always serializes")
}

/// Runs step 6.
pub fn build(
    plan: &AgentPlan,
    data: &DataSummary,
    compiled: &CompiledPlan,
    backtest: &BacktestResult,
    ts: &[i64],
    report: Option<&ValidationReport>,
    issued_at_ms: i64,
) -> Artifacts {
    let mut files = vec![
        "snapshot.parquet",
        "strategy.json",
        "strategy.py",
        "backtest.json",
        "equity.csv",
        "equity.svg",
    ];
    if report.is_some() {
        files.extend(["validation.json", "sensitivity.svg", "certificate.json"]);
    }
    files.push("pipeline.json");
    let validation_json = report.map(report_text);
    Artifacts {
        ts: ts.to_vec(),
        drawdown: drawdown(&backtest.equity),
        equity: backtest.equity.clone(),
        heatmap: report.and_then(|r| heatmap(r, "stop_atr", "target_r")),
        certificate_payload: report.zip(validation_json.as_deref()).map(|(r, text)| {
            certificate_payload(plan, data, compiled, backtest, r, text, issued_at_ms)
        }),
        validation_json,
        files,
    }
}

/// One-line verdict of a payload, for logs and tool replies.
pub fn verdict(report: &ValidationReport) -> String {
    let m = &report.backtest;
    format!(
        "{}: return {}, Sharpe {:.2}, {} trades",
        if report.passed { "PASSED" } else { "FAILED" },
        fmt_pct(m.total_return),
        m.sharpe,
        m.trade_count
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drawdown_from_the_running_peak() {
        let dd = drawdown(&[100.0, 110.0, 99.0, 121.0, 108.9]);
        let want = [0.0, 0.0, 99.0 / 110.0 - 1.0, 0.0, 108.9 / 121.0 - 1.0];
        for (a, b) in dd.iter().zip(want) {
            assert!((a - b).abs() < 1e-15);
        }
    }

    #[test]
    fn hex_digest() {
        assert_eq!(
            sha256_hex("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}
