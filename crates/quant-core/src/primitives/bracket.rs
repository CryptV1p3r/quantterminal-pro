use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use super::{Side, string_enum};
use crate::validation::{Checker, Issue, IssueCode, Validate};

string_enum! {
    /// How the parent (entry) order is placed.
    EntryType {
        /// Marketable immediately; `entry_price` is the arrival reference price.
        Market => "MARKET",
        /// Resting limit at `entry_price`.
        Limit => "LIMIT",
        /// Limit order armed when `entry_price` trades.
        StopLimit => "STOP_LIMIT",
    }
}

string_enum! {
    /// Lifecycle of a single take-profit or stop-loss leg.
    LegStatus {
        /// Armed, not yet triggered.
        Pending => "PENDING",
        /// Trigger condition met; child order working.
        Triggered => "TRIGGERED",
        /// Executed.
        Filled => "FILLED",
        /// Cancelled (OCO sibling filled, user cancel, or parent rejected).
        Cancelled => "CANCELLED",
    }
}

string_enum! {
    /// Order type sent when the stop triggers.
    StopTriggerType {
        /// Stop-market.
        Market => "MARKET",
        /// Stop-limit.
        Limit => "LIMIT",
    }
}

string_enum! {
    /// Unit of a trailing distance.
    TrailType {
        /// Percentage points of price (1.5 means 1.5 %), strictly between 0 and 100.
        Percent => "PERCENT",
        /// Absolute price distance.
        Absolute => "ABSOLUTE",
    }
}

string_enum! {
    /// Server-side bracket state machine status.
    BracketState {
        /// Created, entry not yet sent.
        Idle => "IDLE",
        /// Entry sent to the venue.
        EntrySubmitted => "ENTRY_SUBMITTED",
        /// Entry (partially) filled; legs being armed.
        EntryFilled => "ENTRY_FILLED",
        /// Take-profit and stop legs live as an OCO group.
        BracketsActive => "BRACKETS_ACTIVE",
        /// Position flat; every leg terminal.
        Closed => "CLOSED",
        /// Entry refused by the venue or risk checks.
        Rejected => "REJECTED",
    }
}

impl BracketState {
    /// True while no entry quantity can have filled yet.
    pub const fn is_pre_fill(self) -> bool {
        matches!(
            self,
            BracketState::Idle | BracketState::EntrySubmitted | BracketState::Rejected
        )
    }

    /// Whether a leg may be in `status` while the bracket is in this state.
    pub const fn allows_leg_status(self, status: LegStatus) -> bool {
        match self {
            BracketState::Idle | BracketState::EntrySubmitted => {
                matches!(status, LegStatus::Pending)
            }
            BracketState::Rejected => matches!(status, LegStatus::Pending | LegStatus::Cancelled),
            BracketState::Closed => matches!(status, LegStatus::Filled | LegStatus::Cancelled),
            BracketState::EntryFilled | BracketState::BracketsActive => true,
        }
    }
}

/// One take-profit leg of a bracket.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TakeProfitLeg {
    /// Leg identifier, unique within the bracket.
    pub leg_id: String,
    /// Limit price of the take-profit.
    pub target_price: f64,
    /// Fraction of the bracket quantity closed by this leg, in `(0, 1]`.
    pub qty_fraction: f64,
    /// Leg lifecycle.
    pub status: LegStatus,
}

/// Trailing behaviour of the stop.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TrailingConfig {
    /// Unit of `trail_value`.
    pub trail_type: TrailType,
    /// Trailing distance, strictly positive.
    pub trail_value: f64,
    /// Price at which trailing starts; at or beyond entry in the profit direction.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activation_price: Option<f64>,
}

/// The protective stop of a bracket.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StopLossLeg {
    /// Current stop trigger price (moves when trailing or ratcheting).
    pub stop_price: f64,
    /// Order type sent on trigger.
    pub trigger_type: StopTriggerType,
    /// Trailing behaviour, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trailing_config: Option<TrailingConfig>,
    /// Leg lifecycle.
    pub status: LegStatus,
}

/// An entry order with its OCO take-profit and stop-loss legs, managed server-side.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BracketOrder {
    /// Order identifier.
    pub order_id: String,
    /// Parent order for OTO chains.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    /// OCO group shared by the legs.
    pub oco_group_id: String,
    /// Trading account.
    pub account_id: String,
    /// Lowercase venue slug.
    pub venue: String,
    /// Instrument symbol.
    pub symbol: String,
    /// Entry side.
    pub side: Side,
    /// Entry order type.
    pub entry_type: EntryType,
    /// Entry limit / trigger price, or arrival reference price for market entries.
    pub entry_price: f64,
    /// Entry quantity, strictly positive.
    pub qty: f64,
    /// Take-profit legs, possibly empty (stop-only bracket).
    pub take_profit_legs: Vec<TakeProfitLeg>,
    /// Protective stop.
    pub stop_loss_leg: StopLossLeg,
    /// State machine status.
    pub state_machine_status: BracketState,
    /// Estimated on-chain cost for DEX venues, native gas token units.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gas_estimate: Option<f64>,
    /// Creation time, epoch milliseconds.
    pub created_at: i64,
}

/// Tolerance for the take-profit fraction sum, so 0.1 + 0.2 + 0.7 is accepted.
pub const FRACTION_SUM_TOLERANCE: f64 = 1e-9;

impl Validate for BracketOrder {
    fn validate(&self) -> Vec<Issue> {
        let mut c = Checker::default();
        c.non_empty("order_id", &self.order_id);
        if let Some(parent) = &self.parent_id {
            if c.non_empty("parent_id", parent) && parent == &self.order_id {
                c.push(IssueCode::SelfParent, "parent_id");
            }
        }
        c.non_empty("oco_group_id", &self.oco_group_id);
        c.non_empty("account_id", &self.account_id);
        c.venue("venue", &self.venue);
        c.symbol("symbol", &self.symbol);
        let entry = c.finite("entry_price", self.entry_price);
        c.positive("qty", self.qty);
        if let Some(gas) = self.gas_estimate {
            c.non_negative("gas_estimate", gas);
        }
        c.timestamp("created_at", self.created_at);

        let sign = self.side.sign();
        let in_profit = |price: f64| sign * (price - self.entry_price) > 0.0;
        let state = self.state_machine_status;

        let mut seen = HashSet::new();
        let mut fraction_sum = 0.0;
        let mut fractions_finite = true;
        for (i, leg) in self.take_profit_legs.iter().enumerate() {
            let path = format!("take_profit_legs[{i}]");
            if c.non_empty(&format!("{path}.leg_id"), &leg.leg_id)
                && !seen.insert(leg.leg_id.as_str())
            {
                c.push(IssueCode::DuplicateLegId, format!("{path}.leg_id"));
            }
            if c.finite(&format!("{path}.target_price"), leg.target_price)
                && entry
                && !in_profit(leg.target_price)
            {
                c.push(IssueCode::TargetWrongSide, format!("{path}.target_price"));
            }
            if c.finite(&format!("{path}.qty_fraction"), leg.qty_fraction) {
                if !(leg.qty_fraction > 0.0 && leg.qty_fraction <= 1.0) {
                    c.push(
                        IssueCode::FractionOutOfRange,
                        format!("{path}.qty_fraction"),
                    );
                }
                fraction_sum += leg.qty_fraction;
            } else {
                fractions_finite = false;
            }
            if !state.allows_leg_status(leg.status) {
                c.push(IssueCode::LegStatusInconsistent, format!("{path}.status"));
            }
        }
        if fractions_finite && fraction_sum > 1.0 + FRACTION_SUM_TOLERANCE {
            c.push(IssueCode::FractionsExceedOne, "take_profit_legs");
        }

        let stop = &self.stop_loss_leg;
        if c.finite("stop_loss_leg.stop_price", stop.stop_price)
            && entry
            && state.is_pre_fill()
            && sign * (self.entry_price - stop.stop_price) <= 0.0
        {
            c.push(IssueCode::StopWrongSide, "stop_loss_leg.stop_price");
        }
        if let Some(trail) = &stop.trailing_config {
            let value_path = "stop_loss_leg.trailing_config.trail_value";
            if c.positive(value_path, trail.trail_value)
                && trail.trail_type == TrailType::Percent
                && trail.trail_value >= 100.0
            {
                c.push(IssueCode::TrailPercentOutOfRange, value_path);
            }
            if let Some(activation) = trail.activation_price {
                let path = "stop_loss_leg.trailing_config.activation_price";
                if c.finite(path, activation)
                    && entry
                    && sign * (activation - self.entry_price) < 0.0
                {
                    c.push(IssueCode::ActivationWrongSide, path);
                }
            }
        }
        if !state.allows_leg_status(stop.status) {
            c.push(IssueCode::LegStatusInconsistent, "stop_loss_leg.status");
        }
        c.finish()
    }
}

impl BracketOrder {
    /// Quantity closed by each take-profit leg, in leg order.
    pub fn take_profit_quantities(&self) -> Vec<f64> {
        self.take_profit_legs
            .iter()
            .map(|leg| leg.qty_fraction * self.qty)
            .collect()
    }

    /// Quantity not covered by any take-profit leg (closed only by the stop or manually).
    pub fn runner_qty(&self) -> f64 {
        let covered: f64 = self
            .take_profit_legs
            .iter()
            .map(|leg| leg.qty_fraction)
            .sum();
        (self.qty * (1.0 - covered)).max(0.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn state_leg_matrix() {
        use BracketState::*;
        use LegStatus::*;
        for status in LegStatus::ALL {
            assert_eq!(Idle.allows_leg_status(*status), *status == Pending);
            assert!(BracketsActive.allows_leg_status(*status));
            assert!(EntryFilled.allows_leg_status(*status));
        }
        assert!(Rejected.allows_leg_status(Cancelled));
        assert!(!Rejected.allows_leg_status(Filled));
        assert!(Closed.allows_leg_status(Filled));
        assert!(!Closed.allows_leg_status(Triggered));
    }

    #[test]
    fn leg_quantities() {
        let order: BracketOrder = serde_json::from_value(serde_json::json!({
            "order_id": "o", "oco_group_id": "g", "account_id": "a", "venue": "binance",
            "symbol": "BTC-USDT", "side": "BUY", "entry_type": "LIMIT", "entry_price": 100.0,
            "qty": 4.0,
            "take_profit_legs": [
                {"leg_id": "a", "target_price": 110.0, "qty_fraction": 0.25, "status": "PENDING"},
                {"leg_id": "b", "target_price": 120.0, "qty_fraction": 0.5, "status": "PENDING"}
            ],
            "stop_loss_leg": {"stop_price": 95.0, "trigger_type": "MARKET", "status": "PENDING"},
            "state_machine_status": "BRACKETS_ACTIVE", "created_at": 0
        }))
        .expect("fixture decodes");
        assert_eq!(order.take_profit_quantities(), vec![1.0, 2.0]);
        assert_eq!(order.runner_qty(), 1.0);
    }
}
