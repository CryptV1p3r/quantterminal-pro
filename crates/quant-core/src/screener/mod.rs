//! Natural-language screener: plain-English filters compiled to one DuckDB SQL scan.
//!
//! `"coins with volume spike > 3x 30-day average, RSI < 30, and positive funding"` becomes a
//! parameterized query over `normalized_bars` (plus `fundamentals` and `market_snapshot` for
//! valuation, and intraday bars for pre-market figures) that returns the latest bar of every
//! matching symbol and venue with each metric the filter used. Recursive indicators (RSI, EMA,
//! ATR) are computed in SQL by the exact closed form of their TA-Lib recursions, so the scan
//! agrees with the chart indicators.
//!
//! The compiler never executes anything: hosts bind the parameters (resolving the US
//! pre-market window in `America/New_York` with their own time-zone database) and run the SQL
//! on their lake. Only SQL produced here is ever executed; the OMS compiles alert queries itself
//! from the English text and never accepts SQL from a client.

pub mod ast;
pub mod lexer;
pub mod parse;
mod sql;

use serde::{Deserialize, Serialize};

pub use parse::{CAP_CLASSES, Query, Sort, Universe, parse};
pub use sql::{Column, Param, Plan, SessionRef, compile_query};

/// A query that could not be compiled, with the character span to highlight.
#[derive(Debug, Clone, PartialEq, Serialize, thiserror::Error)]
#[error("{message} (at {start}..{end})")]
pub struct ScreenerError {
    /// What went wrong, for people.
    pub message: String,
    /// First character of the offending text.
    pub start: usize,
    /// One past its last character.
    pub end: usize,
}

impl ScreenerError {
    /// An error over `start..end` (character indices).
    pub fn at(message: impl Into<String>, start: usize, end: usize) -> Self {
        Self {
            message: message.into(),
            start,
            end: end.max(start),
        }
    }
}

/// Venues treated as decentralized exchanges.
pub const DEX_VENUES: &[&str] = &[
    "hyperliquid",
    "dydx",
    "uniswap",
    "uniswap_v2",
    "uniswap_v3",
    "uniswap_v4",
    "sushiswap",
    "pancakeswap",
    "curve",
    "balancer",
    "aerodrome",
    "velodrome",
    "raydium",
    "orca",
    "jupiter",
    "meteora",
    "gmx",
    "vertex",
    "aevo",
    "drift",
    "paradex",
    "apex",
    "lighter",
    "traderjoe",
    "camelot",
    "thorchain",
    "osmosis",
];

/// Venues treated as US equity markets.
pub const US_VENUES: &[&str] = &[
    "nasdaq",
    "nyse",
    "nyse_arca",
    "arca",
    "amex",
    "nyse_american",
    "bats",
    "cboe",
    "iex",
    "otc",
    "xnas",
    "xnys",
    "arcx",
    "us",
];

/// Compiler settings. Every field has a default.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct CompileOptions {
    /// Bars to scan unless the query names a timeframe.
    pub timeframe: String,
    /// Intraday bars for pre-market figures.
    pub intraday_timeframe: String,
    /// Venues that "DEX" selects.
    pub dex_venues: Vec<String>,
    /// Venues that "US" selects.
    pub us_venues: Vec<String>,
}

impl Default for CompileOptions {
    fn default() -> Self {
        Self {
            timeframe: "1d".into(),
            intraday_timeframe: "1m".into(),
            dex_venues: DEX_VENUES.iter().map(|s| (*s).to_owned()).collect(),
            us_venues: US_VENUES.iter().map(|s| (*s).to_owned()).collect(),
        }
    }
}

/// Length of a timeframe (`15m`, `4h`, `1d`, `1w`) in milliseconds; calendar months are 30
/// days for lookback purposes.
pub fn timeframe_ms(tf: &str) -> Option<i64> {
    let unit = tf.chars().last()?;
    let count: i64 = tf[..tf.len() - unit.len_utf8()].parse().ok()?;
    if count < 1 || tf.starts_with('0') {
        return None;
    }
    let ms = match unit {
        's' => 1_000,
        'm' => 60_000,
        'h' => 3_600_000,
        'd' => 86_400_000,
        'w' => 604_800_000,
        'M' => 2_592_000_000,
        _ => return None,
    };
    count.checked_mul(ms)
}

/// Parses and compiles a query.
pub fn compile(query: &str, options: &CompileOptions) -> Result<Plan, ScreenerError> {
    let parsed = parse(query)?;
    compile_query(query, &parsed, options)
}

#[cfg(test)]
mod tests;
