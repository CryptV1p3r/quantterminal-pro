"""Chart scripts through the SDK: the samples of the editor, against the indicator library."""

from __future__ import annotations

import json
import math
from datetime import UTC, datetime
from typing import Any
from zoneinfo import ZoneInfo

import pyarrow as pa
import pytest

from quantterminal import indicators, script

from conftest import REPO_ROOT

BARS: dict[str, Any] = json.loads((REPO_ROOT / "fixtures" / "quant" / "bars.json").read_text())
SAMPLES = sorted((REPO_ROOT / "schemas" / "scripts").glob("*.pine"))


def bars() -> pa.Table:
    return pa.table(
        {
            "ts_open": pa.array(BARS["ts_open"], type=pa.timestamp("ms", tz="UTC")),
            **{
                name: pa.array(BARS[name], type=pa.float64())
                for name in ("open", "high", "low", "close", "volume")
            },
        }
    )


def same(actual: pa.Array, expected: pa.Array) -> None:
    pairs = list(zip(actual.to_pylist(), expected.to_pylist(), strict=True))
    assert any(not math.isnan(b) for _, b in pairs)
    for a, b in pairs:
        assert math.isnan(a) == math.isnan(b)
        assert math.isnan(a) or math.isclose(a, b, rel_tol=1e-9)


@pytest.mark.parametrize("path", SAMPLES, ids=lambda p: p.stem)
def test_every_sample_reads_and_runs(path: Any) -> None:
    source = path.read_text()
    info = script.check(source)
    assert info["ok"]
    assert info["diagnostics"] == []
    assert info["alerts"]
    run = script.run(source, bars(), symbol="BTCUSDT", venue="binance")
    assert run.error is None
    assert run.messages == []
    assert [a["title"] for a in run.alerts] == info["alerts"]
    assert any(run.drawings.values()) or len(run.plots) > 1


def test_bands_equal_the_indicator_library() -> None:
    source = (REPO_ROOT / "schemas" / "scripts" / "bands.pine").read_text()
    table = bars()
    run = script.run(source, table, inputs={"length": 30, "width": 1.5})
    upper, middle, lower = indicators.compute("bbands", table, period=30, multiplier=1.5)
    same(run.plot("Average").values, middle.values)
    same(run.plot("Upper").values, upper.values)
    same(run.plot("Lower").values, lower.values)
    assert isinstance(run.plot("Average").colors[0], pa.Array)
    with pytest.raises(KeyError, match="no plot is called"):
        run.plot("Middle")


def test_mistakes_name_their_line() -> None:
    source = '//@version=6\nindicator("x")\nplot(ta.smaa(close, 3))\n'
    [problem] = script.check(source)["diagnostics"]
    assert (problem["line"], problem["column"], problem["severity"]) == (3, 6, "error")
    with pytest.raises(ValueError, match=r"line 3: .*ta\.sma"):
        script.run(source, bars())
    stopped = script.run(
        '//@version=6\nindicator("x")\nplot(close)\nif bar_index == 5\n'
        '    runtime.error("Enough")\n',
        bars(),
    )
    assert stopped.error is not None
    assert (stopped.error["message"], stopped.error["bar"]) == ("Enough", 5)


def test_bars_are_checked() -> None:
    source = '//@version=6\nindicator("x")\nplot(close)\n'
    broken = bars().set_column(1, "open", pa.array([math.nan] * len(BARS["open"])))
    with pytest.raises(ValueError, match="open is not a number on bar 0"):
        script.run(source, broken)
    with pytest.raises(ValueError, match="ts_open"):
        script.run(source, bars().drop_columns(["ts_open"]))


def test_zone_offsets_follow_the_clock_changes() -> None:
    first = int(datetime(2025, 1, 1, tzinfo=UTC).timestamp() * 1000)
    last = int(datetime(2025, 12, 31, tzinfo=UTC).timestamp() * 1000)
    table = script.zone_offsets("America/New_York", first, last)
    assert table is not None
    zone = ZoneInfo("America/New_York")
    assert [minutes for _, minutes in table] == [-300, -240, -300]
    assert [datetime.fromtimestamp(at / 1000, zone).isoformat() for at, _ in table[1:]] == [
        "2025-03-09T03:00:00-04:00",
        "2025-11-02T01:00:00-05:00",
    ]
    assert script.zone_offsets("Nowhere/Else", first, last) is None


def test_the_reference_has_help_for_functions() -> None:
    functions = {f["name"]: f for f in script.reference()["functions"]}
    assert "average" in functions["ta.sma"]["doc"].lower()
    assert functions["ta.sma"]["overloads"][0]["returns"] == "float"
