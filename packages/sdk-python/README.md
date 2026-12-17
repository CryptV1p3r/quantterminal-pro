# quantterminal (Python SDK)

Canonical QuantTerminal Pro primitives (`NormalizedBar`, `NormalizedTick`, `BracketOrder`,
`PortfolioPosition`, `VerifiedSignal`) as strict pydantic models, plus `DataLake`, a local
DuckDB store using the canonical schema in `schemas/duckdb/`, with bulk export and validated
import in Parquet, CSV and Arrow IPC. File conventions: `schemas/INTERCHANGE.md`.

```python
from quantterminal import DataLake, NormalizedBar

with DataLake("lake.duckdb") as lake:
    # React to every stored write (live charts, screeners). Rows arrive as an Arrow table.
    lake.subscribe(lambda event: print(event.kind, event.rows.num_rows), kind="normalized_bars")
    lake.ingest([NormalizedBar.model_validate(raw) for raw in rows])

    # Filtered exports: one file, or a hive-partitioned directory.
    lake.export(
        "normalized_bars",
        "bars.csv.gz",
        format="csv",
        symbols=["BTC-USDT-PERP"],
        start_ms=1733702400000,
        end_ms=1733788800000,
    )
    lake.export("normalized_ticks", "ticks", format="parquet", partition_by=["venue", "date"])
    lake.export(
        "bracket_orders", "orders.arrow", format="arrow", where="venue = ?", params=["binance"]
    )

    # Imports validate every row first; files of another primitive are refused.
    lake.import_file("normalized_bars", "binance-klines.csv")
    bars = lake.fetch("normalized_bars", venues=["binance"], start_ms=1733702400000)
```

The same operations from a shell (one JSON summary per command on stdout):

```bash
quantterminal export lake.duckdb normalized_bars out/bars --format arrow \
    --partition-by venue,date --symbol BTC-USDT-PERP --start 2024-12-09 --end 2024-12-10
quantterminal import lake.duckdb normalized_bars out/bars
```

## Indicators

`quantterminal.indicators` runs the Rust indicator engine (`crates/quant-core`, through the
PyO3 extension `quantterminal-core`) on Arrow bars: the same 91 chart indicators, with the same
numbers, as the browser chart. Prices are read from Arrow's buffers without a copy.

```python
from quantterminal import indicators

bars = lake.bars("BTC-USDT-PERP", "binance", "1h", start_ms, end_ms)  # one series, oldest first
rsi = indicators.compute("rsi", bars, period=14)[0].values  # float64, NaN in warm-up
upper, middle, lower = indicators.compute("bbands", bars, period=20, multiplier=2.0)
[spec["id"] for spec in indicators.catalog()]  # parameters, outputs, ...
```

`uv sync` compiles the extension (Rust toolchain required) and rebuilds it when the Rust
sources change.

## Strategies and the six validation checks

`quantterminal.strategy` builds a strategy specification in plain Python (no dependencies, so the
browser's Strategy Tester runs the same file in Pyodide); `quantterminal.quant` backtests it and
runs the six graduation checks in the Rust core. The specification's `strategy_hash` is what the
OMS graduation lock keys on.

```python
from quantterminal import quant
from quantterminal.strategy import (
    cross_above,
    cross_below,
    indicator,
    lt,
    param,
    param_range,
    percent,
    strategy,
)

spec = strategy(
    "EMA cross",
    params={
        "fast": param_range(12, 6, 30, 2, integer=True),
        "slow": param_range(26, 20, 80, 5, integer=True),
    },
    constraints=[lt("fast", "slow")],
    indicators={
        "fast_ema": indicator("ema", period=param("fast")),
        "slow_ema": indicator("ema", period=param("slow")),
    },
    entry_long=cross_above("fast_ema", "slow_ema"),
    exit_long=cross_below("fast_ema", "slow_ema"),
    stop=percent(0.05),
)
result = quant.backtest(spec, bars, config={"costs": {"fee_rate": 0.0005, "slippage_bps": 1}})
report = quant.validate(spec, bars)  # WFA, PBO, DSR, cost stress, sensitivity, Monte Carlo
report["passed"], quant.strategy_hash(spec)
```

## Market reference data

`quantterminal.market` loads the tables in `schemas/duckdb/002_market_data.sql`: company
fundamentals from SEC EDGAR XBRL company facts (set `QT_SEC_USER_AGENT` to an identifying
User-Agent, as the SEC requires), the macro release calendar from FRED/ALFRED (first-release
actual and previous values; set `FRED_API_KEY`), S&P 500 constituents and weights from iShares
IVV holdings, and the crypto market from CoinGecko. `--from-file` loads a payload downloaded
elsewhere; `--export` writes Parquet that the web workstation imports.

```bash
quantterminal market lake.duckdb fundamentals AAPL MSFT --export fundamentals.parquet
quantterminal market lake.duckdb sp500 --export sp500.parquet
quantterminal market lake.duckdb crypto --from-file coins.json
quantterminal market lake.duckdb calendar --start 2026-01-01 --end 2026-12-31 --export calendar.parquet
```

## Order flow, sessions and the screener

`quantterminal.orderflow` stores level-2 book updates and footprint cells
(`schemas/duckdb/003_orderflow.sql`) and runs the core's order flow over stored ticks: Lee-Ready
classification, book snapshots, footprints with imbalances and stacked zones, delta bars,
icebergs and absorption. `quantterminal.sessions` expands session templates (built-in or your
own, in any IANA zone) to UTC windows for the core's session VWAP, bands, initial balance and
profiles. `quantterminal.screener` compiles plain English to one parameterized DuckDB query:

```bash
quantterminal screen lake.duckdb "coins with volume spike > 3x 30-day average, RSI < 30, and positive funding"
quantterminal screen lake.duckdb "US small-caps gapping up > 2% with pre-market volume > 500k" --explain
```

Run the tests from the repository root with `uv run pytest packages/sdk-python`.
