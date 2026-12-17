-- Market reference data beside the five canonical primitives: what the heatmaps, the
-- fundamentals panel and the macro calendar read. Loaded by `quantterminal market ...` (Python)
-- or imported into the browser lake as Parquet/CSV with exactly these columns.

CREATE TABLE IF NOT EXISTS market_snapshot (
    universe   VARCHAR      NOT NULL,
    symbol     VARCHAR      NOT NULL,
    name       VARCHAR      NOT NULL,
    sector     VARCHAR      NOT NULL,
    industry   VARCHAR,
    weight     DOUBLE       NOT NULL CHECK (weight >= 0),
    price      DOUBLE,
    change_pct DOUBLE,
    volume     DOUBLE,
    as_of      TIMESTAMP_MS NOT NULL,
    source     VARCHAR      NOT NULL,
    PRIMARY KEY (universe, symbol, as_of)
);

CREATE TABLE IF NOT EXISTS fundamentals (
    symbol        VARCHAR NOT NULL,
    cik           VARCHAR,
    metric        VARCHAR NOT NULL,
    fiscal_year   INTEGER NOT NULL,
    fiscal_period VARCHAR NOT NULL CHECK (fiscal_period IN ('FY', 'Q')),
    period_end    DATE    NOT NULL,
    value         DOUBLE  NOT NULL,
    unit          VARCHAR NOT NULL,
    form          VARCHAR,
    filed         DATE,
    source        VARCHAR NOT NULL,
    PRIMARY KEY (symbol, metric, fiscal_period, period_end)
);

CREATE TABLE IF NOT EXISTS macro_events (
    event_id   VARCHAR      NOT NULL PRIMARY KEY,
    ts         TIMESTAMP_MS NOT NULL,
    country    VARCHAR      NOT NULL,
    name       VARCHAR      NOT NULL,
    importance TINYINT      NOT NULL CHECK (importance BETWEEN 1 AND 3),
    actual     DOUBLE,
    forecast   DOUBLE,
    previous   DOUBLE,
    unit       VARCHAR,
    source     VARCHAR      NOT NULL
);
