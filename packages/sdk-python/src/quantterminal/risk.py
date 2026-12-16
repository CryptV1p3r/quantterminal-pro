"""Portfolio risk from the Rust core: VaR and expected shortfall (parametric, historical and
Monte Carlo), factor decomposition, correlation clusters, drawdown attribution and stress tests.

::

    from quantterminal import DataLake, risk

    with DataLake("lake.duckdb", read_only=True) as lake:
        prices = [risk.lake_series(lake, s, "binance") for s in ("BTCUSDT", "ETHUSDT")]
        factors = [risk.lake_series(lake, "SPY", "nasdaq", name="SPY"), ...]
    report = risk.report(
        [{"symbol": "BTCUSDT", "asset_class": "CRYPTO", "quantity": 0.5},
         {"symbol": "ETHUSDT", "asset_class": "CRYPTO", "quantity": -4}],
        prices,
        factors,
        {"horizon_days": 10},
    )
    report["var"], report["factors"], report["stress"]

The formulas are documented in ``crates/quant-core/src/risk/mod.rs`` and pinned to a NumPy and
SciPy reference (``fixtures/risk``). Each price series is ``{"name", "ts", "close"}`` with
``ts`` in epoch ms; a holding's ``symbol`` names its series. The built-in stress scenarios
(:func:`scenarios`: 2008 GFC, March 2020 COVID, +100 bp rates, -60 % crypto winter) always
run; ``config["scenarios"]`` adds custom ones.
"""

from __future__ import annotations

import json
from collections.abc import Iterable, Mapping, Sequence
from typing import Any, NotRequired, TypedDict

import pyarrow as pa
import quantterminal_core as _core

from .indicators import _epoch_ms, _prices
from .lake import FIRST_MS, LAST_MS, DataLake
from .primitives import PortfolioPosition

__all__ = [
    "Holding",
    "PriceSeries",
    "holdings_from_positions",
    "lake_series",
    "report",
    "scenarios",
    "series",
]


class PriceSeries(TypedDict):
    """Closes of one instrument or factor."""

    name: str
    ts: list[int]
    close: list[float]


class Holding(TypedDict):
    """A position: ``quantity`` is negative for a short. ``price`` defaults to the last close;
    ``duration`` and ``convexity`` (years) enable the rate shock for bonds."""

    symbol: str
    quantity: float
    asset_class: NotRequired[str]
    price: NotRequired[float | None]
    duration: NotRequired[float | None]
    convexity: NotRequired[float | None]


def series(name: str, bars: pa.Table | pa.RecordBatch) -> PriceSeries:
    """A price series from bars with ``ts_open`` and float64 ``close``."""
    ts = _epoch_ms(bars)
    if ts is None:
        raise ValueError("bars need a `ts_open` column")
    return PriceSeries(name=name, ts=ts.to_pylist(), close=_prices(bars, "close").to_pylist())


def lake_series(
    lake: DataLake,
    symbol: str,
    venue: str,
    timeframe: str = "1d",
    start_ms: int | None = None,
    end_ms: int | None = None,
    *,
    name: str | None = None,
) -> PriceSeries:
    """Closes of one lake series (``start_ms <= ts_open < end_ms``), named ``name`` (the symbol
    by default). Raises ``LookupError`` when there are none."""
    bars = lake.bars(
        symbol,
        venue,
        timeframe,
        FIRST_MS if start_ms is None else start_ms,
        LAST_MS if end_ms is None else end_ms,
    )
    if bars.num_rows == 0:
        raise LookupError(f"no {timeframe} bars of {symbol} on {venue}")
    return series(name or symbol, bars)


def holdings_from_positions(positions: Iterable[PortfolioPosition]) -> list[Holding]:
    """Holdings from canonical positions (the OMS's account export), marked at their mark price;
    flat positions are left out and positions in the same symbol are netted."""
    netted: dict[str, Holding] = {}
    for position in positions:
        if position.net_qty == 0:
            continue
        held = netted.get(position.symbol)
        if held is None:
            netted[position.symbol] = Holding(
                symbol=position.symbol,
                asset_class=str(position.asset_class),
                quantity=position.net_qty,
                price=position.mark_price,
            )
        else:
            held["quantity"] += position.net_qty
    return [h for h in netted.values() if h["quantity"] != 0]


def report(
    holdings: Sequence[Holding | Mapping[str, Any]],
    prices: Sequence[PriceSeries | Mapping[str, Any]],
    factors: Sequence[PriceSeries | Mapping[str, Any]] = (),
    config: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """The portfolio risk report: ``var`` (per method and confidence, with expected shortfall
    and parametric component VaR), ``exposures``, ``factors``, ``correlation`` (matrix,
    linkage, clusters, rolling mean and snapshots), ``drawdown`` (attribution) and ``stress``
    (each scenario's P&L per holding). Raises ``ValueError`` on inconsistent or short inputs."""
    payload = {
        "holdings": [dict(h) for h in holdings],
        "prices": [dict(p) for p in prices],
        "factors": [dict(f) for f in factors],
    }
    result: dict[str, Any] = json.loads(
        _core.risk_report(json.dumps(payload), "" if config is None else json.dumps(dict(config)))
    )
    return result


def scenarios() -> list[dict[str, Any]]:
    """The built-in stress scenarios with their factor shocks, rate moves and sources."""
    listed: list[dict[str, Any]] = json.loads(_core.risk_scenarios())
    return listed
