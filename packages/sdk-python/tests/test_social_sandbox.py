"""Marketplace modules and accountability scoring through the SDK.

The sandboxed EMA cross (``fixtures/marketplace``) must trade and validate exactly like the
EMA Cross specification; reputation, the pre-publication screen and track records must equal
the plain-Python reference in ``fixtures/social``.
"""

from __future__ import annotations

import hashlib
import json
import math
from typing import Any

import pyarrow as pa
import pytest

from quantterminal import quant, sandbox, social

from conftest import REPO_ROOT

BARS: dict[str, Any] = json.loads((REPO_ROOT / "fixtures" / "quant" / "bars.json").read_text())
EMA = (REPO_ROOT / "fixtures" / "marketplace" / "qt_ema_cross.wasm").read_bytes()
ZSCORE = (REPO_ROOT / "fixtures" / "marketplace" / "qt_zscore.wasm").read_bytes()
SOCIAL: dict[str, Any] = json.loads((REPO_ROOT / "fixtures" / "social" / "social.json").read_text())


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


def same(actual: float | None, expected: float | str, what: str) -> None:
    if expected in ("nan", "inf", "-inf"):
        assert actual is None, what
        return
    assert isinstance(expected, float | int)
    assert actual is not None, what
    assert math.isclose(actual, expected, rel_tol=1e-12, abs_tol=1e-12), (what, actual, expected)


def test_inspect_reports_the_manifest_and_hash() -> None:
    info = sandbox.inspect(EMA)
    assert info["module_hash"] == hashlib.sha256(EMA).hexdigest()
    assert info["manifest"]["kind"] == "strategy"
    assert set(info["manifest"]["params"]) == {"fast", "slow", "stop_atr"}
    with pytest.raises(ValueError, match="module rejected"):
        sandbox.inspect(b"\0asm\1\0\0\0\7")


def test_sandboxed_ema_cross_equals_the_specification() -> None:
    spec = quant.sample("ema_cross")
    params = {"fast": 14, "slow": 40, "stop_atr": 2.0}
    native = quant.backtest(spec, bars(), params=params)
    boxed = sandbox.backtest(EMA, bars(), params=params)
    assert boxed["trades"]
    assert boxed["trades"] == native["trades"]
    assert boxed["equity"] == native["equity"]
    assert boxed["metrics"] == native["metrics"]
    assert boxed["fuel"] > 0


def test_sandboxed_validation_equals_the_specification() -> None:
    config = {"max_trials": 12, "monte_carlo": {"paths": 300}}
    native = quant.validate(quant.sample("ema_cross"), bars(), config)
    boxed = sandbox.validate(EMA, bars(), config)
    assert boxed["strategy_hash"] == hashlib.sha256(EMA).hexdigest()
    assert boxed["checks"] == native["checks"]
    assert boxed["passed"] == native["passed"]


def test_indicator_module_and_audit() -> None:
    out = sandbox.indicator(ZSCORE, bars(), {"period": 10})
    z = out["outputs"]["z"]
    assert z[:9] == [None] * 9
    window = BARS["close"][40:50]
    mean = sum(window) / 10
    sd = math.sqrt(sum((x - mean) ** 2 for x in window) / 10)
    assert math.isclose(z[49], (BARS["close"][49] - mean) / sd, rel_tol=1e-12)
    audit = sandbox.audit_indicator(ZSCORE, bars())
    assert audit["passed"]
    assert audit["deterministic"]
    assert not audit["repaints"]


def test_fuel_limit_stops_a_module() -> None:
    with pytest.raises(ValueError, match="out of fuel"):
        sandbox.backtest(EMA, bars(), limits={"fuel_per_bar": 50})


def test_reputation_matches_the_reference() -> None:
    for case in SOCIAL["reputation"]:
        got = social.reputation(
            case["calls"],
            last_activity_ts=case["last_activity_ts"],
            now_ts=case["now_ts"],
            config=case["config"],
        )
        for key in ("score", "sortino", "calmar", "decay"):
            same(got[key], case["expected"][key], f"{case['name']}.{key}")
        assert got["calls"] == case["expected"]["calls"]
    with pytest.raises(ValueError, match="before its entry"):
        social.reputation(
            [{"entry_ts": 10, "resolution_ts": 5, "r_multiple": 1.0}],
            last_activity_ts=10,
            now_ts=10,
        )


def test_sharpe_contributions_match_the_reference() -> None:
    c = SOCIAL["sharpe_contributions"]
    got = social.sharpe_contributions(c["r"])
    for k, (g, e) in enumerate(zip(got, c["expected"], strict=True)):
        if e is None:
            assert g is None
        else:
            same(g, e, f"r[{k}]")


def test_screen_matches_the_reference() -> None:
    config = SOCIAL["screen"]["config"]
    for case in SOCIAL["screen"]["cases"]:
        got = social.screen(case["post"], config)
        same(got["score"], case["expected"]["score"], case["name"])
        assert got["verdict"] == case["expected"]["verdict"], case["name"]
        assert [f["code"] for f in got["findings"]] == case["expected"]["codes"], case["name"]


def test_track_records_match_the_reference() -> None:
    for case in SOCIAL["track_records"]:
        got = social.track_record(case["points"])
        for key in ("sharpe", "sortino", "max_drawdown", "calmar", "cagr", "total_return"):
            same(got[key], case["expected"][key], f"{case['name']}.{key}")
        assert got["pnl_based"] == case["expected"]["pnl_based"]
    with pytest.raises(ValueError, match="at least three points"):
        social.track_record([{"ts": 1, "equity": 100.0}])
