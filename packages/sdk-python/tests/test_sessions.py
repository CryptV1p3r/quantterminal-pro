"""Session templates (local time to UTC across daylight saving changes) and session analytics
through PyO3 against the independent reference fixture."""

from __future__ import annotations

import json
from datetime import UTC, date, datetime, time
from pathlib import Path
from typing import Any

import pyarrow as pa
import pytest

from quantterminal import sessions
from quantterminal.sessions import SessionTemplate, local_to_utc_ms

from conftest import assert_same

REPO = Path(__file__).resolve().parents[3]


def utc(year: int, month: int, day: int, hour: int = 0, minute: int = 0) -> int:
    return int(datetime(year, month, day, hour, minute, tzinfo=UTC).timestamp() * 1000)


def test_templates_match_the_canonical_file() -> None:
    canonical = json.loads((REPO / "schemas" / "sessions" / "templates.json").read_text())
    assert [t.to_dict() for t in sessions.TEMPLATES] == canonical["templates"]
    for data in canonical["templates"]:
        assert SessionTemplate.from_dict(data) == sessions.template(data["id"])


@pytest.mark.parametrize(
    ("template", "day", "start", "end"),
    [
        # US clocks spring forward on 2026-03-08: 08:00 New York is 13:00Z before, 12:00Z after.
        ("london_ny_overlap", date(2026, 3, 6), utc(2026, 3, 6, 13), utc(2026, 3, 6, 17)),
        ("london_ny_overlap", date(2026, 3, 9), utc(2026, 3, 9, 12), utc(2026, 3, 9, 16)),
        # UK clocks change on 2026-03-29.
        ("london", date(2026, 3, 27), utc(2026, 3, 27, 8), utc(2026, 3, 27, 16, 30)),
        ("london", date(2026, 3, 30), utc(2026, 3, 30, 7), utc(2026, 3, 30, 15, 30)),
        # Sunday 17:00 Chicago to Monday 08:30 Chicago (CST in December).
        ("cme_overnight", date(2026, 12, 6), utc(2026, 12, 6, 23), utc(2026, 12, 7, 14, 30)),
        # 20:00 New York to midnight, across the US fall-back night (2026-11-01).
        ("asian_range", date(2026, 10, 29), utc(2026, 10, 30, 0), utc(2026, 10, 30, 4)),
        ("asian_range", date(2026, 11, 1), utc(2026, 11, 2, 1), utc(2026, 11, 2, 5)),
        ("tokyo", date(2026, 12, 8), utc(2026, 12, 8, 0), utc(2026, 12, 8, 6)),
        ("weekend_crypto", date(2026, 12, 12), utc(2026, 12, 12), utc(2026, 12, 14)),
    ],
)
def test_templates_follow_daylight_saving(template: str, day: date, start: int, end: int) -> None:
    assert sessions.template(template).occurrence(day) == {"start_ms": start, "end_ms": end}


def test_missing_and_repeated_local_times() -> None:
    # 02:30 does not exist in New York on 2026-03-08: it moves forward to 03:30 EDT.
    assert local_to_utc_ms(date(2026, 3, 8), time(2, 30), "America/New_York") == utc(
        2026, 3, 8, 7, 30
    )
    # 01:30 happens twice on 2026-11-01: the first (EDT) occurrence is taken.
    assert local_to_utc_ms(date(2026, 11, 1), time(1, 30), "America/New_York") == utc(
        2026, 11, 1, 5, 30
    )


def test_windows_cover_a_range_and_skip_closed_days() -> None:
    week = sessions.template("london_ny_overlap").windows(utc(2026, 12, 5), utc(2026, 12, 12))
    assert [w["start_ms"] for w in week] == [utc(2026, 12, d, 13) for d in range(7, 12)]
    # A window already open at the range start is included.
    partial = sessions.template("cme_overnight").windows(utc(2026, 12, 7, 12), utc(2026, 12, 7, 13))
    assert partial == [{"start_ms": utc(2026, 12, 6, 23), "end_ms": utc(2026, 12, 7, 14, 30)}]
    custom = SessionTemplate("custom", "Custom", "UTC", "22:00", "02:00", 1, (1, 2, 3, 4, 5, 6, 7))
    merged = sessions.windows(
        [custom, sessions.template("tokyo")], utc(2026, 12, 8), utc(2026, 12, 9)
    )
    # Tokyo (00:00-06:00Z) overlaps the custom session's tail, so the two merge.
    assert merged == [
        {"start_ms": utc(2026, 12, 7, 22), "end_ms": utc(2026, 12, 8, 6)},
        {"start_ms": utc(2026, 12, 8, 22), "end_ms": utc(2026, 12, 9, 2)},
    ]
    assert sessions.session_at(custom, utc(2026, 12, 9, 1)) == merged[-1]
    assert sessions.session_at(custom, utc(2026, 12, 9, 3)) is None


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ({"start": "24:00"}, "HH:MM"),
        ({"end": "07:00"}, "ends before it starts"),
        ({"time_zone": "Mars/Olympus"}, "Mars"),
        ({"weekdays": [0]}, "weekdays"),
        ({"color": "red"}, "color"),
        ({"extra": 1}, "unknown"),
    ],
)
def test_invalid_templates(change: dict[str, Any], message: str) -> None:
    base = {"id": "x", "name": "X", "time_zone": "UTC", "start": "08:00", "end": "12:00"}
    with pytest.raises((ValueError, KeyError), match=message):
        SessionTemplate.from_dict({**base, **change})


def test_analytics_match_the_reference() -> None:
    fixture = json.loads((REPO / "fixtures" / "orderflow" / "sessions.json").read_text())
    bars = pa.table(
        {
            "ts_open": pa.array(fixture["bars"]["ts_open_ms"], pa.int64()),
            **{
                k: pa.array(fixture["bars"][k], pa.float64())
                for k in ("high", "low", "close", "volume")
            },
        }
    )
    for case in fixture["cases"]:
        result = sessions.analytics(bars, fixture["windows"], case["config"])
        assert result.pop("windows") == fixture["windows"]
        assert_same(result, case["result"])


def test_analytics_expand_templates_over_the_bars() -> None:
    start = utc(2026, 12, 7, 12)
    ts = [start + k * 300_000 for k in range(12 * 6)]  # 12:00-18:00Z, 5-minute bars
    close = [100 + 0.1 * k for k in range(len(ts))]
    bars = pa.table(
        {
            "ts_open": pa.array(ts, pa.int64()).cast(pa.timestamp("ms")),
            "high": [c + 0.05 for c in close],
            "low": [c - 0.05 for c in close],
            "close": close,
            "volume": [10.0] * len(ts),
        }
    )
    result = sessions.analytics(bars, sessions.template("london_ny_overlap"), {"ib_minutes": 30})
    assert result["windows"] == [{"start_ms": utc(2026, 12, 7, 13), "end_ms": utc(2026, 12, 7, 17)}]
    inside = [i for i, s in enumerate(result["session"]) if s == 0]
    assert ts[inside[0]] == utc(2026, 12, 7, 13)
    assert ts[inside[-1]] == utc(2026, 12, 7, 16, 55)
    summary = result["sessions"][0]
    assert summary["ib_complete"]
    assert summary["ib_high"] == max(close[inside[0] : inside[0] + 6]) + 0.05
    kinds = [e["kind"] for e in result["events"]]
    assert kinds[0] == "session_open"
    assert kinds[-1] == "session_close"
    assert "ib_break_up" in kinds
    with pytest.raises(ValueError, match="overlaps"):
        sessions.analytics(
            bars, [{"start_ms": ts[0], "end_ms": ts[10]}, {"start_ms": ts[5], "end_ms": ts[20]}]
        )
