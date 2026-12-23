//! QuantTerminal Pro computation core.
//!
//! This crate is shared by the browser/mobile build (WebAssembly), the desktop shell and the
//! native services. Phase 1 provides the foundation every later module builds on:
//!
//! * [`primitives`]: the five canonical data primitives with serde wire format and validation.
//! * [`schema`]: Arrow schemas and the DuckDB DDL rendered from them, pinned to
//!   `schemas/duckdb/001_canonical_primitives.sql` by contract tests.
//! * [`columnar`]: Arrow `RecordBatch` encode/decode plus zero-copy column views for hot paths.
//! * [`indicators`]: 91 chart indicators (61 pinned to TA-Lib, 30 TradingView built-ins pinned
//!   to their published formulas), plus volume profile, CVD and two-series statistics.
//! * [`backtest`]: vectorized and event-driven (bar and tick) backtest runners and declarative
//!   JSON strategies.
//! * [`checks`]: the six validation checks a strategy must pass before live trading
//!   (walk-forward, PBO, deflated Sharpe, cost stress, parameter sensitivity, Monte Carlo).
//! * [`script`]: indicators written as text in the Pine language, compiled and run in a sandbox.
//! * [`seasonals`]: year × month return matrix and weekday statistics.
//! * [`stats`], [`rng`]: the statistics and the deterministic generator they share.
//! * [`api`]: the JSON-level API the WASM, Python and Node bindings wrap.
//! * `parquet_io` (feature `parquet`): validated Parquet writer and tolerant reader.
//! * `wasm` (feature `wasm`): wasm-bindgen exports.

pub mod agent;
pub mod alerts;
pub mod api;
pub mod backtest;
pub mod checks;
pub mod columnar;
pub mod error;
pub mod indicators;
pub mod orderflow;
pub mod primitives;
pub mod risk;
pub mod rng;
pub mod sandbox;
pub mod schema;
pub mod screener;
pub mod script;
pub mod seasonals;
mod serde_ext;
pub mod sessions;
pub mod social;
pub mod stats;
pub mod validation;

#[cfg(feature = "parquet")]
pub mod parquet_io;

#[cfg(feature = "wasm")]
pub mod wasm;

pub use error::{CoreError, Result};
pub use primitives::{
    AssetClass, BracketOrder, BracketState, Direction, EntryType, LegStatus, Level2Delta,
    NormalizedBar, NormalizedTick, PortfolioPosition, PrimitiveKind, Side, StopLossLeg,
    StopTriggerType, TakeProfitLeg, TrailType, TrailingConfig, VerifiedSignal,
};
pub use validation::{Issue, IssueCode, Validate};
