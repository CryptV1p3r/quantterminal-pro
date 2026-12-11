"""Custom trading sessions: templates in local time, their UTC windows, and session analytics
(session-anchored VWAP with standard deviation bands, initial balance, per-session volume
profiles and the events session-aware alerts fire on).

A template is a wall-clock rule ("08:00-12:00 America/New_York, Monday to Friday"); expanding it
over a time range gives UTC windows ``[start_ms, end_ms)`` that follow daylight saving time. The
Rust core computes the analytics from the windows, so Python, the browser and Node agree::

    from quantterminal import DataLake, sessions

    bars = lake.bars("ETH-USDT", "binance", "5m", start_ms, end_ms)
    result = sessions.analytics(bars, sessions.template("london_ny_overlap"))
    result["vwap"], result["bands"][0]["upper"], result["sessions"][-1]["poc"]

User-defined sessions are :class:`SessionTemplate` values too; ``time_zone="UTC"`` gives fixed
UTC windows. Local times that do not exist (the spring-forward gap) move forward by the gap and
repeated ones (fall back) take the first occurrence, like JavaScript's Temporal "compatible"
disambiguation, so the TypeScript SDK expands templates to the same windows.
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta
from typing import Any
from zoneinfo import ZoneInfo

import pyarrow as pa
import quantterminal_core as _core

from .indicators import _column, _epoch_ms, _prices

__all__ = [
    "TEMPLATES",
    "SessionTemplate",
    "analytics",
    "local_to_utc_ms",
    "session_at",
    "template",
    "windows",
]

_HHMM = re.compile(r"([01][0-9]|2[0-3]):([0-5][0-9])")
_COLOR = re.compile(r"#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?")
_DAY = timedelta(days=1)


def _clock(text: str) -> time:
    match = _HHMM.fullmatch(text)
    if match is None:
        raise ValueError(f"time {text!r} is not HH:MM (00:00-23:59)")
    return time(int(match.group(1)), int(match.group(2)))


def local_to_utc_ms(day: date, clock: time, time_zone: str) -> int:
    """Epoch ms of a wall-clock time. A time in a spring-forward gap resolves with the offset
    in force before the gap (it moves forward by the gap); a repeated fall-back time resolves
    to its first occurrence."""
    local = datetime.combine(day, clock, tzinfo=ZoneInfo(time_zone))
    # PEP 495: fold=0 picks the earlier offset of an ambiguous time and the pre-transition
    # offset of a missing one, which is exactly the "compatible" rule.
    return int(local.replace(fold=0).timestamp() * 1000)


@dataclass(frozen=True)
class SessionTemplate:
    """A session opening at ``start`` local time on each ISO weekday in ``weekdays`` (the day
    it opens; 1 = Monday) and closing at ``end`` local time ``days`` days later."""

    id: str
    name: str
    time_zone: str
    start: str
    end: str
    days: int = 0
    weekdays: tuple[int, ...] = (1, 2, 3, 4, 5, 6, 7)
    color: str = "#64748b"
    _times: tuple[time, time] = field(init=False, repr=False, compare=False)

    def __post_init__(self) -> None:
        begin, finish = _clock(self.start), _clock(self.end)
        ZoneInfo(self.time_zone)  # raises for an unknown zone
        if not 0 <= self.days <= 6:
            raise ValueError("days must be between 0 and 6")
        if self.days == 0 and finish <= begin:
            raise ValueError(f"session {self.id!r} ends before it starts; set days=1")
        if not self.weekdays or any(d not in range(1, 8) for d in self.weekdays):
            raise ValueError("weekdays must be ISO weekdays 1-7")
        if not _COLOR.fullmatch(self.color):
            raise ValueError(f"color {self.color!r} is not #rrggbb or #rrggbbaa")
        object.__setattr__(self, "weekdays", tuple(sorted(set(self.weekdays))))
        object.__setattr__(self, "_times", (begin, finish))

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> SessionTemplate:
        allowed = {"id", "name", "time_zone", "start", "end", "days", "weekdays", "color"}
        unknown = set(data) - allowed
        if unknown:
            raise ValueError(f"unknown session template keys: {', '.join(sorted(unknown))}")
        return cls(
            id=str(data["id"]),
            name=str(data["name"]),
            time_zone=str(data["time_zone"]),
            start=str(data["start"]),
            end=str(data["end"]),
            days=int(data.get("days", 0)),
            weekdays=tuple(int(d) for d in data.get("weekdays", range(1, 8))),
            color=str(data.get("color", "#64748b")),
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "time_zone": self.time_zone,
            "start": self.start,
            "end": self.end,
            "days": self.days,
            "weekdays": list(self.weekdays),
            "color": self.color,
        }

    def occurrence(self, day: date) -> dict[str, int] | None:
        """The window opening on local date ``day`` (``None`` if the session does not run)."""
        if day.isoweekday() not in self.weekdays:
            return None
        begin, finish = self._times
        start = local_to_utc_ms(day, begin, self.time_zone)
        end = local_to_utc_ms(day + self.days * _DAY, finish, self.time_zone)
        return {"start_ms": start, "end_ms": end} if end > start else None

    def windows(self, start_ms: int, end_ms: int) -> list[dict[str, int]]:
        """Windows that overlap ``[start_ms, end_ms)``, oldest first."""
        zone = ZoneInfo(self.time_zone)
        first = datetime.fromtimestamp(start_ms / 1000, zone).date() - (self.days + 1) * _DAY
        last = datetime.fromtimestamp(end_ms / 1000, zone).date() + _DAY
        out: list[dict[str, int]] = []
        day = first
        while day <= last:
            w = self.occurrence(day)
            if w is not None and w["end_ms"] > start_ms and w["start_ms"] < end_ms:
                if out and w["start_ms"] < out[-1]["end_ms"]:
                    # Occurrences longer than their spacing merge into one window.
                    out[-1]["end_ms"] = max(out[-1]["end_ms"], w["end_ms"])
                else:
                    out.append(w)
            day += _DAY
        return out


TEMPLATES: tuple[SessionTemplate, ...] = (
    SessionTemplate(
        "asian_range", "Asian Range", "America/New_York", "20:00", "00:00", 1,
        (1, 2, 3, 4, 7), "#f59e0b",
    ),
    SessionTemplate(
        "london", "London", "Europe/London", "08:00", "16:30", 0, (1, 2, 3, 4, 5), "#3b82f6"
    ),
    SessionTemplate(
        "london_ny_overlap", "London/NY Overlap", "America/New_York", "08:00", "12:00", 0,
        (1, 2, 3, 4, 5), "#a855f7",
    ),
    SessionTemplate(
        "us_premarket", "US Pre-Market", "America/New_York", "04:00", "09:30", 0,
        (1, 2, 3, 4, 5), "#64748b",
    ),
    SessionTemplate(
        "us_regular", "US Regular Hours", "America/New_York", "09:30", "16:00", 0,
        (1, 2, 3, 4, 5), "#22c55e",
    ),
    SessionTemplate(
        "cme_overnight", "CME Overnight", "America/Chicago", "17:00", "08:30", 1,
        (1, 2, 3, 4, 7), "#06b6d4",
    ),
    SessionTemplate(
        "tokyo", "Tokyo", "Asia/Tokyo", "09:00", "15:00", 0, (1, 2, 3, 4, 5), "#ef4444"
    ),
    SessionTemplate(
        "weekend_crypto", "Weekend Crypto", "UTC", "00:00", "00:00", 2, (6,), "#eab308"
    ),
)  # fmt: skip


def template(template_id: str) -> SessionTemplate:
    """A built-in template by id."""
    for t in TEMPLATES:
        if t.id == template_id:
            return t
    known = ", ".join(t.id for t in TEMPLATES)
    raise KeyError(f"no session template {template_id!r} (known: {known})")


def windows(
    templates: SessionTemplate | Iterable[SessionTemplate], start_ms: int, end_ms: int
) -> list[dict[str, int]]:
    """Windows of one or more templates over ``[start_ms, end_ms)``, sorted; overlapping
    windows of different templates merge (the core needs disjoint windows)."""
    group = [templates] if isinstance(templates, SessionTemplate) else list(templates)
    found = sorted(
        (w for t in group for w in t.windows(start_ms, end_ms)), key=lambda w: w["start_ms"]
    )
    out: list[dict[str, int]] = []
    for w in found:
        if out and w["start_ms"] < out[-1]["end_ms"]:
            out[-1]["end_ms"] = max(out[-1]["end_ms"], w["end_ms"])
        else:
            out.append(dict(w))
    return out


def session_at(template: SessionTemplate, t_ms: int) -> dict[str, int] | None:
    """The window of ``template`` containing ``t_ms``, if any."""
    for w in template.windows(t_ms, t_ms + 1):
        if w["start_ms"] <= t_ms < w["end_ms"]:
            return w
    return None


def analytics(
    bars: pa.Table | pa.RecordBatch,
    sessions: SessionTemplate | Sequence[SessionTemplate] | Sequence[Mapping[str, int]],
    config: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Session VWAP of the typical price with ``bands`` standard deviation bands, initial balance
    (``ib_minutes``), per-session volume profiles (``profile_rows``, ``value_area``) and
    events, plus the ``windows`` used. ``sessions`` is a template (or several), expanded over
    the bars' time range, or explicit UTC windows ``{"start_ms", "end_ms"}``. Bars need
    ``ts_open``, ``high``, ``low``, ``close`` and ``volume``, oldest first."""
    ts = _epoch_ms(bars)
    if ts is None:
        raise ValueError("bars need a `ts_open` column")
    items: list[Any] = [sessions] if isinstance(sessions, SessionTemplate) else list(sessions)
    spans: list[dict[str, int]]
    if all(isinstance(s, SessionTemplate) for s in items):
        if len(ts) == 0:
            spans = []
        else:
            first, last = int(ts[0].as_py()), int(ts[len(ts) - 1].as_py())
            spans = windows(items, first, last + 1)
    else:
        spans = [{"start_ms": int(w["start_ms"]), "end_ms": int(w["end_ms"])} for w in items]
    out: dict[str, Any] = json.loads(
        _core.session_analytics(
            ts,
            _prices(bars, "high"),
            _prices(bars, "low"),
            _prices(bars, "close"),
            _column(bars, "volume").cast(pa.float64()),
            json.dumps(spans),
            "" if config is None else json.dumps(dict(config)),
        )
    )
    out["windows"] = spans
    return out
