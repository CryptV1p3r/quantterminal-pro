-- Order flow storage beside the five canonical primitives. Trades are `normalized_ticks`
-- (aggressor-classified); these tables add the level-2 book the DOM ladder, iceberg detection
-- and Lee-Ready classification replay, and materialized footprint cells (one row per bar and
-- price row, so a chart reads every cell: no label cap).
--
-- book_updates: the resting size at one price level after an update (0 removes the level).
-- Rows of one snapshot share `ts_ns` and have `snapshot = true`; the first of them clears the
-- book. `seq` orders rows within a feed (and rows that share a timestamp).

CREATE TABLE IF NOT EXISTS book_updates (
    symbol   VARCHAR      NOT NULL,
    venue    VARCHAR      NOT NULL,
    ts_ns    TIMESTAMP_NS NOT NULL,
    seq      BIGINT       NOT NULL,
    side     VARCHAR      NOT NULL CHECK (side IN ('BID', 'ASK')),
    price    DOUBLE       NOT NULL,
    size     DOUBLE       NOT NULL CHECK (size >= 0),
    snapshot BOOLEAN      NOT NULL
);

CREATE TABLE IF NOT EXISTS footprint_cells (
    symbol     VARCHAR      NOT NULL,
    venue      VARCHAR      NOT NULL,
    timeframe  VARCHAR      NOT NULL,
    row_size   DOUBLE       NOT NULL CHECK (row_size > 0),
    ts_open    TIMESTAMP_MS NOT NULL,
    price      DOUBLE       NOT NULL,
    bid_volume DOUBLE       NOT NULL CHECK (bid_volume >= 0),
    ask_volume DOUBLE       NOT NULL CHECK (ask_volume >= 0),
    PRIMARY KEY (symbol, venue, timeframe, row_size, ts_open, price)
);
