"""QuantTerminal Pro Rust core (quant-core) compiled as a Python extension.

Series cross as Arrow arrays (anything with ``__arrow_c_array__``, e.g. ``pyarrow.Array``)
without copying. Most callers want ``quantterminal.indicators`` and ``quantterminal.quant``,
which wrap this module.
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

def strategy_samples() -> str:
    """The sample strategies as JSON: ``[{id, strategy_hash, spec}]``."""

def strategy_info(spec_json: str) -> str:
    """``{strategy_hash, canonical, defaults, grid_size}`` of a specification, as JSON."""

def backtest_strategy(
    spec_json: str,
    params_json: str,
    open: pa.Array,
    high: pa.Array,
    low: pa.Array,
    close: pa.Array,
    volume: pa.Array,
    ts_open_ms: pa.Array | None = None,
    config_json: str = "",
    mode: str = "bars",
) -> str:
    """Backtest of a specification (``mode``: ``bars`` or ``vectorized``) as JSON."""

def backtest_targets(
    open: pa.Array,
    high: pa.Array,
    low: pa.Array,
    close: pa.Array,
    volume: pa.Array,
    targets: pa.Array,
    ts_open_ms: pa.Array | None = None,
    config_json: str = "",
) -> str:
    """Backtest of a target-exposure series as JSON."""

def backtest_ticks(
    spec_json: str,
    params_json: str,
    ts_ms: pa.Array,
    price: pa.Array,
    size: pa.Array,
    timeframe_ms: int,
    config_json: str = "",
) -> str:
    """Tick-by-tick backtest of a specification, with the aggregated bars, as JSON."""

def validation_config(config_json: str = "") -> str:
    """The full validation settings with defaults filled in, as JSON."""

def validate_strategy(
    spec_json: str,
    open: pa.Array,
    high: pa.Array,
    low: pa.Array,
    close: pa.Array,
    volume: pa.Array,
    ts_open_ms: pa.Array | None = None,
    config_json: str = "",
) -> str:
    """The six-check validation report as JSON."""

def walk_forward(trials: list[pa.Array], periods_per_year: float, config_json: str = "") -> str:
    """Walk-forward analysis of trial return series as JSON."""

def probability_of_overfitting(trials: list[pa.Array], config_json: str = "") -> str:
    """Probability of backtest overfitting (CSCV) as JSON."""

def deflated_sharpe(
    returns: pa.Array,
    trials: int,
    trial_sharpe_variance: float,
    periods_per_year: float,
    config_json: str = "",
) -> str:
    """Deflated Sharpe ratio as JSON."""

def monte_carlo(trade_returns: pa.Array, config_json: str = "") -> str:
    """Monte Carlo trade resampling as JSON."""

def seasonals(ts_open_ms: pa.Array, close: pa.Array) -> str:
    """Year x month return matrix and weekday statistics as JSON."""
