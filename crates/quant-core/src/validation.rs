//! Invariant checks shared by all primitives.
//!
//! The rule set and its issue codes are specified in `schemas/README.md` and pinned by the
//! conformance fixtures, which the TypeScript and Python SDKs run as well.

use serde::{Deserialize, Serialize};

use crate::error::{CoreError, Result};
use crate::primitives::{
    BracketOrder, NormalizedBar, NormalizedTick, PortfolioPosition, PrimitiveKind, VerifiedSignal,
};

/// Machine-readable reason a primitive is invalid.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[allow(missing_docs)]
pub enum IssueCode {
    EmptyString,
    SymbolWhitespace,
    InvalidVenue,
    NotFinite,
    NegativeTimestamp,
    Negative,
    NotPositive,
    InvalidTimeframe,
    HighBelowBody,
    LowAboveBody,
    SelfParent,
    FractionOutOfRange,
    FractionsExceedOne,
    DuplicateLegId,
    TargetWrongSide,
    StopWrongSide,
    TrailPercentOutOfRange,
    ActivationWrongSide,
    LegStatusInconsistent,
    FlatWithUnrealizedPnl,
    InvalidStrategyHash,
    ResolutionBeforeEntry,
    UnresolvedRMultiple,
}

/// One broken rule: what and where.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Issue {
    /// Rule that failed.
    pub code: IssueCode,
    /// Path of the offending field, e.g. `take_profit_legs[1].qty_fraction`.
    pub field: String,
}

/// Implemented by every primitive.
pub trait Validate {
    /// Every rule the value breaks; empty when valid.
    fn validate(&self) -> Vec<Issue>;

    /// Convenience: true when [`Validate::validate`] is empty.
    fn is_valid(&self) -> bool {
        self.validate().is_empty()
    }
}

/// True for lowercase venue slugs: `^[a-z0-9][a-z0-9_.-]*$`.
pub fn is_venue_slug(text: &str) -> bool {
    let mut bytes = text.bytes();
    match bytes.next() {
        Some(first) if first.is_ascii_lowercase() || first.is_ascii_digit() => {}
        _ => return false,
    }
    bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'.' | b'-'))
}

/// Accumulates issues; each check returns whether the value passed so dependent rules can be
/// skipped instead of producing cascades.
#[derive(Debug, Default)]
pub(crate) struct Checker {
    issues: Vec<Issue>,
}

impl Checker {
    pub(crate) fn push(&mut self, code: IssueCode, field: impl Into<String>) {
        self.issues.push(Issue {
            code,
            field: field.into(),
        });
    }

    pub(crate) fn non_empty(&mut self, field: &str, value: &str) -> bool {
        if value.is_empty() {
            self.push(IssueCode::EmptyString, field);
            return false;
        }
        true
    }

    pub(crate) fn symbol(&mut self, field: &str, value: &str) {
        if self.non_empty(field, value) && value.chars().any(char::is_whitespace) {
            self.push(IssueCode::SymbolWhitespace, field);
        }
    }

    pub(crate) fn venue(&mut self, field: &str, value: &str) {
        if self.non_empty(field, value) && !is_venue_slug(value) {
            self.push(IssueCode::InvalidVenue, field);
        }
    }

    pub(crate) fn finite(&mut self, field: &str, value: f64) -> bool {
        if !value.is_finite() {
            self.push(IssueCode::NotFinite, field);
            return false;
        }
        true
    }

    pub(crate) fn non_negative(&mut self, field: &str, value: f64) -> bool {
        if !self.finite(field, value) {
            return false;
        }
        if value < 0.0 {
            self.push(IssueCode::Negative, field);
            return false;
        }
        true
    }

    pub(crate) fn positive(&mut self, field: &str, value: f64) -> bool {
        if !self.finite(field, value) {
            return false;
        }
        if value <= 0.0 {
            self.push(IssueCode::NotPositive, field);
            return false;
        }
        true
    }

    pub(crate) fn timestamp(&mut self, field: &str, value: i64) {
        if value < 0 {
            self.push(IssueCode::NegativeTimestamp, field);
        }
    }

    pub(crate) fn finish(self) -> Vec<Issue> {
        self.issues
    }
}

/// Decodes `json` as the named primitive and validates it. Decode failures are errors;
/// rule violations are returned as issues.
pub fn validate_json(kind: PrimitiveKind, json: &str) -> Result<Vec<Issue>> {
    fn run<T: serde::de::DeserializeOwned + Validate>(json: &str) -> Result<Vec<Issue>> {
        let value: T = serde_json::from_str(json)?;
        Ok(value.validate())
    }
    match kind {
        PrimitiveKind::Bar => run::<NormalizedBar>(json),
        PrimitiveKind::Tick => run::<NormalizedTick>(json),
        PrimitiveKind::BracketOrder => run::<BracketOrder>(json),
        PrimitiveKind::PortfolioPosition => run::<PortfolioPosition>(json),
        PrimitiveKind::VerifiedSignal => run::<VerifiedSignal>(json),
    }
}

/// Rejects the first invalid row, for storage boundaries that must never persist bad data.
pub fn ensure_all_valid<T: Validate>(rows: &[T]) -> Result<()> {
    for (row, value) in rows.iter().enumerate() {
        let issues = value.validate();
        if !issues.is_empty() {
            return Err(CoreError::Invalid { row, issues });
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn venue_slugs() {
        for ok in [
            "binance",
            "cme",
            "hyperliquid",
            "coinbase-adv",
            "ibkr.smart",
            "0x_dex",
        ] {
            assert!(is_venue_slug(ok), "{ok}");
        }
        for bad in ["", "Binance", "-cme", ".x", "bin ance", "okx/spot"] {
            assert!(!is_venue_slug(bad), "{bad}");
        }
    }

    #[test]
    fn non_finite_suppresses_dependent_rules() {
        let bar = NormalizedBar {
            symbol: "BTC-USDT".into(),
            venue: "binance".into(),
            asset_class: crate::AssetClass::Crypto,
            timeframe: "1m".into(),
            ts_open: 0,
            open: f64::NAN,
            high: 1.0,
            low: 2.0,
            close: 1.5,
            volume: f64::INFINITY,
            quote_volume: 0.0,
            trades_count: 0,
            funding_rate: None,
            open_interest: None,
        };
        let issues = bar.validate();
        assert_eq!(
            issues,
            vec![
                Issue {
                    code: IssueCode::NotFinite,
                    field: "open".into()
                },
                Issue {
                    code: IssueCode::NotFinite,
                    field: "volume".into()
                },
            ]
        );
    }

    #[test]
    fn issue_code_wire_names() {
        let text = serde_json::to_string(&IssueCode::FlatWithUnrealizedPnl).expect("serialize");
        assert_eq!(text, "\"FLAT_WITH_UNREALIZED_PNL\"");
        let text = serde_json::to_string(&IssueCode::UnresolvedRMultiple).expect("serialize");
        assert_eq!(text, "\"UNRESOLVED_R_MULTIPLE\"");
    }
}
