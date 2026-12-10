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

Run the tests from the repository root with `uv run pytest packages/sdk-python`.
