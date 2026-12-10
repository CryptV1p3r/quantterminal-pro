"""Backtests, the six graduation checks and seasonals through PyO3.

The numbers are pinned to the independent NumPy / SciPy / TA-Lib reference in fixtures/quant
(the one the Rust, WASM and Node tests use), and the report must equal the native Node addon's
field for field (needs node; QT_REQUIRE_CROSS_LANGUAGE=1 turns a missing node into a failure)."""

from __future__ import annotations

import json
import math
import os
import shutil
import subprocess
from typing import Any

import pyarrow as pa
import pytest

from quantterminal import quant

from conftest import REPO_ROOT

FIXTURES = REPO_ROOT / "fixtures" / "quant"
BARS: dict[str, Any] = json.loads((FIXTURES / "bars.json").read_text())
BACKTEST: dict[str, Any] = json.loads((FIXTURES / "backtest.json").read_text())
VALIDATION: dict[str, Any] = json.loads((FIXTURES / "validation.json").read_text())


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


def close(actual: float | None, expected: float, rel: float = 1e-9) -> None:
    assert actual is not None
    assert abs(actual - expected) <= rel * max(abs(expected), 1e-12), (actual, expected)


def test_samples_and_hashes() -> None:
    ids = [s["id"] for s in quant.samples()]
    assert ids == ["ema_cross", "rsi_reversion", "donchian_breakout"]
    for entry in quant.samples():
        assert quant.strategy_hash(entry["spec"]) == entry["strategy_hash"]
        # Formatting and key order do not change the hash.
        assert (
            quant.strategy_hash(json.dumps(entry["spec"], indent=4, sort_keys=True))
            == (entry["strategy_hash"])
        )
    info = quant.strategy_info(quant.sample("ema_cross"))
    assert info["defaults"] == {"fast": 12.0, "slow": 26.0, "stop_atr": 3.0}
    with pytest.raises(KeyError, match="ema_cross"):
        quant.sample("nope")
    with pytest.raises(ValueError, match="missing"):
        quant.strategy_info({"name": "x", "entry_long": {"gt": ["close", "missing"]}})


def test_bar_runner_matches_the_reference() -> None:
    result = quant.backtest(quant.sample("ema_cross"), bars(), config=BACKTEST["config"])
    assert result["mode"] == "bars"
    assert len(result["equity"]) == len(BACKTEST["equity"])
    for a, b in zip(result["equity"], BACKTEST["equity"], strict=True):
        close(a, b, 1e-11)
    assert [(t["entry_index"], t["exit_index"], t["exit_reason"]) for t in result["trades"]] == [
        (t["entry_index"], t["exit_index"], t["exit_reason"]) for t in BACKTEST["trades"]
    ]
    close(result["metrics"]["fees"], BACKTEST["fees"], 1e-11)


def test_vectorized_and_target_runners() -> None:
    vec = quant.backtest(quant.sample("ema_cross"), bars(), params={"fast": 8}, mode="vectorized")
    assert vec["params"]["fast"] == 8.0
    assert vec["trades"]
    hold = quant.backtest_targets(
        bars(),
        [1.0] * len(BARS["close"]),
        config={"costs": {"fee_rate": 0.0, "spread_bps": 0.0, "slippage_bps": 0.0}},
    )
    assert len(hold["trades"]) == 1
    close(hold["metrics"]["final_equity"], 10_000 * BARS["close"][-1] / BARS["open"][1], 1e-12)
    with pytest.raises(ValueError, match="no parameter"):
        quant.backtest(quant.sample("ema_cross"), bars(), params={"bogus": 1})
    with pytest.raises(TypeError, match="float64"):
        quant.backtest_targets(bars(), pa.array([1] * len(BARS["close"])))


def test_tick_runner_on_canonical_ticks() -> None:
    n = 4000
    start_ns = 1_699_999_980_000 * 1_000_000
    ticks = pa.table(
        {
            "symbol": ["BTC-USDT"] * n,
            "ts_ns": pa.array([start_ns + i * 15_000_000_000 for i in range(n)], type=pa.int64()),
            "price": pa.array(
                [100 * math.exp(0.02 * math.sin(i / 150) + i * 1e-5) for i in range(n)],
                type=pa.float64(),
            ),
            "size": pa.array([1.0] * n, type=pa.float64()),
        }
    )
    out = quant.backtest_ticks(
        quant.sample("ema_cross"), ticks, 60_000, params={"fast": 6, "slow": 20}
    )
    assert out["mode"] == "ticks"
    assert len(out["bars"]["close"]) == 1000
    assert out["bars"]["ts_open_ms"][0] == 1_699_999_980_000
    mixed = ticks.set_column(0, "symbol", pa.array(["A", "B"] * (n // 2)))
    with pytest.raises(ValueError, match="several series"):
        quant.backtest_ticks(quant.sample("ema_cross"), mixed, 60_000)


def test_six_checks_match_the_reference() -> None:
    report = quant.validate(quant.sample("ema_cross"), bars(), VALIDATION["config"])
    assert report["trials"] == VALIDATION["trials"]
    assert list(report["checks"]) == list(quant.CHECK_NAMES)
    c = report["checks"]
    close(report["backtest"]["total_return"], VALIDATION["backtest"]["total_return"])
    close(c["walk_forward"]["efficiency"], VALIDATION["walk_forward"]["efficiency"])
    assert c["pbo"]["pbo"] == VALIDATION["pbo"]["pbo"]
    for key in ("sharpe", "skewness", "kurtosis", "expected_max_sharpe", "dsr", "psr"):
        close(c["deflated_sharpe"][key], VALIDATION["deflated_sharpe"][key])
    for ours, ref in zip(c["cost_stress"]["scenarios"], VALIDATION["cost_stress"], strict=True):
        close(ours["total_return"], ref["total_return"])
    close(c["sensitivity"]["worst_drop"], VALIDATION["sensitivity"]["worst_drop"])
    for method in ("bootstrap", "reshuffle"):
        for key, value in VALIDATION["monte_carlo"][method].items():
            close(c["monte_carlo"][method][key], value)
    assert report["passed"] == (report["failed"] == [])
    assert report["strategy_hash"] == quant.strategy_hash(quant.sample("ema_cross"))


def test_standalone_checks_and_seasonals() -> None:
    closes = BARS["close"]
    returns = [closes[i + 1] / closes[i] - 1 for i in range(len(closes) - 1)]
    trials = [[r + k * 1e-5 for r in returns] for k in range(6)]
    assert len(quant.walk_forward(trials, 365)["windows"]) == 6
    assert quant.probability_of_overfitting(trials, {"partitions": 6})["combinations"] == 20
    assert quant.deflated_sharpe(returns, 6, 0.001, 365)["trials"] == 6
    mc = quant.monte_carlo(returns[:50], {"paths": 1000})
    assert mc["paths"] == 1000
    with pytest.raises(ValueError, match="seed"):
        quant.monte_carlo(returns[:50], {"seed": 2**60})
    s = quant.seasonals(bars())
    assert s["days"] == len(closes)
    assert len(s["month_stats"]) == 12
    assert len(s["weekday_stats"]) == 7


def test_report_equals_the_node_addon() -> None:
    node = shutil.which("node")
    addon = REPO_ROOT / "packages" / "quant-node" / "native" / "quant_core.node"
    if node is None or not addon.exists():
        if os.environ.get("QT_REQUIRE_CROSS_LANGUAGE") == "1":
            pytest.fail("node and the built quant-node addon are required")
        pytest.skip("node or the quant-node addon not available")
    config = {**VALIDATION["config"], "max_trials": 30}
    run = subprocess.run(
        [
            node,
            "--experimental-transform-types",
            "--no-warnings",
            "scripts/quant-report.ts",
            str(FIXTURES / "bars.json"),
            "donchian_breakout",
            json.dumps(config),
        ],
        cwd=REPO_ROOT / "packages" / "quant-node",
        capture_output=True,
        text=True,
        timeout=300,
        check=False,
    )
    assert run.returncode == 0, run.stderr
    ours = quant.validate(quant.sample("donchian_breakout"), bars(), config)
    assert json.loads(run.stdout) == ours
