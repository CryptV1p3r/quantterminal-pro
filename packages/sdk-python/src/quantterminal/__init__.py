"""QuantTerminal Pro Python SDK.

* Canonical primitives: :class:`NormalizedBar`, :class:`NormalizedTick`, :class:`BracketOrder`,
  :class:`PortfolioPosition`, :class:`VerifiedSignal` (strict pydantic models with ``.issues()``).
* Storage: :class:`DataLake`, DuckDB tables in the canonical schema with filtered exports and
  validated imports in Parquet, CSV and Arrow IPC, plus ingest subscriptions.
* Indicators: :mod:`quantterminal.indicators`, the Rust engine (91 chart indicators, volume
  profile, CVD) on Arrow bars, identical to the browser's.
* Strategies: :mod:`quantterminal.quant`, the backtest runners, the six graduation checks and
  seasonals, identical to the browser's Strategy Tester.
* Order flow: :mod:`quantterminal.orderflow`, footprint bars, imbalances, CVD candles, book
  replay, icebergs and absorption, with the ``book_updates`` and ``footprint_cells`` tables.
* Sessions: :mod:`quantterminal.sessions`, session templates in local time and session VWAP,
  bands, initial balance, profiles and events.
* Screener: :mod:`quantterminal.screener`, plain-English screens compiled to DuckDB SQL.
* Command line: ``quantterminal export`` / ``import`` / ``market`` / ``screen``
  (:mod:`quantterminal.cli`).
"""

from . import indicators, orderflow, quant, screener, sessions
from .interchange import (
    DERIVED_PARTITIONS,
    FORMATS,
    TIME_COLUMNS,
    CsvDecodeError,
    ExportFormat,
    ExportResult,
    detect_format,
)
from .lake import (
    DataLake,
    Filters,
    IngestEvent,
    Selection,
    Subscription,
    from_arrow,
    to_arrow,
)
from .primitives import (
    BracketOrder,
    Level2Delta,
    NormalizedBar,
    NormalizedTick,
    PortfolioPosition,
    Primitive,
    PrimitiveKind,
    StopLossLeg,
    TakeProfitLeg,
    TrailingConfig,
    VerifiedSignal,
    decode,
    is_valid_timeframe,
    timeframe_duration_ms,
)
from .schema import ARROW_SCHEMAS, PRIMARY_KEYS, canonical_ddl, create_table_sql
from .validation import InvalidRowError, Issue, IssueCode

__all__ = [
    "ARROW_SCHEMAS",
    "DERIVED_PARTITIONS",
    "FORMATS",
    "PRIMARY_KEYS",
    "TIME_COLUMNS",
    "BracketOrder",
    "CsvDecodeError",
    "DataLake",
    "ExportFormat",
    "ExportResult",
    "Filters",
    "IngestEvent",
    "InvalidRowError",
    "Issue",
    "IssueCode",
    "Level2Delta",
    "NormalizedBar",
    "NormalizedTick",
    "PortfolioPosition",
    "Primitive",
    "PrimitiveKind",
    "Selection",
    "StopLossLeg",
    "Subscription",
    "TakeProfitLeg",
    "TrailingConfig",
    "VerifiedSignal",
    "canonical_ddl",
    "create_table_sql",
    "decode",
    "detect_format",
    "from_arrow",
    "indicators",
    "is_valid_timeframe",
    "orderflow",
    "quant",
    "screener",
    "sessions",
    "timeframe_duration_ms",
    "to_arrow",
]

__version__ = "0.1.0"
