"""Offline workspaces: two devices edit a user's workspace document offline (drawings, alerts,
queued paper orders), reconnect, merge by CRDT, and the server places the queued paper orders
once, refusing live venues, foreign accounts and stale orders."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest
import websockets
from helpers import bracket_order
from pycrdt import Doc, Map
from test_api import BOOK, BRACKET, TOKEN
from test_collab import ADMIN, YClient, eventually, running, user
from test_graduation import SPEC, Clock, LiveStandIn

from quantterminal_oms import workspace
from quantterminal_oms.collab import Collab
from quantterminal_oms.domain import BracketPolicy
from quantterminal_oms.engine import Engine, RetryPolicy
from quantterminal_oms.identity import Identity, Principal
from quantterminal_oms.store import Store
from quantterminal_oms.venues.paper import PaperConfig, PaperVenue
from quantterminal_oms.workspace import WorkspaceReconciler, WorkspaceSettings

pytestmark = pytest.mark.anyio

HOUR_MS = 3_600_000


def queue_order(doc: Doc[Any], key: str, queued_at: int, **changes: Any) -> None:
    body = {k: v for k, v in BRACKET.items() if k != "order_id"}
    doc.get("orders", type=Map)[key] = Map({**body, **changes, "queued_at": queued_at})


def draw(doc: Doc[Any], chart: str, drawing: dict[str, Any]) -> None:
    """Drawings live in one flat map keyed by drawing id: two devices creating a nested array
    under the same chart key offline would conflict (last writer wins on a map key) and one
    device's drawings would be lost."""
    doc.get("drawings", type=Map)[drawing["id"]] = Map({**drawing, "chart": chart})


async def test_offline_devices_merge_and_their_paper_orders_are_placed_once(
    tmp_path: Path,
) -> None:
    reconcilers: list[WorkspaceReconciler] = []

    def extensions(engine: Engine, identity: Identity, collab: Collab) -> list[Any]:
        reconcilers.append(WorkspaceReconciler(collab, engine, identity))
        return reconcilers

    async with running(tmp_path, extensions) as (http, port, engine, _):
        await http.post("/v1/venues/paper/market/BTC-USDT/book", json=BOOK, headers=ADMIN)
        alice, token = await user(http, "alice", ["acct"])
        _, bob_token = await user(http, "bob", ["bob-acct"])
        name = f"workspace:{alice}"
        now = engine.clock()

        # Two devices, both offline.
        laptop: Doc[Any] = Doc()
        phone: Doc[Any] = Doc()
        draw(laptop, "BTC-USDT:1h", {"id": "d1", "kind": "trendline", "p1": 100.0, "p2": 104.0})
        draw(phone, "BTC-USDT:1h", {"id": "d2", "kind": "fib", "p1": 98.0, "p2": 110.0})
        laptop.get("alerts", type=Map)["a1"] = "BTC crosses above 105"
        queue_order(laptop, "o1", now)
        queue_order(phone, "o2", now, qty=0.5)
        queue_order(phone, "o3", now - 48 * HOUR_MS)
        queue_order(phone, "o4", now, account_id="bob-acct")
        queue_order(phone, "o5", now, venue="nowhere")
        queue_order(phone, "o6", now, entry_price=100.0, stop_loss_leg={"stop_price": 130.0})

        # A stranger cannot open the workspace.
        with pytest.raises(websockets.InvalidStatus, match="403"):
            async with YClient.connect(port, name, bob_token):
                pass

        async with (
            YClient.connect(port, name, token, laptop) as a,
            YClient.connect(port, name, token, phone) as b,
        ):
            await eventually(lambda: len(a.doc.get("results", type=Map)) == 6)
            await eventually(lambda: len(b.doc.get("results", type=Map)) == 6)
            results = a.doc.get("results", type=Map).to_py()
            assert {k: r["status"] for k, r in results.items()} == {
                "o1": "placed",
                "o2": "placed",
                "o3": "expired",
                "o4": "refused",
                "o5": "refused",
                "o6": "refused",
            }
            assert "not yours" in results["o4"]["reason"]
            assert "unknown venue" in results["o5"]["reason"]
            assert results["o6"]["reason"]
            assert engine.get("ws-o1").order.qty == 1.0
            assert engine.get("ws-o2").order.qty == 0.5
            assert engine.get("ws-o1").order.account_id == "acct"
            # Both devices now hold both drawings and the alert.
            for client in (a, b):
                drawings = client.doc.get("drawings", type=Map).to_py()
                assert sorted(drawings) == ["d1", "d2"]
                assert {d["chart"] for d in drawings.values()} == {"BTC-USDT:1h"}
                assert client.doc.get("alerts", type=Map).to_py() == {"a1": "BTC crosses above 105"}

            # Replaying the queue (another device's stale copy) places nothing again.
            before = len(engine.store.brackets(limit=None))
            replay: Doc[Any] = Doc()
            queue_order(replay, "o1", engine.clock())
            async with YClient.connect(port, name, token, replay) as c:
                await eventually(lambda: "o1" in c.doc.get("results", type=Map))
                await asyncio.sleep(0.2)
            await reconcilers[0].idle()
            assert len(engine.store.brackets(limit=None)) == before
            assert await reconcilers[0].reconcile(name) == []


async def test_live_venues_are_refused_and_pending_orders_survive_a_restart(
    tmp_path: Path,
) -> None:
    clock = Clock()
    db = tmp_path / "oms.sqlite"
    venues = {
        "paper": PaperVenue({"BTC-USDT": SPEC}, config=PaperConfig(latency_ms=0), clock=clock),
        "live": LiveStandIn(
            {"BTC-USDT": SPEC}, name="live", config=PaperConfig(latency_ms=0), clock=clock
        ),
    }
    engine = Engine(Store(db), venues, clock=clock, retry=RetryPolicy(base_s=0.001, max_s=0.01))
    await engine.start()
    identity = Identity(db)
    user, _ = identity.create("carol", ["acct"], clock())
    collab = Collab(db, identity, clock=clock)
    name = f"workspace:{user.user_id}"

    # Orders that reached the server while the reconciler was down.
    def queued(doc: Doc[Any]) -> None:
        queue_order(doc, "l1", clock(), venue="live")
        queue_order(doc, "p1", clock())

    collab.write(name, queued)
    reconciler = WorkspaceReconciler(collab, engine, identity, WorkspaceSettings(max_age_s=60))
    await reconciler.start()
    await reconciler.idle()
    results = collab.document(name).get("results", type=Map).to_py()
    assert results["l1"]["status"] == "refused"
    assert "paper venues only" in results["l1"]["reason"]
    assert results["p1"]["status"] == "placed"
    assert engine.get("ws-p1").order.venue == "paper"

    # A disabled user's queue is refused.
    identity.set_disabled(user.user_id, True)
    collab.write(name, lambda doc: queue_order(doc, "p2", clock()))
    assert (await reconciler.reconcile(name))[0]["status"] == "refused"
    await reconciler.stop()
    await engine.stop()
    assert TOKEN


async def test_a_long_queue_leaves_time_for_the_others(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(workspace, "MAX_PER_PASS", 5)
    clock = Clock()
    db = tmp_path / "oms.sqlite"
    paper = PaperVenue({"BTC-USDT": SPEC}, config=PaperConfig(latency_ms=0), clock=clock)
    engine = Engine(Store(db), {"paper": paper}, clock=clock)
    await engine.start()
    identity = Identity(db)
    collab = Collab(db, identity, clock=clock)
    names = {}
    for who in ("dave", "erin"):
        user, _ = identity.create(who, [who], clock())
        names[who] = f"workspace:{user.user_id}"
    dave = Principal(user_id=names["dave"][10:], name="dave", admin=False)
    reconciler = WorkspaceReconciler(collab, engine, identity)
    await reconciler.start()

    def many(doc: Doc[Any]) -> None:
        for i in range(12):
            queue_order(doc, f"d{i:02}", clock(), account_id="nobody")

    collab.write(names["dave"], many)
    collab.write(names["erin"], lambda doc: queue_order(doc, "e1", clock(), account_id="erin"))
    done: list[tuple[str, int]] = []
    inner = reconciler.reconcile

    async def seen(name: str) -> list[dict[str, Any]]:
        written = await inner(name)
        done.append((name, len(written)))
        return written

    monkeypatch.setattr(reconciler, "reconcile", seen)
    # Many updates of one document wait in the queue once.
    for _ in range(50):
        reconciler._on_update(names["dave"], collab.document(names["dave"]), dave)
    reconciler._on_update(names["erin"], collab.document(names["erin"]), dave)
    await reconciler.idle()
    d, e = names["dave"], names["erin"]
    assert done == [(d, 5), (e, 1), (d, 5), (d, 2)]
    assert len(collab.document(d).get("results", type=Map)) == 12

    # A workspace with too many orders is left alone.
    monkeypatch.setattr(workspace, "MAX_ORDERS", 13)
    for i in range(13):
        collab.write(e, lambda doc, i=i: queue_order(doc, f"m{i}", clock()))  # type: ignore[misc]
    assert await inner(e) == []
    await reconciler.stop()
    await engine.stop()


async def test_settled_orders_are_removed_after_a_while(tmp_path: Path) -> None:
    clock = Clock()
    db = tmp_path / "oms.sqlite"
    paper = PaperVenue({"BTC-USDT": SPEC}, config=PaperConfig(latency_ms=0), clock=clock)
    engine = Engine(Store(db), {"paper": paper}, clock=clock)
    await engine.start()
    identity = Identity(db)
    collab = Collab(db, identity, clock=clock)
    user, _ = identity.create("frank", ["frank"], clock())
    name = f"workspace:{user.user_id}"
    reconciler = WorkspaceReconciler(collab, engine, identity)
    collab.write(name, lambda doc: queue_order(doc, "a", clock(), account_id="frank"))
    assert [r["status"] for r in await reconciler.reconcile(name)] == ["placed"]
    clock.now += workspace.KEEP_MS + 1
    collab.write(name, lambda doc: queue_order(doc, "b", clock(), account_id="frank"))
    await reconciler.reconcile(name)
    doc = collab.document(name)
    assert set(doc.get("orders", type=Map).keys()) == {"b"}
    assert set(doc.get("results", type=Map).keys()) == {"b"}
    # The same order again, from a copy of the queue: it is too old by now, or placed already.
    collab.write(name, lambda doc: queue_order(doc, "a", clock(), account_id="frank"))
    assert [r["status"] for r in await reconciler.reconcile(name)] == ["placed"]
    assert len(engine.store.brackets(limit=None)) == 2
    await engine.stop()


async def test_a_bracket_of_someone_else_is_not_the_queued_order(tmp_path: Path) -> None:
    clock = Clock()
    db = tmp_path / "oms.sqlite"
    paper = PaperVenue({"BTC-USDT": SPEC}, config=PaperConfig(latency_ms=0), clock=clock)
    engine = Engine(Store(db), {"paper": paper}, clock=clock)
    await engine.start()
    await engine.submit(bracket_order(order_id="ws-x1", account_id="mallory"), BracketPolicy())
    identity = Identity(db)
    collab = Collab(db, identity, clock=clock)
    user, _ = identity.create("grace", ["grace"], clock())
    name = f"workspace:{user.user_id}"
    collab.write(name, lambda doc: queue_order(doc, "x1", clock(), account_id="grace"))
    [result] = await WorkspaceReconciler(collab, engine, identity).reconcile(name)
    assert result["status"] == "refused"
    assert "already in use" in result["reason"]
    await engine.stop()
