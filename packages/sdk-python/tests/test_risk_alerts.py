"""The risk report and alert compiler through the SDK (the formulas are pinned in Rust)."""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

import pyarrow as pa
import pytest

from quantterminal import DataLake, alerts, decode, risk

from conftest import REPO_ROOT

RISK_FIXTURE = REPO_ROOT / "fixtures" / "risk" / "risk.json"


def _close(a: float, b: float, tol: float = 1e-9) -> bool:
    return math.isclose(a, b, rel_tol=tol, abs_tol=tol)


def test_risk_report_matches_the_reference() -> None:
    f = json.loads(RISK_FIXTURE.read_text())
    e = f["expected"]
    r = risk.report(
        f["input"]["holdings"], f["input"]["prices"], f["input"]["factors"], f["config"]
    )
    assert r["observations"] == e["observations"]
    assert _close(r["value"], e["value"])
    assert _close(r["volatility"], e["volatility"])
    for got, want in zip(r["var"], e["var"], strict=True):
        for key in ("parametric_var", "parametric_es", "historical_var", "historical_es"):
            assert _close(got[key], want[key]), key
    names = [s["id"] for s in r["stress"]]
    assert names[:4] == ["gfc_2008", "covid_2020", "rates_up_100bp", "crypto_winter_60"]


def test_scenarios_carry_their_sources() -> None:
    listed = {s["id"]: s for s in risk.scenarios()}
    assert set(listed) == {"gfc_2008", "covid_2020", "rates_up_100bp", "crypto_winter_60"}
    assert listed["crypto_winter_60"]["shocks"] == {"BTC": -0.6}
    assert listed["rates_up_100bp"]["rates_bp"] == 100
    assert all(s["source"] for s in listed.values())


def test_lake_series_and_positions(candle_lake_file: Path) -> None:
    with DataLake(candle_lake_file, read_only=True) as lake:
        series = risk.lake_series(lake, "BTCUSDT", "binance", "1h")
        assert len(series["ts"]) == 3000
        assert series["name"] == "BTCUSDT"
        with pytest.raises(LookupError):
            risk.lake_series(lake, "ETHUSDT", "binance")
    base: dict[str, Any] = {
        "account_id": "a1",
        "venue": "paper",
        "asset_class": "CRYPTO",
        "avg_entry": 100.0,
        "mark_price": 110.0,
        "unrealized_pnl": 0.0,
        "realized_pnl": 0.0,
        "margin_used": 0.0,
        "delta_exposure": 0.0,
        "beta_benchmark": 1.0,
    }
    positions = [
        decode(
            "PortfolioPosition", {**base, "position_id": "p1", "symbol": "BTCUSDT", "net_qty": 2.0}
        ),
        decode(
            "PortfolioPosition", {**base, "position_id": "p2", "symbol": "BTCUSDT", "net_qty": -0.5}
        ),
        decode(
            "PortfolioPosition", {**base, "position_id": "p3", "symbol": "ETHUSDT", "net_qty": 0.0}
        ),
    ]
    held = risk.holdings_from_positions(positions)  # type: ignore[arg-type]
    assert held == [{"symbol": "BTCUSDT", "asset_class": "CRYPTO", "quantity": 1.5, "price": 110.0}]


def test_alert_compiles_to_an_ast() -> None:
    rule = alerts.compile(
        "alert me if BTC reclaims 68k with volume > 2x 20-bar average and funding is positive"
    )
    assert rule["symbol"] == "BTC"
    assert rule["expr"]["op"] == "and"
    assert [a["op"] for a in rule["expr"]["args"]] == ["cross", "compare", "compare"]
    assert rule["needs_derivatives"] is True
    assert alerts.history_bars(rule) >= 22
    with pytest.raises(ValueError, match=r"\(at \d+\.\.\d+\)"):
        alerts.compile("alert me if BTC wobbles")


def test_alert_evaluates_on_bars_with_funding() -> None:
    closes = [100.0, 101.0, 99.0, 102.0, 103.0, 98.0, 104.0]
    funding = [0.0001, None, 0.0002, 0.0001, -0.0001, 0.0001, 0.0002]
    bars = pa.table(
        {
            "ts_open": pa.array([i * 3_600_000 for i in range(7)], pa.int64()),
            "open": closes,
            "high": [c + 1 for c in closes],
            "low": [c - 1 for c in closes],
            "close": closes,
            "volume": [10.0] * 7,
            "funding_rate": pa.array(funding, pa.float64()),
        }
    )
    rule = alerts.compile("close crosses above 100 and funding is positive")
    out = alerts.evaluate(rule, bars)
    # Crossings above 100 at bars 1 (funding unknown), 3 and 6.
    assert out["fired"] == [3, 6]
    assert out["values"][1] == -1  # unknown funding: never fires
    assert out["fires_now"] is True
    every = alerts.evaluate(rule, bars, "every_bar")
    assert every["fired"] == [3, 6]
    plain = alerts.evaluate(alerts.compile("funding is positive"), bars.drop(["funding_rate"]))
    assert plain["missing"] == ["funding rate"]
    assert plain["fired"] == []
