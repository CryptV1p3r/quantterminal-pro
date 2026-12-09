"""QuantTerminal Pro Python SDK.

* Canonical primitives: :class:`NormalizedBar`, :class:`NormalizedTick`, :class:`BracketOrder`,
  :class:`PortfolioPosition`, :class:`VerifiedSignal` (strict pydantic models with ``.issues()``).
* Storage: :class:`DataLake`, DuckDB tables plus Parquet import/export in the canonical schema.
"""

from .lake import DataLake, from_arrow, to_arrow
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
    "PRIMARY_KEYS",
    "BracketOrder",
    "DataLake",
    "InvalidRowError",
    "Issue",
    "IssueCode",
    "Level2Delta",
    "NormalizedBar",
    "NormalizedTick",
    "PortfolioPosition",
    "Primitive",
    "PrimitiveKind",
    "StopLossLeg",
    "TakeProfitLeg",
    "TrailingConfig",
    "VerifiedSignal",
    "canonical_ddl",
    "create_table_sql",
    "decode",
    "from_arrow",
    "is_valid_timeframe",
    "timeframe_duration_ms",
    "to_arrow",
]

__version__ = "0.1.0"
