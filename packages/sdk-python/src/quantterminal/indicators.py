"""Chart indicators from the Rust core (``quant-core`` through PyO3), on Arrow bars.

The same engine runs in the browser (WebAssembly) and in Node, so a value computed here matches
the chart to the last bit of the reference tests: the 61 TA-Lib-family indicators reproduce
TA-Lib 0.8.4, the 30 TradingView built-ins TA-Lib lacks follow their published formulas.

Bars are a ``pyarrow.Table`` or ``RecordBatch`` of **one** series, oldest first, with float64
``open``, ``high``, ``low``, ``close``, ``volume`` and, for anchored indicators such as VWAP,
``ts_open`` (a timestamp or int64 epoch milliseconds). ``DataLake.bars(...)`` returns exactly
that. Prices are read from Arrow's buffers without a copy, and results come back as float64
arrays with ``NaN`` during warm-up::

    bars = lake.bars("BTC-USDT", "binance", "1m", start_ms, end_ms)
    rsi = compute("rsi", bars, period=14)[0].values
    upper, middle, lower = compute("bbands", bars, period=20, multiplier=2.0)
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from dataclasses import dataclass
from functools import cache
from typing import Any, Literal, TypedDict

import pyarrow as pa
import pyarrow.compute as pc
import quantterminal_core as _core

__all__ = [
    "IndicatorSeries",
    "IndicatorSpec",
    "VolumeProfile",
    "catalog",
    "compute",
    "cumulative_volume_delta",
    "find",
    "volume_profile",
]

PRICE_COLUMNS = ("open", "high", "low", "close", "volume")
SERIES_COLUMNS = ("symbol", "venue", "timeframe")


class IndicatorSpec(TypedDict):
    """Catalog entry: id, display name, picker group, pane, inputs, parameters, outputs."""

    id: str
    name: str
    category: Literal[
        "overlap", "trend", "momentum", "volatility", "volume", "statistic", "price", "pattern"
    ]
    overlay: bool
    inputs: list[str]
    params: list[dict[str, Any]]
    outputs: list[str]
    reference: Literal["talib", "definitional"]


class VolumeProfile(TypedDict):
    """Volume per price row (rows counted from the bottom) with point of control and value area."""

    bottom: float
    top: float
    row_volumes: list[float]
    poc_row: int
    value_area_low_row: int
    value_area_high_row: int


@dataclass(frozen=True)
class IndicatorSeries:
    """One output of an indicator.

    ``offset`` is how many bars to shift the series when drawing it: positive to the right
    (Ichimoku spans, Alligator), negative to the left (Ichimoku lagging span). ``values`` is a
    float64 ``pyarrow.Array`` as long as the input, ``NaN`` during warm-up.
    """

    name: str
    offset: int
    values: pa.Array


@cache
def catalog() -> tuple[IndicatorSpec, ...]:
    """Every chart indicator with its parameters (defaults and ranges), inputs and outputs."""
    specs: list[IndicatorSpec] = json.loads(_core.indicator_catalog())
    return tuple(specs)


def find(indicator: str) -> IndicatorSpec | None:
    """The catalog entry for an id such as ``"rsi"``, or ``None``."""
    return next((spec for spec in catalog() if spec["id"] == indicator), None)


def _column(bars: pa.Table | pa.RecordBatch, name: str) -> pa.Array:
    if name not in bars.column_names:
        raise ValueError(f"bars have no `{name}` column")
    column = bars.column(name)
    return column.combine_chunks() if isinstance(column, pa.ChunkedArray) else column


def _prices(bars: pa.Table | pa.RecordBatch, name: str) -> pa.Array:
    column = _column(bars, name)
    if not pa.types.is_float64(column.type):
        # Converting silently could hide a wrong column (e.g. prices stored as text).
        raise TypeError(f"`{name}` must be float64, not {column.type}")
    return column


def _epoch_ms(bars: pa.Table | pa.RecordBatch) -> pa.Array | None:
    if "ts_open" not in bars.column_names:
        return None
    ts = _column(bars, "ts_open")
    if pa.types.is_timestamp(ts.type):
        # A safe cast refuses to drop sub-millisecond digits.
        ts = ts.cast(pa.timestamp("ms", tz=ts.type.tz)).cast(pa.int64())
    elif not pa.types.is_int64(ts.type):
        raise TypeError(f"`ts_open` must be a timestamp or int64 epoch ms, not {ts.type}")
    return ts


def _check_one_series(bars: pa.Table | pa.RecordBatch, ts_open: pa.Array | None) -> None:
    for name in SERIES_COLUMNS:
        if name in bars.column_names and pc.count_distinct(_column(bars, name)).as_py() > 1:
            raise ValueError(f"bars mix several series (more than one `{name}`); pass one series")
    if ts_open is not None and len(ts_open) > 1:
        ascending = pc.all(pc.greater(ts_open.slice(1), ts_open.slice(0, len(ts_open) - 1)))
        if not ascending.as_py():
            raise ValueError("bars must be sorted by `ts_open` with no duplicates (oldest first)")


def compute(
    indicator: str,
    bars: pa.Table | pa.RecordBatch,
    params: Mapping[str, float | int | str] | None = None,
    /,
    **kwargs: float | int | str,
) -> list[IndicatorSeries]:
    """Computes catalog indicator ``indicator`` on one series of bars.

    Parameters come as a mapping or keyword arguments (``period=14``); absent ones take their
    defaults. Raises ``ValueError`` for an unknown id, unknown or out-of-range parameters,
    mixed or unsorted series, nulls or non-finite prices, and ``TypeError`` for wrongly typed
    columns.
    """
    values = {**(params or {}), **kwargs}
    ts_open = _epoch_ms(bars)
    _check_one_series(bars, ts_open)
    open_, high, low, close, volume = (_prices(bars, name) for name in PRICE_COLUMNS)
    outputs = _core.compute_indicator(
        indicator, json.dumps(values), open_, high, low, close, volume, ts_open
    )
    return [IndicatorSeries(name, offset, series) for name, offset, series in outputs]


def _float64(values: pa.Array | pa.ChunkedArray | list[float], name: str) -> pa.Array:
    array = values.combine_chunks() if isinstance(values, pa.ChunkedArray) else values
    if isinstance(array, list):
        array = pa.array(array, type=pa.float64())
    if not pa.types.is_float64(array.type):
        raise TypeError(f"`{name}` must be float64, not {array.type}")
    return array


def volume_profile(
    high: pa.Array | pa.ChunkedArray | list[float],
    low: pa.Array | pa.ChunkedArray | list[float],
    volume: pa.Array | pa.ChunkedArray | list[float],
    rows: int,
    value_area: float = 0.7,
) -> VolumeProfile:
    """Volume profile of bars (or of trades, with ``high = low = price``) over ``rows`` rows."""
    profile: VolumeProfile = json.loads(
        _core.volume_profile(
            _float64(high, "high"),
            _float64(low, "low"),
            _float64(volume, "volume"),
            rows,
            value_area,
        )
    )
    return profile


def cumulative_volume_delta(signed_sizes: pa.Array | pa.ChunkedArray | list[float]) -> pa.Array:
    """Running sum of aggressor-signed trade sizes (``+`` buys, ``-`` sells)."""
    return _core.cumulative_volume_delta(_float64(signed_sizes, "signed_sizes"))
