//! Order flow: aggressor classification, order book reconstruction, footprint bars with
//! imbalances and stacked imbalance zones, delta bars (CVD candles), and depth-of-market events
//! (icebergs and absorption).
//!
//! Prices are bucketed on an integer tick grid (`price / tick_size`, rounded to the nearest
//! tick) so book levels and footprint rows never depend on floating-point equality. Times are
//! epoch milliseconds as `f64` (fractions carry sub-millisecond order); within one millisecond
//! trades are applied before book updates, as exchanges publish the fill before the depth
//! change it causes.

pub mod book;
pub mod classify;
pub mod dom;
pub mod footprint;

/// Why an order flow computation rejected its input.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum OrderflowError {
    /// Columns disagree in length, times go backwards, or a value is out of range.
    #[error("invalid input: {0}")]
    InvalidInput(String),
}

/// Result alias for order flow computations.
pub type Result<T, E = OrderflowError> = std::result::Result<T, E>;

pub(crate) fn invalid(message: impl Into<String>) -> OrderflowError {
    OrderflowError::InvalidInput(message.into())
}

/// The price grid: prices map to integer tick indices and back.
///
/// A decimal tick size (`0.05`, `0.25`, `0.0001`) is held as an integer count of
/// `10^-decimals` units, so a tick index converts back to the double nearest the decimal price
/// (`1999 × 0.05` → `99.95`) instead of carrying the binary error of `0.05`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Grid {
    tick_size: f64,
    units: Option<(i64, f64)>,
}

impl Grid {
    /// A grid of `tick_size` (positive and finite).
    pub fn new(tick_size: f64) -> Result<Self> {
        if !(tick_size.is_finite() && tick_size > 0.0) {
            return Err(invalid(format!(
                "tick_size must be positive, got {tick_size}"
            )));
        }
        let mut scale = 1.0;
        let mut units = None;
        for _ in 0..=12 {
            let scaled = tick_size * scale;
            let whole = libm::round(scaled);
            if whole >= 1.0 && (scaled - whole).abs() <= 1e-9 * scaled && whole < 9.0e15 {
                units = Some((whole as i64, scale));
                break;
            }
            scale *= 10.0;
        }
        Ok(Self { tick_size, units })
    }

    /// Tick size.
    pub fn tick_size(&self) -> f64 {
        self.tick_size
    }

    /// Index of the tick nearest `price`.
    pub fn tick(&self, price: f64) -> i64 {
        libm::round(price / self.tick_size) as i64
    }

    /// Price of tick index `tick`.
    pub fn price(&self, tick: i64) -> f64 {
        match self.units {
            Some((units, scale)) => match tick.checked_mul(units) {
                Some(n) => n as f64 / scale,
                None => tick as f64 * self.tick_size,
            },
            None => tick as f64 * self.tick_size,
        }
    }
}

/// Checks that columns have `len` rows.
pub(crate) fn check_lengths(len: usize, columns: &[(&str, usize)]) -> Result<()> {
    for (name, n) in columns {
        if *n != len {
            return Err(invalid(format!("{name} has {n} rows, expected {len}")));
        }
    }
    Ok(())
}

/// Checks that times are finite and never decrease.
pub(crate) fn check_times(name: &str, ts: &[f64]) -> Result<()> {
    if let Some(i) = ts.iter().position(|t| !t.is_finite()) {
        return Err(invalid(format!("{name}[{i}] is not finite")));
    }
    if let Some(i) = ts.windows(2).position(|w| w[1] < w[0]) {
        return Err(invalid(format!(
            "{name} must not decrease: {} after {} at row {}",
            ts[i + 1],
            ts[i],
            i + 1
        )));
    }
    Ok(())
}

/// Trades as columns: time (epoch ms), price, size and aggressor (`+1` buy, `-1` sell).
#[derive(Debug, Clone, Copy)]
pub struct Trades<'a> {
    /// Epoch milliseconds, non-decreasing.
    pub ts_ms: &'a [f64],
    /// Trade prices.
    pub price: &'a [f64],
    /// Trade sizes (positive).
    pub size: &'a [f64],
    /// `+1` when the buyer was the aggressor, `-1` when the seller was.
    pub side: &'a [f64],
}

impl Trades<'_> {
    /// Number of trades.
    pub fn len(&self) -> usize {
        self.ts_ms.len()
    }

    /// Whether there are no trades.
    pub fn is_empty(&self) -> bool {
        self.ts_ms.is_empty()
    }

    /// Validates lengths, times, prices, sizes and sides.
    pub fn check(&self) -> Result<()> {
        check_lengths(
            self.ts_ms.len(),
            &[
                ("price", self.price.len()),
                ("size", self.size.len()),
                ("side", self.side.len()),
            ],
        )?;
        check_times("trade ts_ms", self.ts_ms)?;
        for i in 0..self.len() {
            if !self.price[i].is_finite() {
                return Err(invalid(format!("trade price[{i}] is not finite")));
            }
            if !(self.size[i].is_finite() && self.size[i] > 0.0) {
                return Err(invalid(format!("trade size[{i}] must be positive")));
            }
            if self.side[i] != 1.0 && self.side[i] != -1.0 {
                return Err(invalid(format!(
                    "trade side[{i}] must be +1 (buy) or -1 (sell), got {}",
                    self.side[i]
                )));
            }
        }
        Ok(())
    }
}
