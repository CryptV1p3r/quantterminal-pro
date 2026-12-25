"""The creator marketplace and the copy router over a real engine, graduation lock and paper
venues: sandboxed audits with signed badges, metered runs, charges and disputes, the paper to
live pipeline, and copy trading with sizing caps, slippage guards and circuit breakers."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import sqlite3
import threading
from collections.abc import AsyncIterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from typing import Any

import httpx
import pyarrow as pa
import pytest
from test_api import BOOK, TOKEN
from test_graduation import (
    SPEC,
    Clock,
    LiveStandIn,
    columns,
    robust_spec,
    swing_bars,
    write_lake,
)

from quantterminal import quant, sandbox
from quantterminal_oms import copytrade
from quantterminal_oms.api import create_app
from quantterminal_oms.attest import Attestor, verify_envelope
from quantterminal_oms.copytrade import (
    CopyRouter,
    CopySettings,
    copy_order_id,
    copy_qty,
    slippage_bps,
)
from quantterminal_oms.engine import Engine, RetryPolicy
from quantterminal_oms.graduation import GraduationLock, GraduationSettings, periods_per_year
from quantterminal_oms.identity import Identity
from quantterminal_oms.machine import ManagedBracket
from quantterminal_oms.marketplace import Marketplace, MarketplaceSettings
from quantterminal_oms.signals import Verdict
from quantterminal_oms.store import Store
from quantterminal_oms.venues.paper import PaperConfig, PaperVenue

pytestmark = pytest.mark.anyio

ROOT = Path(__file__).resolve().parents[3]
EMA = (ROOT / "fixtures/marketplace/qt_ema_cross.wasm").read_bytes()
ZSCORE = (ROOT / "fixtures/marketplace/qt_zscore.wasm").read_bytes()
ADMIN = {"Authorization": f"Bearer {TOKEN}"}
DAY_MS = 86_400_000
HOUR = 3_600_000
AUDIT = {"symbol": "BTCUSDT", "venue": "synthetic", "timeframe": "1d"}
"""The market of the brackets, under the name that Binance gives it."""


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode()


def dated(bars: pa.Table) -> pa.Table:
    """The bars, moved so that the EMA cross opens its thirteenth position on the first day of
    the clock; five more follow."""
    days = 861
    ts = [t + days * DAY_MS for t in bars.column("ts_open").to_pylist()]
    return bars.set_column(0, "ts_open", pa.array(ts, pa.int64()))


def bars_for(symbol: str, venue: str, timeframe: str, start: int, end: int) -> pa.Table:
    """Trending swings for BTCUSDT, a driftless random walk for NOISE."""
    return dated(swing_bars(edge=symbol != "NOISE"))


BARS = bars_for("BTCUSDT", "", "", 0, 0)
SIGNALS = [t["entry_ts"] for t in sandbox.backtest(EMA, BARS)["trades"]]
"""When the EMA cross goes long; it is never short."""


class Market:
    def __init__(
        self,
        http: httpx.AsyncClient,
        engine: Engine,
        clock: Clock,
        market: Marketplace,
        copier: CopyRouter,
        lock: GraduationLock,
    ) -> None:
        self.http = http
        self.engine = engine
        self.clock = clock
        self.market = market
        self.copier = copier
        self.lock = lock
        self.ids: dict[str, str] = {}

    async def user(self, name: str, accounts: list[str]) -> dict[str, str]:
        r = await self.http.post(
            "/v1/users", json={"name": name, "accounts": accounts}, headers=ADMIN
        )
        assert r.status_code == 201, r.text
        self.ids[name] = r.json()["user"]["user_id"]
        return {"Authorization": f"Bearer {r.json()['token']}"}

    async def book(self, venue: str, bids: list[list[float]], asks: list[list[float]]) -> None:
        r = await self.http.post(
            f"/v1/venues/{venue}/market/BTC-USDT/book",
            json={"bids": bids, "asks": asks},
            headers=ADMIN,
        )
        assert r.status_code == 204
        await self.settle()

    async def trade(self, venue: str, price: float) -> None:
        r = await self.http.post(
            f"/v1/venues/{venue}/market/BTC-USDT/trade",
            json={"price": price, "size": 0.001, "aggressor": "SELL", "ts": self.clock.now},
            headers=ADMIN,
        )
        assert r.status_code == 204
        await self.settle()

    async def listed(self, creator: dict[str, str]) -> tuple[str, str]:
        """A new strategy listing of ``creator``: its id and module hash."""
        r = await self.http.post(
            "/v1/marketplace/listings", json=strategy_listing(), headers=creator
        )
        assert r.status_code == 201, r.text
        return r.json()["listing_id"], r.json()["module_hash"]

    async def copying(self, who: dict[str, str], lid: str, account: str, **settings: Any) -> str:
        """Subscribes ``who`` to a listing and its copies on ``paper``; the subscription's id."""
        r = await self.http.post(f"/v1/marketplace/listings/{lid}/subscribe", headers=who)
        assert r.status_code == 201, r.text
        body = {"listing_id": lid, "account_id": account, "venue": "paper", **settings}
        r = await self.http.post(
            "/v1/copy/subscriptions", json={"follower_equity": 200.0, **body}, headers=who
        )
        assert r.status_code == 201, r.text
        return str(r.json()["sub_id"])

    async def lead(self, order_id: str, module_hash: str, **changes: Any) -> None:
        """The leader's next bracket on ``paper``."""
        r = await self.http.post(
            "/v1/brackets", json=bracket(order_id, "paper", module_hash, **changes), headers=ADMIN
        )
        assert r.status_code == 201, r.text
        await self.settle()

    def next_signal(self) -> None:
        """Moves the clock to the bar in which the strategy opens its next position."""
        self.clock.now = next(s for s in SIGNALS if s > self.clock.now) + HOUR

    async def earn(self, creator: dict[str, str], module_hash: str, name: str = "p") -> None:
        """The paper record a promotion asks for: a win on each of two signals."""
        for n in (1, 2):
            await self.book("paper", BOOK["bids"], BOOK["asks"])
            r = await self.http.post(
                "/v1/brackets", json=bracket(f"{name}{n}", "paper", module_hash), headers=creator
            )
            assert r.status_code == 201, r.text
            await self.book("paper", [[99.5, 5.0]], [[100.0, 5.0]])
            await self.book("paper", [[110.0, 5.0]], [[110.5, 5.0]])
            assert self.engine.get(f"{name}{n}").terminal
            self.next_signal()

    async def copies(self, sub_id: str) -> dict[str, dict[str, Any]]:
        """The copies of a subscription by leader order id."""
        r = await self.http.get(f"/v1/copy/subscriptions/{sub_id}", headers=ADMIN)
        assert r.status_code == 200, r.text
        return {c["leader_order_id"]: c for c in r.json()["copies"]}

    async def settle(self) -> None:
        for _ in range(4):
            for venue in self.engine.venues.values():
                assert isinstance(venue, PaperVenue)
                await venue.idle()
            await self.engine.idle()
            await self.copier.idle()


@pytest.fixture
def unchecked(mk: Market, monkeypatch: pytest.MonkeyPatch) -> None:
    """Every order of the leader is the strategy's: what is tested comes after that."""

    async def signalled(*_: object) -> Verdict:
        return Verdict()

    monkeypatch.setattr(mk.market, "signalled", signalled)


@pytest.fixture
async def mk(tmp_path: Path) -> AsyncIterator[Market]:
    clock = Clock()
    db = tmp_path / "oms.sqlite"
    lake = tmp_path / "lake.duckdb"
    write_lake(lake, {symbol: bars_for(symbol, "", "", 0, 0) for symbol in ("BTCUSDT", "NOISE")})
    lock = GraduationLock(
        db, GraduationSettings(validation={"max_trials": 12}, lake=lake, max_age_days=1_000)
    )
    venues = {
        "paper": PaperVenue({"BTC-USDT": SPEC}, config=PaperConfig(latency_ms=0), clock=clock),
        "live": LiveStandIn(
            {"BTC-USDT": SPEC}, name="live", config=PaperConfig(latency_ms=0), clock=clock
        ),
    }
    engine = Engine(
        Store(db), venues, clock=clock, retry=RetryPolicy(base_s=0.001, max_s=0.01), graduation=lock
    )
    await engine.start()
    identity = Identity(db)
    lock.owner_of = identity.owner_of
    market = Marketplace(
        db,
        engine,
        identity,
        Attestor.from_file(tmp_path / "attest.pem"),
        MarketplaceSettings(min_paper_trades=2, min_paper_days=1.0),
        bars=bars_for,
    )
    copier = CopyRouter(db, engine, market, mark_every_s=None)
    app = create_app(
        engine, token=TOKEN, manage_engine=False, identity=identity, extensions=[market, copier]
    )
    await copier.start()
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://oms") as http:
        yield Market(http, engine, clock, market, copier, lock)
    await copier.stop()
    await engine.stop()


def strategy_listing(**changes: Any) -> dict[str, Any]:
    return {
        "title": "EMA cross, swing filter",
        "description": "Trend follower on daily bars.",
        "module": b64(EMA),
        "pricing": {"model": "performance", "fee_rate": 0.2},
        "audit": AUDIT,
        "leader_account": "lead",
        "leader_equity": 200.0,
        **changes,
    }


def bracket(order_id: str, venue: str, module_hash: str, **changes: Any) -> dict[str, Any]:
    return {
        "order_id": order_id,
        "account_id": "lead",
        "venue": venue,
        "symbol": "BTC-USDT",
        "side": "BUY",
        "entry_type": "LIMIT",
        "entry_price": 100.0,
        "qty": 1.0,
        "take_profit_legs": [{"target_price": 110.0, "qty_fraction": 1.0}],
        "stop_loss_leg": {"stop_price": 95.0},
        "strategy_hash": module_hash,
        **changes,
    }


def test_copy_sizing_and_slippage() -> None:
    s = CopySettings(follower_equity=5_000, max_fraction=0.25, lot=0.01)
    # Proportional to equity, then capped by notional and floored to the lot.
    assert copy_qty(2.0, 10_000, 100.0, s) == 1.0
    assert copy_qty(40.0, 10_000, 100.0, s) == 12.5
    assert copy_qty(0.01, 10_000, 100.0, s) == 0.0
    assert copy_qty(2.0, 10_000, 100.0, s.model_copy(update={"multiplier": 3.0})) == 3.0
    assert copy_qty(2.0, 10_000, 100.0, s.model_copy(update={"max_qty": 0.5})) == 0.5
    assert copy_qty(1.237, 1_000, 100.0, s.model_copy(update={"max_fraction": 5.0})) == 6.18
    # The cap holds at any price, and a size that cannot be worked out is no size.
    assert copy_qty(40.0, 10_000, -100.0, s) == 12.5
    assert copy_qty(40.0, 5e-324, 100.0, s) == 12.5
    assert copy_qty(40.0, 10_000, 0.0, s) == 0.0
    assert copy_qty(40.0, 5e-324, 5e-324, s) == 0.0
    assert slippage_bps("BUY", 100.0, 100.5) == pytest.approx(50.0)
    assert slippage_bps("SELL", 100.0, 100.5) == pytest.approx(-50.0)
    assert slippage_bps("SELL", 100.0, 99.0) == pytest.approx(100.0)


async def test_listings_are_audited_signed_and_never_expose_the_module(mk: Market) -> None:
    carol = await mk.user("carol", ["lead"])
    dave = await mk.user("dave", ["dave-acct"])
    module_hash = hashlib.sha256(EMA).hexdigest()

    r = await mk.http.post("/v1/marketplace/listings", json=strategy_listing(), headers=carol)
    assert r.status_code == 201, r.text
    assert b64(EMA) not in r.text
    listing = r.json()
    assert "module" not in listing
    assert listing["module_hash"] == module_hash == sandbox.inspect(EMA)["module_hash"]
    assert listing["kind"] == "strategy"
    assert listing["creator_name"] == "carol"
    assert listing["stage"] == "validated"
    badge = listing["badge"]
    assert verify_envelope(badge)
    assert verify_envelope(badge, {mk.market.attestor.public_key})
    payload = json.loads(badge["payload"])
    assert payload["module_hash"] == module_hash
    assert payload["listing_id"] == listing["listing_id"]
    assert payload["audit"] == "six-checks"
    assert payload["passed"] is True
    assert set(payload["checks"]) == {
        "walk_forward",
        "pbo",
        "deflated_sharpe",
        "cost_stress",
        "sensitivity",
        "monte_carlo",
    }
    assert all(payload["checks"].values())
    assert payload["data"]["bars"] == 1500
    assert payload["metrics"]["trade_count"] > 0
    # The badge is the server's own six-check run on the same bars and settings.
    report = sandbox.validate(
        EMA,
        BARS,
        mk.lock.validation_config(
            periods_per_year(BARS.column("ts_open").to_pylist()), "synthetic"
        ),
    )
    assert payload["metrics"]["sharpe"] == report["backtest"]["sharpe"]
    stages = (
        await mk.http.get(f"/v1/marketplace/listings/{listing['listing_id']}/stages", headers=dave)
    ).json()
    assert [s["stage"] for s in stages] == ["paper", "validated"]

    # A strategy that fails the checks is listed with a failing badge and stays on paper.
    weak = await mk.http.post(
        "/v1/marketplace/listings",
        json=strategy_listing(audit={**AUDIT, "symbol": "NOISE"}),
        headers=carol,
    )
    assert weak.status_code == 201, weak.text
    assert json.loads(weak.json()["badge"]["payload"])["passed"] is False
    assert weak.json()["stage"] == "paper"
    refused = await mk.http.post(
        f"/v1/marketplace/listings/{weak.json()['listing_id']}/promote", headers=carol
    )
    assert refused.status_code == 422
    assert "validated first" in refused.json()["detail"]

    # Indicators are audited for determinism and repainting.
    ind = await mk.http.post(
        "/v1/marketplace/listings",
        json={
            "title": "Z-score",
            "module": b64(ZSCORE),
            "pricing": {"model": "subscription", "price": 9.0, "period_days": 30},
            "audit": AUDIT,
        },
        headers=dave,
    )
    assert ind.status_code == 201, ind.text
    ind_badge = json.loads(ind.json()["badge"]["payload"])
    assert (ind_badge["audit"], ind_badge["deterministic"], ind_badge["repaints"]) == (
        "indicator",
        True,
        False,
    )
    assert ind.json()["stage"] is None
    assert b64(ZSCORE) not in ind.text

    # Refusals: another user's leader account, mismatched fields, bad bytes, pricing shapes.
    assert (
        await mk.http.post("/v1/marketplace/listings", json=strategy_listing(), headers=dave)
    ).status_code == 403
    for body in (
        strategy_listing(leader_account=None),
        strategy_listing(module=b64(b"\x00asm\x01\x00\x00\x00junk")),
        strategy_listing(module="not base64!"),
        strategy_listing(pricing={"model": "usage", "fee_rate": 0.1}),
        {
            "title": "Z",
            "module": b64(ZSCORE),
            "pricing": {"model": "performance", "fee_rate": 0.1},
            "audit": AUDIT,
        },
    ):
        bad = await mk.http.post("/v1/marketplace/listings", json=body, headers=carol)
        assert bad.status_code == 422, body

    everything = await mk.http.get("/v1/marketplace/listings", headers=dave)
    assert len(everything.json()) == 3
    assert b64(EMA) not in everything.text
    assert b64(ZSCORE) not in everything.text
    strategies = (await mk.http.get("/v1/marketplace/listings?kind=strategy", headers=dave)).json()
    assert {s["kind"] for s in strategies} == {"strategy"}

    # Badges, modules and the stage history are immutable.
    con = mk.market._con
    for sql in (
        "UPDATE mk_badges SET envelope = '{}'",
        "DELETE FROM mk_badges",
        "UPDATE mk_modules SET data = x'00'",
        "UPDATE mk_stages SET stage = 'live'",
    ):
        with pytest.raises(sqlite3.DatabaseError, match=r"immutable|append-only"):
            con.execute(sql)

    # Only the creator delists.
    lid = listing["listing_id"]
    assert (
        await mk.http.post(f"/v1/marketplace/listings/{lid}/delist", headers=dave)
    ).status_code == 403
    gone = await mk.http.post(f"/v1/marketplace/listings/{lid}/delist", headers=carol)
    assert gone.json()["status"] == "delisted"
    assert lid not in {
        x["listing_id"]
        for x in (await mk.http.get("/v1/marketplace/listings", headers=dave)).json()
    }


async def test_users_see_only_the_validations_of_their_own_strategies(mk: Market) -> None:
    carol = await mk.user("carol", ["lead"])
    dave = await mk.user("dave", ["dave-acct"])
    route = "/v1/strategies/graduations"
    spec = robust_spec()
    h = quant.strategy_hash(spec)

    async def hashes(who: dict[str, str]) -> list[str]:
        return [r["strategy_hash"] for r in (await mk.http.get(route, headers=who)).json()]

    made = await mk.http.post(route, json={"spec": spec, "lake": AUDIT}, headers=carol)
    assert made.status_code == 201, made.text
    assert made.json()["spec"] is not None
    assert await hashes(carol) == [h]
    own = (await mk.http.get(f"{route}/{h}", headers=carol)).json()
    assert own["spec"] == made.json()["spec"]
    assert own["report"]["strategy_hash"] == h

    # Another user learns neither that it exists nor what it does; the administrator sees all.
    assert await hashes(dave) == []
    assert (await mk.http.get(f"{route}/{h}", headers=dave)).status_code == 404
    history = f"{route}/{h}?history=true"
    assert (await mk.http.get(history, headers=dave)).status_code == 404
    assert await hashes(ADMIN) == [h]
    assert (await mk.http.get(f"{route}/{h}", headers=ADMIN)).json()["spec"] == own["spec"]

    # Another user's run of the same strategy is theirs: Carol neither sees it nor is stopped.
    noise = {"spec": spec, "lake": {**AUDIT, "symbol": "NOISE"}}
    assert (await mk.http.post(route, json=noise, headers=dave)).json()["status"] == "FAILED"
    assert (await mk.http.get(f"{route}/{h}", headers=dave)).json()["status"] == "FAILED"
    assert (await mk.http.get(f"{route}/{h}", headers=carol)).json() == own
    assert len((await mk.http.get(history, headers=carol)).json()) == 1
    assert len((await mk.http.get(history, headers=ADMIN)).json()) == 2
    for account, who, status in (("lead", carol, 201), ("dave-acct", dave, 403)):
        order = bracket(f"own-{account}", "live", h, account_id=account)
        r = await mk.http.post("/v1/brackets", json=order, headers=who)
        assert r.status_code == status, r.text

    # Of the administrator's run, which counts for everyone, a user sees the outcome.
    failing = columns(swing_bars(seed=3, edge=False))
    made_up = {"spec": spec, "bars": failing, "symbol": "BTCUSDT"}
    assert (await mk.http.post(route, json=made_up, headers=ADMIN)).json()["status"] == "FAILED"
    latest = (await mk.http.get(f"{route}/{h}", headers=carol)).json()
    assert latest["status"] == "FAILED"
    assert latest["failed"]
    hidden = ("data", "spec", "report", "submitted_by")
    assert [latest[name] for name in hidden] == [None] * 4
    listed = (await mk.http.get(history, headers=carol)).json()
    assert [r["status"] for r in listed] == ["FAILED", "PASSED"]
    assert [r["data"] is None for r in listed] == [True, False]
    late = bracket("own-late", "live", h, account_id="lead")
    assert (await mk.http.post("/v1/brackets", json=late, headers=carol)).status_code == 403

    # A module's validation belongs to its creator, also when the administrator started it.
    record = await mk.lock.graduate_module(
        EMA,
        swing_bars(),
        symbol="BTCUSDT",
        venue=None,
        timeframe=None,
        now=5,
        submitted_by=mk.ids["dave"],
    )
    assert await hashes(dave) == [record.strategy_hash, h]
    assert await hashes(carol) == [h]


async def test_only_the_administrator_validates_on_bars_of_their_own(mk: Market) -> None:
    """Bars in a request can be made up, so a user's strategy runs on the server's."""
    carol = await mk.user("carol", ["lead"])
    route = "/v1/strategies/graduations"
    body = {"spec": robust_spec(), "bars": columns(swing_bars()), "symbol": "BTCUSDT"}
    refused = await mk.http.post(route, json=body, headers=carol)
    assert refused.status_code == 403
    assert "`lake`" in refused.json()["detail"]
    assert (await mk.http.get(route, headers=carol)).json() == []
    assert (await mk.http.post(route, json=body, headers=ADMIN)).status_code == 201


async def test_a_suspension_by_the_administrator_is_theirs_to_lift(mk: Market) -> None:
    carol = await mk.user("carol", ["lead", "lead-2"])
    lid, h = await mk.listed(carol)
    graduated = await mk.lock.graduate_module(
        EMA, swing_bars(), symbol="BTCUSDT", venue=None, timeframe=None, now=5, submitted_by="u"
    )
    assert graduated.status == "PASSED", graduated.failed
    listings = "/v1/marketplace/listings"
    suspend = f"{listings}/{lid}/suspend"
    assert (await mk.http.post(suspend, json={"note": "review"}, headers=ADMIN)).status_code == 200
    again = await mk.http.post(
        listings, json=strategy_listing(leader_account="lead-2"), headers=carol
    )
    assert again.status_code == 201, again.text
    promote = f"{listings}/{again.json()['listing_id']}/promote"
    refused = await mk.http.post(promote, headers=carol)
    assert refused.status_code == 422
    assert "the administrator" in refused.json()["detail"]
    # The administrator may; only the paper record is still missing.
    early = await mk.http.post(promote, headers=ADMIN)
    assert "0 paper trades" in early.json()["detail"]
    live = await mk.http.post("/v1/brackets", json=bracket("s1", "live", h), headers=carol)
    assert "was revoked" in live.json()["detail"]


async def test_a_suspension_holds_for_a_strategy_that_never_graduated(mk: Market) -> None:
    """Listing the module again, or suspending the new listing oneself, does not lift it."""
    carol = await mk.user("carol", ["lead"])
    listings = "/v1/marketplace/listings"
    first, h = await mk.listed(carol)
    r = await mk.http.post(f"{listings}/{first}/suspend", json={"note": "review"}, headers=ADMIN)
    assert (r.status_code, r.json()["stage"]) == (200, "suspended")
    second, _ = await mk.listed(carol)
    await mk.earn(carol, h)

    refused = await mk.http.post(f"{listings}/{second}/promote", headers=carol)
    assert refused.status_code == 422, refused.text
    assert "the administrator" in refused.json()["detail"]
    own = await mk.http.post(f"{listings}/{second}/suspend", json={"note": "mine"}, headers=carol)
    assert own.status_code == 200
    third, _ = await mk.listed(carol)
    await mk.earn(carol, h, "q")
    refused = await mk.http.post(f"{listings}/{third}/promote", headers=carol)
    assert refused.status_code == 422, refused.text
    assert "the administrator" in refused.json()["detail"]
    live = await mk.http.post("/v1/brackets", json=bracket("s1", "live", h), headers=carol)
    assert live.status_code == 403
    assert "was revoked" in live.json()["detail"]
    # The administrator lifts it.
    lifted = await mk.http.post(f"{listings}/{third}/promote", headers=ADMIN)
    assert (lifted.status_code, lifted.json()["stage"]) == (200, "live")


@pytest.mark.parametrize(
    ("step", "refusal"), [("paper record", "is suspended"), ("six checks", "revoked while")]
)
async def test_a_suspension_during_a_promotion_wins(
    mk: Market, monkeypatch: pytest.MonkeyPatch, step: str, refusal: str
) -> None:
    carol = await mk.user("carol", ["lead"])
    lid, h = await mk.listed(carol)
    await mk.earn(carol, h)
    if step == "six checks":  # the signals are known by then, so the record reads no bars
        await mk.http.get(f"/v1/marketplace/listings/{lid}/paper", headers=carol)
    running, go = threading.Event(), threading.Event()
    read = mk.market._audit_bars

    def held(*series: Any) -> pa.Table:
        running.set()
        assert go.wait(30)
        return read(*series)

    monkeypatch.setattr(mk.market, "_audit_bars", held)
    listing = f"/v1/marketplace/listings/{lid}"
    promotion = asyncio.create_task(mk.http.post(f"{listing}/promote", headers=carol))
    try:
        assert await asyncio.to_thread(running.wait, 30)
        r = await mk.http.post(f"{listing}/suspend", json={"note": "stop"}, headers=ADMIN)
        assert (r.status_code, r.json()["stage"]) == (200, "suspended")
    finally:
        go.set()
    late = await promotion
    assert late.status_code == 422, late.text
    assert refusal in late.json()["detail"]
    assert mk.market.stage(lid) == "suspended"
    live = await mk.http.post("/v1/brackets", json=bracket("s1", "live", h), headers=carol)
    assert live.status_code == 403
    assert "was revoked" in live.json()["detail"]


async def test_runs_are_metered_and_charges_can_be_disputed(mk: Market) -> None:
    carol = await mk.user("carol", ["lead"])
    dave = await mk.user("dave", ["dave-acct"])
    usage = await mk.http.post(
        "/v1/marketplace/listings",
        json={
            "title": "Z-score",
            "module": b64(ZSCORE),
            "pricing": {"model": "usage", "price_per_run": 0.5},
            "audit": AUDIT,
        },
        headers=carol,
    )
    uid = usage.json()["listing_id"]
    run_body = {**AUDIT, "params": {"period": 20}}
    assert (
        await mk.http.post(f"/v1/marketplace/listings/{uid}/run", json=run_body, headers=dave)
    ).status_code == 403
    sub = await mk.http.post(f"/v1/marketplace/listings/{uid}/subscribe", headers=dave)
    assert sub.status_code == 201
    assert sub.json() == {"listing_id": uid, "active_until": None, "charge_id": None}
    run = await mk.http.post(f"/v1/marketplace/listings/{uid}/run", json=run_body, headers=dave)
    assert run.status_code == 200, run.text
    out = run.json()
    local = sandbox.indicator(ZSCORE, swing_bars(), {"period": 20})
    assert out["fuel"] == local["fuel"]
    assert json.dumps(out["outputs"]) == json.dumps(local["outputs"])
    assert len(out["ts_open"]) == 1500
    # The creator runs their own listing for free.
    own = await mk.http.post(f"/v1/marketplace/listings/{uid}/run", json=run_body, headers=carol)
    assert "charge_id" not in own.json()

    charges = (await mk.http.get("/v1/marketplace/charges", headers=dave)).json()
    assert [(c["kind"], c["amount"], c["charge_id"]) for c in charges] == [
        ("usage", 0.5, out["charge_id"])
    ]
    assert charges[0]["detail"]["fuel"] == out["fuel"]

    # Dispute: the creator rejects, the buyer escalates, the administrator refunds.
    cid = out["charge_id"]
    assert (
        await mk.http.post(
            f"/v1/marketplace/charges/{cid}/dispute", json={"reason": "x"}, headers=carol
        )
    ).status_code == 403
    d = await mk.http.post(
        f"/v1/marketplace/charges/{cid}/dispute",
        json={"reason": "the run used the wrong series"},
        headers=dave,
    )
    assert d.status_code == 201
    did = d.json()["dispute_id"]
    assert d.json()["status"] == "open"
    again = await mk.http.post(
        f"/v1/marketplace/charges/{cid}/dispute", json={"reason": "again"}, headers=dave
    )
    assert again.status_code == 422
    assert (
        await mk.http.post(
            f"/v1/marketplace/disputes/{did}/escalate", json={"note": "early"}, headers=dave
        )
    ).status_code == 422
    assert (
        await mk.http.post(
            f"/v1/marketplace/disputes/{did}/respond", json={"action": "refund"}, headers=dave
        )
    ).status_code == 403
    rejected = await mk.http.post(
        f"/v1/marketplace/disputes/{did}/respond",
        json={"action": "reject", "note": "the run matched the request"},
        headers=carol,
    )
    assert rejected.json()["status"] == "rejected"
    escalated = await mk.http.post(
        f"/v1/marketplace/disputes/{did}/escalate", json={"note": "please review"}, headers=dave
    )
    assert escalated.json()["status"] == "escalated"
    assert (
        await mk.http.post(
            f"/v1/marketplace/disputes/{did}/resolve", json={"outcome": "refund"}, headers=carol
        )
    ).status_code == 403
    resolved = await mk.http.post(
        f"/v1/marketplace/disputes/{did}/resolve",
        json={"outcome": "refund", "note": "refunded"},
        headers=ADMIN,
    )
    assert resolved.json()["status"] == "refunded"
    assert [h["action"] for h in resolved.json()["history"]] == [
        "open",
        "reject",
        "escalate",
        "resolve",
    ]
    charges = (await mk.http.get("/v1/marketplace/charges", headers=dave)).json()
    refund = next(c for c in charges if c["kind"] == "refund")
    assert (refund["amount"], refund["refund_of"]) == (-0.5, cid)
    assert (
        await mk.http.post(
            f"/v1/marketplace/charges/{refund['charge_id']}/dispute",
            json={"reason": "x"},
            headers=dave,
        )
    ).status_code == 422
    assert len((await mk.http.get("/v1/marketplace/disputes", headers=carol)).json()) == 1

    # Subscriptions charge per period and extend from the end of the current one.
    subs = await mk.http.post(
        "/v1/marketplace/listings",
        json={
            "title": "Z-score monthly",
            "module": b64(ZSCORE),
            "pricing": {"model": "subscription", "price": 9.0, "period_days": 30},
            "audit": AUDIT,
        },
        headers=carol,
    )
    sid = subs.json()["listing_id"]
    first = (await mk.http.post(f"/v1/marketplace/listings/{sid}/subscribe", headers=dave)).json()
    second = (await mk.http.post(f"/v1/marketplace/listings/{sid}/subscribe", headers=dave)).json()
    assert second["active_until"] == first["active_until"] + 30 * DAY_MS
    assert (await mk.http.get(f"/v1/marketplace/listings/{sid}", headers=dave)).json()[
        "subscribers"
    ] == 1
    held = (await mk.http.get("/v1/marketplace/entitlements", headers=dave)).json()
    assert sorted((e["listing_id"], e["model"], e["active"]) for e in held) == sorted(
        [(uid, "usage", True), (sid, "subscription", True)]
    )
    assert {e["listing_id"]: e["active_until"] for e in held} == {
        uid: None,
        sid: second["active_until"],
    }
    assert (await mk.http.get("/v1/marketplace/entitlements", headers=carol)).json() == []
    quick = await mk.http.post(
        f"/v1/marketplace/charges/{first['charge_id']}/dispute",
        json={"reason": "double charged"},
        headers=dave,
    )
    refunded = await mk.http.post(
        f"/v1/marketplace/disputes/{quick.json()['dispute_id']}/respond",
        json={"action": "refund"},
        headers=carol,
    )
    assert refunded.json()["status"] == "refunded"
    assert (
        await mk.http.post(
            f"/v1/marketplace/disputes/{quick.json()['dispute_id']}/respond",
            json={"action": "refund"},
            headers=carol,
        )
    ).status_code == 422
    # Disputes close after the window.
    mk.clock.now += 31 * DAY_MS
    late = await mk.http.post(
        f"/v1/marketplace/charges/{second['charge_id']}/dispute",
        json={"reason": "late"},
        headers=dave,
    )
    assert late.status_code == 422
    assert "within 30 days" in late.json()["detail"]

    # Charges are append-only.
    for sql in ("UPDATE mk_charges SET amount = 0", "DELETE FROM mk_charges"):
        with pytest.raises(sqlite3.DatabaseError, match="append-only"):
            mk.market._con.execute(sql)


async def test_paper_to_live_and_copy_trading(mk: Market) -> None:
    carol = await mk.user("carol", ["lead"])
    erin = await mk.user("erin", ["erin-live"])
    frank = await mk.user("frank", ["frank-paper"])
    gina = await mk.user("gina", ["gina-paper"])
    created = await mk.http.post("/v1/marketplace/listings", json=strategy_listing(), headers=carol)
    lid = created.json()["listing_id"]
    h = created.json()["module_hash"]

    early = await mk.http.post(f"/v1/marketplace/listings/{lid}/promote", headers=carol)
    assert early.status_code == 422
    assert "0 paper trades" in early.json()["detail"]
    # Before graduation the strategy cannot trade live.
    assert (
        await mk.http.post("/v1/brackets", json=bracket("x0", "live", h), headers=carol)
    ).status_code == 403

    await mk.earn(carol, h)
    paper = (await mk.http.get(f"/v1/marketplace/listings/{lid}/paper", headers=erin)).json()
    assert paper["trades"] == 2
    trades = [mk.engine.get(f"p{n}").progress for n in (1, 2)]
    assert paper["net_pnl"] == pytest.approx(sum(p.realized_pnl for p in trades))
    assert all(p.realized_pnl > 9.5 and p.fees > 0 for p in trades), trades
    assert paper["days"] >= 1.0
    assert paper["track_record"]["max_drawdown"] == 0.0

    # Followers subscribe in the marketplace, then to the copy router.
    for who in (erin, frank):
        assert (
            await mk.http.post(f"/v1/marketplace/listings/{lid}/subscribe", headers=who)
        ).status_code == 201
    erin_sub = {
        "listing_id": lid,
        "account_id": "erin-live",
        "venue": "live",
        "follower_equity": 200.0,
        "max_fraction": 1.0,
        "max_drawdown": 0.02,
        "on_trip": "flatten",
    }
    not_live = await mk.http.post("/v1/copy/subscriptions", json=erin_sub, headers=erin)
    assert not_live.status_code == 422
    assert "graduated to live" in not_live.json()["detail"]
    assert (
        await mk.http.post(
            "/v1/copy/subscriptions", json={**erin_sub, "account_id": "lead"}, headers=erin
        )
    ).status_code == 403
    unpaid = await mk.http.post(
        "/v1/copy/subscriptions",
        json={**erin_sub, "account_id": "gina-paper", "venue": "paper"},
        headers=gina,
    )
    assert unpaid.status_code == 422
    assert "subscribe to the listing" in unpaid.json()["detail"]
    f = await mk.http.post(
        "/v1/copy/subscriptions",
        json={
            "listing_id": lid,
            "account_id": "frank-paper",
            "venue": "paper",
            "follower_equity": 200.0,
            "max_slippage_bps": 50.0,
        },
        headers=frank,
    )
    assert f.status_code == 201, f.text
    frank_sub = f.json()["sub_id"]

    # Paper -> six checks -> live. The fresh run is held to the budget and the bars of an audit.
    settings = mk.market.settings
    mk.market.settings = replace(settings, max_fuel=1_000_000)
    dear = await mk.http.post(f"/v1/marketplace/listings/{lid}/promote", headers=carol)
    assert dear.status_code == 422
    assert "fuel" in dear.json()["detail"]
    assert mk.lock.deciding(h, None) is None
    mk.market.settings = replace(settings, max_audit_bars=1_400)
    live = await mk.http.post(f"/v1/marketplace/listings/{lid}/promote", headers=carol)
    assert live.status_code == 200, live.text
    assert live.json()["stage"] == "live"
    stages = (await mk.http.get(f"/v1/marketplace/listings/{lid}/stages", headers=erin)).json()
    assert [s["stage"] for s in stages] == ["paper", "validated", "live"]
    assert stages[-1]["evidence"]["paper_trades"] == 2
    record = mk.lock.deciding(h, None)
    assert record is not None
    assert record.status == "PASSED"
    assert record.submitted_by == mk.ids["carol"]
    assert record.data is not None
    assert record.data.bars == 1_400
    e = await mk.http.post("/v1/copy/subscriptions", json=erin_sub, headers=erin)
    assert e.status_code == 201, e.text
    erin_id = e.json()["sub_id"]
    assert (
        await mk.http.get(f"/v1/copy/subscriptions/{erin_id}", headers=frank)
    ).status_code == 404

    # The leader trades live: erin's copy goes out, frank's is refused by the slippage guard.
    await mk.book("live", [[100.0, 5.0]], [[100.5, 5.0]])
    await mk.book("paper", [[102.5, 5.0]], [[103.0, 5.0]])
    r = await mk.http.post(
        "/v1/brackets",
        json=bracket("L1", "live", h, entry_type="MARKET", entry_price=100.5),
        headers=carol,
    )
    assert r.status_code == 201, r.text
    await mk.settle()
    erin_view = (await mk.http.get(f"/v1/copy/subscriptions/{erin_id}", headers=erin)).json()
    [copy_row] = erin_view["copies"]
    assert (copy_row["leader_order_id"], copy_row["status"], copy_row["qty"]) == (
        "L1",
        "placed",
        1.0,
    )
    copy = mk.engine.get(copy_row["copy_order_id"])
    assert copy.order.parent_id == "L1"
    assert copy.order.account_id == "erin-live"
    assert copy.strategy_hash == h
    assert copy.progress.entry_filled == 1.0
    assert [c.take_profit_legs for c in (copy.order,)] == [
        mk.engine.get("L1").order.take_profit_legs
    ]
    frank_view = (await mk.http.get(f"/v1/copy/subscriptions/{frank_sub}", headers=frank)).json()
    [skipped] = frank_view["copies"]
    assert skipped["status"] == "skipped"
    assert skipped["copy_order_id"] is None
    assert "slippage" in skipped["reason"]

    # The price falls 4.5%: erin's 2% drawdown limit trips and flattens her copy only.
    await mk.trade("live", 96.0)
    await mk.copier.check_breakers()
    await mk.settle()
    erin_view = (await mk.http.get(f"/v1/copy/subscriptions/{erin_id}", headers=erin)).json()
    assert erin_view["status"] == "tripped"
    assert "drawdown" in erin_view["trip_reason"]
    assert mk.engine.get(copy_row["copy_order_id"]).terminal
    assert not mk.engine.get("L1").terminal
    events = (await mk.http.get(f"/v1/copy/subscriptions/{erin_id}/events", headers=erin)).json()
    assert [ev["kind"] for ev in events] == ["subscribed", "placed", "tripped"]

    # A tripped subscription copies nothing; frank's copies the next trade and profits.
    mk.next_signal()
    await mk.book("paper", [[100.0, 5.0]], [[100.5, 5.0]])
    r = await mk.http.post(
        "/v1/brackets",
        json=bracket("L2", "live", h, entry_type="MARKET", entry_price=100.5),
        headers=carol,
    )
    assert r.status_code == 201
    await mk.settle()
    erin_view = (await mk.http.get(f"/v1/copy/subscriptions/{erin_id}", headers=erin)).json()
    assert [c["leader_order_id"] for c in erin_view["copies"]] == ["L1"]
    frank_view = (await mk.http.get(f"/v1/copy/subscriptions/{frank_sub}", headers=frank)).json()
    placed = frank_view["copies"][-1]
    assert (placed["leader_order_id"], placed["status"]) == ("L2", "placed")
    assert placed["qty"] == pytest.approx(0.497)  # 25% of 200 at 100.5, floored to the lot
    await mk.book("paper", [[110.0, 5.0]], [[110.5, 5.0]])
    assert mk.engine.get(placed["copy_order_id"]).terminal

    # Performance fees on profit above the high-water mark, once.
    pnl = mk.copier.listing_pnl(lid, mk.ids["frank"])
    assert pnl > 0
    settled = (await mk.http.post(f"/v1/marketplace/listings/{lid}/settle", headers=carol)).json()
    fees = {s["buyer_id"]: s["fee"] for s in settled}
    assert fees[mk.ids["frank"]] == pytest.approx(0.2 * pnl)
    assert fees[mk.ids["erin"]] == 0.0
    again = (await mk.http.post(f"/v1/marketplace/listings/{lid}/settle", headers=carol)).json()
    assert all(s["fee"] == 0.0 for s in again)
    assert (
        await mk.http.post(f"/v1/marketplace/listings/{lid}/settle", headers=frank)
    ).status_code == 403

    # A leader cancel is mirrored on resting copies.
    mk.next_signal()
    r = await mk.http.post(
        "/v1/brackets", json=bracket("L3", "live", h, entry_price=99.0), headers=carol
    )
    assert r.status_code == 201
    await mk.settle()
    resting = (await mk.http.get(f"/v1/copy/subscriptions/{frank_sub}", headers=frank)).json()
    mirror = resting["copies"][-1]
    assert (mirror["leader_order_id"], mirror["status"]) == ("L3", "placed")
    assert not mk.engine.get(mirror["copy_order_id"]).terminal
    assert (await mk.http.post("/v1/brackets/L3/cancel", headers=carol)).status_code == 200
    await mk.settle()
    assert mk.engine.get(mirror["copy_order_id"]).terminal
    assert mk.engine.get(mirror["copy_order_id"]).progress.entry_filled == 0.0

    # Re-arming measures drawdown from the current equity again.
    resumed = await mk.http.post(f"/v1/copy/subscriptions/{erin_id}/resume", headers=erin)
    assert resumed.json()["status"] == "active"
    assert resumed.json()["peak_equity"] == pytest.approx(resumed.json()["equity"])

    # Suspending the listing closes the graduation lock for live brackets.
    suspended = await mk.http.post(
        f"/v1/marketplace/listings/{lid}/suspend", json={"note": "review"}, headers=carol
    )
    assert suspended.json()["stage"] == "suspended"
    refused = await mk.http.post(
        "/v1/brackets", json=bracket("L4", "live", h, entry_price=99.0), headers=carol
    )
    assert refused.status_code == 403
    assert "revoked" in refused.json()["detail"]


async def test_a_copy_sent_just_before_a_crash_still_follows_its_leader(
    mk: Market, monkeypatch: pytest.MonkeyPatch
) -> None:
    carol = await mk.user("carol", ["lead"])
    frank = await mk.user("frank", ["frank-paper"])
    created = await mk.http.post("/v1/marketplace/listings", json=strategy_listing(), headers=carol)
    lid, h = created.json()["listing_id"], created.json()["module_hash"]
    await mk.http.post(f"/v1/marketplace/listings/{lid}/subscribe", headers=frank)
    wanted = {
        "listing_id": lid,
        "account_id": "frank-paper",
        "venue": "paper",
        "follower_equity": 200.0,
    }
    subscribed = await mk.http.post("/v1/copy/subscriptions", json=wanted, headers=frank)
    sub_id = subscribed.json()["sub_id"]
    await mk.book("paper", [[100.5, 5.0]], [[101.0, 5.0]])

    async def stops_after_the_send(*args: Any) -> None:
        await opened(*args)
        with mk.copier._transaction() as con:  # the record never reached the disk
            con.execute("DELETE FROM copy_orders WHERE sub_id = ?", (sub_id,))

    opened = mk.copier._open
    monkeypatch.setattr(mk.copier, "_open", stops_after_the_send)
    await mk.http.post("/v1/brackets", json=bracket("L1", "paper", h), headers=carol)
    await mk.copier.idle()
    copy = mk.engine.get(copy_order_id(sub_id, "L1"))
    assert not copy.terminal
    with mk.copier._transaction() as con:
        con.execute("DELETE FROM copy_orders WHERE sub_id = ?", (sub_id,))

    cancelled = await mk.http.post("/v1/brackets/L1/cancel", headers=carol)
    assert cancelled.status_code == 200, cancelled.text
    await mk.settle()
    view = (await mk.http.get(f"/v1/copy/subscriptions/{sub_id}", headers=frank)).json()
    [row] = view["copies"]
    assert (row["status"], row["copy_order_id"]) == ("placed", copy.order_id)
    assert mk.engine.get(copy.order_id).terminal


async def test_the_breaker_reads_an_ended_copy_from_the_store_once(
    mk: Market, monkeypatch: pytest.MonkeyPatch
) -> None:
    carol = await mk.user("carol", ["lead"])
    frank = await mk.user("frank", ["frank-paper"])
    created = await mk.http.post("/v1/marketplace/listings", json=strategy_listing(), headers=carol)
    lid, h = created.json()["listing_id"], created.json()["module_hash"]
    await mk.http.post(f"/v1/marketplace/listings/{lid}/subscribe", headers=frank)
    wanted = {
        "listing_id": lid,
        "account_id": "frank-paper",
        "venue": "paper",
        "follower_equity": 200.0,
    }
    subscribed = await mk.http.post("/v1/copy/subscriptions", json=wanted, headers=frank)
    sub_id = subscribed.json()["sub_id"]
    for n in range(3):
        await mk.book("paper", BOOK["bids"], BOOK["asks"])
        await mk.http.post("/v1/brackets", json=bracket(f"L{n}", "paper", h), headers=carol)
        await mk.settle()
        await mk.book("paper", [[99.5, 5.0]], [[100.0, 5.0]])
        await mk.book("paper", [[110.0, 5.0]], [[110.5, 5.0]])
        await mk.settle()
        mk.next_signal()
    copies = [mk.engine.get(copy_order_id(sub_id, f"L{n}")) for n in range(3)]
    assert all(c.terminal and c.progress.realized_pnl > 0 for c in copies)
    earned = sum(c.progress.realized_pnl for c in copies)

    loads: list[str] = []
    load = mk.engine.store.load

    def counted(order_id: str) -> ManagedBracket:
        loads.append(order_id)
        return load(order_id)

    monkeypatch.setattr(mk.engine.store, "load", counted)
    mk.copier._ended.clear()
    for _ in range(5):
        await mk.copier.check_breakers()
    assert sorted(loads) == sorted(c.order_id for c in copies)
    view = (await mk.http.get(f"/v1/copy/subscriptions/{sub_id}", headers=frank)).json()
    assert view["equity"] == pytest.approx(200.0 + earned)
    assert view["open_copies"] == 0
    assert mk.copier.listing_pnl(lid, subscribed.json()["follower_id"]) == pytest.approx(earned)


@pytest.mark.parametrize("change", ["accounts", "disabled"])
async def test_a_follower_without_the_account_opens_no_more_copies(mk: Market, change: str) -> None:
    carol = await mk.user("carol", ["lead"])
    frank = await mk.user("frank", ["frank-paper"])
    lid, h = await mk.listed(carol)
    sub = await mk.copying(frank, lid, "frank-paper")
    await mk.book("paper", [[100.5, 5.0]], [[101.0, 5.0]])
    await mk.lead("L1", h)
    resting = mk.engine.get(copy_order_id(sub, "L1"))
    assert not resting.terminal

    route, body = {
        "accounts": ("accounts", {"accounts": []}),
        "disabled": ("disable", {"disabled": True}),
    }[change]
    method = "PUT" if change == "accounts" else "POST"
    r = await mk.http.request(
        method, f"/v1/users/{mk.ids['frank']}/{route}", json=body, headers=ADMIN
    )
    assert r.status_code == 200, r.text
    mk.next_signal()
    await mk.lead("L2", h)
    copies = await mk.copies(sub)
    assert (copies["L2"]["status"], copies["L2"]["copy_order_id"]) == ("skipped", None)
    assert "account" in copies["L2"]["reason"]
    ids = [b.order_id for b in mk.engine.active() if b.order.account_id == "frank-paper"]
    assert ids == [resting.order_id]

    # What is open is still looked after: the leader's cancel reaches the copy.
    assert (await mk.http.post("/v1/brackets/L1/cancel", headers=carol)).status_code == 200
    await mk.settle()
    assert mk.engine.get(resting.order_id).terminal

    # Stopping always works; starting again needs the account, whoever asks.
    copy = f"/v1/copy/subscriptions/{sub}"
    assert (await mk.http.post(f"{copy}/stop", headers=ADMIN)).json()["status"] == "stopped"
    refused = await mk.http.post(f"{copy}/resume", headers=ADMIN)
    assert refused.status_code == 403
    assert (await mk.http.get(copy, headers=ADMIN)).json()["status"] == "stopped"


@pytest.mark.usefixtures("unchecked")
async def test_a_copy_is_sized_at_the_price_it_fills_at(mk: Market) -> None:
    carol = await mk.user("carol", ["lead"])
    frank = await mk.user("frank", ["frank-paper"])
    lid, h = await mk.listed(carol)
    sub = await mk.copying(frank, lid, "frank-paper")
    await mk.book("paper", [[100.0, 50.0]], [[100.5, 50.0]])
    short = {
        "side": "SELL",
        "qty": 10.0,
        "entry_price": 1.0,
        "take_profit_legs": [{"target_price": 0.5, "qty_fraction": 1.0}],
        "stop_loss_leg": {"stop_price": 110.0},
    }
    for order_id, entry_type in (("L1", "MARKET"), ("L2", "LIMIT")):
        await mk.lead(order_id, h, entry_type=entry_type, **short)
        copy = (await mk.copies(sub))[order_id]
        # 25% of 200 at the bid of 100, whatever price the leader wrote down.
        assert (copy["status"], copy["qty"]) == ("placed", 0.5)


@pytest.mark.usefixtures("unchecked")
async def test_the_slippage_guard_also_measures_from_the_market(mk: Market) -> None:
    carol = await mk.user("carol", ["lead"])
    frank = await mk.user("frank", ["frank-paper"])
    lid, h = await mk.listed(carol)
    sub = await mk.copying(frank, lid, "frank-paper", max_fraction=5.0)
    await mk.book("paper", [[100.0, 5.0]], [[100.5, 0.1], [120.0, 50.0]])
    far = {
        "entry_price": 900.0,
        "take_profit_legs": [{"target_price": 1000.0, "qty_fraction": 1.0}],
    }
    await mk.lead("L1", h, entry_type="MARKET", **far)
    await mk.lead("L2", h, entry_type="LIMIT", **far)
    await mk.lead(
        "L3",
        h,
        entry_type="MARKET",
        entry_price=0.0,
        stop_loss_leg={"stop_price": -5.0},
    )
    copies = await mk.copies(sub)
    assert [copies[name]["status"] for name in ("L1", "L2", "L3")] == ["skipped"] * 3
    assert "slippage" in copies["L1"]["reason"]
    assert "slippage" in copies["L2"]["reason"]
    assert "price" in copies["L3"]["reason"]


@pytest.mark.usefixtures("unchecked")
async def test_a_stop_limit_copy_is_measured_at_its_limit(mk: Market) -> None:
    """Its limit, not the trigger, is the worst price it may fill at."""
    carol = await mk.user("carol", ["lead"])
    frank = await mk.user("frank", ["frank-paper"])
    lid, h = await mk.listed(carol)
    sub = await mk.copying(frank, lid, "frank-paper", max_fraction=5.0, max_slippage_bps=50.0)
    await mk.book("paper", [[100.0, 5.0]], [[100.5, 0.1], [120.0, 50.0]])
    wide = {
        "entry_type": "STOP_LIMIT",
        "entry_price": 100.4,
        "take_profit_legs": [{"target_price": 1000.0, "qty_fraction": 1.0}],
    }
    await mk.lead("L1", h, **wide, policy={"entry_limit_price": 900.0})
    await mk.lead("L2", h, **wide, policy={"entry_limit_price": 100.5})
    await mk.lead("L3", h, **wide)
    copies = await mk.copies(sub)
    assert copies["L1"]["status"] == "skipped"
    assert "slippage" in copies["L1"]["reason"]
    assert [copies[name]["status"] for name in ("L2", "L3")] == ["placed"] * 2


@pytest.mark.usefixtures("unchecked")
async def test_a_stop_limit_copy_is_sized_at_its_limit(mk: Market) -> None:
    carol = await mk.user("carol", ["lead"])
    frank = await mk.user("frank", ["frank-paper"])
    lid, h = await mk.listed(carol)
    sub = await mk.copying(frank, lid, "frank-paper", max_fraction=0.5, max_slippage_bps=10_000.0)
    await mk.book("paper", [[100.0, 5.0]], [[100.5, 0.001], [200.0, 50.0]])
    await mk.lead(
        "L1",
        h,
        entry_type="STOP_LIMIT",
        entry_price=101.0,
        take_profit_legs=[{"target_price": 1000.0, "qty_fraction": 1.0}],
        policy={"entry_limit_price": 200.0},
    )
    copy = (await mk.copies(sub))["L1"]
    assert copy["status"] == "placed", copy["reason"]
    assert copy["qty"] == pytest.approx(0.5)  # 200 * 0.5 at a price of 200


INFINITE = float("inf")


async def post_json(
    mk: Market, path: str, body: dict[str, Any], who: dict[str, str]
) -> httpx.Response:
    """Like ``json=body``, but infinite numbers are written out (httpx refuses them)."""
    headers = {**who, "Content-Type": "application/json"}
    return await mk.http.post(path, content=json.dumps(body), headers=headers)


@pytest.mark.parametrize(
    "setting",
    [
        {"follower_equity": INFINITE},
        {"follower_equity": 1e300},
        {"max_qty": INFINITE},
        {"max_qty": 1e300},
        {"lot": 1e-300},
        {"multiplier": float("nan")},
    ],
)
async def test_copy_settings_are_finite_and_bounded(mk: Market, setting: dict[str, float]) -> None:
    creator, frank = await mk.user("carol", ["lead"]), await mk.user("frank", ["frank-paper"])
    lid, _ = await mk.listed(creator)
    r = await mk.http.post(f"/v1/marketplace/listings/{lid}/subscribe", headers=frank)
    assert r.status_code == 201
    body = {"listing_id": lid, "account_id": "frank-paper", "venue": "paper"}
    settings = {"follower_equity": 200.0, **setting}
    r = await post_json(mk, "/v1/copy/subscriptions", {**body, **settings}, frank)
    assert r.status_code == 422
    assert (await mk.http.get("/v1/copy/subscriptions", headers=frank)).json() == []


async def test_listings_take_finite_numbers_only(mk: Market) -> None:
    creator = await mk.user("carol", ["lead"])
    body = strategy_listing(leader_equity=INFINITE)
    r = await post_json(mk, "/v1/marketplace/listings", body, creator)
    assert r.status_code == 422
    assert (await mk.http.get("/v1/marketplace/listings", headers=creator)).json() == []


async def test_audits_and_runs_wait_apart_from_the_orders(mk: Market) -> None:
    """Module work has its own threads, one job per user; the threads that venue calls use
    stay free."""
    carol, dave = await mk.user("carol", ["lead"]), await mk.user("dave", ["lead-2"])
    lid, _ = await mk.listed(carol)
    asyncio.get_running_loop().set_default_executor(ThreadPoolExecutor(max_workers=1))
    started, go = threading.Event(), threading.Event()
    read = mk.market._bars
    assert read is not None

    def slow(*series: Any) -> pa.Table:
        started.set()
        assert go.wait(20)
        return read(*series)

    mk.market._bars = slow
    listings, run = "/v1/marketplace/listings", f"/v1/marketplace/listings/{lid}/run"
    body = strategy_listing(leader_account="lead-2")
    first = asyncio.create_task(mk.http.post(run, json=AUDIT, headers=carol))
    while not started.is_set():
        await asyncio.sleep(0.01)
    try:
        # An order call takes the default threads, as the Hyperliquid venue does.
        assert await asyncio.wait_for(asyncio.to_thread(lambda: "sent"), 5) == "sent"
        for path, content in ((run, AUDIT), (listings, strategy_listing())):
            r = await asyncio.wait_for(mk.http.post(path, json=content, headers=carol), 5)
            assert r.status_code == 429, r.text
        graduation = {"spec": robust_spec(), "lake": AUDIT}
        route = "/v1/strategies/graduations"
        r = await asyncio.wait_for(mk.http.post(route, json=graduation, headers=carol), 5)
        assert r.status_code == 429, r.text
        second = asyncio.create_task(mk.http.post(listings, json=body, headers=dave))
    finally:
        go.set()
    assert (await first).status_code == 200
    assert (await second).status_code == 201
    assert (await mk.http.post(run, json=AUDIT, headers=carol)).status_code == 200


async def test_an_audit_reads_the_latest_bars_up_to_the_limit(mk: Market) -> None:
    carol = await mk.user("carol", ["lead"])
    mk.market.settings = replace(mk.market.settings, max_audit_bars=600)
    lid, _ = await mk.listed(carol)
    shown = (await mk.http.get(f"/v1/marketplace/listings/{lid}", headers=carol)).json()
    data = json.loads(shown["badge"]["payload"])["data"]
    ts = BARS.column("ts_open").to_pylist()
    assert (data["bars"], data["first_ts"], data["last_ts"]) == (600, ts[-600], ts[-1])


async def test_audits_and_runs_have_a_fuel_budget(mk: Market) -> None:
    carol = await mk.user("carol", ["lead"])
    lid, _ = await mk.listed(carol)
    mk.market.settings = replace(mk.market.settings, max_fuel=500_000)
    indicator = {
        "title": "Z-score",
        "module": b64(ZSCORE),
        "pricing": {"model": "free"},
        "audit": AUDIT,
    }
    for path, body in (
        ("/v1/marketplace/listings", strategy_listing()),
        ("/v1/marketplace/listings", indicator),
        (f"/v1/marketplace/listings/{lid}/run", AUDIT),
    ):
        r = await mk.http.post(path, json=body, headers=carol)
        assert r.status_code == 422, r.text
        assert "fuel" in r.json()["detail"]
    assert len((await mk.http.get("/v1/marketplace/listings", headers=carol)).json()) == 1


async def test_one_failing_subscription_does_not_stop_the_others(
    mk: Market, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    creator = await mk.user("carol", ["lead"])
    frank, grace = await mk.user("frank", ["frank-paper"]), await mk.user("grace", ["grace-paper"])
    lid, module_hash = await mk.listed(creator)
    broken = await mk.copying(frank, lid, "frank-paper")
    sound = await mk.copying(grace, lid, "grace-paper", max_drawdown=0.005)
    read = mk.copier.subscription

    def failing(sub_id: str) -> dict[str, Any]:
        if sub_id == broken:
            raise RuntimeError("cannot read this one")
        return read(sub_id)

    monkeypatch.setattr(mk.copier, "subscription", failing)
    await mk.book("paper", [[99.5, 50.0]], [[100.0, 50.0]])
    await mk.lead("l1", module_hash)
    await mk.settle()
    [copy_id] = mk.copier._copy_ids(sound)
    assert mk.engine.get(copy_id).progress.entry_filled > 0
    await mk.trade("paper", 96.0)  # the copy is down 1 % of its equity
    await mk.copier.check_breakers()
    assert read(sound)["status"] == "tripped"
    assert broken in caplog.text


async def test_a_follower_who_stops_while_an_order_is_checked_gets_no_copy(
    mk: Market, monkeypatch: pytest.MonkeyPatch
) -> None:
    carol = await mk.user("carol", ["lead"])
    frank = await mk.user("frank", ["frank-paper"])
    lid, module_hash = await mk.listed(carol)
    sub = await mk.copying(frank, lid, "frank-paper")
    await mk.book("paper", [[99.5, 50.0]], [[100.0, 50.0]])

    async def signalled(*_: object) -> Verdict:
        r = await mk.http.post(f"/v1/copy/subscriptions/{sub}/stop", headers=frank)
        assert r.status_code == 200, r.text
        return Verdict()

    monkeypatch.setattr(mk.market, "signalled", signalled)
    await mk.lead("l1", module_hash)
    await mk.settle()
    assert await mk.copies(sub) == {}
    assert not [b for b in mk.engine.store.brackets("frank-paper")]


async def test_stored_settings_that_no_longer_hold_are_retired(mk: Market) -> None:
    """Subscriptions from before the limits: they stop copying, and can still be read."""
    creator = await mk.user("carol", ["lead"])
    frank = await mk.user("frank", ["frank-paper", "frank-2"])
    lid, module_hash = await mk.listed(creator)
    old, sound = [await mk.copying(frank, lid, a) for a in ("frank-paper", "frank-2")]
    con = mk.copier._con
    con.execute(
        "UPDATE copy_subscriptions SET settings = json_set(settings, '$.follower_equity', NULL),"
        " peak_equity = 9e999 WHERE sub_id = ?",
        (old,),
    )
    con.execute(
        'UPDATE copy_events SET detail = \'{"settings": {"follower_equity": Infinity}}\''
        " WHERE sub_id = ?",
        (old,),
    )

    path = con.execute("PRAGMA database_list").fetchone()[2]
    restarted = CopyRouter(path, mk.engine, mk.market, mark_every_s=None)
    restarted.close()
    subs = await mk.http.get("/v1/copy/subscriptions", headers=frank)
    assert subs.status_code == 200
    views = {s["sub_id"]: s for s in subs.json()}
    assert views[sound]["status"] == "active"
    assert views[old]["status"] == "stopped"
    assert "follower_equity" in views[old]["trip_reason"]
    assert views[old]["peak_equity"] == 0
    events = await mk.http.get(f"/v1/copy/subscriptions/{old}/events", headers=frank)
    assert [e["kind"] for e in events.json()] == ["subscribed", "stopped"]
    r = await mk.http.post(f"/v1/copy/subscriptions/{old}/resume", headers=frank)
    assert r.status_code == 422
    r = await mk.http.post(f"/v1/copy/subscriptions/{old}/stop", headers=frank)
    assert r.status_code == 200

    await mk.book("paper", [[99.5, 50.0]], [[100.0, 50.0]])
    await mk.lead("l1", module_hash)
    assert await mk.copies(old) == {}
    assert (await mk.copies(sound))["l1"]["status"] == "placed"


async def test_only_orders_that_the_strategy_signalled_are_copied(mk: Market) -> None:
    carol = await mk.user("carol", ["lead"])
    frank = await mk.user("frank", ["frank-paper"])
    lid, h = await mk.listed(carol)
    sub = await mk.copying(frank, lid, "frank-paper")
    await mk.book("paper", [[100.5, 50.0]], [[101.0, 50.0]])

    async def copied(order_id: str, **changes: Any) -> str:
        await mk.lead(order_id, h, **changes)
        copy = (await mk.copies(sub))[order_id]
        assert (copy["copy_order_id"] is None) == (copy["status"] == "skipped")
        return str(copy["reason"] or copy["status"])

    short = {
        "side": "SELL",
        "entry_price": 105.0,
        "take_profit_legs": [{"target_price": 90.0, "qty_fraction": 1.0}],
        "stop_loss_leg": {"stop_price": 110.0},
    }
    # The strategy goes long today: one order is its own, unless it never became a position.
    assert "did not signal" in await copied("short", **short)
    assert await copied("first") == "placed"
    assert "one order" in await copied("second")
    await mk.http.post("/v1/brackets/first/cancel", headers=ADMIN)
    await mk.http.post("/v1/brackets/second/cancel", headers=ADMIN)
    await mk.settle()
    assert await copied("again") == "placed"
    # It is still long tomorrow, but opens nothing.
    mk.clock.now += DAY_MS
    assert "did not signal" in await copied("late")
    mk.next_signal()
    assert await copied("next") == "placed"

    # A strategy that was audited on one market says nothing about another.
    r = await mk.http.post(
        "/v1/marketplace/listings",
        json=strategy_listing(audit={**AUDIT, "symbol": "NOISE"}),
        headers=carol,
    )
    elsewhere = await mk.copying(frank, r.json()["listing_id"], "frank-paper")
    mk.next_signal()
    await mk.lead("other", h)
    reason = (await mk.copies(elsewhere))["other"]["reason"]
    assert "another market" in reason


async def test_a_copy_waits_for_the_bar_that_signals_it(
    mk: Market, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The leader sees the close first: the server's own bar comes a moment later."""
    monkeypatch.setattr(copytrade, "RETRY_S", 0.01)
    carol = await mk.user("carol", ["lead"])
    frank = await mk.user("frank", ["frank-paper"])
    lid, h = await mk.listed(carol)
    sub = await mk.copying(frank, lid, "frank-paper")
    await mk.book("paper", [[100.5, 50.0]], [[101.0, 50.0]])
    late = True

    def bars(*_: Any) -> pa.Table:
        closed = sum(t + DAY_MS <= mk.clock.now for t in BARS.column("ts_open").to_pylist())
        return BARS.slice(0, closed - 1 if late else closed)

    monkeypatch.setattr(mk.market, "_bars", bars)
    await mk.lead("L1", h)
    assert await mk.copies(sub) == {}
    late = False
    mk.clock.now += 3_000
    await asyncio.sleep(0.05)
    await mk.settle()
    assert (await mk.copies(sub))["L1"]["status"] == "placed"

    # Bars that never come leave the order out, with the reason.
    late = True
    mk.next_signal()
    await mk.lead("L2", h)
    assert "L2" not in await mk.copies(sub)
    mk.clock.now += 60_000
    await asyncio.sleep(0.05)
    await mk.settle()
    copy = (await mk.copies(sub))["L2"]
    assert copy["status"] == "skipped"
    assert "no bars" in copy["reason"]


async def test_the_paper_record_holds_what_the_strategy_signalled(mk: Market) -> None:
    carol = await mk.user("carol", ["lead"])
    # The equity that the creator declares for sizing says nothing about the results.
    r = await mk.http.post(
        "/v1/marketplace/listings", json=strategy_listing(leader_equity=1e9), headers=carol
    )
    lid, h = r.json()["listing_id"], r.json()["module_hash"]

    async def record() -> dict[str, Any]:
        r = await mk.http.get(f"/v1/marketplace/listings/{lid}/paper", headers=carol)
        assert r.status_code == 200, r.text
        return dict(r.json())

    async def trade(order_id: str, close: float | None, qty: float = 1.0) -> None:
        await mk.book("paper", [[99.5, 50.0]], [[100.0, 50.0]])
        await mk.lead(order_id, h, qty=qty, stop_loss_leg={"stop_price": 50.0})
        if close is not None:
            await mk.book("paper", [[close, 50.0]], [[close + 0.5, 50.0]])
            await mk.http.post(f"/v1/brackets/{order_id}/flatten", headers=ADMIN)
            await mk.settle()
            assert mk.engine.get(order_id).terminal

    empty = await record()
    assert (empty["trades"], empty["days"], empty["track_record"]) == (0, 0.0, None)
    await trade("win", 105.0, qty=10.0)
    # Orders by hand carry the hash too, and count for nothing.
    for n in range(3):
        await trade(f"hand{n}", 109.0)
    mk.next_signal()
    await trade("loss", 80.0)
    counted = await record()
    assert (counted["trades"], counted["left_out"]) == (2, 3)
    assert counted["net_pnl"] == pytest.approx(
        sum(mk.engine.get(name).progress.realized_pnl for name in ("win", "loss"))
    )
    assert counted["net_pnl"] > 0
    # Each trade counts by its return on the amount traded: +5 %, then -20 %.
    assert counted["total_return"] == pytest.approx(1.05 * 0.8 - 1.0, abs=0.005)
    assert counted["max_drawdown"] == pytest.approx(0.2, abs=0.005)
    assert counted["track_record"]["max_drawdown"] == pytest.approx(counted["max_drawdown"])
    listing = f"/v1/marketplace/listings/{lid}"
    refused = await mk.http.post(f"{listing}/promote", headers=carol)
    assert refused.status_code == 422
    assert "not profitable" in refused.json()["detail"]

    # A position that is still open counts at its last price.
    mk.next_signal()
    await trade("open", None)
    await mk.trade("paper", 60.0)
    assert not mk.engine.get("open").terminal
    marked = await record()
    assert (marked["trades"], marked["open"]) == (2, 1)
    assert marked["days"] == counted["days"]
    assert marked["max_drawdown"] == pytest.approx(1.0 - 0.8 * 0.6, abs=0.005)
    assert marked["net_pnl"] == pytest.approx(counted["net_pnl"] - 40.0, abs=0.5)


async def test_a_paper_record_that_lost_everything_ends(mk: Market) -> None:
    """A price may fall below zero, and the return of a trade below -100 %."""
    carol = await mk.user("carol", ["lead"])
    lid, h = await mk.listed(carol)
    await mk.book("paper", [[0.5, 50.0]], [[1.0, 50.0]])
    low = {
        "entry_price": 1.0,
        "take_profit_legs": [{"target_price": 3.0, "qty_fraction": 1.0}],
        "stop_loss_leg": {"stop_price": -50.0},
    }
    await mk.lead("down", h, **low)
    await mk.book("paper", [[-5.0, 50.0]], [[-4.5, 50.0]])
    await mk.http.post("/v1/brackets/down/flatten", headers=ADMIN)
    await mk.settle()
    assert mk.engine.get("down").terminal
    r = await mk.http.get(f"/v1/marketplace/listings/{lid}/paper", headers=carol)
    record = r.json()
    assert (record["trades"], record["total_return"], record["max_drawdown"]) == (1, -1.0, 1.0)
    assert record["track_record"] is None


def monthly(**changes: Any) -> dict[str, Any]:
    """An indicator listing that costs 9 USD for 30 days."""
    return {
        "title": "Z-score monthly",
        "module": b64(ZSCORE),
        "pricing": {"model": "subscription", "price": 9.0, "period_days": 30},
        "audit": AUDIT,
        **changes,
    }


async def refund(
    mk: Market, charge_id: str, buyer: dict[str, str], creator: dict[str, str]
) -> None:
    """A charge that its buyer disputes and the creator pays back."""
    opened = await mk.http.post(
        f"/v1/marketplace/charges/{charge_id}/dispute", json={"reason": "x"}, headers=buyer
    )
    assert opened.status_code == 201, opened.text
    done = await mk.http.post(
        f"/v1/marketplace/disputes/{opened.json()['dispute_id']}/respond",
        json={"action": "refund"},
        headers=creator,
    )
    assert done.json()["status"] == "refunded"


async def test_a_creator_has_a_limited_number_of_listings(mk: Market) -> None:
    carol, dave = await mk.user("carol", ["lead"]), await mk.user("dave", [])
    mk.market.settings = replace(mk.market.settings, max_listings=2)
    lid, _ = await mk.listed(carol)
    path = "/v1/marketplace/listings"
    assert (await mk.http.post(path, json=monthly(), headers=carol)).status_code == 201
    # A listing that was taken down still keeps its module.
    assert (await mk.http.post(f"{path}/{lid}/delist", headers=carol)).status_code == 200
    refused = await mk.http.post(path, json=monthly(), headers=carol)
    assert refused.status_code == 422
    assert "2 listings" in refused.json()["detail"]
    assert (await mk.http.post(path, json=monthly(), headers=dave)).status_code == 201
    long = await mk.http.post(path, json=monthly(module="A" * (6 << 20)), headers=dave)
    assert long.status_code == 422
    assert "at most" in long.text


async def test_the_list_of_listings_comes_in_pages(mk: Market) -> None:
    carol = await mk.user("carol", ["lead"])
    path = "/v1/marketplace/listings"
    made = []
    for n in range(3):
        mk.clock.now += 1
        r = await mk.http.post(path, json=monthly(title=f"n{n}"), headers=carol)
        made.append(r.json()["listing_id"])
    first = (await mk.http.get(path, params={"limit": 2}, headers=carol)).json()
    rest = (await mk.http.get(path, params={"limit": 2, "offset": 2}, headers=carol)).json()
    assert [x["listing_id"] for x in first + rest] == made[::-1]


async def test_a_refund_takes_its_period_back(mk: Market) -> None:
    carol, dave = await mk.user("carol", ["lead"]), await mk.user("dave", [])
    listed = await mk.http.post("/v1/marketplace/listings", json=monthly(), headers=carol)
    path = f"/v1/marketplace/listings/{listed.json()['listing_id']}"

    async def subscribe() -> dict[str, Any]:
        r = await mk.http.post(f"{path}/subscribe", headers=dave)
        assert r.status_code == 201, r.text
        body: dict[str, Any] = r.json()
        return body

    async def until() -> int:
        [held] = (await mk.http.get("/v1/marketplace/entitlements", headers=dave)).json()
        return int(held["active_until"])

    first, second = await subscribe(), await subscribe()
    start = first["active_until"] - 30 * DAY_MS
    mk.clock.now = start + 10 * DAY_MS
    # A third of the first period is used up; the rest of it goes, the second month stays.
    await refund(mk, first["charge_id"], dave, carol)
    assert await until() == pytest.approx(start + 40 * DAY_MS, abs=100)
    await refund(mk, second["charge_id"], dave, carol)
    assert await until() <= mk.clock.now
    run = await mk.http.post(f"{path}/run", json=AUDIT, headers=dave)
    assert run.status_code == 403

    # A period from before a new start has nothing to do with it.
    third = await subscribe()
    assert (await mk.http.post(f"{path}/unsubscribe", headers=dave)).status_code == 204
    mk.clock.now += DAY_MS
    fourth = await subscribe()
    await refund(mk, third["charge_id"], dave, carol)
    assert await until() == fourth["active_until"]


async def test_a_creator_does_not_suspend_the_strategy_of_another(mk: Market) -> None:
    carol, dave = await mk.user("carol", ["lead"]), await mk.user("dave", ["lead-2"])
    lid, h = await mk.listed(carol)
    r = await mk.http.post(
        "/v1/marketplace/listings", json=strategy_listing(leader_account="lead-2"), headers=dave
    )
    twin = r.json()["listing_id"]
    await mk.earn(carol, h)
    live = await mk.http.post(f"/v1/marketplace/listings/{lid}/promote", headers=carol)
    assert live.status_code == 200, live.text

    async def suspend(listing_id: str, who: dict[str, str]) -> None:
        path = f"/v1/marketplace/listings/{listing_id}/suspend"
        r = await mk.http.post(path, json={"note": ""}, headers=who)
        assert r.json()["stage"] == "suspended", r.text

    async def trades(order_id: str) -> int:
        body = bracket(order_id, "live", h, entry_price=99.0)
        return (await mk.http.post("/v1/brackets", json=body, headers=carol)).status_code

    await suspend(twin, dave)
    assert await trades("l1") == 201
    await suspend(twin, ADMIN)  # the administrator's word is about the strategy
    assert await trades("l2") == 403


async def test_a_follower_copies_a_listing_once_per_account(
    mk: Market, monkeypatch: pytest.MonkeyPatch
) -> None:
    carol = await mk.user("carol", ["lead"])
    frank = await mk.user("frank", ["frank-1", "frank-2", "frank-3"])
    lid, _ = await mk.listed(carol)
    first = await mk.copying(frank, lid, "frank-1")
    path = "/v1/copy/subscriptions"
    body = {"listing_id": lid, "venue": "paper", "follower_equity": 200.0}
    twice = await mk.http.post(path, json={**body, "account_id": "frank-1"}, headers=frank)
    assert twice.status_code == 422
    assert first in twice.json()["detail"]
    monkeypatch.setattr(copytrade, "MAX_ACTIVE", 2)
    r = await mk.http.post(path, json={**body, "account_id": "frank-2"}, headers=frank)
    assert r.status_code == 201, r.text
    many = await mk.http.post(path, json={**body, "account_id": "frank-3"}, headers=frank)
    assert many.status_code == 422
    assert "2 active" in many.json()["detail"]

    # Stopping one makes room, and it does not come back beside its successor.
    assert (await mk.http.post(f"{path}/{first}/stop", headers=frank)).status_code == 200
    again = await mk.http.post(path, json={**body, "account_id": "frank-1"}, headers=frank)
    assert again.status_code == 201, again.text
    back = await mk.http.post(f"{path}/{first}/resume", headers=frank)
    assert back.status_code == 422
    assert again.json()["sub_id"] in back.json()["detail"]


@pytest.mark.usefixtures("unchecked")
@pytest.mark.parametrize("moment", ["preview", "submit"])
@pytest.mark.parametrize("filled", [False, True])
async def test_a_follower_who_stops_while_a_copy_goes_out_keeps_no_position(
    mk: Market, monkeypatch: pytest.MonkeyPatch, moment: str, filled: bool
) -> None:
    carol, frank = await mk.user("carol", ["lead"]), await mk.user("frank", ["frank-paper"])
    lid, module_hash = await mk.listed(carol)
    sub = await mk.copying(frank, lid, "frank-paper")
    await mk.book("paper", [[99.5, 50.0]], [[100.0 if filled else 101.0, 50.0]])
    call = getattr(mk.engine, moment)

    async def stopping(*args: Any, **kwargs: Any) -> Any:
        account = args[1].account_id if moment == "preview" else args[0].account_id
        result = await call(*args, **kwargs)
        if account == "frank-paper":
            await mk.engine.idle()
            r = await mk.http.post(f"/v1/copy/subscriptions/{sub}/stop", headers=frank)
            assert r.status_code == 200, r.text
        return result

    monkeypatch.setattr(mk.engine, moment, stopping)
    await mk.lead("l1", module_hash)
    await mk.settle()
    sent = mk.engine.store.brackets("frank-paper")
    if moment == "preview":
        assert sent == []
        return
    [copy] = [mk.engine.get(b.order_id) for b in sent]
    assert copy.terminal
    assert copy.progress.position == 0
    assert (copy.progress.entry_filled > 0) == filled
    assert not mk.engine.get("l1").terminal
