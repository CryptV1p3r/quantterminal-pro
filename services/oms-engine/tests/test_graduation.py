"""The graduation lock: live brackets of a strategy need a passing six-check validation that the
OMS computed itself."""

from __future__ import annotations

import random
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import httpx
import pyarrow as pa
import pytest
from helpers import bracket_order

from quantterminal import DataLake, NormalizedBar, quant
from quantterminal_oms.api import create_app
from quantterminal_oms.domain import BracketPolicy, InstrumentSpec
from quantterminal_oms.engine import Engine, RetryPolicy
from quantterminal_oms.graduation import (
    DAY_MS,
    GraduationInputError,
    GraduationLock,
    GraduationSettings,
    StrategyNotGraduatedError,
    fingerprint,
    inline_bars,
    periods_per_year,
)
from quantterminal_oms.server import ConfigError, build, describe, graduation_of
from quantterminal_oms.store import Store
from quantterminal_oms.venues.paper import PaperConfig, PaperVenue

pytestmark = pytest.mark.anyio

SPEC = InstrumentSpec(symbol="BTC-USDT", tick_size=0.5, lot_size=0.001, min_qty=0.001)
START_MS = 1_600_000_000_000


class LiveStandIn(PaperVenue):
    """A paper engine that reports itself as a live venue, to exercise the lock."""

    simulated = False


class Clock:
    def __init__(self) -> None:
        self.now = 1_765_000_000_000

    def __call__(self) -> int:
        self.now += 1
        return self.now


def swing_bars(n: int = 1500, seed: int = 42, *, edge: bool = True) -> pa.Table:
    """Daily bars: with ``edge``, alternating 40-bar up and down swings (a trend follower's
    market); without, a driftless random walk."""
    rng = random.Random(seed)
    price = 100.0
    rows: dict[str, list[float]] = {k: [] for k in ("open", "high", "low", "close", "volume")}
    ts: list[int] = []
    for i in range(n):
        swing = (0.004 if (i // 40) % 2 == 0 else -0.001) if edge else 0.0
        open_ = price
        price *= 1.0 + swing + (rng.random() - 0.5) * (0.004 if edge else 0.03)
        ts.append(START_MS + i * DAY_MS)
        rows["open"].append(open_)
        rows["close"].append(price)
        rows["high"].append(max(open_, price) * 1.001)
        rows["low"].append(min(open_, price) * 0.999)
        rows["volume"].append(1000.0)
    return pa.table({"ts_open": pa.array(ts, pa.int64()), **rows})


def robust_spec() -> dict[str, Any]:
    """EMA cross searched over a neighbourhood of its live parameters."""
    spec = quant.sample("ema_cross")
    ranges = {"fast": (8, 16, 2), "slow": (20, 32, 4), "stop_atr": (2.5, 3.5, 0.5)}
    for name, (low, high, step) in ranges.items():
        spec["params"][name].update(min=low, max=high, step=step)
    return spec


def columns(bars: pa.Table) -> dict[str, list[Any]]:
    return {name: bars.column(name).to_pylist() for name in bars.column_names}


def test_periods_per_year_and_fingerprint() -> None:
    daily = [START_MS + i * DAY_MS for i in range(366)]
    assert periods_per_year(daily) == pytest.approx(365.25)
    with pytest.raises(GraduationInputError):
        periods_per_year([START_MS])
    a = swing_bars(300)
    assert fingerprint(a) == fingerprint(swing_bars(300))
    assert fingerprint(a) != fingerprint(swing_bars(300, seed=1))
    stamped = a.set_column(0, "ts_open", a.column("ts_open").cast(pa.timestamp("ms", tz="UTC")))
    assert fingerprint(stamped) == fingerprint(a)
    with pytest.raises(GraduationInputError, match="volume"):
        inline_bars({"ts_open": [1, 2], "open": [1.0, 1.0]})


async def test_the_lock_follows_the_latest_record(tmp_path: Path) -> None:
    lock = GraduationLock(tmp_path / "oms.sqlite", GraduationSettings(max_age_days=30))
    spec = robust_spec()
    h = quant.strategy_hash(spec)
    now = 1_765_000_000_000

    lock.require(h, "acct", simulated=True, now=now)  # paper trading is never locked
    lock.require(None, "acct", simulated=False, now=now)  # discretionary orders pass
    with pytest.raises(StrategyNotGraduatedError, match="not been validated"):
        lock.require(h, "acct", simulated=False, now=now)

    record = await lock.graduate(
        spec, swing_bars(), source="inline", symbol="SYN", venue=None, timeframe="1d", now=now
    )
    assert record.status == "PASSED", record.failed
    assert record.strategy_hash == h
    assert record.report is not None
    assert record.report["passed"]
    assert record.data is not None
    assert record.data.periods_per_year == pytest.approx(365.25)
    assert record.report["config"]["backtest"]["periods_per_year"] == record.data.periods_per_year
    assert record.report["config"]["monte_carlo"]["paths"] == 10_000
    lock.require(h, "acct", simulated=False, now=now + 1)
    with pytest.raises(StrategyNotGraduatedError, match="expired"):
        lock.require(h, "acct", simulated=False, now=now + 31 * DAY_MS)

    # A failing re-validation closes the lock again.
    failed = await lock.graduate(
        spec,
        swing_bars(seed=3, edge=False),
        source="inline",
        symbol="SYN",
        venue=None,
        timeframe="1d",
        now=now + 2,
    )
    assert failed.status == "FAILED"
    assert failed.failed
    with pytest.raises(StrategyNotGraduatedError, match="failed"):
        lock.require(h, "acct", simulated=False, now=now + 3)
    assert [r.status for r in lock.history(h)] == ["FAILED", "PASSED"]

    lock.revoke(h, now + 4)
    with pytest.raises(StrategyNotGraduatedError, match="revoked"):
        lock.require(h, "acct", simulated=False, now=now + 5)
    assert [r.status for r in lock.current()] == ["REVOKED"]
    lock.close()


async def test_gates_and_annualization_come_from_the_server(tmp_path: Path) -> None:
    settings = GraduationSettings(
        validation={"max_trials": 40, "dsr": {"min_deflated_sharpe": 50.0}},
        costs={"binance": {"fee_rate": 0.001}, "*": {"fee_rate": 0.0002}},
        min_bars=500,
        require_strategy_accounts=frozenset({"algo"}),
    )
    lock = GraduationLock(tmp_path / "oms.sqlite", settings)
    config = lock.validation_config(365.25, "binance")
    assert config["backtest"] == {"periods_per_year": 365.25, "costs": {"fee_rate": 0.001}}
    assert lock.validation_config(252.0, "kraken")["backtest"]["costs"] == {"fee_rate": 0.0002}
    record = await lock.graduate(
        robust_spec(), swing_bars(), source="inline", symbol=None, venue=None, timeframe=None, now=1
    )
    # An impossible deflated-Sharpe gate from the server fails the same robust strategy.
    assert record.status == "FAILED"
    assert record.failed == ["deflated_sharpe"]
    with pytest.raises(GraduationInputError, match="at least 500"):
        await lock.graduate(
            robust_spec(),
            swing_bars(300),
            source="inline",
            symbol=None,
            venue=None,
            timeframe=None,
            now=2,
        )
    with pytest.raises(GraduationInputError, match="missing"):
        await lock.graduate(
            {"name": "bad", "entry_long": {"gt": ["close", "missing"]}},
            swing_bars(),
            source="inline",
            symbol=None,
            venue=None,
            timeframe=None,
            now=3,
        )
    with pytest.raises(StrategyNotGraduatedError, match="only graduated strategies"):
        lock.require(None, "algo", simulated=False, now=4)
    lock.require(None, "algo", simulated=True, now=4)
    lock.close()


async def test_engine_without_a_lock_keeps_strategies_on_paper(tmp_path: Path) -> None:
    clock = Clock()
    venues = {
        "paper": PaperVenue({"BTC-USDT": SPEC}, config=PaperConfig(latency_ms=0), clock=clock),
        "live": LiveStandIn(
            {"BTC-USDT": SPEC}, name="live", config=PaperConfig(latency_ms=0), clock=clock
        ),
    }
    engine = Engine(Store(tmp_path / "oms.sqlite"), venues, clock=clock)
    h = quant.strategy_hash(robust_spec())
    with pytest.raises(StrategyNotGraduatedError, match="no graduation lock"):
        await engine.submit(
            bracket_order(order_id="x1", venue="live"), BracketPolicy(), strategy_hash=h
        )
    b = await engine.submit(bracket_order(order_id="x2"), BracketPolicy(), strategy_hash=h)
    assert b.strategy_hash == h
    assert engine.store.load("x2").strategy_hash == h
    await engine.submit(bracket_order(order_id="x3", venue="live"), BracketPolicy())


@pytest.fixture
async def api(
    tmp_path: Path,
) -> AsyncIterator[tuple[httpx.AsyncClient, Engine, GraduationLock]]:
    clock = Clock()
    lake_path = tmp_path / "lake.duckdb"
    bars = swing_bars()
    with DataLake(lake_path) as lake:
        lake.ingest(
            [
                NormalizedBar.model_validate(
                    {
                        "symbol": "SYN-USD",
                        "venue": "synthetic",
                        "asset_class": "CRYPTO",
                        "timeframe": "1d",
                        "ts_open": row["ts_open"],
                        "open": row["open"],
                        "high": row["high"],
                        "low": row["low"],
                        "close": row["close"],
                        "volume": row["volume"],
                        "quote_volume": row["volume"] * row["close"],
                        "trades_count": 10,
                    }
                )
                for row in bars.to_pylist()
            ],
        )
    lock = GraduationLock(tmp_path / "oms.sqlite", GraduationSettings(lake=lake_path))
    venues = {
        "paper": PaperVenue({"BTC-USDT": SPEC}, config=PaperConfig(latency_ms=0), clock=clock),
        "live": LiveStandIn(
            {"BTC-USDT": SPEC}, name="live", config=PaperConfig(latency_ms=0), clock=clock
        ),
    }
    engine = Engine(
        Store(tmp_path / "oms.sqlite"),
        venues,
        clock=clock,
        retry=RetryPolicy(base_s=0.001, max_s=0.01),
        graduation=lock,
    )
    await engine.start()
    app = create_app(engine, manage_engine=False)
    transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 50000))
    async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1") as http:
        yield http, engine, lock
    await engine.stop()


def bracket(order_id: str, venue: str, strategy_hash: str | None) -> dict[str, Any]:
    body: dict[str, Any] = {
        "order_id": order_id,
        "account_id": "acct",
        "venue": venue,
        "symbol": "BTC-USDT",
        "side": "BUY",
        "entry_type": "LIMIT",
        "entry_price": 100.0,
        "qty": 1.0,
        "take_profit_legs": [{"target_price": 110.0, "qty_fraction": 1.0}],
        "stop_loss_leg": {"stop_price": 95.0},
    }
    if strategy_hash is not None:
        body["strategy_hash"] = strategy_hash
    return body


async def test_api_graduation_flow(
    api: tuple[httpx.AsyncClient, Engine, GraduationLock],
) -> None:
    http, _, _ = api
    spec = robust_spec()
    h = quant.strategy_hash(spec)

    refused = await http.post("/v1/brackets", json=bracket("a1", "live", h))
    assert refused.status_code == 403
    assert "not been validated" in refused.json()["detail"]
    on_paper = await http.post("/v1/brackets", json=bracket("a2", "paper", h))
    assert on_paper.status_code == 201
    assert on_paper.json()["strategy_hash"] == h
    manual = await http.post("/v1/brackets", json=bracket("a3", "live", None))
    assert manual.status_code == 201
    bad_hash = await http.post("/v1/brackets", json=bracket("a4", "live", "XYZ"))
    assert bad_hash.status_code == 422

    # Validated on the server's own lake.
    graduated = await http.post(
        "/v1/strategies/graduations",
        json={"spec": spec, "lake": {"symbol": "SYN-USD", "venue": "synthetic", "timeframe": "1d"}},
    )
    assert graduated.status_code == 201, graduated.text
    record = graduated.json()
    assert record["status"] == "PASSED"
    assert record["strategy_hash"] == h
    assert record["data"]["source"] == "lake"
    assert record["data"]["bars"] == 1500
    assert record["report"]["checks"]["monte_carlo"]["paths"] == 10_000

    allowed = await http.post("/v1/brackets", json=bracket("a5", "live", h))
    assert allowed.status_code == 201, allowed.text

    listed = (await http.get("/v1/strategies/graduations")).json()
    assert [(r["strategy_hash"], r["status"]) for r in listed] == [(h, "PASSED")]
    assert "report" not in listed[0]
    full = (await http.get(f"/v1/strategies/graduations/{h}")).json()
    assert full["report"]["strategy_hash"] == h

    # Inline bars from a driftless market fail and close the lock.
    failing = await http.post(
        "/v1/strategies/graduations",
        json={"spec": spec, "bars": columns(swing_bars(seed=3, edge=False))},
    )
    assert failing.status_code == 201
    assert failing.json()["status"] == "FAILED"
    assert (await http.post("/v1/brackets", json=bracket("a6", "live", h))).status_code == 403

    history = (await http.get(f"/v1/strategies/graduations/{h}", params={"history": True})).json()
    assert [r["status"] for r in history] == ["FAILED", "PASSED"]

    revoked = await http.delete(f"/v1/strategies/graduations/{h}")
    assert revoked.json()["status"] == "REVOKED"
    assert (await http.delete(f"/v1/strategies/graduations/{'0' * 64}")).status_code == 404

    both = await http.post(
        "/v1/strategies/graduations",
        json={
            "spec": spec,
            "bars": columns(swing_bars()),
            "lake": {"symbol": "a", "venue": "b", "timeframe": "1d"},
        },
    )
    assert both.status_code == 422
    short = await http.post(
        "/v1/strategies/graduations", json={"spec": spec, "bars": columns(swing_bars(100))}
    )
    assert short.status_code == 422
    assert "at least 250" in short.json()["detail"]


def test_server_configuration(tmp_path: Path) -> None:
    raw: dict[str, Any] = {
        "server": {"database": str(tmp_path / "oms.sqlite")},
        "venues": {
            "paper": {
                "kind": "paper",
                "instruments": {
                    "BTC-USDT": {"tick_size": 0.1, "lot_size": 0.001, "min_qty": 0.001}
                },
            }
        },
        "graduation": {
            "min_bars": 300,
            "max_age_days": 30,
            "allow_inline_bars": False,
            "require_strategy_accounts": ["algo"],
            "validation": {"max_trials": 120, "pbo": {"max_pbo": 0.2}},
            "costs": {"*": {"fee_rate": 0.0004}},
        },
    }
    settings = graduation_of(raw)
    assert settings.min_bars == 300
    assert settings.max_age_days == 30
    assert not settings.allow_inline_bars
    assert settings.require_strategy_accounts == {"algo"}
    built = build(raw)
    assert built.engine.graduation is built.graduation
    text = "\n".join(describe(built))
    assert "graduation lock" in text
    assert "PBO < 0.2" in text
    assert "WFE > 0.6" in text
    built.graduation.close()

    for bad, message in (
        ({"graduation": {"bogus": 1}}, "unknown keys"),
        ({"graduation": {"validation": {"max_trails": 3}}}, "max_trails"),
        ({"graduation": {"costs": {"*": {"fees": 1}}}}, "fees"),
        ({"graduation": {"max_age_days": -1}}, "max_age_days"),
        ({"graduation": {"require_strategy_accounts": "algo"}}, "list"),
    ):
        with pytest.raises(ConfigError, match=message):
            graduation_of(bad)
