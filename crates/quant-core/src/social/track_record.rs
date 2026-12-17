//! Performance of a live account from its history, as a broker or wallet reports it read-only.
//!
//! Period returns come from P&L when every point carries cumulative P&L
//! (`r_t = (pnl_t − pnl_{t−1}) / equity_{t−1}`, which deposits and withdrawals do not move),
//! otherwise from equity alone (`r_t = equity_t / equity_{t−1} − 1`). Ratios are annualized
//! with the number of periods a year holds at the median spacing of the points
//! (`365.25 days / median gap`): daily points give 365.25. The equity curve the drawdown is
//! measured on compounds the returns from 1.

use serde::{Deserialize, Serialize};

use crate::stats;

const YEAR_MS: f64 = 365.25 * 86_400_000.0;

/// One point of an account's history.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TrackPoint {
    /// Time, epoch ms.
    pub ts: i64,
    /// Account value.
    pub equity: f64,
    /// Cumulative P&L since the start of the history, if the source reports it.
    #[serde(default)]
    pub pnl: Option<f64>,
}

/// An account's verified performance.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct TrackRecord {
    /// Points used.
    pub points: usize,
    /// First and last point, epoch ms.
    pub start_ts: i64,
    /// Last point, epoch ms.
    pub end_ts: i64,
    /// Whether returns came from P&L (deposits neutral) rather than equity.
    pub pnl_based: bool,
    /// Periods per year used to annualize.
    pub periods_per_year: f64,
    /// Compounded return over the history.
    pub total_return: f64,
    /// Compound annual growth rate.
    pub cagr: f64,
    /// Annualized volatility of period returns.
    pub volatility: f64,
    /// Annualized Sharpe ratio (zero risk-free rate).
    pub sharpe: f64,
    /// Annualized Sortino ratio.
    pub sortino: f64,
    /// Largest peak-to-trough fall of the compounded curve.
    pub max_drawdown: f64,
    /// CAGR over maximum drawdown.
    pub calmar: f64,
    /// Share of periods with a positive return.
    pub positive_periods: f64,
    /// Best period return.
    pub best_period: f64,
    /// Worst period return.
    pub worst_period: f64,
    /// Final cumulative P&L (P&L-based histories) or equity change.
    pub pnl: f64,
}

/// Computes a [`TrackRecord`] from points in any order (sorted by time; equal times refused).
pub fn track_record(points: &[TrackPoint]) -> Result<TrackRecord, String> {
    if points.len() < 3 {
        return Err("a track record needs at least three points".into());
    }
    let mut p = points.to_vec();
    p.sort_by_key(|x| x.ts);
    if p.windows(2).any(|w| w[0].ts == w[1].ts) {
        return Err("two points share a time".into());
    }
    if p.iter().any(|x| !(x.equity.is_finite() && x.equity > 0.0)) {
        return Err("equity must be positive and finite".into());
    }
    let pnl_based = p.iter().all(|x| x.pnl.is_some_and(f64::is_finite));
    let returns: Vec<f64> = p
        .windows(2)
        .map(|w| {
            if pnl_based {
                (w[1].pnl.unwrap_or(0.0) - w[0].pnl.unwrap_or(0.0)) / w[0].equity
            } else {
                w[1].equity / w[0].equity - 1.0
            }
        })
        .collect();
    if returns.iter().any(|r| !r.is_finite() || *r <= -1.0) {
        return Err("a period lost the whole account (return <= -100 %)".into());
    }
    let mut gaps: Vec<f64> = p.windows(2).map(|w| (w[1].ts - w[0].ts) as f64).collect();
    gaps.sort_by(f64::total_cmp);
    let median_gap = stats::percentile_sorted(&gaps, 50.0);
    let ppy = YEAR_MS / median_gap;
    let mut curve = Vec::with_capacity(returns.len() + 1);
    curve.push(1.0);
    for r in &returns {
        let last = *curve.last().expect("non-empty");
        curve.push(last * (1.0 + r));
    }
    let growth = *curve.last().expect("non-empty");
    let total_return = growth - 1.0;
    let years = (p[p.len() - 1].ts - p[0].ts) as f64 / YEAR_MS;
    let cagr = if years > 0.0 {
        libm::pow(growth, 1.0 / years) - 1.0
    } else {
        f64::NAN
    };
    let ann = ppy.sqrt();
    let max_drawdown = stats::max_drawdown(&curve);
    let pnl = if pnl_based {
        p[p.len() - 1].pnl.unwrap_or(0.0) - p[0].pnl.unwrap_or(0.0)
    } else {
        p[p.len() - 1].equity - p[0].equity
    };
    Ok(TrackRecord {
        points: p.len(),
        start_ts: p[0].ts,
        end_ts: p[p.len() - 1].ts,
        pnl_based,
        periods_per_year: ppy,
        total_return,
        cagr,
        volatility: stats::std_dev(&returns) * ann,
        sharpe: stats::sharpe(&returns) * ann,
        sortino: stats::sortino(&returns) * ann,
        max_drawdown,
        calmar: if max_drawdown > 0.0 {
            cagr / max_drawdown
        } else {
            f64::NAN
        },
        positive_periods: returns.iter().filter(|r| **r > 0.0).count() as f64
            / returns.len() as f64,
        best_period: returns.iter().copied().fold(f64::NEG_INFINITY, f64::max),
        worst_period: returns.iter().copied().fold(f64::INFINITY, f64::min),
        pnl,
    })
}
