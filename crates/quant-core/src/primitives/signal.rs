use serde::{Deserialize, Serialize};

use super::Direction;
use crate::validation::{Checker, Issue, IssueCode, Validate};

/// A published trade idea, cryptographically tied to the strategy that produced it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VerifiedSignal {
    /// Signal identifier.
    pub signal_id: String,
    /// Publishing user.
    pub author_id: String,
    /// Lowercase hex SHA-256 of the strategy artifact.
    pub strategy_hash: String,
    /// Instrument symbol.
    pub symbol: String,
    /// Long or short.
    pub direction: Direction,
    /// Publication / entry time, epoch milliseconds.
    pub entry_ts: i64,
    /// Entry price.
    pub entry_price: f64,
    /// Invalidation price.
    pub stop_price: f64,
    /// Objective price.
    pub target_price: f64,
    /// Paper or live execution that backs the call.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub linked_execution_id: Option<String>,
    /// Resolution time, epoch milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution_ts: Option<i64>,
    /// Outcome in units of initial risk.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub realized_r_multiple: Option<f64>,
    /// Contribution to the author's Sharpe ratio.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sharpe_contribution: Option<f64>,
    /// Author reputation at publication.
    pub reputation_score: f64,
}

fn is_sha256_hex(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

impl VerifiedSignal {
    /// R-multiple of an exit at `exit_price`: profit divided by the initial risk
    /// `|entry - stop|`. Returns `None` when the risk is zero or an input is not finite.
    pub fn r_multiple_at(&self, exit_price: f64) -> Option<f64> {
        let risk = (self.entry_price - self.stop_price).abs();
        let sign = match self.direction {
            Direction::Long => 1.0,
            Direction::Short => -1.0,
        };
        let r = sign * (exit_price - self.entry_price) / risk;
        (risk > 0.0 && r.is_finite()).then_some(r)
    }
}

impl Validate for VerifiedSignal {
    fn validate(&self) -> Vec<Issue> {
        let mut c = Checker::default();
        c.non_empty("signal_id", &self.signal_id);
        c.non_empty("author_id", &self.author_id);
        if !is_sha256_hex(&self.strategy_hash) {
            c.push(IssueCode::InvalidStrategyHash, "strategy_hash");
        }
        c.symbol("symbol", &self.symbol);
        if let Some(id) = &self.linked_execution_id {
            c.non_empty("linked_execution_id", id);
        }
        c.timestamp("entry_ts", self.entry_ts);
        let entry = c.finite("entry_price", self.entry_price);
        let stop = c.finite("stop_price", self.stop_price);
        let target = c.finite("target_price", self.target_price);
        c.finite("reputation_score", self.reputation_score);
        if let Some(r) = self.realized_r_multiple {
            c.finite("realized_r_multiple", r);
        }
        if let Some(s) = self.sharpe_contribution {
            c.finite("sharpe_contribution", s);
        }
        let (stop_ok, target_ok) = match self.direction {
            Direction::Long => (
                self.stop_price < self.entry_price,
                self.target_price > self.entry_price,
            ),
            Direction::Short => (
                self.stop_price > self.entry_price,
                self.target_price < self.entry_price,
            ),
        };
        if entry && stop && !stop_ok {
            c.push(IssueCode::StopWrongSide, "stop_price");
        }
        if entry && target && !target_ok {
            c.push(IssueCode::TargetWrongSide, "target_price");
        }
        match self.resolution_ts {
            Some(resolved) => {
                c.timestamp("resolution_ts", resolved);
                if resolved < self.entry_ts {
                    c.push(IssueCode::ResolutionBeforeEntry, "resolution_ts");
                }
            }
            None if self.realized_r_multiple.is_some() => {
                c.push(IssueCode::UnresolvedRMultiple, "realized_r_multiple");
            }
            None => {}
        }
        c.finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn signal(direction: Direction, entry: f64, stop: f64) -> VerifiedSignal {
        VerifiedSignal {
            signal_id: "s".into(),
            author_id: "a".into(),
            strategy_hash: "0".repeat(64),
            symbol: "BTC-USDT".into(),
            direction,
            entry_ts: 0,
            entry_price: entry,
            stop_price: stop,
            target_price: entry,
            linked_execution_id: None,
            resolution_ts: None,
            realized_r_multiple: None,
            sharpe_contribution: None,
            reputation_score: 0.0,
        }
    }

    #[test]
    fn r_multiple_long_and_short() {
        let long = signal(Direction::Long, 100.0, 95.0);
        assert_eq!(long.r_multiple_at(110.0), Some(2.0));
        assert_eq!(long.r_multiple_at(95.0), Some(-1.0));
        let short = signal(Direction::Short, 100.0, 104.0);
        assert_eq!(short.r_multiple_at(92.0), Some(2.0));
        assert_eq!(short.r_multiple_at(104.0), Some(-1.0));
        assert_eq!(
            signal(Direction::Long, 100.0, 100.0).r_multiple_at(110.0),
            None
        );
    }

    #[test]
    fn sha256_hex_shape() {
        assert!(is_sha256_hex(&"ab".repeat(32)));
        assert!(!is_sha256_hex(&"AB".repeat(32)));
        assert!(!is_sha256_hex(&"a".repeat(63)));
        assert!(!is_sha256_hex(&"g".repeat(64)));
    }
}
