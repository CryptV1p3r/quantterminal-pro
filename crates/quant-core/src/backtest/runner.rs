//! The bar runners: vectorized (target exposure) and event-driven (strategy intents).

use std::collections::VecDeque;

use serde::{Deserialize, Serialize};

use super::{
    Account, BacktestConfig, BacktestResult, ExitReason, Result, check_bars, result_of, ts_of,
};
use crate::indicators::BarInput;

/// The account's position as a strategy sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum PositionSide {
    /// No position.
    Flat,
    /// Long.
    Long,
    /// Short.
    Short,
}

/// What a strategy wants after a bar closes.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Intent {
    /// Be long `fraction` of equity (reversing a short), with optional protective distances
    /// in price units from the fill.
    Long {
        /// Share of equity to commit.
        fraction: f64,
        /// Stop distance below the fill.
        stop_distance: Option<f64>,
        /// Target distance above the fill.
        target_distance: Option<f64>,
    },
    /// Be short (reversing a long).
    Short {
        /// Share of equity to commit.
        fraction: f64,
        /// Stop distance above the fill.
        stop_distance: Option<f64>,
        /// Target distance below the fill.
        target_distance: Option<f64>,
    },
    /// Close any position.
    Flat,
}

/// A bar-by-bar trading strategy.
pub trait Strategy {
    /// Called when bar `index` has closed. `position` is the account's position at that
    /// moment (after stops and targets of this bar). Only bars `..=index` may be read.
    fn on_bar(&mut self, index: usize, position: PositionSide) -> Option<Intent>;
}

pub(crate) fn execute(account: &mut Account, intent: Intent, price: f64, index: usize, ts: i64) {
    match intent {
        Intent::Flat => account.close(price, false, index, ts, ExitReason::Signal),
        Intent::Long {
            fraction,
            stop_distance,
            target_distance,
        } => {
            if account.side() == PositionSide::Long {
                return;
            }
            account.close(price, false, index, ts, ExitReason::Reverse);
            account.open(
                true,
                fraction,
                price,
                index,
                ts,
                stop_distance,
                target_distance,
            );
        }
        Intent::Short {
            fraction,
            stop_distance,
            target_distance,
        } => {
            if account.side() == PositionSide::Short {
                return;
            }
            account.close(price, false, index, ts, ExitReason::Reverse);
            account.open(
                false,
                fraction,
                price,
                index,
                ts,
                stop_distance,
                target_distance,
            );
        }
    }
}

/// Runs `strategy` over `bars` (see the module documentation for the execution model).
pub fn run_bars(
    bars: &BarInput<'_>,
    strategy: &mut dyn Strategy,
    config: &BacktestConfig,
) -> Result<BacktestResult> {
    config.check()?;
    let n = check_bars(bars)?;
    let mut account = Account::new(config.initial_equity, config.costs);
    let mut pending: VecDeque<(usize, Intent)> = VecDeque::new();
    let mut equity = Vec::with_capacity(n);
    let mut position = Vec::with_capacity(n);
    for i in 0..n {
        let ts = ts_of(bars, i);
        while let Some(&(due, intent)) = pending.front() {
            if due > i {
                break;
            }
            pending.pop_front();
            execute(&mut account, intent, bars.open[i], i, ts);
        }
        account.check_bar(bars.open[i], bars.high[i], bars.low[i], i, ts);
        if i + 1 == n {
            account.close(bars.close[i], false, i, ts, ExitReason::EndOfData);
        } else if let Some(intent) = strategy.on_bar(i, account.side()) {
            pending.push_back((i + 1 + config.costs.latency_bars, intent));
        }
        equity.push(account.equity(bars.close[i]));
        position.push(account.qty());
    }
    Ok(result_of(
        equity,
        position,
        account,
        config.periods_per_year,
    ))
}

/// Runs a target-exposure series: `targets[t]` (in `[-1, 1]`, a share of equity; `NaN` means
/// flat) is decided at the close of bar `t` and executed at the open of bar
/// `t + 1 + latency_bars`. A position is only traded when its target changes.
pub fn run_vectorized(
    bars: &BarInput<'_>,
    targets: &[f64],
    config: &BacktestConfig,
) -> Result<BacktestResult> {
    let n = check_bars(bars)?;
    if targets.len() != n {
        return Err(super::BacktestError::InvalidInput(
            "targets must have one value per bar".into(),
        ));
    }
    if let Some(bad) = targets.iter().find(|t| t.is_finite() && t.abs() > 1.0) {
        return Err(super::BacktestError::InvalidInput(format!(
            "target exposure {bad} is outside [-1, 1]"
        )));
    }
    let mut strategy = Targets {
        targets,
        current: 0.0,
    };
    run_bars(bars, &mut strategy, config)
}

struct Targets<'a> {
    targets: &'a [f64],
    current: f64,
}

impl Strategy for Targets<'_> {
    fn on_bar(&mut self, index: usize, _position: PositionSide) -> Option<Intent> {
        let t = self.targets[index];
        let t = if t.is_finite() { t } else { 0.0 };
        if t == self.current {
            return None;
        }
        self.current = t;
        Some(if t > 0.0 {
            Intent::Long {
                fraction: t,
                stop_distance: None,
                target_distance: None,
            }
        } else if t < 0.0 {
            Intent::Short {
                fraction: -t,
                stop_distance: None,
                target_distance: None,
            }
        } else {
            Intent::Flat
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backtest::{Costs, TradeSide};

    type Ohlcv = (Vec<f64>, Vec<f64>, Vec<f64>, Vec<f64>, Vec<f64>);

    fn bars_of(close: &[f64]) -> Ohlcv {
        let open: Vec<f64> = close.to_vec();
        let high: Vec<f64> = close.iter().map(|c| c * 1.01).collect();
        let low: Vec<f64> = close.iter().map(|c| c * 0.99).collect();
        (open, high, low, close.to_vec(), vec![1.0; close.len()])
    }

    fn free() -> BacktestConfig {
        BacktestConfig {
            initial_equity: 1_000.0,
            periods_per_year: 252.0,
            costs: Costs {
                fee_rate: 0.0,
                spread_bps: 0.0,
                slippage_bps: 0.0,
                latency_bars: 0,
                latency_ms: 0,
            },
        }
    }

    #[test]
    fn vectorized_trades_at_the_next_open_without_costs() {
        let close = [100.0, 100.0, 110.0, 121.0, 121.0];
        let (o, h, l, c, v) = bars_of(&close);
        let bars = BarInput {
            open: &o,
            high: &h,
            low: &l,
            close: &c,
            volume: &v,
            ts_open_ms: None,
        };
        // Long from the close of bar 0: fills at the open of bar 1 (100), exits at bar 3's
        // decision -> open of bar 4 (121).
        let result = run_vectorized(&bars, &[1.0, 1.0, 1.0, 0.0, 0.0], &free()).unwrap();
        assert_eq!(result.trades.len(), 1);
        let t = &result.trades[0];
        assert_eq!((t.entry_index, t.exit_index), (1, 4));
        assert_eq!(t.side, TradeSide::Long);
        assert!((t.pnl - 210.0).abs() < 1e-9);
        assert!((result.equity[4] - 1_210.0).abs() < 1e-9);
        assert!((result.metrics.total_return - 0.21).abs() < 1e-12);
        assert_eq!(result.position, vec![0.0, 10.0, 10.0, 10.0, 0.0]);
    }

    #[test]
    fn costs_and_latency_are_charged() {
        let close = [100.0, 100.0, 100.0, 100.0];
        let (o, h, l, c, v) = bars_of(&close);
        let bars = BarInput {
            open: &o,
            high: &h,
            low: &l,
            close: &c,
            volume: &v,
            ts_open_ms: None,
        };
        let mut config = free();
        config.costs = Costs {
            fee_rate: 0.001,
            spread_bps: 10.0,
            slippage_bps: 5.0,
            latency_bars: 1,
            latency_ms: 0,
        };
        let result = run_vectorized(&bars, &[1.0, 0.0, 0.0, 0.0], &config).unwrap();
        let t = &result.trades[0];
        // Decision at bar 0, one bar of latency: entry at bar 2; the exit decided at bar 1
        // waits for bar 3.
        assert_eq!((t.entry_index, t.exit_index), (2, 3));
        assert!((t.entry_price - 100.1).abs() < 1e-12);
        assert!((t.exit_price - 99.9).abs() < 1e-12);
        let qty = 1_000.0 / 100.1;
        let expected = qty * (99.9 - 100.1) - qty * 100.1 * 0.001 - qty * 99.9 * 0.001;
        assert!((t.pnl - expected).abs() < 1e-9);
        assert!((result.metrics.fees - (qty * 100.1 + qty * 99.9) * 0.001).abs() < 1e-9);
    }

    struct EnterOnce {
        intent: Intent,
    }

    impl Strategy for EnterOnce {
        fn on_bar(&mut self, index: usize, position: PositionSide) -> Option<Intent> {
            (index == 0 && position == PositionSide::Flat).then_some(self.intent)
        }
    }

    #[test]
    fn stops_win_ties_and_gaps_fill_at_the_open() {
        // Bar 2 reaches both the stop (95) and the target (110): the stop is assumed first.
        let o = [100.0, 100.0, 100.0, 100.0];
        let h = [101.0, 101.0, 111.0, 101.0];
        let l = [99.0, 99.0, 94.0, 99.0];
        let c = [100.0, 100.0, 100.0, 100.0];
        let v = [1.0; 4];
        let bars = BarInput {
            open: &o,
            high: &h,
            low: &l,
            close: &c,
            volume: &v,
            ts_open_ms: None,
        };
        let intent = Intent::Long {
            fraction: 1.0,
            stop_distance: Some(5.0),
            target_distance: Some(10.0),
        };
        let result = run_bars(&bars, &mut EnterOnce { intent }, &free()).unwrap();
        let t = &result.trades[0];
        assert_eq!(t.exit_reason, ExitReason::Stop);
        assert_eq!(t.exit_price, 95.0);
        assert!((t.r_multiple.unwrap() + 1.0).abs() < 1e-12);

        // A gap down through the stop fills at the open.
        let o = [100.0, 100.0, 90.0, 90.0];
        let l = [99.0, 99.0, 89.0, 89.0];
        let h = [101.0, 101.0, 91.0, 91.0];
        let bars = BarInput {
            open: &o,
            high: &h,
            low: &l,
            close: &c,
            volume: &v,
            ts_open_ms: None,
        };
        let result = run_bars(&bars, &mut EnterOnce { intent }, &free()).unwrap();
        assert_eq!(result.trades[0].exit_price, 90.0);
        assert_eq!(result.trades[0].exit_index, 2);
    }

    #[test]
    fn shorts_profit_from_falls_and_reverse_on_long_signals() {
        let close = [100.0, 100.0, 90.0, 90.0, 99.0, 99.0];
        let (o, h, l, c, v) = bars_of(&close);
        let bars = BarInput {
            open: &o,
            high: &h,
            low: &l,
            close: &c,
            volume: &v,
            ts_open_ms: None,
        };
        let result = run_vectorized(&bars, &[-1.0, -1.0, 1.0, 1.0, 1.0, 1.0], &free()).unwrap();
        assert_eq!(result.trades.len(), 2);
        let short = &result.trades[0];
        assert_eq!(short.side, TradeSide::Short);
        assert_eq!(short.exit_reason, ExitReason::Reverse);
        assert!((short.pnl - 100.0).abs() < 1e-9); // 10 units, 100 -> 90
        let long = &result.trades[1];
        assert_eq!(long.exit_reason, ExitReason::EndOfData);
        assert!((long.pnl - (1_100.0 / 90.0) * 9.0).abs() < 1e-9);
    }

    #[test]
    fn rejects_bad_input() {
        let (o, h, l, c, v) = bars_of(&[100.0, 0.0]);
        let bars = BarInput {
            open: &o,
            high: &h,
            low: &l,
            close: &c,
            volume: &v,
            ts_open_ms: None,
        };
        assert!(run_vectorized(&bars, &[0.0, 0.0], &free()).is_err());
        let (o, h, l, c, v) = bars_of(&[100.0, 101.0]);
        let bars = BarInput {
            open: &o,
            high: &h,
            low: &l,
            close: &c,
            volume: &v,
            ts_open_ms: None,
        };
        assert!(run_vectorized(&bars, &[2.0, 0.0], &free()).is_err());
        assert!(run_vectorized(&bars, &[0.0], &free()).is_err());
    }
}
