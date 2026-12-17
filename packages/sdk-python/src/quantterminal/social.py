"""Accountability scoring from the Rust core: author reputation from resolved calls, the
pre-publication spam and pump-and-dump screen, and verified track records.

The formulas are documented in ``crates/quant-core/src/social`` and pinned to a plain-Python
reference (``fixtures/social``). Non-finite figures (a Sortino ratio with no losing call, for
example) come back as ``None``.

::

    from quantterminal import social

    social.reputation(
        [{"entry_ts": t0, "resolution_ts": t1, "r_multiple": 1.8}, ...],
        last_activity_ts=t1,
        now_ts=now,
    )["score"]
    social.screen({"text": "BTC long at 64k, stop under the range low", "direction": "LONG",
                   "entry_price": 64000, "stop_price": 62500, "target_price": 68000})["verdict"]
    social.track_record([{"ts": t, "equity": e}, ...])["sharpe"]
"""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from typing import Any, Literal, NotRequired, TypedDict

import quantterminal_core as _core

__all__ = [
    "ResolvedCall",
    "TrackPoint",
    "reputation",
    "screen",
    "sharpe_contributions",
    "track_record",
]


class ResolvedCall(TypedDict):
    """A resolved call: epoch ms times and the realized R multiple (``0`` when cancelled
    before its entry filled)."""

    entry_ts: int
    resolution_ts: int
    r_multiple: float


class TrackPoint(TypedDict):
    """An account snapshot: epoch ms, equity, and optionally the cumulative P&L (whose changes
    separate performance from deposits and withdrawals)."""

    ts: int
    equity: float
    pnl: NotRequired[float | None]


Verdict = Literal["publish", "flag", "block"]


def _config(config: Mapping[str, Any] | None) -> str:
    return "" if config is None else json.dumps(dict(config))


def reputation(
    calls: Sequence[ResolvedCall | Mapping[str, Any]],
    *,
    last_activity_ts: int,
    now_ts: int,
    config: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """An author's score in ``[0, 100]`` (50 is neutral) from mean R, the Sortino ratio of the
    R series and the Calmar ratio of the cumulative R curve, shrunk toward neutral for short
    records and decayed toward 50 after ``grace_days`` without activity (skill decays,
    losses do not). Returns the score with its components (``mean_r``, ``sortino``,
    ``calmar``, ``skill``, ``confidence``, ``decay``, ...). Raises ``ValueError`` on
    non-finite R or a call resolved before its entry."""
    payload = {
        "calls": [dict(c) for c in calls],
        "last_activity_ts": last_activity_ts,
        "now_ts": now_ts,
    }
    result: dict[str, Any] = json.loads(
        _core.social_reputation(json.dumps(payload), _config(config))
    )
    return result


def sharpe_contributions(r_multiples: Sequence[float]) -> list[float | None]:
    """Each call's contribution to the Sharpe ratio of the R series: the full series' Sharpe
    minus the Sharpe without that call (``None`` where either is undefined)."""
    result: list[float | None] = json.loads(
        _core.social_sharpe_contributions([float(r) for r in r_multiples])
    )
    return result


def screen(post: Mapping[str, Any], config: Mapping[str, Any] | None = None) -> dict[str, Any]:
    """Screens a call before publication: ``score`` in ``[0, 1]``, ``verdict`` (``publish``,
    ``flag`` or ``block``), the ``findings`` behind it (code, weight, detail), the hype terms
    found and the highest similarity to the author's recent posts."""
    result: dict[str, Any] = json.loads(
        _core.social_screen(json.dumps(dict(post)), _config(config))
    )
    return result


def track_record(points: Sequence[TrackPoint | Mapping[str, Any]]) -> dict[str, Any]:
    """Performance of an account history: total return, CAGR, annualized volatility, Sharpe,
    Sortino, maximum drawdown and Calmar, on returns from P&L when every point carries one
    (``pnl_based``) and equity ratios otherwise. Raises ``ValueError`` with fewer than three
    points, duplicate times or non-positive equity."""
    result: dict[str, Any] = json.loads(_core.track_record(json.dumps([dict(p) for p in points])))
    return result
