"""Chart scripts from the Rust core: indicators written in the Pine language (versions 4 to 6).

The editor of the web app runs the same engine, so a script gives the same values here::

    from quantterminal import DataLake, script

    source = Path("bands.pine").read_text()
    info = script.check(source)
    for problem in info["diagnostics"]:
        print(problem["line"], problem["message"])
    with DataLake("lake.duckdb", read_only=True) as lake:
        bars = lake.bars("BTCUSDT", "binance", "1h")
    run = script.run(source, bars, inputs={"length": 50}, symbol="BTCUSDT", venue="binance")
    run.plot("Average").values       # float64, NaN where there is none
    run.alerts                       # the bars each alert condition held on

The language and its rules are documented in ``crates/quant-core/src/script/mod.rs``. A script
can only compute: it reaches no file, no network and no clock, and one that takes too long is
stopped.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from functools import cache
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import pyarrow as pa
import quantterminal_core as _core

from .indicators import PRICE_COLUMNS, _check_one_series, _epoch_ms, _prices

__all__ = ["ScriptPlot", "ScriptRun", "check", "reference", "run", "zone_offsets"]

InputValue = float | int | str | bool | None


@dataclass(frozen=True)
class ScriptPlot:
    """Something a script draws on every bar."""

    #: ``line``, ``shape``, ``char``, ``arrow``, ``candle``, ``bar``, ``hline``, ``fill``,
    #: ``background`` or ``bar_color``.
    kind: str
    title: str
    #: Its other arguments, by the names of the language.
    settings: dict[str, Any]
    #: Number columns (float64): one for a line, four for candles, none for ``hline``.
    numbers: list[pa.Array]
    #: Colours: ``#RRGGBBAA``, or a uint32 column (``0xRRGGBBAA``, 0 for none) when they change.
    colors: list[str | pa.Array]

    @property
    def values(self) -> pa.Array:
        """The first number column."""
        if not self.numbers:
            raise ValueError(f"a {self.kind} has no values")
        return self.numbers[0]


@dataclass(frozen=True)
class ScriptRun:
    """Everything a script gives."""

    #: Why it stopped before the last bar (``message``, ``line``, ``column``, ``bar``), or None.
    error: dict[str, Any] | None
    plots: list[ScriptPlot]
    #: ``lines``, ``labels``, ``boxes``, ``linefills``, ``polylines`` and ``tables``.
    drawings: dict[str, list[dict[str, Any]]]
    #: ``title``, ``message`` and the ``bars`` each condition held on.
    alerts: list[dict[str, Any]]
    #: The console: ``bar``, ``level`` and ``text``.
    messages: list[dict[str, Any]]

    def plot(self, title: str) -> ScriptPlot:
        """The first plot with a title."""
        for plot in self.plots:
            if plot.title == title:
                return plot
        raise KeyError(f"no plot is called {title!r}: {[p.title for p in self.plots]}")


def check(source: str) -> dict[str, Any]:
    """Reads a script without running it: ``ok``, ``title``, ``inputs``, ``plots``, ``alerts``
    and ``diagnostics`` (what is wrong, with ``line`` and ``column``)."""
    info: dict[str, Any] = json.loads(_core.script_check(source))
    return info


@cache
def reference() -> dict[str, Any]:
    """The functions, variables and constants of the language, with their help."""
    data: dict[str, Any] = json.loads(_core.script_reference())
    return data


def zone_offsets(zone: str, first_ms: int, last_ms: int) -> list[tuple[int, int]] | None:
    """Offsets of a time zone from UTC between two times: ``(from (epoch ms), minutes)``.
    ``None`` for a zone that is not known."""
    try:
        info = ZoneInfo(zone)
    except (ZoneInfoNotFoundError, ValueError):
        return None

    def offset(at: datetime) -> int:
        shift = at.astimezone(info).utcoffset()
        assert shift is not None  # an aware time always has one
        return int(shift.total_seconds() // 60)

    margin, minute = timedelta(days=40), timedelta(minutes=1)
    epoch = datetime(1970, 1, 1, tzinfo=UTC)
    at = epoch + timedelta(minutes=first_ms // 60_000) - margin
    end = epoch + timedelta(minutes=last_ms // 60_000) + margin
    known = offset(at)
    table = [(int((at - epoch) / timedelta(milliseconds=1)), known)]
    while at < end:
        after = min(at + timedelta(days=10), end)
        if offset(after) != known:
            low, high = at, after
            while high - low > minute:
                middle = low + (high - low) // 2
                middle -= timedelta(seconds=middle.second, microseconds=middle.microsecond)
                if offset(middle) == known:
                    low = middle
                else:
                    high = middle
            known = offset(after)
            table.append((int((high - epoch) / timedelta(milliseconds=1)), known))
        at = after
    return table


def run(
    source: str,
    bars: pa.Table | pa.RecordBatch,
    *,
    inputs: Mapping[str, InputValue] | None = None,
    symbol: str = "",
    venue: str = "",
    asset_class: str = "CRYPTO",
    timeframe: str = "",
    mintick: float = 0.0,
    timezone: str = "UTC",
    now_ms: int | None = None,
) -> ScriptRun:
    """Runs a script over the bars of one series, oldest first.

    ``inputs`` replaces settings by their names in the script. ``timeframe`` (``"5m"``) and
    ``mintick`` are found out from the bars when they are not given. ``now_ms`` says that the
    last bar may still be trading. Raises ``ValueError`` when the script has mistakes; one that
    fails while it runs gives what it had so far, with ``error`` set.
    """
    info = check(source)
    if not info["ok"]:
        problem = next(d for d in info["diagnostics"] if d["severity"] == "error")
        raise ValueError(f"line {problem['line']}: {problem['message']}")
    ts = _epoch_ms(bars)
    if ts is None:
        raise ValueError("bars need a `ts_open` column")
    _check_one_series(bars, ts)
    zones: dict[str, list[tuple[int, int]]] = {}
    if len(ts) > 0:
        for zone in {*info["zones"], timezone} - {"UTC"}:
            offsets = zone_offsets(zone, ts[0].as_py(), ts[-1].as_py())
            if offsets is not None:
                zones[zone] = offsets
    options: dict[str, Any] = {
        "symbol": symbol,
        "venue": venue,
        "asset_class": asset_class,
        "timeframe": timeframe,
        "mintick": mintick,
        "timezone": timezone,
        "inputs": dict(inputs or {}),
        "zones": zones,
        "now": now_ms,
    }
    columns = [_prices(bars, name) for name in PRICE_COLUMNS]
    text, numbers, colors = _core.script_run(source, json.dumps(options), ts, *columns)
    summary = json.loads(text)
    size, number, color = summary["bars"], 0, 0
    plots: list[ScriptPlot] = []
    for plot in summary["plots"]:
        own_numbers = [numbers.slice(number + i * size, size) for i in range(plot["numbers"])]
        number += plot["numbers"] * size
        own_colors: list[str | pa.Array] = []
        for paint in plot["colors"]:
            if paint is None:
                own_colors.append(colors.slice(color, size))
                color += size
            else:
                own_colors.append(paint)
        plots.append(
            ScriptPlot(plot["kind"], plot["title"], plot["settings"], own_numbers, own_colors)
        )
    return ScriptRun(
        summary["error"], plots, summary["drawings"], summary["alerts"], summary["messages"]
    )
