//! Backtest runners.
//!
//! * [`run_vectorized`]: a target-exposure series in, an equity curve out. The fast path for
//!   parameter sweeps of rules without stops.
//! * [`run_bars`]: event-driven over bars. A [`Strategy`] sees each closed bar and answers with
//!   an [`Intent`]; entries carry protective stops and targets that are checked inside every
//!   following bar.
//! * [`run_ticks`]: event-driven over trades. Signals are taken on bars built from the ticks,
//!   fills happen on the ticks themselves after a latency in milliseconds.
//!
//! # Execution model (the same in every runner)
//!
//! * **No look-ahead.** A decision made at the close of bar `t` executes at the open of bar
//!   `t + 1 + latency_bars` (or, on ticks, at the first trade `latency_ms` after the bar
//!   closed). Strategies only read data up to the bar that closed.
//! * **Costs on every fill.** The fill pays half the quoted spread plus slippage against the
//!   trade (`price * (1 ± (spread_bps / 2 + slippage_bps) / 10_000)`) and a fee of `fee_rate`
//!   times the traded notional.
//! * **Stops before targets.** When one bar reaches both the stop and the target, the stop is
//!   assumed to have traded first. A bar that opens beyond the stop fills at the open.
//!   Targets fill at their price (or at a better open).
//! * **Sizing.** Each entry commits `position_fraction` of current equity; positions are not
//!   rebalanced while open. Equity is marked at every bar close.

mod metrics;
mod runner;
pub mod spec;
mod ticks;

use serde::{Deserialize, Serialize};

pub use metrics::{Metrics, metrics};
pub use runner::{Intent, PositionSide, Strategy, run_bars, run_vectorized};
pub use spec::{CompiledStrategy, ParamSet, StrategySpec};
pub use ticks::{TickBars, TickInput, aggregate, run_ticks};

use crate::indicators::BarInput;

/// Why a backtest could not run.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum BacktestError {
    /// Inputs disagree in length or hold non-finite or non-positive prices.
    #[error("invalid input: {0}")]
    InvalidInput(String),
    /// A strategy specification or its parameters are invalid.
    #[error("invalid strategy: {0}")]
    InvalidStrategy(String),
    /// An indicator the strategy uses could not be computed.
    #[error(transparent)]
    Indicator(#[from] crate::indicators::IndicatorError),
}

/// Result alias for backtests.
pub type Result<T, E = BacktestError> = std::result::Result<T, E>;

/// Trading costs applied to every fill.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Costs {
    /// Fee as a fraction of traded notional, per side (`0.0005` = 5 bps).
    pub fee_rate: f64,
    /// Full quoted bid/ask spread in basis points; each fill pays half.
    pub spread_bps: f64,
    /// Adverse slippage per fill in basis points.
    pub slippage_bps: f64,
    /// Extra bars between a decision and its execution (bar runners).
    pub latency_bars: usize,
    /// Milliseconds between a bar's close and the earliest fill (tick runner).
    pub latency_ms: i64,
}

impl Default for Costs {
    fn default() -> Self {
        Self {
            fee_rate: 0.0005,
            spread_bps: 2.0,
            slippage_bps: 1.0,
            latency_bars: 0,
            latency_ms: 0,
        }
    }
}

impl Costs {
    /// These costs with fees, spread and slippage multiplied by `m`.
    pub fn scaled(self, m: f64) -> Self {
        Self {
            fee_rate: self.fee_rate * m,
            spread_bps: self.spread_bps * m,
            slippage_bps: self.slippage_bps * m,
            ..self
        }
    }

    /// Price actually paid (buy) or received (sell) for a trade at `price`.
    pub fn fill_price(&self, price: f64, buy: bool) -> f64 {
        let adverse = (self.spread_bps / 2.0 + self.slippage_bps) / 10_000.0;
        if buy {
            price * (1.0 + adverse)
        } else {
            price * (1.0 - adverse)
        }
    }

    fn check(&self) -> Result<()> {
        let ok = |v: f64| v.is_finite() && v >= 0.0;
        if !(ok(self.fee_rate) && ok(self.spread_bps) && ok(self.slippage_bps))
            || self.latency_ms < 0
        {
            return Err(BacktestError::InvalidInput(
                "costs must be finite and non-negative".to_owned(),
            ));
        }
        Ok(())
    }
}

/// Settings shared by every runner.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct BacktestConfig {
    /// Starting equity.
    pub initial_equity: f64,
    /// Bars per year, for annualized ratios (365 for daily crypto, 252 for daily equities,
    /// 8760 for hourly crypto).
    pub periods_per_year: f64,
    /// Fill costs.
    pub costs: Costs,
}

impl Default for BacktestConfig {
    fn default() -> Self {
        Self {
            initial_equity: 10_000.0,
            periods_per_year: 365.0,
            costs: Costs::default(),
        }
    }
}

impl BacktestConfig {
    fn check(&self) -> Result<()> {
        if !(self.initial_equity.is_finite() && self.initial_equity > 0.0) {
            return Err(BacktestError::InvalidInput(
                "initial_equity must be positive".into(),
            ));
        }
        if !(self.periods_per_year.is_finite() && self.periods_per_year > 0.0) {
            return Err(BacktestError::InvalidInput(
                "periods_per_year must be positive".into(),
            ));
        }
        self.costs.check()
    }
}

/// Direction of a closed trade.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TradeSide {
    /// Bought first.
    Long,
    /// Sold first.
    Short,
}

/// How a trade ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ExitReason {
    /// An exit rule (or a target exposure of zero).
    Signal,
    /// The opposite entry rule fired.
    Reverse,
    /// The protective stop traded.
    Stop,
    /// The profit target traded.
    Target,
    /// Still open at the last bar; closed at its close.
    EndOfData,
}

/// One round trip.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Trade {
    /// Long or short.
    pub side: TradeSide,
    /// Bar of the entry fill.
    pub entry_index: usize,
    /// Bar of the exit fill.
    pub exit_index: usize,
    /// Entry time (bar open, or the tick time on ticks), epoch ms.
    pub entry_ts: i64,
    /// Exit time, epoch ms.
    pub exit_ts: i64,
    /// Entry fill price, costs included.
    pub entry_price: f64,
    /// Exit fill price, costs included.
    pub exit_price: f64,
    /// Units traded (always positive).
    pub qty: f64,
    /// Fees of both fills.
    pub fees: f64,
    /// Profit after fees and spread.
    pub pnl: f64,
    /// `pnl` over the equity before the entry: what this trade did to the account.
    pub return_on_equity: f64,
    /// `pnl` per unit over the initial risk per unit (entry to stop); `None` without a stop.
    pub r_multiple: Option<f64>,
    /// Why it closed.
    pub exit_reason: ExitReason,
}

/// What a backtest produced.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BacktestResult {
    /// Equity at every bar close.
    pub equity: Vec<f64>,
    /// Simple return of equity from the previous close (`0` on the first bar).
    pub returns: Vec<f64>,
    /// Signed position in units at every bar close.
    pub position: Vec<f64>,
    /// Closed trades in order.
    pub trades: Vec<Trade>,
    /// Summary statistics.
    pub metrics: Metrics,
}

pub(crate) fn check_bars(bars: &BarInput<'_>) -> Result<usize> {
    let n = bars.close.len();
    let same = [
        bars.open.len(),
        bars.high.len(),
        bars.low.len(),
        bars.volume.len(),
    ]
    .iter()
    .all(|&len| len == n);
    if !same || bars.ts_open_ms.is_some_and(|ts| ts.len() != n) {
        return Err(BacktestError::InvalidInput(
            "bar columns differ in length".into(),
        ));
    }
    for i in 0..n {
        let prices = [bars.open[i], bars.high[i], bars.low[i], bars.close[i]];
        if prices.iter().any(|p| !(p.is_finite() && *p > 0.0)) {
            return Err(BacktestError::InvalidInput(format!(
                "bar {i} has a non-positive or non-finite price"
            )));
        }
    }
    Ok(n)
}

pub(crate) fn ts_of(bars: &BarInput<'_>, i: usize) -> i64 {
    bars.ts_open_ms.map_or(i as i64, |ts| ts[i])
}

/// The account a runner trades: cash, one position and the trade log.
#[derive(Debug, Clone)]
pub(crate) struct Account {
    costs: Costs,
    cash: f64,
    qty: f64,
    entry_price: f64,
    entry_index: usize,
    entry_ts: i64,
    entry_equity: f64,
    entry_fee: f64,
    stop: Option<f64>,
    target: Option<f64>,
    risk_per_unit: Option<f64>,
    trades: Vec<Trade>,
    fees_paid: f64,
}

impl Account {
    pub(crate) fn new(initial_equity: f64, costs: Costs) -> Self {
        Self {
            costs,
            cash: initial_equity,
            qty: 0.0,
            entry_price: 0.0,
            entry_index: 0,
            entry_ts: 0,
            entry_equity: 0.0,
            entry_fee: 0.0,
            stop: None,
            target: None,
            risk_per_unit: None,
            trades: Vec::new(),
            fees_paid: 0.0,
        }
    }

    pub(crate) fn equity(&self, mark: f64) -> f64 {
        self.cash + self.qty * mark
    }

    pub(crate) fn side(&self) -> PositionSide {
        if self.qty > 0.0 {
            PositionSide::Long
        } else if self.qty < 0.0 {
            PositionSide::Short
        } else {
            PositionSide::Flat
        }
    }

    pub(crate) fn qty(&self) -> f64 {
        self.qty
    }

    /// Opens a position worth `fraction` of equity at market `price` (before costs).
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn open(
        &mut self,
        long: bool,
        fraction: f64,
        price: f64,
        index: usize,
        ts: i64,
        stop_distance: Option<f64>,
        target_distance: Option<f64>,
    ) {
        let equity = self.equity(price);
        if equity.is_nan() || equity <= 0.0 {
            return;
        }
        let fill = self.costs.fill_price(price, long);
        let qty = fraction * equity / fill;
        if qty.is_nan() || qty <= 0.0 {
            return;
        }
        let fee = qty * fill * self.costs.fee_rate;
        self.cash -= if long { qty * fill } else { -qty * fill };
        self.cash -= fee;
        self.fees_paid += fee;
        self.qty = if long { qty } else { -qty };
        self.entry_price = fill;
        self.entry_index = index;
        self.entry_ts = ts;
        self.entry_equity = equity;
        self.entry_fee = fee;
        let valid = |d: Option<f64>| d.filter(|d| d.is_finite() && *d > 0.0);
        let (stop, target) = (valid(stop_distance), valid(target_distance));
        self.stop = stop.map(|d| if long { fill - d } else { fill + d });
        self.target = target.map(|d| if long { fill + d } else { fill - d });
        self.risk_per_unit = stop;
    }

    /// Closes the position. `price` is the market price before costs, or (for a target, a
    /// limit order) the exact fill.
    pub(crate) fn close(
        &mut self,
        price: f64,
        limit: bool,
        index: usize,
        ts: i64,
        reason: ExitReason,
    ) {
        if self.qty == 0.0 {
            return;
        }
        let long = self.qty > 0.0;
        let fill = if limit {
            price
        } else {
            self.costs.fill_price(price, !long)
        };
        let qty = self.qty.abs();
        let fee = qty * fill * self.costs.fee_rate;
        self.cash += self.qty * fill;
        self.cash -= fee;
        self.fees_paid += fee;
        let per_unit = if long {
            fill - self.entry_price
        } else {
            self.entry_price - fill
        };
        let pnl = per_unit * qty - self.entry_fee - fee;
        self.trades.push(Trade {
            side: if long {
                TradeSide::Long
            } else {
                TradeSide::Short
            },
            entry_index: self.entry_index,
            exit_index: index,
            entry_ts: self.entry_ts,
            exit_ts: ts,
            entry_price: self.entry_price,
            exit_price: fill,
            qty,
            fees: self.entry_fee + fee,
            pnl,
            return_on_equity: pnl / self.entry_equity,
            r_multiple: self.risk_per_unit.map(|risk| (pnl / qty) / risk),
            exit_reason: reason,
        });
        self.qty = 0.0;
        self.stop = None;
        self.target = None;
        self.risk_per_unit = None;
    }

    /// Checks the protective orders against one bar (open, high, low). Returns true if the
    /// position was closed.
    pub(crate) fn check_bar(
        &mut self,
        open: f64,
        high: f64,
        low: f64,
        index: usize,
        ts: i64,
    ) -> bool {
        if self.qty == 0.0 {
            return false;
        }
        let long = self.qty > 0.0;
        if let Some(stop) = self.stop {
            let hit = if long { low <= stop } else { high >= stop };
            if hit {
                // A gap through the stop fills at the open.
                let price = if long { open.min(stop) } else { open.max(stop) };
                self.close(price, false, index, ts, ExitReason::Stop);
                return true;
            }
        }
        if let Some(target) = self.target {
            let hit = if long { high >= target } else { low <= target };
            if hit {
                let price = if long {
                    open.max(target)
                } else {
                    open.min(target)
                };
                self.close(price, true, index, ts, ExitReason::Target);
                return true;
            }
        }
        false
    }

    /// Checks the protective orders against one trade price. A stop triggers at or through
    /// its price and fills at the trade; a target needs a trade through its price.
    pub(crate) fn check_trade(&mut self, price: f64, index: usize, ts: i64) -> bool {
        if self.qty == 0.0 {
            return false;
        }
        let long = self.qty > 0.0;
        if let Some(stop) = self.stop
            && (if long { price <= stop } else { price >= stop })
        {
            self.close(price, false, index, ts, ExitReason::Stop);
            return true;
        }
        if let Some(target) = self.target
            && (if long { price > target } else { price < target })
        {
            self.close(target, true, index, ts, ExitReason::Target);
            return true;
        }
        false
    }

    pub(crate) fn finish(self) -> (Vec<Trade>, f64) {
        (self.trades, self.fees_paid)
    }
}

/// Assembles the result from the equity curve and the account.
pub(crate) fn result_of(
    equity: Vec<f64>,
    position: Vec<f64>,
    account: Account,
    periods_per_year: f64,
) -> BacktestResult {
    let mut returns = Vec::with_capacity(equity.len());
    for i in 0..equity.len() {
        returns.push(if i == 0 {
            0.0
        } else {
            equity[i] / equity[i - 1] - 1.0
        });
    }
    let (trades, fees) = account.finish();
    let metrics = metrics(
        &equity,
        &returns,
        &position,
        &trades,
        fees,
        periods_per_year,
    );
    BacktestResult {
        equity,
        returns,
        position,
        trades,
        metrics,
    }
}
