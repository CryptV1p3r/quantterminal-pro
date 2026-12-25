"""The accountability ledger over a real engine and paper venue: calls published from
brackets, resolved from their fills, screened, and kept in a signed, append-only chain."""

from __future__ import annotations

import json
import sqlite3
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import httpx
import pytest
from test_api import BOOK, BRACKET, TOKEN, make_engine, settle

from quantterminal import VerifiedSignal
from quantterminal_oms.api import create_app
from quantterminal_oms.attest import Attestor, verify
from quantterminal_oms.domain import CancelRequested, StopMoveRequested
from quantterminal_oms.engine import Engine
from quantterminal_oms.identity import ADMIN_ID, Identity, Principal
from quantterminal_oms.ledger import (
    LedgerSettings,
    PublicationError,
    PublishIn,
    SignalLedger,
    realized_r,
)
from quantterminal_oms.venues.paper import PaperVenue

pytestmark = pytest.mark.anyio

ADMIN = {"Authorization": f"Bearer {TOKEN}"}
PUMP = (
    "GUARANTEED 100X MOON!!! 🚀🚀🚀 buy now before it is too late, "
    "join my telegram for VIP signals!!!"
)


class Desk:
    def __init__(
        self, http: httpx.AsyncClient, engine: Engine, paper: PaperVenue, ledger: SignalLedger
    ) -> None:
        self.http = http
        self.engine = engine
        self.paper = paper
        self.ledger = ledger
        self.tokens: dict[str, str] = {}
        self.ids: dict[str, str] = {}

    async def user(self, name: str, accounts: list[str]) -> dict[str, str]:
        r = await self.http.post(
            "/v1/users", json={"name": name, "accounts": accounts}, headers=ADMIN
        )
        body = r.json()
        self.tokens[name] = body["token"]
        self.ids[name] = body["user"]["user_id"]
        return {"Authorization": f"Bearer {body['token']}"}

    async def book(self, bids: list[list[float]], asks: list[list[float]]) -> None:
        r = await self.http.post(
            "/v1/venues/paper/market/BTC-USDT/book",
            json={"bids": bids, "asks": asks},
            headers=ADMIN,
        )
        assert r.status_code == 204
        await settle(self.engine, self.paper)


@pytest.fixture
async def desk(tmp_path: Path) -> AsyncIterator[Desk]:
    engine, paper = make_engine(tmp_path)
    await engine.start()
    identity = Identity(tmp_path / "oms.sqlite")
    ledger = SignalLedger(
        tmp_path / "oms.sqlite",
        engine,
        identity,
        Attestor.from_file(tmp_path / "attest.pem"),
        LedgerSettings(max_fill_age_s=60),
    )
    app = create_app(
        engine, token=TOKEN, manage_engine=False, identity=identity, extensions=[ledger]
    )
    await ledger.start()
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://oms") as http:
        yield Desk(http, engine, paper, ledger)
    await ledger.stop()
    await engine.stop()


def bracket(order_id: str, **changes: Any) -> dict[str, Any]:
    return {**BRACKET, "order_id": order_id, **changes}


async def test_a_call_is_published_from_its_bracket_and_resolved_by_it(desk: Desk) -> None:
    alice = await desk.user("alice", ["acct"])
    bob = await desk.user("bob", ["bob-paper"])
    await desk.book(BOOK["bids"], BOOK["asks"])
    assert (
        await desk.http.post("/v1/brackets", json=bracket("b1"), headers=alice)
    ).status_code == 201
    thesis = {"order_id": "b1", "text": "Reclaim of the weekly open; invalid under 95."}
    assert (await desk.http.post("/v1/social/signals", json=thesis, headers=bob)).status_code == 403
    r = await desk.http.post("/v1/social/signals", json=thesis, headers=alice)
    assert r.status_code == 201, r.text
    call = r.json()
    signal = VerifiedSignal.model_validate(call["signal"])
    assert signal.issues() == []
    assert signal.author_id == desk.ids["alice"]
    assert signal.direction == "LONG"
    assert (signal.entry_price, signal.stop_price, signal.target_price) == (100.0, 95.0, 115.0)
    assert signal.linked_execution_id == "b1"
    assert signal.reputation_score == 50.0
    assert signal.resolution_ts is None
    assert call["execution"]["simulated"] is True
    assert call["screen"]["verdict"] == "publish"
    # Its readers saw this entry, so it stays there.
    held = await desk.http.patch("/v1/brackets/b1/entry", json={"entry_price": 99.0}, headers=alice)
    assert held.status_code == 422
    assert "published call" in held.json()["detail"]
    # One call per ticket.
    again = await desk.http.post("/v1/social/signals", json=thesis, headers=alice)
    assert again.status_code == 422
    assert "already backs" in again.json()["detail"]

    # The entry fills, the first target is hit, then the second.
    await desk.book([[99.5, 5.0]], [[100.0, 5.0]])
    await desk.book([[110.0, 5.0]], [[110.5, 5.0]])
    await desk.book([[120.0, 5.0]], [[120.5, 5.0]])
    b = desk.engine.get("b1")
    assert b.terminal
    resolved = (await desk.http.get(f"/v1/social/signals/{signal.signal_id}", headers=bob)).json()
    r_multiple = resolved["signal"]["realized_r_multiple"]
    entry_avg = b.progress.entry_avg
    assert entry_avg is not None
    expected = b.progress.realized_pnl / (
        b.progress.entry_filled * abs(entry_avg - b.progress.initial_stop)
    )
    assert r_multiple == pytest.approx(expected, rel=1e-12)
    assert r_multiple == pytest.approx(3.0, abs=0.05)  # +5 and +10 on a 5-point risk, less fees
    assert r_multiple == realized_r(b, 100.0, 95.0)
    assert resolved["signal"]["resolution_ts"] >= signal.entry_ts
    assert VerifiedSignal.model_validate(resolved["signal"]).issues() == []
    author = (await desk.http.get(f"/v1/social/authors/{desk.ids['alice']}", headers=bob)).json()
    assert author["calls"] == 1
    assert author["score"] > 50.0
    assert resolved["resolution"]["reputation_score"] == pytest.approx(author["score"], abs=1e-6)
    board = (await desk.http.get("/v1/social/leaderboard", headers=bob)).json()
    assert [a["author_name"] for a in board] == ["alice"]


async def test_a_call_shows_the_stop_in_force_and_is_measured_from_it(desk: Desk) -> None:
    alice = await desk.user("alice", ["acct"])
    await desk.book(BOOK["bids"], BOOK["asks"])
    await desk.http.post("/v1/brackets", json=bracket("w1"), headers=alice)
    moved = await desk.http.patch("/v1/brackets/w1/stop", json={"stop_price": 50.0}, headers=alice)
    assert moved.status_code == 200, moved.text
    r = await desk.http.post(
        "/v1/social/signals", json={"order_id": "w1", "text": "Swing long."}, headers=alice
    )
    assert r.status_code == 201, r.text
    assert r.json()["signal"]["stop_price"] == 50.0
    await desk.book([[99.5, 5.0]], [[100.0, 5.0]])
    await desk.book([[120.0, 5.0]], [[120.5, 5.0]])
    b = desk.engine.get("w1")
    assert b.terminal
    signal = desk.ledger.signal(r.json()["signal"]["signal_id"])["signal"]
    # +10 and +20 on halves of the position, on a risk of 50 points.
    assert signal["realized_r_multiple"] == pytest.approx(b.progress.realized_pnl / 50.0)
    assert signal["realized_r_multiple"] == pytest.approx(0.3, abs=0.02)


async def test_the_stop_of_a_published_call_only_gets_nearer(desk: Desk) -> None:
    alice = await desk.user("alice", ["acct"])
    await desk.book(BOOK["bids"], BOOK["asks"])
    await desk.http.post("/v1/brackets", json=bracket("n1"), headers=alice)
    r = await desk.http.post(
        "/v1/social/signals", json={"order_id": "n1", "text": "Bid at 100."}, headers=alice
    )
    assert r.json()["signal"]["stop_price"] == 95.0

    async def move(price: float) -> httpx.Response:
        return await desk.http.patch(
            "/v1/brackets/n1/stop", json={"stop_price": price}, headers=alice
        )

    for filled in (False, True):
        if filled:
            await desk.book([[99.5, 5.0]], [[100.0, 5.0]])
            assert desk.engine.get("n1").progress.entry_filled > 0
        assert (await move(97.0)).status_code == 200
        wider = await move(94.0)
        assert wider.status_code == 422, wider.text
        assert "published call" in wider.json()["detail"]
        assert desk.engine.get("n1").order.stop_loss_leg.stop_price == 97.0
        assert (await move(95.0)).status_code == 200  # where its readers saw it


async def test_a_stop_moved_after_the_fill_does_not_shrink_the_risk(desk: Desk) -> None:
    alice = await desk.user("alice", ["acct"])
    await desk.book([[99.5, 5.0]], [[100.0, 5.0]])
    await desk.http.post("/v1/brackets", json=bracket("s1"), headers=alice)
    await settle(desk.engine, desk.paper)
    assert desk.engine.get("s1").progress.entry_filled > 0
    moved = await desk.http.patch("/v1/brackets/s1/stop", json={"stop_price": 99.0}, headers=alice)
    assert moved.status_code == 200, moved.text
    r = await desk.http.post(
        "/v1/social/signals", json={"order_id": "s1", "text": "Long."}, headers=alice
    )
    assert r.json()["signal"]["stop_price"] == 95.0


async def test_a_bracket_that_changes_during_the_screen_is_not_published(desk: Desk) -> None:
    await desk.book(BOOK["bids"], BOOK["asks"])
    await desk.http.post("/v1/brackets", json=bracket("d1"), headers=ADMIN)
    admin = Principal(ADMIN_ID, "admin", admin=True, accounts=frozenset())
    draft = desk.ledger.draft(admin, PublishIn(order_id="d1", text="Bid at 100."))
    moved = StopMoveRequested(ts=desk.engine.clock(), order_id="d1", stop_price=50.0)
    await desk.engine.request(moved)
    with pytest.raises(PublicationError, match="changed"):
        desk.ledger.record(draft)
    assert desk.ledger.feed() == []


async def test_hindsight_is_refused(desk: Desk) -> None:
    alice = await desk.user("alice", ["acct"])
    await desk.book([[99.5, 5.0]], [[100.0, 5.0]])
    await desk.http.post("/v1/brackets", json=bracket("late"), headers=alice)
    await settle(desk.engine, desk.paper)
    assert desk.engine.get("late").progress.entry_filled > 0
    desk.engine.clock.now += 61_000  # type: ignore[attr-defined]
    r = await desk.http.post(
        "/v1/social/signals", json={"order_id": "late", "text": "Called it"}, headers=alice
    )
    assert r.status_code == 422
    assert "hindsight" in r.json()["detail"]
    # Closed brackets can never back a call either.
    await desk.http.post("/v1/brackets/late/flatten", headers=alice)
    await desk.book([[99.0, 5.0]], [[99.5, 5.0]])
    r = await desk.http.post(
        "/v1/social/signals", json={"order_id": "late", "text": "Called it"}, headers=alice
    )
    assert r.status_code == 422


async def test_an_unfilled_cancel_resolves_at_zero(desk: Desk) -> None:
    alice = await desk.user("alice", ["acct"])
    await desk.book(BOOK["bids"], BOOK["asks"])
    await desk.http.post("/v1/brackets", json=bracket("c1"), headers=alice)
    r = await desk.http.post(
        "/v1/social/signals", json={"order_id": "c1", "text": "Bid at 100."}, headers=alice
    )
    signal_id = r.json()["signal"]["signal_id"]
    await desk.http.post("/v1/brackets/c1/cancel", headers=alice)
    await settle(desk.engine, desk.paper)
    view = desk.ledger.signal(signal_id)
    assert view["signal"]["realized_r_multiple"] == 0.0
    assert view["resolution"]["close_reason"] is not None


async def test_the_screen_blocks_pumps_and_flags_shills(desk: Desk) -> None:
    alice = await desk.user("alice", ["acct"])
    await desk.book(BOOK["bids"], BOOK["asks"])
    pump = bracket("p1", take_profit_legs=[{"target_price": 400.0, "qty_fraction": 1.0}], policy={})
    await desk.http.post("/v1/brackets", json=pump, headers=alice)
    r = await desk.http.post(
        "/v1/social/signals", json={"order_id": "p1", "text": PUMP}, headers=alice
    )
    assert r.status_code == 422
    assert r.json()["screen"]["verdict"] == "block"
    assert "EXTREME_TARGET" in [f["code"] for f in r.json()["screen"]["findings"]]
    assert desk.ledger.feed() == []
    # The same words on a sane target are published, flagged.
    await desk.http.post("/v1/brackets", json=bracket("p2"), headers=alice)
    preview = await desk.http.post(
        "/v1/social/screen", json={"order_id": "p2", "text": PUMP}, headers=alice
    )
    assert preview.json()["verdict"] == "flag"
    r = await desk.http.post(
        "/v1/social/signals", json={"order_id": "p2", "text": PUMP}, headers=alice
    )
    assert r.status_code == 201
    assert r.json()["flagged"] is True


async def test_the_ledger_is_append_only_signed_and_verifiable(desk: Desk, tmp_path: Path) -> None:
    alice = await desk.user("alice", ["acct"])
    await desk.book(BOOK["bids"], BOOK["asks"])
    for n in range(3):
        await desk.http.post("/v1/brackets", json=bracket(f"v{n}"), headers=alice)
        await desk.http.post(
            "/v1/social/signals", json={"order_id": f"v{n}", "text": f"Call {n}"}, headers=alice
        )
    await desk.http.post("/v1/brackets/v0/cancel", headers=alice)
    await settle(desk.engine, desk.paper)
    check = (await desk.http.get("/v1/social/ledger/verify", headers=alice)).json()
    assert check["ok"] is True
    assert check["entries"] == 4
    entries = (await desk.http.get("/v1/social/ledger", headers=alice)).json()
    key = (await desk.http.get("/v1/social/ledger/key", headers=alice)).json()
    assert [e["kind"] for e in entries] == ["publish", "publish", "publish", "resolve"]
    for e in entries:
        assert verify(key["public_key"], e["hash"], e["signature"])
    assert entries[1]["prev_hash"] == entries[0]["hash"]
    # No route edits, deletes or hides a call.
    signal_id = entries[0]["signal_id"]
    for method in ("PATCH", "PUT", "DELETE"):
        r = await desk.http.request(method, f"/v1/social/signals/{signal_id}", headers=alice)
        assert r.status_code == 405
    # Nor does SQL.
    con = sqlite3.connect(tmp_path / "oms.sqlite")
    with pytest.raises(sqlite3.DatabaseError, match="append-only"):
        con.execute("UPDATE ledger SET payload = '{}' WHERE seq = 1")
    with pytest.raises(sqlite3.DatabaseError, match="append-only"):
        con.execute("DELETE FROM ledger WHERE seq = 4")
    with pytest.raises(sqlite3.DatabaseError, match="cannot be deleted"):
        con.execute("DELETE FROM signals")
    # Someone with the file who drops the triggers is still caught by the chain.
    con.execute("DROP TRIGGER ledger_no_update")
    forged = json.loads(entries[1]["payload"])
    forged["text"] = "I said short"
    con.execute(
        "UPDATE ledger SET payload = ? WHERE seq = 2",
        (json.dumps(forged, sort_keys=True, separators=(",", ":")),),
    )
    con.commit()
    con.close()
    broken = (await desk.http.get("/v1/social/ledger/verify", headers=alice)).json()
    assert broken == {"ok": False, "entries": 1, "failed_seq": 2, "problem": "hash mismatch"}


async def test_calls_resolve_after_a_restart(tmp_path: Path) -> None:
    engine, paper = make_engine(tmp_path)
    await engine.start()
    identity = Identity(tmp_path / "oms.sqlite")
    attest = Attestor.from_file(tmp_path / "attest.pem")
    ledger = SignalLedger(tmp_path / "oms.sqlite", engine, identity, attest)
    app = create_app(
        engine, token=TOKEN, manage_engine=False, identity=identity, extensions=[ledger]
    )
    await ledger.start()
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://o"
    ) as http:
        await http.post("/v1/venues/paper/market/BTC-USDT/book", json=BOOK, headers=ADMIN)
        await http.post("/v1/brackets", json=bracket("r1"), headers=ADMIN)
        r = await http.post(
            "/v1/social/signals", json={"order_id": "r1", "text": "Bid."}, headers=ADMIN
        )
        signal_id = r.json()["signal"]["signal_id"]
    await ledger.stop()  # the ledger is down while the bracket finishes
    await engine.request(CancelRequested(ts=engine.clock(), order_id="r1"))
    await settle(engine, paper)
    assert desk_signal_unresolved(ledger, signal_id)
    restarted = SignalLedger(tmp_path / "oms.sqlite", engine, identity, attest)
    await restarted.start()
    assert restarted.signal(signal_id)["signal"]["realized_r_multiple"] == 0.0
    await restarted.stop()
    await engine.stop()


def desk_signal_unresolved(ledger: SignalLedger, signal_id: str) -> bool:
    return ledger.signal(signal_id)["resolution"] is None
