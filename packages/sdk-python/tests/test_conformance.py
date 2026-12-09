"""Runs the shared conformance suite against the Python models."""

from __future__ import annotations

import json
import math

import pytest
from pydantic import ValidationError

from quantterminal import (
    BracketOrder,
    NormalizedBar,
    NormalizedTick,
    PrimitiveKind,
    VerifiedSignal,
    decode,
    is_valid_timeframe,
    timeframe_duration_ms,
)

from conftest import load_suite


def test_valid_cases_have_no_issues_and_round_trip(kind: PrimitiveKind) -> None:
    for case in load_suite(kind)["valid"]:
        value = decode(kind, case["value"])
        assert value.issues() == [], case["name"]
        wire = value.model_dump_json(exclude_none=True)
        assert decode(kind, json.loads(wire)) == value, case["name"]


def test_invalid_cases_report_exact_issues(kind: PrimitiveKind) -> None:
    for case in load_suite(kind)["invalid"]:
        value = decode(kind, case["value"])
        actual = sorted((i.code.value, i.field) for i in value.issues())
        expected = sorted((i["code"], i["field"]) for i in case["issues"])
        assert actual == expected, case["name"]


def test_malformed_cases_fail_to_decode(kind: PrimitiveKind) -> None:
    for case in load_suite(kind)["malformed"]:
        with pytest.raises(ValidationError):
            decode(kind, case["value"])


def test_tick_nanoseconds_serialize_as_decimal_strings() -> None:
    tick = NormalizedTick.model_validate(
        {
            "symbol": "BTC-USDT",
            "venue": "binance",
            "ts_ns": 2**63 - 1,
            "price": 1.0,
            "size": 1.0,
            "aggressor_side": "BUY",
            "trade_id": "1",
        }
    )
    wire = json.loads(tick.model_dump_json(exclude_none=True))
    assert wire["ts_ns"] == "9223372036854775807"
    assert "level2_delta" not in wire
    assert tick.model_dump()["ts_ns"] == 2**63 - 1


@pytest.mark.parametrize("bad", [" 5", "+5", "5 ", "1e3", ""])
def test_tick_nanosecond_strings_are_strict(bad: str) -> None:
    with pytest.raises(ValidationError):
        NormalizedTick.model_validate(
            {
                "symbol": "X",
                "venue": "v",
                "ts_ns": bad,
                "price": 1.0,
                "size": 1.0,
                "aggressor_side": "BUY",
                "trade_id": "1",
            }
        )


def test_non_finite_values_suppress_dependent_rules() -> None:
    bar = NormalizedBar(
        symbol="BTC-USDT",
        venue="binance",
        asset_class="CRYPTO",
        timeframe="1m",
        ts_open=0,
        open=math.nan,
        high=1.0,
        low=2.0,
        close=1.5,
        volume=math.inf,
        quote_volume=0.0,
        trades_count=0,
    )
    assert [(i.code.value, i.field) for i in bar.issues()] == [
        ("NOT_FINITE", "open"),
        ("NOT_FINITE", "volume"),
    ]


def test_timeframe_grammar_matches_rust() -> None:
    for ok in ["1s", "1m", "5m", "15m", "1h", "4h", "1d", "1w", "1M", "120m"]:
        assert is_valid_timeframe(ok), ok
    for bad in ["", "m", "0m", "01m", "1min", "1y", "1 m", "-1m", "1.5h", "99999999999m"]:
        assert not is_valid_timeframe(bad), bad
    assert timeframe_duration_ms("4h") == 14_400_000
    assert timeframe_duration_ms("1M") is None


def test_bracket_leg_quantities() -> None:
    suite = load_suite(PrimitiveKind.BRACKET_ORDER)
    order = decode(PrimitiveKind.BRACKET_ORDER, suite["valid"][0]["value"])
    assert isinstance(order, BracketOrder)
    assert order.take_profit_quantities() == [0.25, 0.25]
    assert order.runner_qty() == 0.0


def test_signal_r_multiple() -> None:
    suite = load_suite(PrimitiveKind.VERIFIED_SIGNAL)
    signal = decode(PrimitiveKind.VERIFIED_SIGNAL, suite["valid"][1]["value"])
    assert isinstance(signal, VerifiedSignal)
    assert signal.r_multiple_at(3700.0) == 2.0
    assert signal.r_multiple_at(4000.0) == -1.0


def test_kind_lookup() -> None:
    assert PrimitiveKind.parse("normalized_bars") is PrimitiveKind.BAR
    assert PrimitiveKind.parse("VerifiedSignal") is PrimitiveKind.VERIFIED_SIGNAL
    with pytest.raises(ValueError, match="unknown primitive"):
        PrimitiveKind.parse("Candle")
