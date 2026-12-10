"""Helpers that build declarative strategy specifications in Python.

A specification is plain data (the JSON the Rust core runs, see
``crates/quant-core/src/backtest/spec.rs``); these functions only spell it with less
punctuation. The module has no dependencies, so the browser's Strategy Tester runs the same file
in Pyodide: code written there runs unchanged here, and both produce the same
``strategy_hash``::

    from quantterminal.strategy import (
        atr, cross_above, cross_below, indicator, lt, param, param_range, strategy,
    )

    spec = strategy(
        "EMA Cross",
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
        stop=atr(14, 3),
    )
"""

from __future__ import annotations

import json
from typing import Any

__all__ = [
    "all_of",
    "any_of",
    "atr",
    "cross_above",
    "cross_below",
    "ge",
    "gt",
    "indicator",
    "lag",
    "le",
    "lt",
    "not_",
    "param",
    "param_range",
    "percent",
    "r_multiple",
    "strategy",
    "to_json",
]

type Operand = float | int | str | dict[str, Any]
type Condition = dict[str, Any]


def param(name: str) -> dict[str, str]:
    """A reference to the strategy parameter ``name``."""
    return {"param": name}


def param_range(
    default: float, low: float, high: float, step: float, *, integer: bool = False
) -> dict[str, Any]:
    """A tunable parameter: ``default`` trades, ``low..high`` by ``step`` is searched."""
    out: dict[str, Any] = {"default": default, "min": low, "max": high, "step": step}
    if integer:
        out["integer"] = True
    return out


def lag(operand: str, bars: int) -> str:
    """``operand`` as it was ``bars`` bars ago (``"dc.upper[1]"``)."""
    if bars < 0:
        raise ValueError("lag must be zero or positive")
    return f"{operand}[{bars}]"


def indicator(indicator_id: str, /, **params: Any) -> dict[str, Any]:
    """A catalog indicator; parameter values may be :func:`param` references."""
    return {"id": indicator_id, "params": params} if params else {"id": indicator_id}


def cross_above(a: Operand, b: Operand) -> Condition:
    return {"cross_above": [a, b]}


def cross_below(a: Operand, b: Operand) -> Condition:
    return {"cross_below": [a, b]}


def gt(a: Operand, b: Operand) -> Condition:
    return {"gt": [a, b]}


def ge(a: Operand, b: Operand) -> Condition:
    return {"ge": [a, b]}


def lt(a: Operand, b: Operand) -> Condition:
    return {"lt": [a, b]}


def le(a: Operand, b: Operand) -> Condition:
    return {"le": [a, b]}


def all_of(*conditions: Condition) -> Condition:
    return {"all": list(conditions)}


def any_of(*conditions: Condition) -> Condition:
    return {"any": list(conditions)}


def not_(condition: Condition) -> Condition:
    return {"not": condition}


def percent(value: float | dict[str, str]) -> dict[str, Any]:
    """A stop or target distance as a fraction of the entry price (``0.02`` = 2%)."""
    return {"percent": value}


def atr(period: float | dict[str, str], multiple: float | dict[str, str]) -> dict[str, Any]:
    """A stop or target distance of ``multiple`` average true ranges over ``period`` bars."""
    return {"atr": {"period": period, "multiple": multiple}}


def r_multiple(value: float | dict[str, str]) -> dict[str, Any]:
    """A target distance as a multiple of the stop distance."""
    return {"r_multiple": value}


def strategy(
    name: str,
    *,
    description: str | None = None,
    params: dict[str, dict[str, Any]] | None = None,
    constraints: list[Condition] | None = None,
    indicators: dict[str, dict[str, Any]] | None = None,
    entry_long: Condition | None = None,
    exit_long: Condition | None = None,
    entry_short: Condition | None = None,
    exit_short: Condition | None = None,
    stop: dict[str, Any] | None = None,
    target: dict[str, Any] | None = None,
    position_fraction: float | None = None,
) -> dict[str, Any]:
    """A specification with the given fields (fields left as ``None`` are omitted)."""
    fields = {
        "name": name,
        "description": description,
        "params": params,
        "constraints": constraints,
        "indicators": indicators,
        "entry_long": entry_long,
        "exit_long": exit_long,
        "entry_short": entry_short,
        "exit_short": exit_short,
        "stop": stop,
        "target": target,
        "position_fraction": position_fraction,
    }
    return {key: value for key, value in fields.items() if value is not None}


def to_json(spec: dict[str, Any]) -> str:
    """The specification as JSON text."""
    return json.dumps(spec, separators=(",", ":"), allow_nan=False)
