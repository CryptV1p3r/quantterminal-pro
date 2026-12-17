"""Backtests, the six graduation checks and seasonals from the Rust core, on Arrow bars.

The same code runs in the browser's Strategy Tester (WebAssembly), in Node and here, and returns
the same JSON: a validation report computed in Python carries the numbers the browser shows, to
the last bit. Strategies are declarative specifications (``dict`` or JSON text), the format the
Strategy Tester edits; :func:`samples` lists the bundled ones::

    from quantterminal import DataLake, quant

    lake = DataLake("lake.duckdb")
    bars = lake.bars("BTC-USDT", "binance", "1d", start_ms, end_ms)
    ema = quant.sample("ema_cross")
    result = quant.backtest(ema, bars, params={"fast": 10}, config={"periods_per_year": 365})
    report = quant.validate(ema, bars)
    report["passed"], report["failed"], report["strategy_hash"]

Bars follow :mod:`quantterminal.indicators`: one series, oldest first, float64 ``open``,
``high``, ``low``, ``close``, ``volume`` and ``ts_open`` (timestamp or int64 epoch ms).
Settings are nested mappings whose omitted fields take their defaults (see
``crates/quant-core/src/checks``): for example ``{"max_trials": 100, "monte_carlo": {"paths":
20000}}``.
"""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from functools import cache
from typing import Any, Literal, TypedDict

import pyarrow as pa
import pyarrow.compute as pc
import quantterminal_core as _core

from .indicators import _check_one_series, _column, _epoch_ms, _prices

__all__ = [
    "CHECK_NAMES",
    "StrategyInfo",
    "StrategySample",
    "backtest",
    "backtest_targets",
    "backtest_ticks",
    "deflated_sharpe",
    "monte_carlo",
    "probability_of_overfitting",
    "sample",
    "samples",
    "seasonals",
    "strategy_hash",
    "strategy_info",
    "validate",
    "validation_config",
    "walk_forward",
]

#: The six checks of a validation report, in report order.
CHECK_NAMES = (
    "walk_forward",
    "pbo",
    "deflated_sharpe",
    "cost_stress",
    "sensitivity",
    "monte_carlo",
)

type Spec = Mapping[str, Any] | str
type Settings = Mapping[str, Any] | None
type Bars = pa.Table | pa.RecordBatch


class StrategySample(TypedDict):
    """A bundled sample strategy."""

    id: str
    strategy_hash: str
    spec: dict[str, Any]


class StrategyInfo(TypedDict):
    """A checked specification: its hash, canonical text, defaults and grid size."""

    strategy_hash: str
    canonical: str
    defaults: dict[str, float]
    grid_size: int


def _spec(spec: Spec) -> str:
    return spec if isinstance(spec, str) else json.dumps(spec)


def _settings(settings: Settings) -> str:
    return "" if settings is None else json.dumps(settings)


def _bars(bars: Bars) -> tuple[pa.Array, pa.Array, pa.Array, pa.Array, pa.Array, pa.Array | None]:
    ts_open = _epoch_ms(bars)
    _check_one_series(bars, ts_open)
    return (
        _prices(bars, "open"),
        _prices(bars, "high"),
        _prices(bars, "low"),
        _prices(bars, "close"),
        _prices(bars, "volume"),
        ts_open,
    )


def _float64(values: pa.Array | pa.ChunkedArray | Sequence[float], name: str) -> pa.Array:
    if isinstance(values, pa.ChunkedArray):
        values = values.combine_chunks()
    if not isinstance(values, pa.Array):
        values = pa.array(values, type=pa.float64())
    if not pa.types.is_float64(values.type):
        raise TypeError(f"`{name}` must be float64, not {values.type}")
    return values


@cache
def _samples() -> str:
    return _core.strategy_samples()


def samples() -> list[StrategySample]:
    """The sample strategies of the Strategy Tester: EMA cross, RSI reversion, Donchian."""
    listed: list[StrategySample] = json.loads(_samples())
    return listed


def sample(sample_id: str) -> dict[str, Any]:
    """The specification of one sample strategy, e.g. ``"ema_cross"``."""
    for entry in samples():
        if entry["id"] == sample_id:
            return entry["spec"]
    known = ", ".join(s["id"] for s in samples())
    raise KeyError(f"no sample strategy {sample_id!r} (have: {known})")


def strategy_info(spec: Spec) -> StrategyInfo:
    """Checks a specification; raises ``ValueError`` with the reason when it is invalid."""
    info: StrategyInfo = json.loads(_core.strategy_info(_spec(spec)))
    return info


def strategy_hash(spec: Spec) -> str:
    """SHA-256 of the canonical specification: the id that links reports and live orders."""
    return strategy_info(spec)["strategy_hash"]


def backtest(
    spec: Spec,
    bars: Bars,
    *,
    params: Mapping[str, float] | None = None,
    config: Settings = None,
    mode: Literal["bars", "vectorized"] = "bars",
) -> dict[str, Any]:
    """Backtests a specification on one series of bars.

    ``mode="bars"`` runs the event-driven bar runner (fills at the next open, stops checked
    before targets); ``"vectorized"`` runs the specification's signals through the vectorized
    runner (no stops or targets). ``params`` overrides the specification's defaults. Returns
    ``strategy_hash``, ``params``, ``mode``, per-bar ``equity``, ``returns`` and ``position``,
    ``trades`` and ``metrics``.
    """
    open_, high, low, close, volume, ts_open = _bars(bars)
    result: dict[str, Any] = json.loads(
        _core.backtest_strategy(
            _spec(spec),
            _settings(params),
            open_,
            high,
            low,
            close,
            volume,
            ts_open,
            _settings(config),
            mode,
        )
    )
    return result


def backtest_targets(
    bars: Bars,
    targets: pa.Array | pa.ChunkedArray | Sequence[float],
    *,
    config: Settings = None,
) -> dict[str, Any]:
    """Backtests a target-exposure series: ``targets[t]`` in ``[-1, 1]`` (``NaN`` = flat) is
    decided at the close of bar ``t`` and filled at the next open."""
    open_, high, low, close, volume, ts_open = _bars(bars)
    result: dict[str, Any] = json.loads(
        _core.backtest_targets(
            open_,
            high,
            low,
            close,
            volume,
            _float64(targets, "targets"),
            ts_open,
            _settings(config),
        )
    )
    return result


def _floor_div(values: pa.Array, m: int) -> pa.Array:
    # pyarrow's integer division truncates toward zero; ticks before 1970 must floor.
    truncated = pc.divide(values, m)
    remainder = pc.subtract(values, pc.multiply(truncated, m))
    return pc.if_else(pc.less(remainder, 0), pc.subtract(truncated, 1), truncated)


def _tick_ms(ticks: Bars) -> pa.Array:
    if "ts_ns" in ticks.column_names:
        ts = _column(ticks, "ts_ns")
        if pa.types.is_timestamp(ts.type):
            ts = ts.cast(pa.timestamp("ns", tz=ts.type.tz)).cast(pa.int64())
        elif not pa.types.is_int64(ts.type):
            raise TypeError(f"`ts_ns` must be a timestamp or int64 epoch ns, not {ts.type}")
        # The tick runner's clock is the millisecond; trades keep their order.
        return _floor_div(ts, 1_000_000)
    if "ts_ms" in ticks.column_names:
        ts = _column(ticks, "ts_ms")
        if not pa.types.is_int64(ts.type):
            raise TypeError(f"`ts_ms` must be int64 epoch ms, not {ts.type}")
        return ts
    raise ValueError("ticks need a `ts_ns` (canonical) or `ts_ms` column")


def backtest_ticks(
    spec: Spec,
    ticks: Bars,
    timeframe_ms: int,
    *,
    params: Mapping[str, float] | None = None,
    config: Settings = None,
) -> dict[str, Any]:
    """Aggregates trades into ``timeframe_ms`` bars and backtests a specification trade by
    trade: orders fill at the first trade at or after the bar close plus
    ``costs.latency_ms``, and stops and targets trigger on the trade that crosses them.

    ``ticks`` is one symbol's trades, oldest first, with ``price`` and ``size`` (float64) and
    ``ts_ns`` (the canonical column: int64 epoch ns or timestamp) or ``ts_ms``. The result adds
    the aggregated ``bars`` to the :func:`backtest` fields.
    """
    for name in ("symbol", "venue"):
        if name in ticks.column_names and pc.count_distinct(_column(ticks, name)).as_py() > 1:
            raise ValueError(f"ticks mix several series (more than one `{name}`); pass one series")
    result: dict[str, Any] = json.loads(
        _core.backtest_ticks(
            _spec(spec),
            _settings(params),
            _tick_ms(ticks),
            _prices(ticks, "price"),
            _prices(ticks, "size"),
            timeframe_ms,
            _settings(config),
        )
    )
    return result


def validation_config(config: Settings = None) -> dict[str, Any]:
    """The full validation settings ``config`` stands for, every default filled in: the gates,
    trial count, costs and Monte Carlo paths a report would use. Raises ``ValueError`` on an
    unknown field."""
    full: dict[str, Any] = json.loads(_core.validation_config(_settings(config)))
    return full


def validate(spec: Spec, bars: Bars, config: Settings = None) -> dict[str, Any]:
    """Runs the six graduation checks on a specification.

    Every combination of the specification's parameter grid is backtested (an evenly spaced
    subset when there are more than ``max_trials``), and the defaults (the live parameters)
    are checked: walk-forward efficiency, PBO by CSCV, deflated Sharpe ratio, cost and latency
    stress, the ±10 %/±20 % sensitivity surface and Monte Carlo trade resampling. The report
    has ``passed`` (all six), ``failed`` (their names), ``checks`` (each check's figures or its
    ``error``), the live backtest's ``metrics``, ``equity`` and ``trades``, and
    ``strategy_hash``. The computation runs without the GIL.
    """
    open_, high, low, close, volume, ts_open = _bars(bars)
    report: dict[str, Any] = json.loads(
        _core.validate_strategy(
            _spec(spec), open_, high, low, close, volume, ts_open, _settings(config)
        )
    )
    return report


def _rows(trials: Sequence[pa.Array | Sequence[float]]) -> list[pa.Array]:
    return [_float64(row, f"trials[{k}]") for k, row in enumerate(trials)]


def walk_forward(
    trials: Sequence[pa.Array | Sequence[float]],
    periods_per_year: float,
    config: Settings = None,
) -> dict[str, Any]:
    """Walk-forward analysis of per-bar return series, one per parameter combination."""
    result: dict[str, Any] = json.loads(
        _core.walk_forward(_rows(trials), periods_per_year, _settings(config))
    )
    return result


def probability_of_overfitting(
    trials: Sequence[pa.Array | Sequence[float]], config: Settings = None
) -> dict[str, Any]:
    """Probability of backtest overfitting by combinatorially symmetric cross-validation."""
    result: dict[str, Any] = json.loads(
        _core.probability_of_overfitting(_rows(trials), _settings(config))
    )
    return result


def deflated_sharpe(
    returns: pa.Array | Sequence[float],
    trials: int,
    trial_sharpe_variance: float,
    periods_per_year: float,
    config: Settings = None,
) -> dict[str, Any]:
    """Deflated Sharpe ratio of ``returns`` after ``trials`` tries whose per-period Sharpe
    ratios had variance ``trial_sharpe_variance``."""
    result: dict[str, Any] = json.loads(
        _core.deflated_sharpe(
            _float64(returns, "returns"),
            trials,
            trial_sharpe_variance,
            periods_per_year,
            _settings(config),
        )
    )
    return result


def monte_carlo(
    trade_returns: pa.Array | Sequence[float], config: Settings = None
) -> dict[str, Any]:
    """Bootstrap and reshuffle resampling of per-trade returns on equity."""
    result: dict[str, Any] = json.loads(
        _core.monte_carlo(_float64(trade_returns, "trade_returns"), _settings(config))
    )
    return result


def seasonals(bars: Bars) -> dict[str, Any]:
    """Year x month return matrix (``years``), per-month and per-weekday statistics of one
    series of bars (any timeframe: reduced to the last close of each UTC day)."""
    ts_open = _epoch_ms(bars)
    if ts_open is None:
        raise ValueError("seasonals need a `ts_open` column")
    _check_one_series(bars, ts_open)
    result: dict[str, Any] = json.loads(_core.seasonals(ts_open, _prices(bars, "close")))
    return result
