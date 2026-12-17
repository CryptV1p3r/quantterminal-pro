//! Limit order book reconstruction from level updates.
//!
//! An update sets the resting size at one price level of one side; size `0` removes the level.
//! Rows flagged as snapshot rows that share a timestamp form one snapshot: the first of them
//! clears both sides, the rest load the book. This matches the snapshot-then-delta feeds of
//! crypto venues (Binance, Bybit, OKX, Hyperliquid `l2Book`) and CME MBP replays.

use std::collections::BTreeMap;

use serde::Serialize;

use super::{Grid, Result, check_lengths, check_times, invalid};

/// Level updates as columns.
#[derive(Debug, Clone, Copy)]
pub struct BookUpdates<'a> {
    /// Epoch milliseconds, non-decreasing.
    pub ts_ms: &'a [f64],
    /// `+1` for a bid level, `-1` for an ask level.
    pub side: &'a [f64],
    /// Level price.
    pub price: &'a [f64],
    /// Resting size after the update (`0` removes the level).
    pub size: &'a [f64],
    /// `1` for snapshot rows, `0` for incremental rows.
    pub snapshot: &'a [f64],
}

impl BookUpdates<'_> {
    /// Number of updates.
    pub fn len(&self) -> usize {
        self.ts_ms.len()
    }

    /// Whether there are no updates.
    pub fn is_empty(&self) -> bool {
        self.ts_ms.is_empty()
    }

    /// Validates lengths, order and values.
    pub fn check(&self) -> Result<()> {
        check_lengths(
            self.len(),
            &[
                ("side", self.side.len()),
                ("price", self.price.len()),
                ("size", self.size.len()),
                ("snapshot", self.snapshot.len()),
            ],
        )?;
        check_times("book ts_ms", self.ts_ms)?;
        for i in 0..self.len() {
            if self.side[i] != 1.0 && self.side[i] != -1.0 {
                return Err(invalid(format!(
                    "book side[{i}] must be +1 (bid) or -1 (ask), got {}",
                    self.side[i]
                )));
            }
            if !self.price[i].is_finite() {
                return Err(invalid(format!("book price[{i}] is not finite")));
            }
            if !(self.size[i].is_finite() && self.size[i] >= 0.0) {
                return Err(invalid(format!("book size[{i}] must be zero or positive")));
            }
            if self.snapshot[i] != 0.0 && self.snapshot[i] != 1.0 {
                return Err(invalid(format!("book snapshot[{i}] must be 0 or 1")));
            }
        }
        Ok(())
    }
}

/// One price level.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Level {
    /// Level price.
    pub price: f64,
    /// Resting size.
    pub size: f64,
}

/// Best levels of both sides, best first.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Ladder {
    /// Bids, highest first.
    pub bids: Vec<Level>,
    /// Asks, lowest first.
    pub asks: Vec<Level>,
}

/// A limit order book keyed by tick index.
#[derive(Debug, Clone)]
pub struct OrderBook {
    grid: Grid,
    bids: BTreeMap<i64, f64>,
    asks: BTreeMap<i64, f64>,
}

impl OrderBook {
    /// An empty book on a `tick_size` grid.
    pub fn new(tick_size: f64) -> Result<Self> {
        Ok(Self {
            grid: Grid::new(tick_size)?,
            bids: BTreeMap::new(),
            asks: BTreeMap::new(),
        })
    }

    /// Tick size of the grid.
    pub fn tick_size(&self) -> f64 {
        self.grid.tick_size()
    }

    /// Removes every level.
    pub fn clear(&mut self) {
        self.bids.clear();
        self.asks.clear();
    }

    /// Sets the size of a level (`0` removes it). `side` is `+1` bid, `-1` ask.
    pub fn set(&mut self, side: f64, price: f64, size: f64) {
        let book = if side > 0.0 {
            &mut self.bids
        } else {
            &mut self.asks
        };
        let tick = self.grid.tick(price);
        if size > 0.0 {
            book.insert(tick, size);
        } else {
            book.remove(&tick);
        }
    }

    /// Resting size at `price` on `side` (`0` when the level is empty).
    pub fn size_at(&self, side: f64, price: f64) -> f64 {
        let book = if side > 0.0 { &self.bids } else { &self.asks };
        book.get(&self.grid.tick(price)).copied().unwrap_or(0.0)
    }

    /// Highest bid.
    pub fn best_bid(&self) -> Option<Level> {
        self.bids.iter().next_back().map(|(&t, &size)| Level {
            price: self.grid.price(t),
            size,
        })
    }

    /// Lowest ask.
    pub fn best_ask(&self) -> Option<Level> {
        self.asks.iter().next().map(|(&t, &size)| Level {
            price: self.grid.price(t),
            size,
        })
    }

    /// The best `depth` levels of each side.
    pub fn ladder(&self, depth: usize) -> Ladder {
        let level = |(&t, &size): (&i64, &f64)| Level {
            price: self.grid.price(t),
            size,
        };
        Ladder {
            bids: self.bids.iter().rev().take(depth).map(level).collect(),
            asks: self.asks.iter().take(depth).map(level).collect(),
        }
    }

    /// Number of levels on each side: `(bids, asks)`.
    pub fn depth(&self) -> (usize, usize) {
        (self.bids.len(), self.asks.len())
    }
}

/// Replays updates forward in time.
#[derive(Debug)]
pub struct BookReplay<'a> {
    updates: BookUpdates<'a>,
    book: OrderBook,
    next: usize,
}

impl<'a> BookReplay<'a> {
    /// Validates `updates` and starts with an empty book.
    pub fn new(updates: BookUpdates<'a>, tick_size: f64) -> Result<Self> {
        updates.check()?;
        Ok(Self {
            updates,
            book: OrderBook::new(tick_size)?,
            next: 0,
        })
    }

    /// The book as replayed so far.
    pub fn book(&self) -> &OrderBook {
        &self.book
    }

    /// Time of the last applied update.
    pub fn last_ts(&self) -> Option<f64> {
        self.next.checked_sub(1).map(|i| self.updates.ts_ms[i])
    }

    fn apply(&mut self, i: usize) {
        let u = &self.updates;
        let starts_snapshot = u.snapshot[i] == 1.0
            && (i == 0 || u.snapshot[i - 1] != 1.0 || u.ts_ms[i - 1] != u.ts_ms[i]);
        if starts_snapshot {
            self.book.clear();
        }
        self.book.set(u.side[i], u.price[i], u.size[i]);
    }

    /// Applies every update stamped strictly before `ts_ms` (the book a trade at `ts_ms` met).
    pub fn advance_before(&mut self, ts_ms: f64) {
        while self.next < self.updates.len() && self.updates.ts_ms[self.next] < ts_ms {
            self.apply(self.next);
            self.next += 1;
        }
    }

    /// Applies every update stamped at or before `ts_ms`.
    pub fn advance_through(&mut self, ts_ms: f64) {
        while self.next < self.updates.len() && self.updates.ts_ms[self.next] <= ts_ms {
            self.apply(self.next);
            self.next += 1;
        }
    }
}

/// Best bid and ask prevailing just before each trade time (`NaN` when a side is empty).
pub fn prevailing_quotes(
    updates: BookUpdates<'_>,
    tick_size: f64,
    trade_ts_ms: &[f64],
) -> Result<(Vec<f64>, Vec<f64>)> {
    check_times("trade ts_ms", trade_ts_ms)?;
    let mut replay = BookReplay::new(updates, tick_size)?;
    let mut bid = Vec::with_capacity(trade_ts_ms.len());
    let mut ask = Vec::with_capacity(trade_ts_ms.len());
    for &t in trade_ts_ms {
        replay.advance_before(t);
        bid.push(replay.book().best_bid().map_or(f64::NAN, |l| l.price));
        ask.push(replay.book().best_ask().map_or(f64::NAN, |l| l.price));
    }
    Ok((bid, ask))
}

/// The book at one moment.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BookSnapshot {
    /// The requested time (epoch ms); the book includes updates stamped at or before it.
    pub ts_ms: f64,
    /// The best levels.
    #[serde(flatten)]
    pub ladder: Ladder,
    /// Levels on each side in the whole book.
    pub bid_levels: usize,
    /// Levels on the ask side in the whole book.
    pub ask_levels: usize,
}

/// The best `depth` levels at each time in `at_ms` (non-decreasing), in one pass.
pub fn book_snapshots(
    updates: BookUpdates<'_>,
    tick_size: f64,
    at_ms: &[f64],
    depth: usize,
) -> Result<Vec<BookSnapshot>> {
    check_times("at_ms", at_ms)?;
    if depth == 0 {
        return Err(invalid("depth must be at least 1"));
    }
    let mut replay = BookReplay::new(updates, tick_size)?;
    Ok(at_ms
        .iter()
        .map(|&t| {
            replay.advance_through(t);
            let (bid_levels, ask_levels) = replay.book().depth();
            BookSnapshot {
                ts_ms: t,
                ladder: replay.book().ladder(depth),
                bid_levels,
                ask_levels,
            }
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Rows {
        ts: Vec<f64>,
        side: Vec<f64>,
        price: Vec<f64>,
        size: Vec<f64>,
        snapshot: Vec<f64>,
    }

    impl Rows {
        fn new(rows: &[(f64, f64, f64, f64, f64)]) -> Self {
            Self {
                ts: rows.iter().map(|r| r.0).collect(),
                side: rows.iter().map(|r| r.1).collect(),
                price: rows.iter().map(|r| r.2).collect(),
                size: rows.iter().map(|r| r.3).collect(),
                snapshot: rows.iter().map(|r| r.4).collect(),
            }
        }

        fn updates(&self) -> BookUpdates<'_> {
            BookUpdates {
                ts_ms: &self.ts,
                side: &self.side,
                price: &self.price,
                size: &self.size,
                snapshot: &self.snapshot,
            }
        }
    }

    fn sample() -> Rows {
        Rows::new(&[
            // Snapshot at t=1.
            (1.0, 1.0, 99.9, 5.0, 1.0),
            (1.0, 1.0, 99.8, 7.0, 1.0),
            (1.0, -1.0, 100.0, 4.0, 1.0),
            (1.0, -1.0, 100.1, 9.0, 1.0),
            // Deltas.
            (2.0, -1.0, 100.0, 0.0, 0.0),
            (2.0, 1.0, 99.95, 3.0, 0.0),
            (3.0, -1.0, 100.05, 2.0, 0.0),
            // A new snapshot replaces everything.
            (4.0, 1.0, 101.0, 1.0, 1.0),
            (4.0, -1.0, 101.1, 1.0, 1.0),
        ])
    }

    #[test]
    fn replays_deltas_and_snapshots() {
        let rows = sample();
        let snaps = book_snapshots(rows.updates(), 0.05, &[1.0, 2.0, 3.0, 4.0], 3).unwrap();
        assert_eq!(
            snaps[0].ladder.bids[0],
            Level {
                price: 99.9,
                size: 5.0
            }
        );
        assert_eq!(
            snaps[0].ladder.asks[0],
            Level {
                price: 100.0,
                size: 4.0
            }
        );
        assert_eq!(snaps[1].ladder.bids[0].price, 99.95);
        assert_eq!(snaps[1].ladder.asks[0].price, 100.1);
        assert_eq!(snaps[1].ladder.bids.len(), 3);
        assert_eq!(
            snaps[2].ladder.asks[0],
            Level {
                price: 100.05,
                size: 2.0
            }
        );
        assert_eq!(snaps[3].bid_levels, 1);
        assert_eq!(snaps[3].ask_levels, 1);
        assert_eq!(snaps[3].ladder.bids[0].price, 101.0);
    }

    #[test]
    fn prevailing_quotes_exclude_updates_at_the_trade_time() {
        let rows = sample();
        let (bid, ask) = prevailing_quotes(rows.updates(), 0.05, &[0.5, 2.0, 2.5]).unwrap();
        assert!(bid[0].is_nan() && ask[0].is_nan());
        // At t=2 the trade meets the t=1 book.
        assert_eq!((bid[1], ask[1]), (99.9, 100.0));
        assert_eq!((bid[2], ask[2]), (99.95, 100.1));
    }

    #[test]
    fn rejects_bad_rows() {
        let mut rows = sample();
        rows.side[2] = 0.0;
        assert!(BookReplay::new(rows.updates(), 0.05).is_err());
        let mut rows = sample();
        rows.ts[3] = 0.0;
        assert!(BookReplay::new(rows.updates(), 0.05).is_err());
        assert!(OrderBook::new(0.0).is_err());
        assert!(book_snapshots(sample().updates(), 0.05, &[1.0], 0).is_err());
    }
}
