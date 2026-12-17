-- QuantTerminal Pro: canonical DuckDB schema for the five data primitives.
--
-- This file is the single source of truth for column names, logical types,
-- nullability and primary keys. The Rust (crates/quant-core), TypeScript
-- (packages/sdk-ts) and Python (packages/sdk-python) column contracts are each
-- tested against it, so any drift fails `cargo test`, `vitest` and `pytest`.
--
-- Conventions
--   * All timestamps are UTC and stored tz-naive (TIMESTAMP / TIMESTAMP_NS).
--     In-memory and JSON forms use integer epoch milliseconds, except
--     normalized_ticks.ts_ns which uses integer epoch nanoseconds.
--   * Prices are DOUBLE and may be negative (spreads, and front-month WTI
--     settled at -37.63 on 2020-04-20), so price columns are only required to
--     be present and OHLC-consistent, never positive.
--   * Enumerations are VARCHAR guarded by CHECK constraints so Parquet files
--     stay plain UTF-8 and readable by any engine.
--   * Formatting rule (parsed by the contract tests): one column per line,
--     `name TYPE [NOT NULL]`, table-level CHECK and PRIMARY KEY clauses last.

CREATE TABLE IF NOT EXISTS normalized_bars (
    symbol VARCHAR NOT NULL,
    venue VARCHAR NOT NULL,
    asset_class VARCHAR NOT NULL,
    timeframe VARCHAR NOT NULL,
    ts_open TIMESTAMP NOT NULL,
    open DOUBLE NOT NULL,
    high DOUBLE NOT NULL,
    low DOUBLE NOT NULL,
    close DOUBLE NOT NULL,
    volume DOUBLE NOT NULL,
    quote_volume DOUBLE NOT NULL,
    trades_count BIGINT NOT NULL,
    funding_rate DOUBLE,
    open_interest DOUBLE,
    CHECK (asset_class IN ('CRYPTO', 'EQUITY', 'FX', 'FUTURES', 'OPTIONS')),
    CHECK (high >= greatest(open, close) AND low <= least(open, close)),
    CHECK (volume >= 0 AND quote_volume >= 0 AND trades_count >= 0),
    CHECK (open_interest IS NULL OR open_interest >= 0),
    PRIMARY KEY (symbol, venue, timeframe, ts_open)
);

CREATE TABLE IF NOT EXISTS normalized_ticks (
    symbol VARCHAR NOT NULL,
    venue VARCHAR NOT NULL,
    ts_ns TIMESTAMP_NS NOT NULL,
    price DOUBLE NOT NULL,
    size DOUBLE NOT NULL,
    aggressor_side VARCHAR NOT NULL,
    trade_id VARCHAR NOT NULL,
    level2_delta STRUCT(bid_depth_change DOUBLE, ask_depth_change DOUBLE),
    CHECK (aggressor_side IN ('BUY', 'SELL')),
    CHECK (size > 0),
    PRIMARY KEY (symbol, venue, trade_id)
);

CREATE TABLE IF NOT EXISTS bracket_orders (
    order_id VARCHAR NOT NULL,
    parent_id VARCHAR,
    oco_group_id VARCHAR NOT NULL,
    account_id VARCHAR NOT NULL,
    venue VARCHAR NOT NULL,
    symbol VARCHAR NOT NULL,
    side VARCHAR NOT NULL,
    entry_type VARCHAR NOT NULL,
    entry_price DOUBLE NOT NULL,
    qty DOUBLE NOT NULL,
    take_profit_legs STRUCT(leg_id VARCHAR, target_price DOUBLE, qty_fraction DOUBLE, status VARCHAR)[] NOT NULL,
    stop_loss_leg STRUCT(stop_price DOUBLE, trigger_type VARCHAR, trailing_config STRUCT(trail_type VARCHAR, trail_value DOUBLE, activation_price DOUBLE), status VARCHAR) NOT NULL,
    state_machine_status VARCHAR NOT NULL,
    gas_estimate DOUBLE,
    created_at TIMESTAMP NOT NULL,
    CHECK (side IN ('BUY', 'SELL')),
    CHECK (entry_type IN ('MARKET', 'LIMIT', 'STOP_LIMIT')),
    CHECK (state_machine_status IN ('IDLE', 'ENTRY_SUBMITTED', 'ENTRY_FILLED', 'BRACKETS_ACTIVE', 'CLOSED', 'REJECTED')),
    CHECK (qty > 0),
    CHECK (gas_estimate IS NULL OR gas_estimate >= 0),
    PRIMARY KEY (order_id)
);

CREATE TABLE IF NOT EXISTS portfolio_positions (
    position_id VARCHAR NOT NULL,
    account_id VARCHAR NOT NULL,
    venue VARCHAR NOT NULL,
    asset_class VARCHAR NOT NULL,
    symbol VARCHAR NOT NULL,
    net_qty DOUBLE NOT NULL,
    avg_entry DOUBLE NOT NULL,
    mark_price DOUBLE NOT NULL,
    unrealized_pnl DOUBLE NOT NULL,
    realized_pnl DOUBLE NOT NULL,
    margin_used DOUBLE NOT NULL,
    delta_exposure DOUBLE NOT NULL,
    beta_benchmark DOUBLE NOT NULL,
    CHECK (asset_class IN ('CRYPTO', 'EQUITY', 'FX', 'FUTURES', 'OPTIONS')),
    CHECK (margin_used >= 0),
    PRIMARY KEY (position_id)
);

CREATE TABLE IF NOT EXISTS verified_signals (
    signal_id VARCHAR NOT NULL,
    author_id VARCHAR NOT NULL,
    strategy_hash VARCHAR NOT NULL,
    symbol VARCHAR NOT NULL,
    direction VARCHAR NOT NULL,
    entry_ts TIMESTAMP NOT NULL,
    entry_price DOUBLE NOT NULL,
    stop_price DOUBLE NOT NULL,
    target_price DOUBLE NOT NULL,
    linked_execution_id VARCHAR,
    resolution_ts TIMESTAMP,
    realized_r_multiple DOUBLE,
    sharpe_contribution DOUBLE,
    reputation_score DOUBLE NOT NULL,
    CHECK (direction IN ('LONG', 'SHORT')),
    CHECK (resolution_ts IS NULL OR resolution_ts >= entry_ts),
    PRIMARY KEY (signal_id)
);
