//! The accountability-scored social feed: author reputation, a pre-publication spam and
//! pump-and-dump screen, and verified track-record metrics.
//!
//! * [`reputation`]: a risk-adjusted score in `[0, 100]` (50 is neutral) from an author's
//!   resolved calls, weighting mean realized R multiple, Sortino and Calmar ratios of the R
//!   series, shrunk toward neutral for few calls, with earned (positive) reputation decaying
//!   during inactivity; plus each call's leave-one-out Sharpe contribution.
//! * [`anomaly`]: deterministic, explainable features of a post (hype language, shouting,
//!   promotion links, near-duplicates of the author's recent posts, flooding) and of the
//!   market it names (thin liquidity, prior run-up, volume spike, extreme targets, many authors
//!   piling into one thin market), combined into a score and a verdict before publication.
//! * [`track_record`]: Sharpe, Sortino, maximum drawdown and Calmar of an account's equity (or
//!   P&L) history, as fetched read-only from a broker or wallet.
//!
//! Everything is pinned by `fixtures/social/social.json`, written by the plain-Python
//! `scripts/reference/social_fixtures.py`.

pub mod anomaly;
pub mod reputation;
pub mod track_record;

pub use anomaly::{
    AnomalyConfig, AnomalyReport, Finding, MarketWindow, PostInput, Verdict, screen,
};
pub use reputation::{
    Reputation, ReputationConfig, ResolvedCall, reputation, sharpe_contributions,
};
pub use track_record::{TrackPoint, TrackRecord, track_record};
