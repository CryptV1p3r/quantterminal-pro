//! Summary statistics of a backtest.

use serde::Serialize;

use super::Trade;
use crate::stats;

/// Performance summary. Ratios are annualized with `periods_per_year`; values that are
/// undefined (no trades, no dispersion) are `NaN` (`null` in JSON).
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Metrics {
    /// Final over initial equity, minus one.
    pub total_return: f64,
    /// Compound annual growth rate.
    pub cagr: f64,
    /// Annualized standard deviation of bar returns.
    pub volatility: f64,
    /// Annualized Sharpe ratio of bar returns (zero risk-free rate).
    pub sharpe: f64,
    /// Annualized Sortino ratio of bar returns.
    pub sortino: f64,
    /// Largest peak-to-trough decline of equity, as a fraction.
    pub max_drawdown: f64,
    /// CAGR over maximum drawdown.
    pub calmar: f64,
    /// Number of closed trades.
    pub trade_count: usize,
    /// Share of trades with positive profit.
    pub win_rate: f64,
    /// Gross profit over gross loss of trades.
    pub profit_factor: f64,
    /// Mean trade return on equity.
    pub expectancy: f64,
    /// Mean R multiple of trades that had a stop.
    pub avg_r_multiple: f64,
    /// Share of bars with an open position.
    pub exposure: f64,
    /// Skewness of bar returns.
    pub skewness: f64,
    /// Kurtosis of bar returns (3 for a normal distribution).
    pub kurtosis: f64,
    /// Equity at the last bar.
    pub final_equity: f64,
    /// Fees paid.
    pub fees: f64,
}

/// Computes [`Metrics`]; `returns[0]` (the first bar, which has no prior close) is ignored.
pub fn metrics(
    equity: &[f64],
    returns: &[f64],
    position: &[f64],
    trades: &[Trade],
    fees: f64,
    periods_per_year: f64,
) -> Metrics {
    let n = equity.len();
    // No fill happens before the first close (decisions execute on the next bar), so the
    // first mark is the starting equity.
    let initial = equity.first().copied().unwrap_or(f64::NAN);
    let final_equity = equity.last().copied().unwrap_or(f64::NAN);
    let r = if returns.len() > 1 {
        &returns[1..]
    } else {
        &[][..]
    };
    let total_return = final_equity / initial - 1.0;
    let years = r.len() as f64 / periods_per_year;
    let cagr = if years > 0.0 && final_equity > 0.0 {
        libm::pow(final_equity / initial, 1.0 / years) - 1.0
    } else {
        f64::NAN
    };
    let ann = periods_per_year.sqrt();
    let max_drawdown = stats::max_drawdown(equity);
    let wins: Vec<f64> = trades
        .iter()
        .filter(|t| t.pnl > 0.0)
        .map(|t| t.pnl)
        .collect();
    let losses: f64 = trades.iter().filter(|t| t.pnl < 0.0).map(|t| -t.pnl).sum();
    let gross_win: f64 = wins.iter().sum();
    let r_multiples: Vec<f64> = trades.iter().filter_map(|t| t.r_multiple).collect();
    let trade_returns: Vec<f64> = trades.iter().map(|t| t.return_on_equity).collect();
    Metrics {
        total_return,
        cagr,
        volatility: stats::std_dev(r) * ann,
        sharpe: stats::sharpe(r) * ann,
        sortino: stats::sortino(r) * ann,
        max_drawdown,
        calmar: if max_drawdown > 0.0 {
            cagr / max_drawdown
        } else {
            f64::NAN
        },
        trade_count: trades.len(),
        win_rate: if trades.is_empty() {
            f64::NAN
        } else {
            wins.len() as f64 / trades.len() as f64
        },
        profit_factor: if losses > 0.0 {
            gross_win / losses
        } else {
            f64::NAN
        },
        expectancy: stats::mean(&trade_returns),
        avg_r_multiple: stats::mean(&r_multiples),
        exposure: if n == 0 {
            f64::NAN
        } else {
            position.iter().filter(|q| **q != 0.0).count() as f64 / n as f64
        },
        skewness: stats::skewness(r),
        kurtosis: stats::kurtosis(r),
        final_equity,
        fees,
    }
}
