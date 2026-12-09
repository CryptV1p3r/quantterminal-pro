# quantterminal (Python SDK)

Canonical QuantTerminal Pro primitives (`NormalizedBar`, `NormalizedTick`, `BracketOrder`,
`PortfolioPosition`, `VerifiedSignal`) as strict pydantic models, plus `DataLake`, a local
DuckDB + Parquet store using the canonical schema in `schemas/duckdb/`.

```python
from quantterminal import DataLake, NormalizedBar

with DataLake("lake.duckdb") as lake:
    lake.ingest([NormalizedBar.model_validate(raw) for raw in rows])
    lake.export_parquet("normalized_bars", "export/bars", partition_by=["venue", "symbol"])
```

Run the tests from the repository root with `uv run pytest packages/sdk-python`.
