"""The creator marketplace and the copy router over a real engine, graduation lock and paper
venues: sandboxed audits with signed badges, metered runs, charges and disputes, the paper to
live pipeline, and copy trading with sizing caps, slippage guards and circuit breakers."""

from __future__ import annotations

import base64
import hashlib
import json
import sqlite3
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import httpx
import pyarrow as pa
import pytest
from test_api import BOOK, TOKEN
from test_graduation import SPEC, Clock, LiveStandIn, swing_bars

from quantterminal import sandbox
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
from quantterminal_oms.store import Store
from quantterminal_oms.venues.paper import PaperConfig, PaperVenue

pytestmark = pytest.mark.anyio

ROOT = Path(__file__).resolve().parents[3]
EMA = (ROOT / "fixtures/marketplace/qt_ema_cross.wasm").read_bytes()
ZSCORE = (ROOT / "fixtures/marketplace/qt_zscore.wasm").read_bytes()
ADMIN = {"Authorization": f"Bearer {TOKEN}"}
DAY_MS = 86_400_000
AUDIT = {"symbol": "SYN-USD", "venue": "synthetic", "timeframe": "1d"}


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode()


def bars_for(symbol: str, venue: str, timeframe: str, start: int, end: int) -> pa.Table:
    """Trending swings for SYN-USD, a driftless random walk for NOISE."""
    return swing_bars(edge=symbol != "NOISE")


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

    async def settle(self) -> None:
        for _ in range(4):
            for venue in self.engine.venues.values():
                assert isinstance(venue, PaperVenue)
                await venue.idle()
            await self.engine.idle()
            await self.copier.idle()


@pytest.fixture
async def mk(tmp_path: Path) -> AsyncIterator[Market]:
    clock = Clock()
    db = tmp_path / "oms.sqlite"
    lock = GraduationLock(db, GraduationSettings(validation={"max_trials": 12}))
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
        swing_bars(),
        mk.lock.validation_config(
            periods_per_year(swing_bars().column("ts_open").to_pylist()), "synthetic"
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

    # Two winning paper trades a couple of days apart.
    for n in (1, 2):
        await mk.book("paper", BOOK["bids"], BOOK["asks"])
        r = await mk.http.post("/v1/brackets", json=bracket(f"p{n}", "paper", h), headers=carol)
        assert r.status_code == 201, r.text
        await mk.book("paper", [[99.5, 5.0]], [[100.0, 5.0]])
        await mk.book("paper", [[110.0, 5.0]], [[110.5, 5.0]])
        assert mk.engine.get(f"p{n}").terminal
        mk.clock.now += DAY_MS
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

    # Paper -> six checks -> live.
    live = await mk.http.post(f"/v1/marketplace/listings/{lid}/promote", headers=carol)
    assert live.status_code == 200, live.text
    assert live.json()["stage"] == "live"
    stages = (await mk.http.get(f"/v1/marketplace/listings/{lid}/stages", headers=erin)).json()
    assert [s["stage"] for s in stages] == ["paper", "validated", "live"]
    assert stages[-1]["evidence"]["paper_trades"] == 2
    record = mk.lock.latest(h)
    assert record is not None
    assert record.status == "PASSED"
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
