"""The graduation lock: live brackets of a strategy need a passing six-check validation that the
OMS computed itself."""

from __future__ import annotations

import asyncio
import json
import random
import threading
from collections.abc import AsyncIterator, Callable
from dataclasses import replace
from pathlib import Path
from typing import Any

import httpx
import pyarrow as pa
import pytest
from helpers import bracket_order

from quantterminal import DataLake, NormalizedBar, quant, sandbox
from quantterminal_oms import auth, graduation
from quantterminal_oms.api import create_app
from quantterminal_oms.domain import BracketPolicy, InstrumentSpec
from quantterminal_oms.engine import Engine, RetryPolicy
from quantterminal_oms.graduation import (
    DAY_MS,
    GraduationInputError,
    GraduationLock,
    GraduationRecord,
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


def write_lake(path: Path, series: dict[str, pa.Table]) -> None:
    """A lake with daily bars of each symbol on the venue ``synthetic``."""
    with DataLake(path) as lake:
        lake.ingest(
            [
                NormalizedBar.model_validate(
                    {
                        "symbol": symbol,
                        "venue": "synthetic",
                        "asset_class": "CRYPTO",
                        "timeframe": "1d",
                        "quote_volume": row["volume"] * row["close"],
                        "trades_count": 10,
                        **row,
                    }
                )
                for symbol, bars in series.items()
                for row in bars.to_pylist()
            ],
        )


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

    lock.require(h, "acct", "SYN-USD", simulated=True, now=now)  # paper trading is never locked
    lock.require(None, "acct", "SYN-USD", simulated=False, now=now)  # discretionary orders pass
    with pytest.raises(StrategyNotGraduatedError, match="not been validated"):
        lock.require(h, "acct", "SYN-USD", simulated=False, now=now)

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
    lock.require(h, "acct", "SYN-USD", simulated=False, now=now + 1)
    with pytest.raises(StrategyNotGraduatedError, match="expired"):
        lock.require(h, "acct", "SYN-USD", simulated=False, now=now + 31 * DAY_MS)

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
        lock.require(h, "acct", "SYN-USD", simulated=False, now=now + 3)
    assert [r.status for r in lock.history(h)] == ["FAILED", "PASSED"]

    lock.revoke(h, now + 4, by="admin")
    with pytest.raises(StrategyNotGraduatedError, match="revoked"):
        lock.require(h, "acct", "SYN-USD", simulated=False, now=now + 5)
    assert [r.status for r in lock.current()] == ["REVOKED"]
    lock.close()


OWNERS = {"carol-1": "u_carol", "dave-1": "u_dave"}
EMA_MODULE = Path(__file__).parents[3] / "fixtures" / "marketplace" / "qt_ema_cross.wasm"


def why_closed(
    lock: GraduationLock, strategy_hash: str, account: str, symbol: str = "BTC-USDT"
) -> str | None:
    """Why ``account`` may not trade the strategy on ``symbol`` live (``None``: it may)."""
    try:
        lock.require(strategy_hash, account, symbol, simulated=False, now=1_765_000_000_100)
    except StrategyNotGraduatedError as error:
        return str(error)
    return None


async def test_a_users_validation_counts_for_their_own_accounts(tmp_path: Path) -> None:
    lock = GraduationLock(tmp_path / "oms.sqlite", owner_of=OWNERS.get)
    spec = robust_spec()
    h = quant.strategy_hash(spec)

    async def validate(by: str | None, *, passes: bool) -> None:
        bars = swing_bars() if passes else swing_bars(seed=3, edge=False)
        record = await lock.graduate(
            spec,
            bars,
            source="lake",
            symbol="BTCUSDT",
            venue=None,
            timeframe=None,
            now=1_765_000_000_000,
            submitted_by=by,
        )
        assert (record.status == "PASSED") is passes

    def closed() -> list[str | None]:
        """What the lock says to an account of Carol, of Dave and of no user."""
        found = [why_closed(lock, h, account) for account in ("carol-1", "dave-1", "house")]
        words = ("has not", "failed", "was revoked")
        return [None if f is None else next(w for w in words if w in f) for f in found]

    await validate("u_carol", passes=True)
    assert closed() == [None, "has not", "has not"]
    # Another user's failure is theirs: it does not stop Carol.
    await validate("u_dave", passes=False)
    assert closed() == [None, "failed", "has not"]
    # The administrator's outcome counts for everyone, until a user validates again.
    await validate("admin", passes=True)
    assert closed() == [None, None, None]
    await validate("admin", passes=False)
    assert closed() == ["failed"] * 3
    await validate("u_carol", passes=True)
    assert closed() == [None, "failed", "failed"]

    # Only the administrator undoes a revocation.
    lock.revoke(h, 1_765_000_000_001, by="admin")
    await validate("u_carol", passes=True)
    assert closed() == ["was revoked"] * 3
    # One that fails does not undo it, and a creator's own revocation does not replace it.
    await validate("admin", passes=False)
    await validate("u_carol", passes=True)
    assert closed() == ["was revoked"] * 3
    lock.revoke(h, 1_765_000_000_002, by="u_carol")
    assert lock.revoked_by_the_administrator(h)
    await validate("admin", passes=True)
    assert closed() == [None, None, None]
    assert not lock.revoked_by_the_administrator(h)
    lock.close()


async def test_a_validation_counts_for_the_market_it_ran_on(tmp_path: Path) -> None:
    lock = GraduationLock(tmp_path / "oms.sqlite")
    spec = robust_spec()
    h = quant.strategy_hash(spec)
    now = 1_765_000_000_000
    markets = ("BTC-USDT", "ETH-USD", "SOL-USD")

    async def validate(symbol: str | None, *, passes: bool) -> None:
        bars = swing_bars() if passes else swing_bars(seed=3, edge=False)
        record = await lock.graduate(
            spec, bars, source="lake", symbol=symbol, venue=None, timeframe="1d", now=now
        )
        assert (record.status == "PASSED") is passes

    def closed() -> list[str | None]:
        found = [why_closed(lock, h, "house", symbol) for symbol in markets]
        words = ("has not", "failed", "was revoked")
        return [None if f is None else next(w for w in words if w in f) for f in found]

    await validate("BTCUSDT", passes=True)
    assert closed() == [None, "has not", "has not"]
    refusal = str(why_closed(lock, h, "house", "ETH-USD"))
    assert "on ETH-USD" in refusal
    assert "BTC" not in refusal  # whoever sends the order need not be the author
    # The latest one of each market decides for that market.
    await validate("ETHUSDT", passes=True)
    assert closed() == [None, None, "has not"]
    await validate("BTC", passes=False)
    assert closed() == ["failed", None, "has not"]
    # Bars that name no market open none, and a failure on them closes all.
    await validate(None, passes=True)
    assert closed() == ["failed", None, "has not"]
    await validate(None, passes=False)
    assert closed() == ["failed"] * 3
    await validate("BTC", passes=True)
    assert closed() == [None, "failed", "failed"]
    lock.revoke(h, now, by="admin")
    assert closed() == ["was revoked"] * 3
    lock.close()


async def test_a_strategy_without_a_record_is_revoked_by_name(tmp_path: Path) -> None:
    lock = GraduationLock(tmp_path / "oms.sqlite")
    with pytest.raises(KeyError):
        lock.revoke("0" * 64, 5, by="admin")
    record = lock.revoke("0" * 64, 5, by="admin", name="EMA cross")
    assert (record.status, record.strategy_name) == ("REVOKED", "EMA cross")
    assert lock.revoked_by_the_administrator("0" * 64)
    lock.close()


async def test_a_revocation_during_a_validation_wins(tmp_path: Path) -> None:
    lock = GraduationLock(tmp_path / "oms.sqlite")
    spec = robust_spec()
    h = quant.strategy_hash(spec)
    running, go = threading.Event(), threading.Event()

    def held() -> pa.Table:
        running.set()
        assert go.wait(30)
        return swing_bars()

    async def validate(bars: pa.Table | Callable[[], pa.Table]) -> GraduationRecord:
        return await lock.graduate(
            spec,
            bars,
            source="lake",
            symbol="BTCUSDT",
            venue=None,
            timeframe=None,
            now=1_765_000_000_000,
            submitted_by="admin",
        )

    job = asyncio.create_task(validate(held))
    try:
        assert await asyncio.to_thread(running.wait, 30)
        lock.revoke(h, 1_765_000_000_001, by="admin", name="EMA cross")
    finally:
        go.set()
    with pytest.raises(GraduationInputError, match="revoked while"):
        await job
    assert [r.status for r in lock.history(h)] == ["REVOKED"]
    # The next one starts after the revocation, so it counts.
    await validate(swing_bars())
    assert why_closed(lock, h, "house") is None
    lock.close()


async def test_records_without_an_author_count_for_accounts_without_a_user(tmp_path: Path) -> None:
    """Records from before the author was kept, and a server without users."""
    lock = GraduationLock(tmp_path / "oms.sqlite", owner_of=OWNERS.get)
    spec = robust_spec()
    h = quant.strategy_hash(spec)
    now = 1_765_000_000_000
    await lock.graduate(
        spec, swing_bars(), source="lake", symbol="BTCUSDT", venue=None, timeframe=None, now=now
    )
    assert why_closed(lock, h, "house") is None
    assert "has not been validated" in str(why_closed(lock, h, "carol-1"))
    lock.close()


async def test_a_modules_validation_counts_for_everyone(tmp_path: Path) -> None:
    """The marketplace runs it on the server's bars, and followers trade the module."""
    settings = GraduationSettings(validation={"max_trials": 12})
    lock = GraduationLock(tmp_path / "oms.sqlite", settings, owner_of=OWNERS.get)
    module = EMA_MODULE.read_bytes()
    h = sandbox.inspect(module)["module_hash"]
    record = await lock.graduate_module(
        module,
        swing_bars(),
        symbol="BTCUSDT",
        venue=None,
        timeframe=None,
        now=1_765_000_000_000,
        submitted_by="u_carol",
    )
    assert record.status == "PASSED", record.failed
    assert [why_closed(lock, h, a) for a in ("carol-1", "dave-1", "house")] == [None] * 3
    lock.revoke(h, 1_765_000_000_001, by="u_carol")
    assert "was revoked" in str(why_closed(lock, h, "dave-1"))
    lock.close()


async def test_a_validation_has_a_maximum_size(tmp_path: Path) -> None:
    lock = GraduationLock(tmp_path / "oms.sqlite", GraduationSettings(max_bars=1000))
    with pytest.raises(GraduationInputError, match=r"1500 bars.*at most 1000"):
        await lock.graduate(
            robust_spec(),
            swing_bars(),
            source="inline",
            symbol="BTCUSDT",
            venue=None,
            timeframe=None,
            now=1,
        )
    lock.close()


async def test_a_validation_leaves_the_event_loop_free(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lock = GraduationLock(tmp_path / "oms.sqlite")
    threads = []
    hashed = graduation.fingerprint

    def spy(bars: pa.Table) -> str:
        threads.append(threading.current_thread())
        return hashed(bars)

    def load() -> pa.Table:
        threads.append(threading.current_thread())
        return swing_bars()

    monkeypatch.setattr(graduation, "fingerprint", spy)
    await lock.graduate(
        robust_spec(), load, source="lake", symbol="BTCUSDT", venue=None, timeframe=None, now=1
    )
    assert len(threads) == 2
    assert threading.main_thread() not in threads
    lock.close()


async def test_a_user_keeps_a_limited_number_of_records(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(graduation, "MAX_USER_RECORDS", 2)
    lock = GraduationLock(tmp_path / "oms.sqlite", owner_of=OWNERS.get)

    async def validate(by: str, now: int) -> GraduationRecord:
        return await lock.graduate(
            robust_spec(),
            swing_bars(),
            source="lake",
            symbol="BTCUSDT",
            venue=None,
            timeframe=None,
            now=now,
            submitted_by=by,
        )

    for now in (1, 2, 3):
        await validate("admin", now)
        await validate("u_carol", now)
    await validate("u_dave", 4)
    h = quant.strategy_hash(robust_spec())
    kept = [(r.submitted_by, r.created_at) for r in lock.history(h)]
    assert kept == [
        ("u_dave", 4),
        ("u_carol", 3),
        ("admin", 3),
        ("u_carol", 2),
        ("admin", 2),
        ("admin", 1),
    ]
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
        robust_spec(),
        swing_bars(),
        source="inline",
        symbol="BTCUSDT",
        venue=None,
        timeframe=None,
        now=1,
    )
    # An impossible deflated-Sharpe gate from the server fails the same robust strategy.
    assert record.status == "FAILED"
    assert record.failed == ["deflated_sharpe"]
    with pytest.raises(GraduationInputError, match="at least 500"):
        await lock.graduate(
            robust_spec(),
            swing_bars(300),
            source="inline",
            symbol="BTCUSDT",
            venue=None,
            timeframe=None,
            now=2,
        )
    with pytest.raises(GraduationInputError, match="missing"):
        await lock.graduate(
            {"name": "bad", "entry_long": {"gt": ["close", "missing"]}},
            swing_bars(),
            source="inline",
            symbol="BTCUSDT",
            venue=None,
            timeframe=None,
            now=3,
        )
    with pytest.raises(StrategyNotGraduatedError, match="only graduated strategies"):
        lock.require(None, "algo", "SYN-USD", simulated=False, now=4)
    lock.require(None, "algo", "SYN-USD", simulated=True, now=4)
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
    write_lake(lake_path, {"BTCUSDT": swing_bars(), "SYN-USD": swing_bars()})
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

    # Validated on the server's own lake: on another market it opens nothing for this one.
    lake = {"symbol": "SYN-USD", "venue": "synthetic", "timeframe": "1d"}
    other = await http.post("/v1/strategies/graduations", json={"spec": spec, "lake": lake})
    assert other.json()["status"] == "PASSED"
    elsewhere = await http.post("/v1/brackets", json=bracket("a5", "live", h))
    assert elsewhere.status_code == 403
    assert "on BTC-USDT" in elsewhere.json()["detail"]
    lake["symbol"] = "BTCUSDT"
    graduated = await http.post("/v1/strategies/graduations", json={"spec": spec, "lake": lake})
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
    noise: dict[str, Any] = {"spec": spec, "bars": columns(swing_bars(seed=3, edge=False))}
    unnamed = await http.post("/v1/strategies/graduations", json=noise)
    assert unnamed.status_code == 422
    assert "`symbol`" in unnamed.json()["detail"]
    noise["symbol"] = "BTCUSDT"
    failing = await http.post("/v1/strategies/graduations", json=noise)
    assert failing.status_code == 201
    assert failing.json()["status"] == "FAILED"
    assert (await http.post("/v1/brackets", json=bracket("a6", "live", h))).status_code == 403

    history = (await http.get(f"/v1/strategies/graduations/{h}", params={"history": True})).json()
    assert [r["status"] for r in history] == ["FAILED", "PASSED", "PASSED"]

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
    noise["bars"] = columns(swing_bars(100))
    short = await http.post("/v1/strategies/graduations", json=noise)
    assert short.status_code == 422
    assert "at least 250" in short.json()["detail"]


async def test_api_limits_the_size_of_a_validation(
    api: tuple[httpx.AsyncClient, Engine, GraduationLock],
) -> None:
    http, _, lock = api
    lock.settings = replace(lock.settings, max_bars=1000)
    route = "/v1/strategies/graduations"
    series = {"symbol": "SYN-USD", "venue": "synthetic", "timeframe": "1d"}

    async def refusal(**body: Any) -> str:
        r = await http.post(route, json={"spec": robust_spec(), **body})
        assert r.status_code == 422, r.text
        return str(r.json()["detail"])

    assert "at most 1000" in await refusal(bars=columns(swing_bars()), symbol="BTCUSDT")
    whole = await refusal(lake=series)
    assert "1500 bars" in whole
    assert "start_ms" in whole
    assert "no 1h bars of SYN-USD" in await refusal(lake={**series, "timeframe": "1h"})
    recent = {**series, "start_ms": START_MS + 600 * DAY_MS}
    made = await http.post(route, json={"spec": robust_spec(), "lake": recent})
    assert made.status_code == 201, made.text
    assert made.json()["data"]["bars"] == 900


async def test_api_refuses_a_body_beyond_the_limit(
    api: tuple[httpx.AsyncClient, Engine, GraduationLock], monkeypatch: pytest.MonkeyPatch
) -> None:
    http, _, _ = api
    monkeypatch.setattr(auth, "MAX_BODY_BYTES", 10_000)
    route = "/v1/strategies/graduations"
    large = json.dumps({"spec": {"name": "x" * 20_000}}).encode()
    kind = {"Content-Type": "application/json"}

    async def chunks() -> AsyncIterator[bytes]:
        for at in range(0, len(large), 4_000):
            yield large[at : at + 4_000]

    for content in (large, chunks()):
        r = await http.post(route, content=content, headers=kind)
        assert r.status_code == 413, r.text
    assert (await http.post(route, content=b'{"spec": {}}', headers=kind)).status_code == 422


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
            "max_bars": 5000,
            "max_age_days": 30,
            "allow_inline_bars": False,
            "require_strategy_accounts": ["algo"],
            "validation": {"max_trials": 120, "pbo": {"max_pbo": 0.2}},
            "costs": {"*": {"fee_rate": 0.0004}},
        },
    }
    settings = graduation_of(raw)
    assert settings.min_bars == 300
    assert settings.max_bars == 5000
    assert settings.max_age_days == 30
    assert not settings.allow_inline_bars
    assert settings.require_strategy_accounts == {"algo"}
    built = build(raw)
    assert built.engine.graduation is built.graduation
    assert built.identity is not None
    user, _ = built.identity.create("carol", ["carol-1"], now=1)
    assert built.graduation.owner_of("carol-1") == user.user_id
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
        ({"graduation": {"max_bars": 100}}, "max_bars"),
        ({"graduation": {"require_strategy_accounts": "algo"}}, "list"),
    ):
        with pytest.raises(ConfigError, match=message):
            graduation_of(bad)
