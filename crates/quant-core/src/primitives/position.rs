use serde::{Deserialize, Serialize};

use super::AssetClass;
use crate::validation::{Checker, Issue, IssueCode, Validate};

/// Current state of one position in one account.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PortfolioPosition {
    /// Position identifier.
    pub position_id: String,
    /// Owning account.
    pub account_id: String,
    /// Lowercase venue slug.
    pub venue: String,
    /// Asset class, same enumeration as bars.
    pub asset_class: AssetClass,
    /// Instrument symbol.
    pub symbol: String,
    /// Signed quantity: positive long, negative short, zero flat.
    pub net_qty: f64,
    /// Volume-weighted average entry price of the open quantity.
    pub avg_entry: f64,
    /// Current mark price.
    pub mark_price: f64,
    /// Open PnL in account currency.
    pub unrealized_pnl: f64,
    /// Closed PnL in account currency.
    pub realized_pnl: f64,
    /// Margin consumed, account currency, non-negative.
    pub margin_used: f64,
    /// Signed delta exposure in account currency.
    pub delta_exposure: f64,
    /// Beta to the account's benchmark.
    pub beta_benchmark: f64,
}

impl Validate for PortfolioPosition {
    fn validate(&self) -> Vec<Issue> {
        let mut c = Checker::default();
        c.non_empty("position_id", &self.position_id);
        c.non_empty("account_id", &self.account_id);
        c.venue("venue", &self.venue);
        c.symbol("symbol", &self.symbol);
        let qty = c.finite("net_qty", self.net_qty);
        c.finite("avg_entry", self.avg_entry);
        c.finite("mark_price", self.mark_price);
        let upnl = c.finite("unrealized_pnl", self.unrealized_pnl);
        c.finite("realized_pnl", self.realized_pnl);
        c.non_negative("margin_used", self.margin_used);
        c.finite("delta_exposure", self.delta_exposure);
        c.finite("beta_benchmark", self.beta_benchmark);
        if qty && upnl && self.net_qty == 0.0 && self.unrealized_pnl != 0.0 {
            c.push(IssueCode::FlatWithUnrealizedPnl, "unrealized_pnl");
        }
        c.finish()
    }
}
