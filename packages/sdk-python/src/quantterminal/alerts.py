"""Smart alerts: English rules compiled to deterministic boolean expression trees.

::

    from quantterminal import alerts

    rule = alerts.compile(
        "alert me if BTC reclaims 68k with volume > 2x 20-bar average and funding is positive"
    )
    rule["explain"]
    # 'close crosses above 68000 AND volume > 2 x mean volume of the 20 prior bars AND
    #  funding rate > 0'
    result = alerts.evaluate(rule, bars)          # bars: one series from the lake
    result["fires_now"], result["fired_ts"]

The tree (``rule["expr"]``) has ``and``, ``or``, ``not`` and ``sequence`` nodes (steps in order,
each within ``within`` bars of the first) over ``compare`` and ``cross`` leaves; leaves read
series such as ``close``, ``volume``, ``funding``, ``sma``/``ema``/``rsi``/``atr`` and
``avg_volume``. Evaluation uses three-valued logic: a leaf whose inputs are missing or still
warming up is *unknown*, and unknown never fires. ``trigger="edge"`` fires when the rule turns
true; ``"every_bar"`` on every bar where it holds. The grammar is documented in
``crates/quant-core/src/alerts/mod.rs``; the same compiler runs in the browser and the OMS.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from typing import Any, Literal

import pyarrow as pa
import pyarrow.compute as pc
import quantterminal_core as _core

from .indicators import _check_one_series, _column, _epoch_ms, _prices

__all__ = ["compile", "evaluate", "history_bars"]


def compile(text: str, timeframe: str = "1h") -> dict[str, Any]:
    """Compiles an English rule. ``timeframe`` sizes spans written in time ("within 4 hours")
    when the rule names no chart timeframe. Returns ``text``, ``symbol``, ``timeframe``,
    ``expr``, ``explain``, ``series``, ``warm_up``, ``needs_derivatives`` and
    ``history_bars`` (how many bars to load). Raises ``ValueError`` with the span of the words
    it could not use (``"... (at 12..19)"``)."""
    rule: dict[str, Any] = json.loads(_core.alert_compile(text, timeframe))
    return rule


def history_bars(rule: Mapping[str, Any]) -> int:
    """Bars to load so that every series in the rule is warmed up."""
    return int(rule["history_bars"])


def _optional(bars: pa.Table | pa.RecordBatch, name: str) -> pa.Array | None:
    if name not in bars.column_names:
        return None
    column = _column(bars, name)
    if column.null_count == len(column):
        return None
    return pc.fill_null(column.cast(pa.float64()), float("nan"))


def evaluate(
    rule: Mapping[str, Any] | str,
    bars: pa.Table | pa.RecordBatch,
    trigger: Literal["edge", "every_bar"] = "edge",
) -> dict[str, Any]:
    """Evaluates a compiled rule on one series of bars (oldest first). ``funding_rate`` and
    ``open_interest`` are read when the bars carry them (nulls are unknown).

    Returns ``values`` (per bar: 1 true, 0 false, -1 unknown), ``fired`` (bar indices),
    ``fired_ts``, ``fires_now`` (the last bar fired), ``last`` (the tree's state on the last
    bar, node by node) and ``missing`` (series the bars do not have)."""
    ts = _epoch_ms(bars)
    if ts is None:
        raise ValueError("bars need a `ts_open` column")
    _check_one_series(bars, ts)
    result: dict[str, Any] = json.loads(
        _core.alert_evaluate(
            rule if isinstance(rule, str) else json.dumps(dict(rule)),
            ts,
            _prices(bars, "open"),
            _prices(bars, "high"),
            _prices(bars, "low"),
            _prices(bars, "close"),
            _prices(bars, "volume"),
            _optional(bars, "funding_rate"),
            _optional(bars, "open_interest"),
            trigger,
        )
    )
    return result
