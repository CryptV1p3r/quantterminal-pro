"""The Rust indicator engine through PyO3: the same reference values as Rust, WASM and Node."""

from __future__ import annotations

import json
import math
from typing import Any

import pyarrow as pa
import pytest
import quantterminal_core

from quantterminal import DataLake, NormalizedBar, canonical_ddl, indicators

from conftest import CANONICAL_DDL, REPO_ROOT

FIXTURES = REPO_ROOT / "fixtures" / "indicators"
OHLCV: dict[str, Any] = json.loads((FIXTURES / "ohlcv.json").read_text())
# Two-series statistics (beta, correl) are library functions, not catalog indicators.
NOT_IN_CATALOG = {"beta", "correl"}


def reference_bars(source: dict[str, Any] = OHLCV) -> pa.Table:
    return pa.table(
        {
            "ts_open": pa.array(source["ts_open"], type=pa.timestamp("ms")),
            **{
                name: pa.array(source[name], type=pa.float64()) for name in indicators.PRICE_COLUMNS
            },
        }
    )


def cases(file: str) -> list[dict[str, Any]]:
    loaded: list[dict[str, Any]] = json.loads((FIXTURES / file).read_text())["cases"]
    return [case for case in loaded if case["id"] not in NOT_IN_CATALOG]


def plain(series: list[indicators.IndicatorSeries]) -> list[list[float | None]]:
    """Values with NaN as None, so equal series compare equal."""
    return [[None if math.isnan(v) else v for v in s.values.to_pylist()] for s in series]


def mismatches(label: str, actual: list[float], expected: list[float | None]) -> list[str]:
    if len(actual) != len(expected):
        return [f"{label}: length {len(actual)} != {len(expected)}"]
    out = []
    for i, (a, e) in enumerate(zip(actual, expected, strict=True)):
        ok = math.isnan(a) if e is None else abs(a - e) <= 1e-9 * max(1.0, abs(e))
        if not ok:
            out.append(f"{label}[{i}]: got {a}, reference {e}")
    return out[:3]


@pytest.mark.parametrize("file", ["talib.json", "definitional.json", "candles.json"])
def test_reproduces_reference_values(file: str) -> None:
    # candles.json carries its own gappy candles so that every candlestick pattern fires.
    bars = reference_bars(
        json.loads((FIXTURES / file).read_text()) if file == "candles.json" else OHLCV
    )
    problems: list[str] = []
    for case in cases(file):
        label = f"{case['id']} {json.dumps(case['params'])}"
        series = indicators.compute(case["id"], bars, case["params"])
        assert sorted(s.name for s in series) == sorted(case["outputs"]), label
        for s in series:
            assert s.values.type == pa.float64()
            problems += mismatches(
                f"{label}.{s.name}", s.values.to_pylist(), case["outputs"][s.name]
            )
    assert problems == []


def test_catalog_covers_every_reference_case() -> None:
    catalog = indicators.catalog()
    ids = [spec["id"] for spec in catalog]
    assert len(ids) == len(set(ids)) >= 59
    referenced = {
        case["id"] for file in ("talib.json", "definitional.json") for case in cases(file)
    }
    assert set(ids) == referenced
    bbands = indicators.find("bbands")
    assert bbands is not None
    assert bbands["outputs"] == ["upper", "middle", "lower"]
    assert {"name": "period", "type": "int", "default": 20, "min": 1, "max": 100000} in bbands[
        "params"
    ]
    assert indicators.find("nope") is None


def test_parameters_as_keywords_or_mapping() -> None:
    bars = reference_bars()
    by_keyword = indicators.compute("bbands", bars, period=10, multiplier=1.5)
    by_mapping = indicators.compute("bbands", bars, {"period": 10, "multiplier": 1.5})
    defaults = indicators.compute("bbands", bars)
    assert plain(by_keyword) == plain(by_mapping)
    assert plain(by_keyword)[0] != plain(defaults)[0]
    upper, middle, lower = by_keyword
    assert (upper.name, middle.name, lower.name) == ("upper", "middle", "lower")


def test_reports_drawing_offsets() -> None:
    ichimoku = indicators.compute("ichimoku", reference_bars(), displacement=30)
    assert [(s.name, s.offset) for s in ichimoku] == [
        ("conversion", 0),
        ("base", 0),
        ("span_a", 29),
        ("span_b", 29),
        ("lagging", -29),
    ]


def test_runs_on_bars_from_the_lake() -> None:
    reference = reference_bars()
    rows = [
        NormalizedBar(
            symbol="ESZ6",
            venue="cme",
            asset_class="FUTURES",
            timeframe="1h",
            ts_open=OHLCV["ts_open"][i],
            open=OHLCV["open"][i],
            high=OHLCV["high"][i],
            low=OHLCV["low"][i],
            close=OHLCV["close"][i],
            volume=OHLCV["volume"][i],
            quote_volume=OHLCV["volume"][i] * OHLCV["close"][i],
            trades_count=1,
        )
        for i in range(len(OHLCV["close"]))
    ]
    with DataLake() as lake:
        lake.ingest(rows)
        bars = lake.bars("ESZ6", "cme", "1h", OHLCV["ts_open"][0], OHLCV["ts_open"][-1] + 1)
        whole_table = lake.to_arrow("NormalizedBar")
        lake.ingest([rows[0].model_copy(update={"symbol": "NQZ6"})])
        two_series = lake.to_arrow("NormalizedBar")
    for indicator in ("vwap", "rsi", "obv"):
        from_lake = indicators.compute(indicator, bars)
        direct = indicators.compute(indicator, reference)
        assert plain(from_lake) == plain(direct)
    # The full canonical table works too while it holds a single series.
    assert len(indicators.compute("sma", whole_table)[0].values) == len(rows)
    with pytest.raises(ValueError, match=r"mix several series \(more than one `symbol`\)"):
        indicators.compute("sma", two_series)


def test_accepts_chunked_tables_and_record_batches() -> None:
    bars = reference_bars()
    chunked = pa.concat_tables([bars.slice(0, 100), bars.slice(100)])
    assert chunked.column("close").num_chunks == 2
    expected = indicators.compute("macd", bars)
    for source in (chunked, bars.to_batches()[0]):
        got = indicators.compute("macd", source)
        assert plain(got) == plain(expected)


def test_rejects_bad_requests_with_readable_errors() -> None:
    bars = reference_bars()
    with pytest.raises(ValueError, match="unknown indicator `nope`"):
        indicators.compute("nope", bars)
    with pytest.raises(ValueError, match="period"):
        indicators.compute("rsi", bars, period=0)
    with pytest.raises(ValueError, match="no parameter `length`"):
        indicators.compute("rsi", bars, length=14)
    with pytest.raises(ValueError, match="ts_open"):
        indicators.compute("vwap", bars.drop_columns(["ts_open"]))
    with pytest.raises(ValueError, match="bars have no `volume` column"):
        indicators.compute("sma", bars.drop_columns(["volume"]))
    nan_close = bars.set_column(4, "close", pa.array([1.0, math.nan] * (len(bars) // 2)))
    with pytest.raises(ValueError, match="finite"):
        indicators.compute("sma", nan_close)


def test_refuses_to_convert_columns() -> None:
    bars = reference_bars()
    as_text = bars.set_column(4, "close", bars.column("close").cast(pa.string()))
    with pytest.raises(TypeError, match="`close` must be float64, not string"):
        indicators.compute("sma", as_text)
    with_null = bars.set_column(4, "close", pa.array([None, *OHLCV["close"][1:]], pa.float64()))
    with pytest.raises(ValueError, match="close: null at row 0"):
        indicators.compute("sma", with_null)
    sub_ms = bars.set_column(
        0, "ts_open", pa.array([t * 1000 + 1 for t in OHLCV["ts_open"]], pa.timestamp("us"))
    )
    with pytest.raises(pa.ArrowInvalid):
        indicators.compute("vwap", sub_ms)
    as_float = bars.set_column(0, "ts_open", pa.array(OHLCV["ts_open"], pa.float64()))
    with pytest.raises(TypeError, match="`ts_open` must be a timestamp or int64 epoch ms"):
        indicators.compute("vwap", as_float)


def test_requires_sorted_unique_bars() -> None:
    bars = reference_bars()
    reversed_bars = bars.take(pa.array(range(len(bars) - 1, -1, -1)))
    with pytest.raises(ValueError, match="sorted by `ts_open`"):
        indicators.compute("sma", reversed_bars)
    duplicated = pa.concat_tables([bars.slice(0, 2), bars.slice(1)])
    with pytest.raises(ValueError, match="no duplicates"):
        indicators.compute("sma", duplicated)


def test_timestamp_units_and_int64_epochs_agree() -> None:
    bars = reference_bars()
    expected = plain(indicators.compute("vwap", bars))
    ts = bars.column("ts_open")
    for unit in (
        ts.cast(pa.timestamp("us")),
        ts.cast(pa.timestamp("ns", tz="UTC")),
        ts.cast(pa.int64()),
    ):
        variant = bars.set_column(0, "ts_open", unit)
        assert plain(indicators.compute("vwap", variant)) == expected


def test_volume_profile_matches_reference() -> None:
    expected = json.loads((FIXTURES / "definitional.json").read_text())["volume_profiles"][
        "rows_24_va_70"
    ]
    profile = indicators.volume_profile(OHLCV["high"], OHLCV["low"], OHLCV["volume"], 24, 0.7)
    assert profile["poc_row"] == expected["poc_row"]
    assert (profile["value_area_low_row"], profile["value_area_high_row"]) == (
        expected["value_area_low_row"],
        expected["value_area_high_row"],
    )
    assert mismatches("rows", profile["row_volumes"], expected["row_volumes"]) == []
    with pytest.raises(ValueError, match="rows"):
        indicators.volume_profile(OHLCV["high"], OHLCV["low"], OHLCV["volume"], 0)


def test_cumulative_volume_delta() -> None:
    assert indicators.cumulative_volume_delta([2.0, -1.5, 0.5, -3.0]).to_pylist() == [
        2.0,
        0.5,
        1.0,
        -2.0,
    ]
    with pytest.raises(TypeError, match="signed_sizes"):
        indicators.cumulative_volume_delta(pa.array([1, 2]))


def test_core_module_validator_and_ddl() -> None:
    bar = {
        "symbol": "BTC-USD",
        "venue": "coinbase",
        "asset_class": "CRYPTO",
        "timeframe": "1m",
        "ts_open": 1_733_011_200_000,
        "open": 100,
        "high": 99,
        "low": 98,
        "close": 99.5,
        "volume": 1,
        "quote_volume": 100,
        "trades_count": 3,
    }
    issues = json.loads(
        quantterminal_core.validate_primitive_json("NormalizedBar", json.dumps(bar))
    )
    assert issues == [{"code": "HIGH_BELOW_BODY", "field": "high"}]
    assert NormalizedBar.model_validate(bar).issues()[0].code.value == "HIGH_BELOW_BODY"
    with pytest.raises(ValueError, match="nope"):
        quantterminal_core.validate_primitive_json("nope", "{}")
    assert statements(quantterminal_core.canonical_ddl()) == statements(CANONICAL_DDL.read_text())
    assert statements(quantterminal_core.canonical_ddl()) == statements(canonical_ddl())


def statements(sql: str) -> list[str]:
    """SQL statements without comments, whitespace normalized."""
    text = "\n".join(line.split("--")[0] for line in sql.splitlines())
    return [" ".join(part.split()) for part in text.split(";") if part.strip()]
