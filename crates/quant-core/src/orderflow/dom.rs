//! Depth-of-market events: icebergs (hidden size refilling a level) and absorption (heavy
//! aggressive volume at a price that does not give way).

use std::collections::{HashMap, HashSet, VecDeque};

use serde::{Deserialize, Serialize};

use super::book::BookUpdates;
use super::{Grid, Result, Trades, invalid};

/// Iceberg and absorption settings. Every field has a default.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct DomConfig {
    /// An iceberg trades more than this multiple of the largest size the level displayed.
    pub iceberg_ratio: f64,
    /// Refills the level must show (size restored after executions).
    pub min_refills: u32,
    /// Minimum volume executed against the level.
    pub min_iceberg_volume: f64,
    /// Window for absorption, in milliseconds.
    pub absorption_window_ms: f64,
    /// Aggressive volume at one price within the window that counts as absorption. Absent:
    /// 20 × the median trade size of the input.
    pub absorption_volume: Option<f64>,
}

impl Default for DomConfig {
    fn default() -> Self {
        Self {
            iceberg_ratio: 2.0,
            min_refills: 1,
            min_iceberg_volume: 0.0,
            absorption_window_ms: 5_000.0,
            absorption_volume: None,
        }
    }
}

impl DomConfig {
    fn check(&self) -> Result<()> {
        if !(self.iceberg_ratio.is_finite() && self.iceberg_ratio >= 1.0) {
            return Err(invalid("iceberg_ratio must be at least 1"));
        }
        if !(self.min_iceberg_volume.is_finite() && self.min_iceberg_volume >= 0.0) {
            return Err(invalid("min_iceberg_volume must be zero or positive"));
        }
        if !(self.absorption_window_ms.is_finite() && self.absorption_window_ms > 0.0) {
            return Err(invalid("absorption_window_ms must be positive"));
        }
        if let Some(v) = self.absorption_volume {
            if !(v.is_finite() && v > 0.0) {
                return Err(invalid("absorption_volume must be positive"));
            }
        }
        Ok(())
    }
}

/// Book side of an event.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BookSide {
    /// Resting buy orders (hit by sellers).
    Bid,
    /// Resting sell orders (lifted by buyers).
    Ask,
}

impl BookSide {
    fn of_update(side: f64) -> Self {
        if side > 0.0 { Self::Bid } else { Self::Ask }
    }

    /// The side an aggressor trades against: buyers lift asks, sellers hit bids.
    fn hit_by(aggressor: f64) -> Self {
        if aggressor > 0.0 {
            Self::Ask
        } else {
            Self::Bid
        }
    }
}

/// A level that executed far more than it ever displayed, refilling as it was hit.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Iceberg {
    /// Side of the resting order.
    pub side: BookSide,
    /// Level price.
    pub price: f64,
    /// When the level appeared (or first traded).
    pub start_ts_ms: f64,
    /// When the level first met the iceberg criteria.
    pub detected_ts_ms: f64,
    /// When the level left the book; absent while it rests.
    pub end_ts_ms: Option<f64>,
    /// Volume executed against the level.
    pub traded: f64,
    /// Largest size the level displayed.
    pub max_displayed: f64,
    /// Times the displayed size was restored after executions.
    pub refills: u32,
}

#[derive(Debug)]
struct Episode {
    start: f64,
    displayed: f64,
    max_displayed: f64,
    traded: f64,
    traded_since_update: f64,
    refills: u32,
    detected: Option<f64>,
}

impl Episode {
    fn new(start: f64, displayed: f64) -> Self {
        Self {
            start,
            displayed,
            max_displayed: displayed,
            traded: 0.0,
            traded_since_update: 0.0,
            refills: 0,
            detected: None,
        }
    }

    fn check(&mut self, ts: f64, config: &DomConfig) {
        if self.detected.is_none()
            && self.traded > 0.0
            && self.traded >= config.min_iceberg_volume
            && self.traded > config.iceberg_ratio * self.max_displayed
            && self.refills >= config.min_refills
        {
            self.detected = Some(ts);
        }
    }
}

struct IcebergScan<'c> {
    grid: Grid,
    config: &'c DomConfig,
    levels: HashMap<(BookSide, i64), Episode>,
    found: Vec<Iceberg>,
}

impl IcebergScan<'_> {
    fn close(&mut self, key: (BookSide, i64), end: Option<f64>) {
        if let Some(e) = self.levels.remove(&key) {
            if let Some(detected) = e.detected {
                self.found.push(Iceberg {
                    side: key.0,
                    price: self.grid.price(key.1),
                    start_ts_ms: e.start,
                    detected_ts_ms: detected,
                    end_ts_ms: end,
                    traded: e.traded,
                    max_displayed: e.max_displayed,
                    refills: e.refills,
                });
            }
        }
    }

    fn trade(&mut self, ts: f64, price: f64, size: f64, aggressor: f64) {
        let key = (BookSide::hit_by(aggressor), self.grid.tick(price));
        let e = self
            .levels
            .entry(key)
            .or_insert_with(|| Episode::new(ts, 0.0));
        e.traded += size;
        e.traded_since_update += size;
        e.check(ts, self.config);
    }

    fn update(&mut self, ts: f64, side: f64, price: f64, size: f64) {
        let key = (BookSide::of_update(side), self.grid.tick(price));
        match self.levels.get_mut(&key) {
            Some(e) => {
                // Size beyond what is left after the executions since the last update means the
                // level was reloaded.
                let expected = (e.displayed - e.traded_since_update).max(0.0);
                if e.traded_since_update > 0.0 && size > expected {
                    e.refills += 1;
                }
                e.displayed = size;
                e.max_displayed = e.max_displayed.max(size);
                e.traded_since_update = 0.0;
                e.check(ts, self.config);
                if size == 0.0 {
                    self.close(key, Some(ts));
                }
            }
            None if size > 0.0 => {
                self.levels.insert(key, Episode::new(ts, size));
            }
            None => {}
        }
    }
}

/// Finds iceberg orders by replaying trades and book updates together (trades first within one
/// millisecond). A level qualifies once the volume executed against it exceeds
/// `iceberg_ratio` × the largest size it displayed and it refilled at least `min_refills`
/// times. Events are ordered by detection time, then price, bids first.
pub fn icebergs(
    updates: BookUpdates<'_>,
    trades: &Trades<'_>,
    tick_size: f64,
    config: &DomConfig,
) -> Result<Vec<Iceberg>> {
    updates.check()?;
    trades.check()?;
    config.check()?;
    let mut scan = IcebergScan {
        grid: Grid::new(tick_size)?,
        config,
        levels: HashMap::new(),
        found: Vec::new(),
    };
    let (mut i, mut u) = (0, 0);
    while i < trades.len() || u < updates.len() {
        let take_trade =
            u >= updates.len() || (i < trades.len() && trades.ts_ms[i] <= updates.ts_ms[u]);
        if take_trade {
            scan.trade(
                trades.ts_ms[i],
                trades.price[i],
                trades.size[i],
                trades.side[i],
            );
            i += 1;
            continue;
        }
        let ts = updates.ts_ms[u];
        let starts_snapshot = updates.snapshot[u] == 1.0
            && (u == 0 || updates.snapshot[u - 1] != 1.0 || updates.ts_ms[u - 1] != ts);
        if starts_snapshot {
            // Levels missing from the new snapshot left the book.
            let mut present = HashSet::new();
            let mut k = u;
            while k < updates.len() && updates.snapshot[k] == 1.0 && updates.ts_ms[k] == ts {
                if updates.size[k] > 0.0 {
                    present.insert((
                        BookSide::of_update(updates.side[k]),
                        scan.grid.tick(updates.price[k]),
                    ));
                }
                k += 1;
            }
            let gone: Vec<_> = scan
                .levels
                .keys()
                .filter(|key| !present.contains(key))
                .copied()
                .collect();
            for key in gone {
                scan.close(key, Some(ts));
            }
        }
        scan.update(ts, updates.side[u], updates.price[u], updates.size[u]);
        u += 1;
    }
    let open: Vec<_> = scan.levels.keys().copied().collect();
    for key in open {
        scan.close(key, None);
    }
    // Closing order follows hash map iteration, so the sort key must be total.
    scan.found.sort_by(|a, b| {
        a.detected_ts_ms
            .total_cmp(&b.detected_ts_ms)
            .then(a.price.total_cmp(&b.price))
            .then((a.side == BookSide::Ask).cmp(&(b.side == BookSide::Ask)))
    });
    Ok(scan.found)
}

/// Heavy aggressive volume at one price that the passive side absorbed.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Absorption {
    /// `bid`: sellers hit a bid that held. `ask`: buyers lifted an offer that held.
    pub side: BookSide,
    /// The absorbing price.
    pub price: f64,
    /// When the window volume reached the threshold.
    pub ts_ms: f64,
    /// Aggressive volume at the price within the window at that moment.
    pub volume: f64,
    /// First later trade through the price (below a bid, above an ask); absent if it held.
    pub broken_ts_ms: Option<f64>,
}

/// Median of positive sizes (0 for none).
fn median(values: &[f64]) -> f64 {
    let mut v = values.to_vec();
    v.sort_by(f64::total_cmp);
    match v.len() {
        0 => 0.0,
        n if n % 2 == 1 => v[n / 2],
        n => 0.5 * (v[n / 2 - 1] + v[n / 2]),
    }
}

/// Monotonic deque for a sliding-window minimum (`sign = 1`) or maximum (`sign = -1`).
struct Extreme {
    sign: i64,
    items: VecDeque<(usize, i64)>,
}

impl Extreme {
    fn push(&mut self, index: usize, tick: i64) {
        while self
            .items
            .back()
            .is_some_and(|&(_, t)| self.sign * t >= self.sign * tick)
        {
            self.items.pop_back();
        }
        self.items.push_back((index, tick));
    }

    fn expire(&mut self, first: usize) {
        while self.items.front().is_some_and(|&(i, _)| i < first) {
            self.items.pop_front();
        }
    }

    fn value(&self) -> Option<i64> {
        self.items.front().map(|&(_, t)| t)
    }
}

/// Finds absorption: within `absorption_window_ms`, aggressive sells at one price reach
/// `absorption_volume` while no trade in the window printed below it (bid absorption), or
/// aggressive buys at one price reach it while nothing printed above (ask absorption). A price
/// fires again only after a trade goes through it.
pub fn absorption(
    trades: &Trades<'_>,
    tick_size: f64,
    config: &DomConfig,
) -> Result<Vec<Absorption>> {
    trades.check()?;
    config.check()?;
    let grid = Grid::new(tick_size)?;
    let threshold = config
        .absorption_volume
        .unwrap_or_else(|| 20.0 * median(trades.size));
    let mut events: Vec<Absorption> = Vec::new();
    let mut window_volume: HashMap<(BookSide, i64), f64> = HashMap::new();
    let mut active: HashMap<(BookSide, i64), usize> = HashMap::new();
    let mut lows = Extreme {
        sign: 1,
        items: VecDeque::new(),
    };
    let mut highs = Extreme {
        sign: -1,
        items: VecDeque::new(),
    };
    let ticks: Vec<i64> = trades.price.iter().map(|&p| grid.tick(p)).collect();
    let mut first = 0;
    for i in 0..trades.len() {
        let ts = trades.ts_ms[i];
        while trades.ts_ms[first] <= ts - config.absorption_window_ms {
            let key = (BookSide::hit_by(trades.side[first]), ticks[first]);
            if let Some(v) = window_volume.get_mut(&key) {
                *v -= trades.size[first];
                if *v <= 1e-12 * trades.size[first] {
                    window_volume.remove(&key);
                }
            }
            first += 1;
        }
        lows.push(i, ticks[i]);
        highs.push(i, ticks[i]);
        lows.expire(first);
        highs.expire(first);
        // A trade through an absorbing price ends that event.
        active.retain(|&(side, tick), &mut k| {
            let through = match side {
                BookSide::Bid => ticks[i] < tick,
                BookSide::Ask => ticks[i] > tick,
            };
            if through {
                events[k].broken_ts_ms = Some(ts);
            }
            !through
        });
        let key = (BookSide::hit_by(trades.side[i]), ticks[i]);
        let volume = {
            let v = window_volume.entry(key).or_insert(0.0);
            *v += trades.size[i];
            *v
        };
        let held = match key.0 {
            BookSide::Bid => lows.value() >= Some(key.1),
            BookSide::Ask => highs.value() <= Some(key.1),
        };
        if volume >= threshold && held && !active.contains_key(&key) {
            active.insert(key, events.len());
            events.push(Absorption {
                side: key.0,
                price: grid.price(key.1),
                ts_ms: ts,
                volume,
                broken_ts_ms: None,
            });
        }
    }
    Ok(events)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn trades<'a>(ts: &'a [f64], price: &'a [f64], size: &'a [f64], side: &'a [f64]) -> Trades<'a> {
        Trades {
            ts_ms: ts,
            price,
            size,
            side,
        }
    }

    #[test]
    fn detects_a_refilling_ask() {
        // The 100.5 offer shows 5, is lifted for 5 three times and reloads to 5 each time.
        let u_ts = [0.0, 0.0, 1.0, 2.0, 3.0, 4.0];
        let u_side = [1.0, -1.0, -1.0, -1.0, -1.0, -1.0];
        let u_price = [100.0, 100.5, 100.5, 100.5, 100.5, 100.5];
        let u_size = [8.0, 5.0, 5.0, 5.0, 2.0, 0.0];
        let u_snap = [1.0, 1.0, 0.0, 0.0, 0.0, 0.0];
        let updates = BookUpdates {
            ts_ms: &u_ts,
            side: &u_side,
            price: &u_price,
            size: &u_size,
            snapshot: &u_snap,
        };
        let t_ts = [1.0, 2.0, 3.0, 4.0];
        let t_price = [100.5; 4];
        let t_size = [5.0, 5.0, 3.0, 2.0];
        let t_side = [1.0; 4];
        let config = DomConfig::default();
        let found = icebergs(
            updates,
            &trades(&t_ts, &t_price, &t_size, &t_side),
            0.5,
            &config,
        )
        .unwrap();
        assert_eq!(found.len(), 1);
        let ice = &found[0];
        assert_eq!(ice.side, BookSide::Ask);
        assert_eq!(ice.price, 100.5);
        assert_eq!((ice.traded, ice.max_displayed, ice.refills), (15.0, 5.0, 2));
        // 15 > 2 × 5 after the third trade (t = 3), with two refills by then.
        assert_eq!(ice.detected_ts_ms, 3.0);
        assert_eq!(ice.end_ts_ms, Some(4.0));
        assert_eq!(ice.start_ts_ms, 0.0);

        // An ordinary level that is simply consumed is not an iceberg.
        let u_size = [8.0, 5.0, 0.0, 0.0, 0.0, 0.0];
        let updates = BookUpdates {
            size: &u_size,
            ..updates
        };
        let t_size = [5.0, 0.1, 0.1, 0.1];
        let found = icebergs(
            updates,
            &trades(&t_ts, &t_price, &t_size, &t_side),
            0.5,
            &config,
        )
        .unwrap();
        assert!(found.is_empty());
    }

    #[test]
    fn detects_bid_absorption_and_its_break() {
        // Sellers hit 99.0 repeatedly; nothing prints below until t = 9000.
        let ts = [0.0, 1000.0, 2000.0, 2500.0, 3000.0, 9000.0];
        let price = [99.5, 99.0, 99.0, 99.0, 99.25, 98.75];
        let size = [1.0, 10.0, 15.0, 10.0, 1.0, 1.0];
        let side = [1.0, -1.0, -1.0, -1.0, 1.0, -1.0];
        let config = DomConfig {
            absorption_volume: Some(30.0),
            ..DomConfig::default()
        };
        let events = absorption(&trades(&ts, &price, &size, &side), 0.25, &config).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].side, BookSide::Bid);
        assert_eq!(events[0].price, 99.0);
        assert_eq!(events[0].ts_ms, 2500.0);
        assert_eq!(events[0].volume, 35.0);
        assert_eq!(events[0].broken_ts_ms, Some(9000.0));

        // The same volume with a print below the price inside the window is not absorption.
        let price = [98.75, 99.0, 99.0, 99.0, 99.25, 98.75];
        let events = absorption(&trades(&ts, &price, &size, &side), 0.25, &config).unwrap();
        assert!(events.is_empty());

        // Volume outside the window does not count: 10 expires before the third hit.
        let ts = [0.0, 1000.0, 5500.0, 6500.0, 7000.0, 9000.0];
        let events = absorption(
            &trades(&ts, &[99.5, 99.0, 99.0, 99.0, 99.25, 98.75], &size, &side),
            0.25,
            &config,
        )
        .unwrap();
        assert!(events.is_empty());
        assert_eq!(median(&[3.0, 1.0, 2.0, 10.0]), 2.5);
    }
}
