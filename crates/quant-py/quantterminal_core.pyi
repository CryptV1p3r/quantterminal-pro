"""QuantTerminal Pro Rust core (quant-core) compiled as a Python extension.

Series cross as Arrow arrays (anything with ``__arrow_c_array__``, e.g. ``pyarrow.Array``)
without copying. Most callers want ``quantterminal.indicators``, which wraps this module.
"""

import pyarrow as pa

def indicator_catalog() -> str:
    """The chart-indicator catalog as JSON."""

def compute_indicator(
    id: str,
    params_json: str,
    open: pa.Array,
    high: pa.Array,
    low: pa.Array,
    close: pa.Array,
    volume: pa.Array,
    ts_open_ms: pa.Array | None = None,
) -> list[tuple[str, int, pa.Array]]:
    """Computes catalog indicator ``id``: ``(output name, drawing offset, float64 values)``."""

def volume_profile(
    high: pa.Array, low: pa.Array, volume: pa.Array, rows: int, value_area: float
) -> str:
    """Volume profile as JSON."""

def cumulative_volume_delta(signed_sizes: pa.Array) -> pa.Array:
    """Running sum of aggressor-signed trade sizes."""

def validate_primitive_json(primitive: str, json: str) -> str:
    """Validation issues of one primitive (JSON in, JSON array of ``{code, field}`` out)."""

def canonical_ddl() -> str:
    """The canonical DuckDB DDL."""
