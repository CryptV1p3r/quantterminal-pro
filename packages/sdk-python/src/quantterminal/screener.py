"""The universal natural-language screener: plain English compiled by the Rust core into one
parameterized DuckDB query over the lake's bars, across crypto, equities, FX, futures, options
and DEX pairs::

    from quantterminal import DataLake, screener

    with DataLake("lake.duckdb") as lake:
        result = screener.run(
            lake, "coins with volume spike > 3x 30-day average, RSI < 30, and positive funding"
        )
        result.table  # one row per match, with every metric the filter used
        result.plan["explain"], result.elapsed_ms

The compiler never executes text from the user as SQL: words map to a fixed vocabulary of
metrics (RSI, ATR, moving averages, relative volume, gaps, 52-week ranges, funding, market cap,
P/E, pre-market activity, ...) and every value is a bound parameter. Pre-market metrics refer to
the US pre-market session (04:00-09:30 New York) of the latest intraday bar, resolved here with
the time zone database and bound as epoch milliseconds.
"""

from __future__ import annotations

import json
import time as _time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any
from zoneinfo import ZoneInfo

import pyarrow as pa
import quantterminal_core as _core

from .sessions import _clock, local_to_utc_ms

if TYPE_CHECKING:
    from .lake import DataLake

__all__ = [
    "ScreenResult",
    "ScreenerError",
    "compile",
    "resolve_params",
    "run",
    "session_times",
]


class ScreenerError(ValueError):
    """A query the compiler rejected; ``start``/``end`` are the character span to mark."""

    def __init__(self, message: str, start: int, end: int) -> None:
        super().__init__(f"{message} (at {start}..{end})")
        self.message = message
        self.start = start
        self.end = end


def compile(query: str, **options: Any) -> dict[str, Any]:
    """Compiles an English query. Options: ``timeframe`` ("1d"), ``intraday_timeframe``
    ("1m"), ``dex_venues`` and ``us_venues`` (venue slugs). Raises :class:`ScreenerError`."""
    try:
        plan: dict[str, Any] = json.loads(
            _core.screener_compile(query, json.dumps(options) if options else "")
        )
    except ValueError as error:
        text = str(error)
        head, sep, span = text.rpartition(" (at ")
        if sep and span.endswith(")") and ".." in span:
            a, b = span[:-1].split("..", 1)
            if a.isdigit() and b.isdigit():
                raise ScreenerError(head, int(a), int(b)) from None
        raise
    return plan


def session_times(session: Mapping[str, Any], anchor_ms: int) -> dict[str, int]:
    """Start and end of the latest occurrence of a plan's session that started at or before
    ``anchor_ms``, and the regular close on the weekday before it (epoch ms)."""
    zone = ZoneInfo(session["time_zone"])
    weekdays = set(session["weekdays"])
    start, end, close = (_clock(session[k]) for k in ("start", "end", "previous_close"))
    day = datetime.fromtimestamp(anchor_ms / 1000, zone).date()
    for _ in range(14):
        if day.isoweekday() in weekdays:
            opens = local_to_utc_ms(day, start, session["time_zone"])
            if opens <= anchor_ms:
                break
        day -= timedelta(days=1)
    else:
        raise ValueError(f"session {session['id']} has no occurrence in the two weeks before")
    previous = day - timedelta(days=1)
    while previous.isoweekday() not in weekdays:
        previous -= timedelta(days=1)
    return {
        "start_ms": local_to_utc_ms(day, start, session["time_zone"]),
        "end_ms": local_to_utc_ms(day, end, session["time_zone"]),
        "previous_close_ms": local_to_utc_ms(previous, close, session["time_zone"]),
    }


def _value(param: Mapping[str, Any], times: Mapping[str, dict[str, int]]) -> Any:
    kind = param["kind"]
    if kind in ("text", "integer"):
        return param["value"]
    session = times[param["session"]]
    return {
        "session_start": session["start_ms"],
        "session_end": session["end_ms"],
        "previous_close": session["previous_close_ms"],
    }[kind]


def resolve_params(lake: DataLake, plan: Mapping[str, Any], now_ms: int | None = None) -> list[Any]:
    """Values for the plan's ``$1, $2, ...``: text and integers as compiled, session times from
    each session's anchor query (the latest intraday bar; ``now_ms`` or the clock when the lake
    has none)."""
    times: dict[str, dict[str, int]] = {}
    for session in plan["sessions"]:
        anchor_params = [_value(p, {}) for p in session["anchor_params"]]
        rows = lake.con.execute(session["anchor_sql"], anchor_params).fetchall()
        anchor = rows[0][0] if rows and rows[0][0] is not None else None
        if anchor is None:
            anchor = now_ms if now_ms is not None else int(_time.time() * 1000)
        times[session["id"]] = session_times(session, int(anchor))
    return [_value(p, times) for p in plan["params"]]


def _ensure_tables(lake: DataLake, tables: Sequence[str]) -> None:
    """Creates the market reference tables a plan joins (empty tables just yield no match).
    A read-only lake gets empty temporary tables, which vanish with the connection."""
    existing = {
        row[0] for row in lake.con.execute("SELECT table_name FROM duckdb_tables()").fetchall()
    }
    missing = sorted(set(tables) - existing)
    if not missing:
        return
    from .market import MARKET_DATA_DDL, MarketData

    if not lake.read_only:
        MarketData(lake)
        return
    for statement in MARKET_DATA_DDL.split(";"):
        head = statement.strip()
        name = head.removeprefix("CREATE TABLE IF NOT EXISTS ").split(" ", 1)[0]
        if head and name in missing:
            lake.con.execute(head.replace("CREATE TABLE", "CREATE TEMP TABLE", 1))


@dataclass(frozen=True)
class ScreenResult:
    """Matches of a screen: ``table`` holds ``symbol``, ``venue``, ``asset_class`` and one
    column per metric (``plan["columns"]`` gives labels and units)."""

    plan: dict[str, Any]
    params: list[Any]
    table: pa.Table
    elapsed_ms: float

    @property
    def symbols(self) -> list[tuple[str, str]]:
        return list(
            zip(
                self.table.column("symbol").to_pylist(),
                self.table.column("venue").to_pylist(),
                strict=True,
            )
        )


def run(
    lake: DataLake,
    query: str | Mapping[str, Any],
    *,
    now_ms: int | None = None,
    options: Mapping[str, Any] | None = None,
) -> ScreenResult:
    """Compiles (unless ``query`` is already a plan) and runs a screen. ``elapsed_ms`` times the
    DuckDB scan alone."""
    plan = dict(query) if isinstance(query, Mapping) else compile(query, **dict(options or {}))
    _ensure_tables(lake, plan["tables"])
    params = resolve_params(lake, plan, now_ms)
    began = _time.perf_counter()
    table = lake.con.sql(plan["sql"], params=params).to_arrow_table()
    elapsed = (_time.perf_counter() - began) * 1000
    return ScreenResult(plan, params, table, elapsed)


def matches(result: ScreenResult) -> list[dict[str, Any]]:
    """Rows of a result as dictionaries."""
    rows: list[dict[str, Any]] = result.table.to_pylist()
    return rows


def describe(plan: Mapping[str, Any]) -> str:
    """The plan's explanation lines as one text."""
    lines: Sequence[str] = plan["explain"]
    return "\n".join(lines)
