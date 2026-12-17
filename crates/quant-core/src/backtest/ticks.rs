//! The tick-level event-driven runner.
//!
//! Trades are aggregated into bars of `timeframe_ms` (UTC-aligned buckets) for the strategy's
//! decisions; fills happen on the trades themselves:
//!
//! * a decision taken when a bar closes executes at the first trade at or after the bar's end
//!   plus `latency_ms`, at that trade's price with spread and slippage against us;
//! * a stop triggers on a trade at or through its price and fills at that trade's price
//!   (with slippage); a target fills at its limit price once a trade goes through it.
//!
//! The strategy is compiled on the aggregated bars before the run. Bars are causal (each one
//! only contains its own trades) and rules read only closed bars, so precomputing them does not
//! leak the future into any decision.

use std::collections::VecDeque;

use super::runner::execute;
use super::{
    Account, BacktestConfig, BacktestError, BacktestResult, ExitReason, Intent, Result, Strategy,
    result_of,
};

/// Trades, oldest first.
#[derive(Debug, Clone, Copy)]
pub struct TickInput<'a> {
    /// Trade time, epoch milliseconds (ascending).
    pub ts_ms: &'a [i64],
    /// Trade price.
    pub price: &'a [f64],
    /// Trade size.
    pub size: &'a [f64],
}

/// Bars built from ticks, in the column layout indicators take.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TickBars {
    /// Bucket start, epoch milliseconds.
    pub ts_open_ms: Vec<i64>,
    /// First trade price.
    pub open: Vec<f64>,
    /// Highest trade price.
    pub high: Vec<f64>,
    /// Lowest trade price.
    pub low: Vec<f64>,
    /// Last trade price.
    pub close: Vec<f64>,
    /// Summed size.
    pub volume: Vec<f64>,
    /// Index of the last tick of each bar.
    last_tick: Vec<usize>,
}

impl TickBars {
    /// The bars as indicator input.
    pub fn input(&self) -> crate::indicators::BarInput<'_> {
        crate::indicators::BarInput {
            open: &self.open,
            high: &self.high,
            low: &self.low,
            close: &self.close,
            volume: &self.volume,
            ts_open_ms: Some(&self.ts_open_ms),
        }
    }
}

/// Aggregates `ticks` into bars of `timeframe_ms`. Empty buckets produce no bar.
pub fn aggregate(ticks: &TickInput<'_>, timeframe_ms: i64) -> Result<TickBars> {
    let n = ticks.price.len();
    if ticks.ts_ms.len() != n || ticks.size.len() != n {
        return Err(BacktestError::InvalidInput(
            "tick columns differ in length".into(),
        ));
    }
    if timeframe_ms <= 0 {
        return Err(BacktestError::InvalidInput(
            "timeframe_ms must be positive".into(),
        ));
    }
    let mut bars = TickBars::default();
    for i in 0..n {
        let (ts, p, q) = (ticks.ts_ms[i], ticks.price[i], ticks.size[i]);
        if !(p.is_finite() && p > 0.0 && q.is_finite() && q >= 0.0) {
            return Err(BacktestError::InvalidInput(format!(
                "tick {i} has an invalid price or size"
            )));
        }
        if i > 0 && ts < ticks.ts_ms[i - 1] {
            return Err(BacktestError::InvalidInput(
                "ticks must be in time order".into(),
            ));
        }
        let bucket = ts.div_euclid(timeframe_ms) * timeframe_ms;
        if bars.ts_open_ms.last() == Some(&bucket) {
            let k = bars.close.len() - 1;
            bars.high[k] = bars.high[k].max(p);
            bars.low[k] = bars.low[k].min(p);
            bars.close[k] = p;
            bars.volume[k] += q;
            bars.last_tick[k] = i;
        } else {
            bars.ts_open_ms.push(bucket);
            bars.open.push(p);
            bars.high.push(p);
            bars.low.push(p);
            bars.close.push(p);
            bars.volume.push(q);
            bars.last_tick.push(i);
        }
    }
    Ok(bars)
}

/// Runs `strategy` (compiled on `bars`, which must come from [`aggregate`] of the same ticks)
/// over `ticks`. The result has one equity point per bar.
pub fn run_ticks(
    ticks: &TickInput<'_>,
    bars: &TickBars,
    timeframe_ms: i64,
    strategy: &mut dyn Strategy,
    config: &BacktestConfig,
) -> Result<BacktestResult> {
    config.check()?;
    let n_bars = bars.close.len();
    let n_ticks = ticks.price.len();
    if bars.last_tick.last().copied() != n_ticks.checked_sub(1) {
        return Err(BacktestError::InvalidInput(
            "bars were not aggregated from these ticks".into(),
        ));
    }
    let latency = config.costs.latency_ms;
    let mut account = Account::new(config.initial_equity, config.costs);
    let mut pending: VecDeque<(i64, Intent)> = VecDeque::new();
    let mut equity = Vec::with_capacity(n_bars);
    let mut position = Vec::with_capacity(n_bars);
    let mut bar = 0;
    for i in 0..n_ticks {
        let (ts, price) = (ticks.ts_ms[i], ticks.price[i]);
        while let Some(&(due, intent)) = pending.front() {
            if due > ts {
                break;
            }
            pending.pop_front();
            execute(&mut account, intent, price, bar, ts);
        }
        account.check_trade(price, bar, ts);
        if i == bars.last_tick[bar] {
            // The bar closed with this trade.
            if bar + 1 == n_bars {
                account.close(price, false, bar, ts, ExitReason::EndOfData);
            } else if let Some(intent) = strategy.on_bar(bar, account.side()) {
                let end = bars.ts_open_ms[bar] + timeframe_ms;
                pending.push_back((end + latency, intent));
            }
            equity.push(account.equity(bars.close[bar]));
            position.push(account.qty());
            bar += 1;
        }
    }
    Ok(result_of(
        equity,
        position,
        account,
        config.periods_per_year,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backtest::{Costs, PositionSide, TradeSide};

    struct BuyAtFirstClose;

    impl Strategy for BuyAtFirstClose {
        fn on_bar(&mut self, index: usize, position: PositionSide) -> Option<Intent> {
            (index == 0 && position == PositionSide::Flat).then_some(Intent::Long {
                fraction: 1.0,
                stop_distance: Some(2.0),
                target_distance: None,
            })
        }
    }

    #[test]
    fn fills_on_the_first_trade_after_latency_and_stops_on_ticks() {
        // 1-second bars. Bar 0: 0..1000 ms. Latency 300 ms: first trade at or after 1300 ms.
        let ts = [0, 500, 1_100, 1_400, 1_800, 2_100, 2_600];
        let price = [100.0, 101.0, 102.0, 103.0, 101.5, 100.9, 100.5];
        let size = [1.0; 7];
        let ticks = TickInput {
            ts_ms: &ts,
            price: &price,
            size: &size,
        };
        let bars = aggregate(&ticks, 1_000).unwrap();
        assert_eq!(bars.close, vec![101.0, 101.5, 100.5]);
        assert_eq!(bars.high, vec![101.0, 103.0, 100.9]);
        let config = BacktestConfig {
            initial_equity: 1_030.0,
            periods_per_year: 365.0,
            costs: Costs {
                fee_rate: 0.0,
                spread_bps: 0.0,
                slippage_bps: 0.0,
                latency_bars: 0,
                latency_ms: 300,
            },
        };
        let result = run_ticks(&ticks, &bars, 1_000, &mut BuyAtFirstClose, &config).unwrap();
        let t = &result.trades[0];
        assert_eq!(t.side, TradeSide::Long);
        assert_eq!(t.entry_price, 103.0); // the 1400 ms trade, not the 1100 ms one
        assert_eq!(t.exit_reason, ExitReason::Stop); // 101.0 stop; 100.9 trades through
        assert_eq!(t.exit_price, 100.9);
        assert_eq!(t.exit_ts, 2_100);
        assert_eq!(result.equity.len(), 3);
    }

    #[test]
    fn rejects_unordered_ticks() {
        let ticks = TickInput {
            ts_ms: &[10, 5],
            price: &[1.0, 1.0],
            size: &[1.0, 1.0],
        };
        assert!(aggregate(&ticks, 1_000).is_err());
    }
}
