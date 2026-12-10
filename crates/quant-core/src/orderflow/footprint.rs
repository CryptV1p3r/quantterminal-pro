//! Footprint bars, trade volume profiles and delta bars (CVD candles).
//!
//! A footprint splits each bar's volume by price row and aggressor: `bid` is volume that sold
//! into the bid (seller-initiated), `ask` is volume that bought from the ask (buyer-initiated).
//! Rows are `row_ticks` ticks tall and every row between the bar's low and high is present, so
//! untraded rows inside the range show as zeros. Nothing is capped: every bar, row and zone is
//! returned.

use serde::{Deserialize, Serialize};

use super::{Grid, Result, Trades, check_times, invalid};
use crate::indicators::value_area_rows;

/// Most rows one bar or profile may span. A bar this tall means the tick size or row height is
/// far too small for the instrument, so the call fails rather than allocate millions of rows.
pub const MAX_ROWS: i64 = 200_000;

/// Which neighbouring cell an imbalance compares against.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImbalanceMode {
    /// Ask volume at a row against bid volume one row lower, and bid volume at a row against
    /// ask volume one row higher (how aggressive orders cross the spread).
    #[default]
    Diagonal,
    /// Ask volume against bid volume at the same row.
    Horizontal,
}

/// Footprint settings. Every field has a default.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct FootprintConfig {
    /// Bar length in milliseconds (bars align to the Unix epoch).
    pub timeframe_ms: i64,
    /// Ticks per footprint row.
    pub row_ticks: i64,
    /// Diagonal or horizontal comparison.
    pub imbalance: ImbalanceMode,
    /// A cell is imbalanced when its volume is at least this multiple of the compared cell.
    pub imbalance_ratio: f64,
    /// Minimum volume of the dominant cell for an imbalance.
    pub min_imbalance_volume: f64,
    /// Consecutive imbalanced rows that make a stacked imbalance zone.
    pub stacked_rows: usize,
    /// Share of volume in the value area.
    pub value_area: f64,
}

impl Default for FootprintConfig {
    fn default() -> Self {
        Self {
            timeframe_ms: 60_000,
            row_ticks: 1,
            imbalance: ImbalanceMode::Diagonal,
            imbalance_ratio: 3.0,
            min_imbalance_volume: 0.0,
            stacked_rows: 3,
            value_area: 0.7,
        }
    }
}

impl FootprintConfig {
    fn check(&self) -> Result<()> {
        if self.timeframe_ms <= 0 {
            return Err(invalid("timeframe_ms must be positive"));
        }
        if self.row_ticks < 1 {
            return Err(invalid("row_ticks must be at least 1"));
        }
        if !(self.imbalance_ratio.is_finite() && self.imbalance_ratio >= 1.0) {
            return Err(invalid("imbalance_ratio must be at least 1"));
        }
        if !(self.min_imbalance_volume.is_finite() && self.min_imbalance_volume >= 0.0) {
            return Err(invalid("min_imbalance_volume must be zero or positive"));
        }
        if self.stacked_rows < 2 {
            return Err(invalid("stacked_rows must be at least 2"));
        }
        check_value_area(self.value_area)
    }
}

fn check_value_area(value_area: f64) -> Result<()> {
    if value_area > 0.0 && value_area <= 1.0 {
        Ok(())
    } else {
        Err(invalid("value_area must be in (0, 1]"))
    }
}

/// Volume by price row with the bid/ask split, point of control and value area.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct PriceProfile {
    /// Row prices from the lowest row up (each row's lowest tick).
    pub prices: Vec<f64>,
    /// Seller-initiated volume per row.
    pub bid: Vec<f64>,
    /// Buyer-initiated volume per row.
    pub ask: Vec<f64>,
    /// Price of the row with the most volume (the lowest such row on a tie); `NaN` if empty.
    pub poc: f64,
    /// Lowest row price of the value area.
    pub value_area_low: f64,
    /// Highest row price of the value area.
    pub value_area_high: f64,
}

/// Accumulates volume by row.
#[derive(Debug, Default)]
struct RowAccumulator {
    low: i64,
    bid: Vec<f64>,
    ask: Vec<f64>,
}

impl RowAccumulator {
    fn add(&mut self, row: i64, size: f64, side: f64) -> Result<()> {
        if self.bid.is_empty() {
            self.low = row;
            self.bid.push(0.0);
            self.ask.push(0.0);
        } else if row < self.low {
            let grow = self.low - row;
            check_rows(self.bid.len() as i64 + grow)?;
            let pad = vec![0.0; grow as usize];
            self.bid.splice(0..0, pad.iter().copied());
            self.ask.splice(0..0, pad);
            self.low = row;
        } else if row - self.low >= self.bid.len() as i64 {
            let len = row - self.low + 1;
            check_rows(len)?;
            self.bid.resize(len as usize, 0.0);
            self.ask.resize(len as usize, 0.0);
        }
        let j = (row - self.low) as usize;
        if side > 0.0 {
            self.ask[j] += size;
        } else {
            self.bid[j] += size;
        }
        Ok(())
    }

    fn finish(self, grid: &Grid, row_ticks: i64, value_area: f64) -> PriceProfile {
        if self.bid.is_empty() {
            return PriceProfile {
                poc: f64::NAN,
                value_area_low: f64::NAN,
                value_area_high: f64::NAN,
                ..PriceProfile::default()
            };
        }
        let total: Vec<f64> = self.bid.iter().zip(&self.ask).map(|(b, a)| b + a).collect();
        let (poc, lo, hi) = value_area_rows(&total, value_area);
        let prices: Vec<f64> = (0..self.bid.len() as i64)
            .map(|j| grid.price((self.low + j) * row_ticks))
            .collect();
        PriceProfile {
            poc: prices[poc],
            value_area_low: prices[lo],
            value_area_high: prices[hi],
            prices,
            bid: self.bid,
            ask: self.ask,
        }
    }
}

fn check_rows(rows: i64) -> Result<()> {
    if rows > MAX_ROWS {
        Err(invalid(format!(
            "a profile would span {rows} rows (more than {MAX_ROWS}); raise tick_size or row_ticks"
        )))
    } else {
        Ok(())
    }
}

fn row_of(grid: &Grid, price: f64, row_ticks: i64) -> i64 {
    grid.tick(price).div_euclid(row_ticks)
}

/// Bar open time (epoch ms, aligned to the epoch) of a trade time.
pub fn bucket(ts_ms: f64, timeframe_ms: i64) -> i64 {
    (libm::floor(ts_ms) as i64).div_euclid(timeframe_ms) * timeframe_ms
}

/// Volume profile of trades on the tick grid, split by aggressor.
pub fn trade_profile(
    trades: &Trades<'_>,
    tick_size: f64,
    row_ticks: i64,
    value_area: f64,
) -> Result<PriceProfile> {
    trades.check()?;
    let grid = Grid::new(tick_size)?;
    if row_ticks < 1 {
        return Err(invalid("row_ticks must be at least 1"));
    }
    check_value_area(value_area)?;
    let mut acc = RowAccumulator::default();
    for i in 0..trades.len() {
        acc.add(
            row_of(&grid, trades.price[i], row_ticks),
            trades.size[i],
            trades.side[i],
        )?;
    }
    Ok(acc.finish(&grid, row_ticks, value_area))
}

/// One footprint bar.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FootprintBar {
    /// Bar open time, epoch ms.
    pub ts_open_ms: i64,
    /// First trade price.
    pub open: f64,
    /// Highest trade price.
    pub high: f64,
    /// Lowest trade price.
    pub low: f64,
    /// Last trade price.
    pub close: f64,
    /// Total volume.
    pub volume: f64,
    /// Buyer-initiated volume.
    pub buy_volume: f64,
    /// Seller-initiated volume.
    pub sell_volume: f64,
    /// `buy_volume - sell_volume`.
    pub delta: f64,
    /// Lowest running delta inside the bar, measured after each trade.
    pub delta_min: f64,
    /// Highest running delta inside the bar, measured after each trade.
    pub delta_max: f64,
    /// Number of trades.
    pub trades: usize,
    /// Rows with point of control and value area.
    #[serde(flatten)]
    pub profile: PriceProfile,
    /// Row flags: the ask cell dominates its compared bid cell.
    pub buy_imbalance: Vec<bool>,
    /// Row flags: the bid cell dominates its compared ask cell.
    pub sell_imbalance: Vec<bool>,
}

/// Which side a zone favours.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ZoneSide {
    /// Stacked buy imbalances (support below price).
    Buy,
    /// Stacked sell imbalances (resistance above price).
    Sell,
}

/// A stacked imbalance zone.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ImbalanceZone {
    /// Buy or sell.
    pub side: ZoneSide,
    /// Index of the bar that printed the zone.
    pub bar: usize,
    /// Open time of that bar.
    pub ts_open_ms: i64,
    /// Lowest row price in the zone.
    pub low: f64,
    /// Highest row price in the zone.
    pub high: f64,
    /// Number of stacked rows.
    pub rows: usize,
    /// First later bar that traded through the zone (below `low` for buy zones, above `high`
    /// for sell zones); absent while the zone holds.
    pub mitigated_bar: Option<usize>,
    /// Open time of that bar.
    pub mitigated_ts_ms: Option<i64>,
}

/// Footprint bars and their stacked imbalance zones.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Footprint {
    /// Tick size of the grid.
    pub tick_size: f64,
    /// Height of one row in price.
    pub row_size: f64,
    /// Bars in time order (only bars with trades).
    pub bars: Vec<FootprintBar>,
    /// Every stacked imbalance zone, in bar order then price order.
    pub zones: Vec<ImbalanceZone>,
}

fn dominates(cell: f64, other: f64, config: &FootprintConfig) -> bool {
    cell > 0.0 && cell >= config.min_imbalance_volume && cell >= config.imbalance_ratio * other
}

fn imbalances(bid: &[f64], ask: &[f64], config: &FootprintConfig) -> (Vec<bool>, Vec<bool>) {
    let n = bid.len();
    let mut buy = vec![false; n];
    let mut sell = vec![false; n];
    for j in 0..n {
        let (bid_against, ask_against) = match config.imbalance {
            // Rows outside the bar traded nothing, so they compare as zero.
            ImbalanceMode::Diagonal => (
                if j > 0 { bid[j - 1] } else { 0.0 },
                if j + 1 < n { ask[j + 1] } else { 0.0 },
            ),
            ImbalanceMode::Horizontal => (bid[j], ask[j]),
        };
        buy[j] = dominates(ask[j], bid_against, config);
        sell[j] = dominates(bid[j], ask_against, config);
    }
    (buy, sell)
}

fn stacked(flags: &[bool], min_rows: usize) -> Vec<(usize, usize)> {
    let mut runs = Vec::new();
    let mut start = None;
    for (j, &f) in flags.iter().chain(std::iter::once(&false)).enumerate() {
        match (f, start) {
            (true, None) => start = Some(j),
            (false, Some(s)) => {
                if j - s >= min_rows {
                    runs.push((s, j - 1));
                }
                start = None;
            }
            _ => {}
        }
    }
    runs
}

struct BarBuilder {
    ts_open_ms: i64,
    open: f64,
    high: f64,
    low: f64,
    close: f64,
    buy: f64,
    sell: f64,
    delta_min: f64,
    delta_max: f64,
    trades: usize,
    rows: RowAccumulator,
}

impl BarBuilder {
    fn new(ts_open_ms: i64, price: f64) -> Self {
        Self {
            ts_open_ms,
            open: price,
            high: price,
            low: price,
            close: price,
            buy: 0.0,
            sell: 0.0,
            delta_min: f64::INFINITY,
            delta_max: f64::NEG_INFINITY,
            trades: 0,
            rows: RowAccumulator::default(),
        }
    }

    fn add(&mut self, row: i64, price: f64, size: f64, side: f64) -> Result<()> {
        self.high = self.high.max(price);
        self.low = self.low.min(price);
        self.close = price;
        if side > 0.0 {
            self.buy += size;
        } else {
            self.sell += size;
        }
        let delta = self.buy - self.sell;
        self.delta_min = self.delta_min.min(delta);
        self.delta_max = self.delta_max.max(delta);
        self.trades += 1;
        self.rows.add(row, size, side)
    }

    fn finish(self, grid: &Grid, config: &FootprintConfig) -> FootprintBar {
        let profile = self.rows.finish(grid, config.row_ticks, config.value_area);
        let (buy_imbalance, sell_imbalance) = imbalances(&profile.bid, &profile.ask, config);
        FootprintBar {
            ts_open_ms: self.ts_open_ms,
            open: self.open,
            high: self.high,
            low: self.low,
            close: self.close,
            volume: self.buy + self.sell,
            buy_volume: self.buy,
            sell_volume: self.sell,
            delta: self.buy - self.sell,
            delta_min: self.delta_min,
            delta_max: self.delta_max,
            trades: self.trades,
            profile,
            buy_imbalance,
            sell_imbalance,
        }
    }
}

/// Builds footprint bars from aggressor-signed trades, with imbalances and stacked zones.
pub fn footprint(
    trades: &Trades<'_>,
    tick_size: f64,
    config: &FootprintConfig,
) -> Result<Footprint> {
    trades.check()?;
    config.check()?;
    let grid = Grid::new(tick_size)?;
    let mut bars = Vec::new();
    let mut current: Option<BarBuilder> = None;
    for i in 0..trades.len() {
        let (price, size, side) = (trades.price[i], trades.size[i], trades.side[i]);
        let open = bucket(trades.ts_ms[i], config.timeframe_ms);
        if current.as_ref().is_some_and(|b| b.ts_open_ms != open) {
            if let Some(done) = current.take() {
                bars.push(done.finish(&grid, config));
            }
        }
        let bar = current.get_or_insert_with(|| BarBuilder::new(open, price));
        bar.add(row_of(&grid, price, config.row_ticks), price, size, side)?;
    }
    if let Some(done) = current {
        bars.push(done.finish(&grid, config));
    }
    let mut zones = Vec::new();
    for (k, bar) in bars.iter().enumerate() {
        let mut bar_zones: Vec<ImbalanceZone> = [
            (ZoneSide::Buy, &bar.buy_imbalance),
            (ZoneSide::Sell, &bar.sell_imbalance),
        ]
        .into_iter()
        .flat_map(|(side, flags)| {
            stacked(flags, config.stacked_rows)
                .into_iter()
                .map(move |(lo, hi)| (side, lo, hi))
        })
        .map(|(side, lo, hi)| {
            let (low, high) = (bar.profile.prices[lo], bar.profile.prices[hi]);
            let mitigated = bars[k + 1..].iter().position(|later| match side {
                ZoneSide::Buy => later.low < low,
                ZoneSide::Sell => later.high > high,
            });
            let mitigated_bar = mitigated.map(|m| k + 1 + m);
            ImbalanceZone {
                side,
                bar: k,
                ts_open_ms: bar.ts_open_ms,
                low,
                high,
                rows: hi - lo + 1,
                mitigated_bar,
                mitigated_ts_ms: mitigated_bar.map(|m| bars[m].ts_open_ms),
            }
        })
        .collect();
        bar_zones.sort_by(|a, b| a.low.total_cmp(&b.low));
        zones.extend(bar_zones);
    }
    Ok(Footprint {
        tick_size,
        row_size: grid.price(config.row_ticks),
        bars,
        zones,
    })
}

/// Delta bars: open, high, low and close of cumulative volume delta per bar.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct DeltaBars {
    /// Bar open times, epoch ms.
    pub ts_open_ms: Vec<i64>,
    /// Cumulative delta before the bar's first trade.
    pub open: Vec<f64>,
    /// Highest cumulative delta in the bar (including its open).
    pub high: Vec<f64>,
    /// Lowest cumulative delta in the bar (including its open).
    pub low: Vec<f64>,
    /// Cumulative delta after the bar's last trade.
    pub close: Vec<f64>,
}

/// Cumulative volume delta as candles of `timeframe_ms`. The running total restarts at zero
/// before the first trade at or after each time in `reset_ms` (non-decreasing; session opens,
/// for example), so a bar that spans a reset covers both segments.
pub fn delta_bars(trades: &Trades<'_>, timeframe_ms: i64, reset_ms: &[f64]) -> Result<DeltaBars> {
    trades.check()?;
    check_times("reset_ms", reset_ms)?;
    if timeframe_ms <= 0 {
        return Err(invalid("timeframe_ms must be positive"));
    }
    let mut out = DeltaBars::default();
    let mut cum = 0.0;
    let mut next_reset = 0;
    for i in 0..trades.len() {
        let ts = trades.ts_ms[i];
        let open = bucket(ts, timeframe_ms);
        let new_bar = out.ts_open_ms.last() != Some(&open);
        if new_bar {
            // A reset before this bar's first trade opens the bar at zero.
            while next_reset < reset_ms.len() && reset_ms[next_reset] <= ts {
                cum = 0.0;
                next_reset += 1;
            }
            out.ts_open_ms.push(open);
            out.open.push(cum);
            out.high.push(cum);
            out.low.push(cum);
            out.close.push(cum);
        }
        let k = out.close.len() - 1;
        if !new_bar {
            while next_reset < reset_ms.len() && reset_ms[next_reset] <= ts {
                cum = 0.0;
                next_reset += 1;
                out.high[k] = out.high[k].max(0.0);
                out.low[k] = out.low[k].min(0.0);
            }
        }
        cum += trades.side[i] * trades.size[i];
        out.high[k] = out.high[k].max(cum);
        out.low[k] = out.low[k].min(cum);
        out.close[k] = cum;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Tape {
        ts: Vec<f64>,
        price: Vec<f64>,
        size: Vec<f64>,
        side: Vec<f64>,
    }

    impl Tape {
        fn new(rows: &[(f64, f64, f64, f64)]) -> Self {
            Self {
                ts: rows.iter().map(|r| r.0).collect(),
                price: rows.iter().map(|r| r.1).collect(),
                size: rows.iter().map(|r| r.2).collect(),
                side: rows.iter().map(|r| r.3).collect(),
            }
        }

        fn trades(&self) -> Trades<'_> {
            Trades {
                ts_ms: &self.ts,
                price: &self.price,
                size: &self.size,
                side: &self.side,
            }
        }
    }

    #[test]
    fn grid_prices_are_exact_decimals() {
        let g = Grid::new(0.05).unwrap();
        assert_eq!(g.price(1999), 99.95);
        assert_eq!(g.price(g.tick(99.95)), 99.95);
        let g = Grid::new(0.0001).unwrap();
        assert_eq!(g.price(10_857), 1.0857);
        let g = Grid::new(0.25).unwrap();
        assert_eq!(g.price(-151), -37.75);
        assert!(Grid::new(-1.0).is_err());
    }

    #[test]
    fn footprint_rows_delta_and_diagonal_imbalances() {
        // One bar on a 0.25 grid. Rows 100.00 .. 101.00.
        let tape = Tape::new(&[
            (0.0, 100.25, 2.0, -1.0),
            (1.0, 100.00, 1.0, -1.0),
            (2.0, 100.25, 9.0, 1.0),
            (3.0, 100.50, 12.0, 1.0),
            (4.0, 100.75, 7.0, 1.0),
            (5.0, 100.50, 2.0, -1.0),
            (6.0, 101.00, 1.0, -1.0),
            (7.0, 100.75, 1.0, -1.0),
        ]);
        let config = FootprintConfig::default();
        let fp = footprint(&tape.trades(), 0.25, &config).unwrap();
        assert_eq!(fp.bars.len(), 1);
        let bar = &fp.bars[0];
        assert_eq!(
            bar.profile.prices,
            vec![100.0, 100.25, 100.5, 100.75, 101.0]
        );
        assert_eq!(bar.profile.bid, vec![1.0, 2.0, 2.0, 1.0, 1.0]);
        assert_eq!(bar.profile.ask, vec![0.0, 9.0, 12.0, 7.0, 0.0]);
        assert_eq!(
            (bar.buy_volume, bar.sell_volume, bar.delta),
            (28.0, 7.0, 21.0)
        );
        assert_eq!((bar.delta_min, bar.delta_max), (-3.0, 25.0));
        assert_eq!(
            (bar.open, bar.high, bar.low, bar.close),
            (100.25, 101.0, 100.0, 100.75)
        );
        // Diagonal: ask[j] >= 3 * bid[j-1]: 9 >= 3*1, 12 >= 3*2, 7 >= 3*2 -> rows 1..3.
        assert_eq!(bar.buy_imbalance, vec![false, true, true, true, false]);
        // bid[j] >= 3 * ask[j+1]: row 3 (1 vs 0) and row 4 (1 vs nothing above).
        assert_eq!(bar.sell_imbalance, vec![false, false, false, true, true]);
        assert_eq!(bar.profile.poc, 100.5);
        assert_eq!(fp.zones.len(), 1);
        assert_eq!(fp.zones[0].side, ZoneSide::Buy);
        assert_eq!(
            (fp.zones[0].low, fp.zones[0].high, fp.zones[0].rows),
            (100.25, 100.75, 3)
        );
        assert_eq!(fp.zones[0].mitigated_bar, None);

        let horizontal = FootprintConfig {
            imbalance: ImbalanceMode::Horizontal,
            ..FootprintConfig::default()
        };
        let bar = &footprint(&tape.trades(), 0.25, &horizontal).unwrap().bars[0];
        // ask[j] >= 3 * bid[j]: 9 vs 2, 12 vs 2, 7 vs 1.
        assert_eq!(bar.buy_imbalance, vec![false, true, true, true, false]);
        assert_eq!(bar.sell_imbalance, vec![true, false, false, false, true]);
    }

    #[test]
    fn zones_are_mitigated_when_traded_through() {
        let mut rows = vec![
            (0.0, 100.25, 2.0, -1.0),
            (1.0, 100.00, 1.0, -1.0),
            (2.0, 100.25, 9.0, 1.0),
            (3.0, 100.50, 12.0, 1.0),
            (4.0, 100.75, 7.0, 1.0),
            (5.0, 100.50, 2.0, -1.0),
        ];
        // Second bar stays above the zone, third trades below 100.25.
        rows.push((60_000.0, 100.5, 1.0, 1.0));
        rows.push((120_000.0, 100.0, 1.0, -1.0));
        let tape = Tape::new(&rows);
        let fp = footprint(&tape.trades(), 0.25, &FootprintConfig::default()).unwrap();
        assert_eq!(fp.bars.len(), 3);
        let zone = fp.zones.iter().find(|z| z.side == ZoneSide::Buy).unwrap();
        assert_eq!(zone.mitigated_bar, Some(2));
        assert_eq!(zone.mitigated_ts_ms, Some(120_000));
    }

    #[test]
    fn profile_and_delta_bars() {
        let tape = Tape::new(&[
            (0.0, 10.0, 1.0, 1.0),
            (10.0, 10.1, 3.0, -1.0),
            (60_000.0, 10.1, 2.0, 1.0),
            (60_001.0, 10.2, 5.0, 1.0),
            (130_000.0, 10.0, 4.0, -1.0),
        ]);
        let p = trade_profile(&tape.trades(), 0.1, 1, 0.7).unwrap();
        assert_eq!(p.prices, vec![10.0, 10.1, 10.2]);
        assert_eq!(p.bid, vec![4.0, 3.0, 0.0]);
        assert_eq!(p.ask, vec![1.0, 2.0, 5.0]);
        assert_eq!(p.poc, 10.0);
        // Total 15, target 10.5: 5 (poc 10.0) + 5 (10.1) + 5 (10.2).
        assert_eq!((p.value_area_low, p.value_area_high), (10.0, 10.2));

        let d = delta_bars(&tape.trades(), 60_000, &[]).unwrap();
        assert_eq!(d.ts_open_ms, vec![0, 60_000, 120_000]);
        assert_eq!(d.open, vec![0.0, -2.0, 5.0]);
        assert_eq!(d.high, vec![1.0, 5.0, 5.0]);
        assert_eq!(d.low, vec![-2.0, -2.0, 1.0]);
        assert_eq!(d.close, vec![-2.0, 5.0, 1.0]);
        // A reset at the second bar's open restarts it at zero.
        let d = delta_bars(&tape.trades(), 60_000, &[60_000.0]).unwrap();
        assert_eq!(d.open, vec![0.0, 0.0, 7.0]);
        assert_eq!(d.close, vec![-2.0, 7.0, 3.0]);
        // A reset inside a bar covers both segments: -2 before it, then 0, 2, 7.
        let d = delta_bars(&tape.trades(), 120_000, &[30_000.0]).unwrap();
        assert_eq!(d.open, vec![0.0, 7.0]);
        assert_eq!(d.high, vec![7.0, 7.0]);
        assert_eq!(d.low, vec![-2.0, 3.0]);
        assert_eq!(d.close, vec![7.0, 3.0]);
    }

    #[test]
    fn rejects_bad_settings_and_oversized_rows() {
        let tape = Tape::new(&[(0.0, 1.0, 1.0, 1.0), (1.0, 50_000.0, 1.0, 1.0)]);
        assert!(footprint(&tape.trades(), 0.01, &FootprintConfig::default()).is_err());
        let bad = FootprintConfig {
            imbalance_ratio: 0.5,
            ..FootprintConfig::default()
        };
        assert!(footprint(&tape.trades(), 1.0, &bad).is_err());
        let tape = Tape::new(&[(0.0, 1.0, 1.0, 0.0)]);
        assert!(footprint(&tape.trades(), 1.0, &FootprintConfig::default()).is_err());
    }
}
