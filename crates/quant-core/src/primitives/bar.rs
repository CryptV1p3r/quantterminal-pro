use serde::{Deserialize, Serialize};

use super::AssetClass;
use crate::validation::{Checker, Issue, IssueCode, Validate};

/// One OHLCV bar. Timestamps are epoch milliseconds (UTC) of the bar open.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NormalizedBar {
    /// Venue-native or normalized instrument symbol, without whitespace.
    pub symbol: String,
    /// Lowercase venue slug (`binance`, `cme`, `hyperliquid`).
    pub venue: String,
    /// Asset class of the instrument.
    pub asset_class: AssetClass,
    /// Bar duration, e.g. `1s`, `1m`, `5m`, `1h`, `1d`, `1w`, `1M`. See [`Timeframe`].
    pub timeframe: String,
    /// Bar open time, epoch milliseconds.
    pub ts_open: i64,
    /// Open price.
    pub open: f64,
    /// High price.
    pub high: f64,
    /// Low price.
    pub low: f64,
    /// Close price.
    pub close: f64,
    /// Base-asset volume.
    pub volume: f64,
    /// Quote-asset (notional) volume.
    pub quote_volume: f64,
    /// Number of trades aggregated into the bar.
    pub trades_count: i64,
    /// Perpetual funding rate in effect for the bar, when the venue reports one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub funding_rate: Option<f64>,
    /// Open interest at bar close, when the venue reports it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_interest: Option<f64>,
}

/// Unit of a [`Timeframe`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TimeframeUnit {
    /// `s`
    Second,
    /// `m`
    Minute,
    /// `h`
    Hour,
    /// `d`
    Day,
    /// `w`
    Week,
    /// `M`: calendar month, variable length.
    Month,
}

/// Parsed form of a timeframe string matching `^[1-9][0-9]*(s|m|h|d|w|M)$`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Timeframe {
    /// Multiplier, at least 1.
    pub count: u32,
    /// Unit.
    pub unit: TimeframeUnit,
}

impl Timeframe {
    /// Parses the canonical text form, returning `None` for anything else.
    pub fn parse(text: &str) -> Option<Self> {
        let (digits, unit) = text.split_at(text.len().checked_sub(1)?);
        let unit = match unit {
            "s" => TimeframeUnit::Second,
            "m" => TimeframeUnit::Minute,
            "h" => TimeframeUnit::Hour,
            "d" => TimeframeUnit::Day,
            "w" => TimeframeUnit::Week,
            "M" => TimeframeUnit::Month,
            _ => return None,
        };
        let bytes = digits.as_bytes();
        if bytes.is_empty() || bytes[0] == b'0' || !bytes.iter().all(u8::is_ascii_digit) {
            return None;
        }
        let count = digits.parse::<u32>().ok()?;
        Some(Timeframe { count, unit })
    }

    /// Fixed duration in milliseconds; `None` for calendar months.
    pub fn duration_ms(self) -> Option<i64> {
        let unit_ms: i64 = match self.unit {
            TimeframeUnit::Second => 1_000,
            TimeframeUnit::Minute => 60_000,
            TimeframeUnit::Hour => 3_600_000,
            TimeframeUnit::Day => 86_400_000,
            TimeframeUnit::Week => 604_800_000,
            TimeframeUnit::Month => return None,
        };
        unit_ms.checked_mul(i64::from(self.count))
    }
}

impl NormalizedBar {
    /// Parsed timeframe, if the string is canonical.
    pub fn parsed_timeframe(&self) -> Option<Timeframe> {
        Timeframe::parse(&self.timeframe)
    }
}

impl Validate for NormalizedBar {
    fn validate(&self) -> Vec<Issue> {
        let mut c = Checker::default();
        c.symbol("symbol", &self.symbol);
        c.venue("venue", &self.venue);
        if Timeframe::parse(&self.timeframe).is_none() {
            c.push(IssueCode::InvalidTimeframe, "timeframe");
        }
        c.timestamp("ts_open", self.ts_open);
        let open = c.finite("open", self.open);
        let high = c.finite("high", self.high);
        let low = c.finite("low", self.low);
        let close = c.finite("close", self.close);
        c.non_negative("volume", self.volume);
        c.non_negative("quote_volume", self.quote_volume);
        if self.trades_count < 0 {
            c.push(IssueCode::Negative, "trades_count");
        }
        if let Some(rate) = self.funding_rate {
            c.finite("funding_rate", rate);
        }
        if let Some(oi) = self.open_interest {
            c.non_negative("open_interest", oi);
        }
        if open && close && high && self.high < self.open.max(self.close) {
            c.push(IssueCode::HighBelowBody, "high");
        }
        if open && close && low && self.low > self.open.min(self.close) {
            c.push(IssueCode::LowAboveBody, "low");
        }
        c.finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timeframe_grammar() {
        for ok in [
            "1s", "1m", "5m", "15m", "1h", "4h", "1d", "1w", "1M", "120m",
        ] {
            assert!(Timeframe::parse(ok).is_some(), "{ok} should parse");
        }
        for bad in [
            "",
            "m",
            "0m",
            "01m",
            "1min",
            "1y",
            "1 m",
            "-1m",
            "1.5h",
            "99999999999m",
        ] {
            assert!(Timeframe::parse(bad).is_none(), "{bad} should not parse");
        }
    }

    #[test]
    fn timeframe_durations() {
        assert_eq!(
            Timeframe::parse("5m").and_then(Timeframe::duration_ms),
            Some(300_000)
        );
        assert_eq!(
            Timeframe::parse("4h").and_then(Timeframe::duration_ms),
            Some(14_400_000)
        );
        assert_eq!(
            Timeframe::parse("1w").and_then(Timeframe::duration_ms),
            Some(604_800_000)
        );
        assert_eq!(
            Timeframe::parse("1M").and_then(Timeframe::duration_ms),
            None
        );
    }
}
