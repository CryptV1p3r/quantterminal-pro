use serde::{Deserialize, Serialize};

use super::Side;
use crate::serde_ext::i64_as_decimal_string;
use crate::validation::{Checker, Issue, Validate};

/// Change in resting depth observed alongside a trade.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Level2Delta {
    /// Signed change in bid-side depth, base units.
    pub bid_depth_change: f64,
    /// Signed change in ask-side depth, base units.
    pub ask_depth_change: f64,
}

/// One aggressor-classified trade print.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NormalizedTick {
    /// Instrument symbol, without whitespace.
    pub symbol: String,
    /// Lowercase venue slug.
    pub venue: String,
    /// Trade time, epoch nanoseconds. JSON form is a decimal string.
    #[serde(with = "i64_as_decimal_string")]
    pub ts_ns: i64,
    /// Trade price.
    pub price: f64,
    /// Trade size in base units, strictly positive.
    pub size: f64,
    /// Side that crossed the spread.
    pub aggressor_side: Side,
    /// Venue trade identifier, unique per (symbol, venue).
    pub trade_id: String,
    /// Depth change at the touch, when the feed provides it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level2_delta: Option<Level2Delta>,
}

impl Validate for NormalizedTick {
    fn validate(&self) -> Vec<Issue> {
        let mut c = Checker::default();
        c.symbol("symbol", &self.symbol);
        c.venue("venue", &self.venue);
        c.timestamp("ts_ns", self.ts_ns);
        c.finite("price", self.price);
        c.positive("size", self.size);
        c.non_empty("trade_id", &self.trade_id);
        if let Some(delta) = &self.level2_delta {
            c.finite("level2_delta.bid_depth_change", delta.bid_depth_change);
            c.finite("level2_delta.ask_depth_change", delta.ask_depth_change);
        }
        c.finish()
    }
}
