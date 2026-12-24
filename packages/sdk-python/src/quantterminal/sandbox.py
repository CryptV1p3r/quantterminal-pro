"""Marketplace modules in the Rust core's WebAssembly sandbox.

A creator ships an indicator or a strategy as a WebAssembly module (ABI v1, see
``crates/creator-modules/sdk``) and never its source. The sandbox (``crates/quant-core/src/
sandbox.rs``) refuses any module that imports anything, so a module can reach no file, socket,
clock or random source; it meters every instruction with fuel and caps memory, and it hands a
strategy each bar only when that bar closes. A strategy module trades through the same bar
runner as the declarative specifications, so :func:`validate` gives the six checks of
:func:`quantterminal.quant.validate`, with the module's SHA-256 as ``strategy_hash``::

    from quantterminal import DataLake, sandbox

    module = open("qt_ema_cross.wasm", "rb").read()
    sandbox.inspect(module)["manifest"]
    sandbox.backtest(module, bars, params={"fast": 10})
    sandbox.validate(module, bars)["passed"]

``limits`` overrides ``max_module_bytes``, ``max_memory_bytes``, ``fuel_per_bar`` and
``fuel_fixed``, and can set ``fuel_total``: the fuel of everything one call runs, such as the
hundreds of backtests of :func:`validate` (no limit by default).
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from typing import Any

import quantterminal_core as _core

from .quant import Bars, Settings, _bars, _settings

__all__ = ["audit_indicator", "backtest", "indicator", "inspect", "validate"]


def inspect(module: bytes, limits: Settings = None) -> dict[str, Any]:
    """Loads and checks a module: ``manifest`` (kind, name, version, parameters, constraints,
    outputs), ``module_hash`` (SHA-256 hex), ``bytes`` and ``abi``. Raises ``ValueError`` when
    the module is refused (imports, a missing or malformed manifest, wrong exports, too big)."""
    info: dict[str, Any] = json.loads(_core.sandbox_inspect(bytes(module), _settings(limits)))
    return info


def indicator(
    module: bytes,
    bars: Bars,
    params: Mapping[str, float] | None = None,
    limits: Settings = None,
) -> dict[str, Any]:
    """Runs an indicator module: ``outputs`` (one list per declared output, ``None`` for
    ``NaN`` warm-up values, as long as the bars) and the ``fuel`` used."""
    open_, high, low, close, volume, _ = _bars(bars)
    result: dict[str, Any] = json.loads(
        _core.sandbox_indicator(
            bytes(module), open_, high, low, close, volume, _settings(params), _settings(limits)
        )
    )
    return result


def audit_indicator(
    module: bytes,
    bars: Bars,
    params: Mapping[str, float] | None = None,
    limits: Settings = None,
) -> dict[str, Any]:
    """Audits an indicator module: two full runs must agree bit for bit (``deterministic``) and
    runs on the first quarter, half and three quarters of the bars must equal the full run's
    values there (``repaints`` is ``True`` otherwise, with ``first_difference``)."""
    open_, high, low, close, volume, _ = _bars(bars)
    result: dict[str, Any] = json.loads(
        _core.sandbox_audit_indicator(
            bytes(module), open_, high, low, close, volume, _settings(params), _settings(limits)
        )
    )
    return result


def backtest(
    module: bytes,
    bars: Bars,
    *,
    params: Mapping[str, float] | None = None,
    config: Settings = None,
    limits: Settings = None,
) -> dict[str, Any]:
    """Backtests a strategy module with the bar runner: the fields of
    :func:`quantterminal.quant.backtest` plus the ``fuel`` used."""
    open_, high, low, close, volume, ts_open = _bars(bars)
    result: dict[str, Any] = json.loads(
        _core.sandbox_backtest(
            bytes(module),
            open_,
            high,
            low,
            close,
            volume,
            ts_open,
            _settings(params),
            _settings(config),
            _settings(limits),
        )
    )
    return result


def validate(
    module: bytes, bars: Bars, config: Settings = None, limits: Settings = None
) -> dict[str, Any]:
    """Runs the six graduation checks on a strategy module (the report of
    :func:`quantterminal.quant.validate`; ``strategy_hash`` is the module's SHA-256)."""
    open_, high, low, close, volume, ts_open = _bars(bars)
    report: dict[str, Any] = json.loads(
        _core.sandbox_validate(
            bytes(module),
            open_,
            high,
            low,
            close,
            volume,
            ts_open,
            _settings(config),
            _settings(limits),
        )
    )
    return report
