"""Turning a position around, and the fills a chart draws its arrows from."""

from __future__ import annotations

from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import httpx
import pytest
from helpers import SPOT, T0, Script, bracket_order, managed
from test_api import AUTH, BOOK, BRACKET, TOKEN, make_engine, settle

from quantterminal_oms.api import create_app
from quantterminal_oms.domain import (
    BracketPolicy,
    BreakevenRule,
    Event,
    FlattenRequested,
    VenueOrder,
)
from quantterminal_oms.engine import Engine
from quantterminal_oms.machine import InvalidRequestError
from quantterminal_oms.reverse import StillClosingError, mirrored, reverse
from quantterminal_oms.venues.base import VenueUnavailableError
from quantterminal_oms.venues.paper import PaperVenue

pytestmark = pytest.mark.anyio

FEED = "/v1/venues/paper/market/BTC-USDT"
MARKET = {**BRACKET, "entry_type": "MARKET", "entry_price": 100.5}


@pytest.fixture
async def client(tmp_path: Path) -> AsyncIterator[tuple[httpx.AsyncClient, Engine, PaperVenue]]:
    engine, paper = make_engine(tmp_path)
    await engine.start()
    transport = httpx.ASGITransport(app=create_app(engine, token=TOKEN, manage_engine=False))
    async with httpx.AsyncClient(transport=transport, base_url="http://oms") as http:
        yield http, engine, paper
    await engine.stop()


async def fills(http: httpx.AsyncClient, query: str = "") -> list[dict[str, Any]]:
    answer = await http.get(f"/v1/accounts/acct/fills{query}", headers=AUTH)
    assert answer.status_code == 200, answer.text
    rows: list[dict[str, Any]] = answer.json()
    return rows


async def test_a_long_becomes_a_short_with_its_exits_mirrored(
    client: tuple[httpx.AsyncClient, Engine, PaperVenue],
) -> None:
    http, engine, paper = client
    await http.post(f"{FEED}/book", json=BOOK, headers=AUTH)
    await http.post("/v1/brackets", json=MARKET, headers=AUTH)
    await settle(engine, paper)
    assert engine.get("b1").progress.entry_avg == 100.5

    answer = await http.post("/v1/brackets/b1/reverse", headers=AUTH)
    assert answer.status_code == 200, answer.text
    closed, opened = answer.json()["closed"], answer.json()["opened"]
    assert (closed["state"], closed["close_reason"], closed["position"]) == (
        "CLOSED",
        "flattened",
        0.0,
    )
    order = opened["order"]
    assert (order["side"], order["entry_type"], order["qty"]) == ("SELL", "MARKET", 1.0)
    assert (order["parent_id"], order["symbol"]) == ("b1", "BTC-USDT")
    # Closed at the bid of 99.5: the stop was 5.5 away, the targets 9.5 and 19.5.
    assert order["entry_price"] == 99.5
    assert order["stop_loss_leg"]["stop_price"] == 105.0
    assert [leg["target_price"] for leg in order["take_profit_legs"]] == [90.0, 80.0]
    assert [leg["qty_fraction"] for leg in order["take_profit_legs"]] == [0.5, 0.5]
    assert opened["policy"]["breakeven"] == {
        "after_take_profits": 1,
        "at_r_multiple": None,
        "offset": 0.0,
    }

    await settle(engine, paper)
    short = engine.get(order["order_id"])
    assert (short.state, short.open_qty) == ("BRACKETS_ACTIVE", 1.0)
    positions = (await http.get("/v1/accounts/acct/positions", headers=AUTH)).json()
    assert [p["net_qty"] for p in positions if p["net_qty"]] == [-1.0]

    # And back again: a short becomes a long.
    again = await http.post(f"/v1/brackets/{order['order_id']}/reverse", headers=AUTH)
    back = again.json()["opened"]["order"]
    assert (back["side"], back["stop_loss_leg"]["stop_price"]) == ("BUY", 95.0)
    await settle(engine, paper)
    positions = (await http.get("/v1/accounts/acct/positions", headers=AUTH)).json()
    assert [p["net_qty"] for p in positions if p["net_qty"]] == [1.0]

    rows = await fills(http)
    assert [(f["role"], f["side"], f["price"]) for f in rows] == [
        ("ENTRY", "BUY", 100.5),
        ("FLATTEN", "BUY", 100.5),
        ("ENTRY", "SELL", 99.5),
        ("FLATTEN", "SELL", 99.5),
        ("ENTRY", "BUY", 100.5),
    ]


async def test_fills_are_listed_newest_first_and_filtered(
    client: tuple[httpx.AsyncClient, Engine, PaperVenue],
) -> None:
    http, engine, paper = client
    assert await fills(http) == []
    await http.post(f"{FEED}/book", json=BOOK, headers=AUTH)
    await http.post("/v1/brackets", json=MARKET, headers=AUTH)
    await http.post(
        "/v1/brackets", json={**MARKET, "order_id": "x1", "account_id": "other"}, headers=AUTH
    )
    await settle(engine, paper)
    up = {"bids": [[110.5, 5.0]], "asks": [[111.0, 5.0]]}
    await http.post(f"{FEED}/book", json=up, headers=AUTH)
    await settle(engine, paper)

    rows = await fills(http)
    assert [(f["order_id"], f["role"], f["side"], f["qty"]) for f in rows] == [
        ("b1", "TAKE_PROFIT", "SELL", 0.5),
        ("b1", "ENTRY", "BUY", 1.0),
    ]
    assert rows[0]["ts"] >= rows[1]["ts"]
    assert set(rows[0]) == {
        "order_id",
        "trade_id",
        "role",
        "venue",
        "symbol",
        "side",
        "qty",
        "price",
        "fee",
        "ts",
    }
    assert await fills(http, f"?since={rows[0]['ts']}") == rows[:1]
    assert await fills(http, "?limit=1") == rows[:1]
    assert await fills(http, "?symbol=ETH-USDT") == []
    assert await fills(http, "?venue=paper&symbol=BTC-USDT") == rows
    # Only the newest page is asked for, and only by the account's owner.
    assert (await http.get("/v1/accounts/acct/fills")).status_code == 401
    assert (await http.get("/v1/accounts/acct/fills?limit=0", headers=AUTH)).status_code == 422


async def test_what_cannot_be_turned_around(
    client: tuple[httpx.AsyncClient, Engine, PaperVenue],
) -> None:
    http, engine, paper = client
    assert (await http.post("/v1/brackets/none/reverse", headers=AUTH)).status_code == 404
    await http.post("/v1/brackets", json=BRACKET, headers=AUTH)
    await settle(engine, paper)
    waiting = await http.post("/v1/brackets/b1/reverse", headers=AUTH)
    assert (waiting.status_code, waiting.json()["detail"]) == (
        422,
        "bracket b1 has no open position",
    )
    assert engine.get("b1").state == "ENTRY_SUBMITTED"


async def test_a_position_that_does_not_close_is_never_doubled(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine, paper = make_engine(tmp_path)
    await engine.start()
    transport = httpx.ASGITransport(app=create_app(engine, token=TOKEN, manage_engine=False))
    async with httpx.AsyncClient(transport=transport, base_url="http://oms") as http:
        await http.post("/v1/brackets", json=BRACKET, headers=AUTH)
        await settle(engine, paper)
        trade = {"price": 100.0, "size": 50.0, "aggressor": "SELL", "ts": T0}
        await http.post(f"{FEED}/trade", json=trade, headers=AUTH)
        await settle(engine, paper)
        place = paper.place

        async def no_exit(order: VenueOrder) -> list[Event]:
            if order.role == "FLATTEN":
                raise VenueUnavailableError("the venue cannot be reached")
            return await place(order)

        monkeypatch.setattr(paper, "place", no_exit)
        with pytest.raises(StillClosingError, match="still being closed"):
            await reverse(engine, "b1", wait_s=0.05)
        assert [b.order_id for b in engine.active()] == ["b1"]
        assert engine.get("b1").progress.flattening
        again = await http.post("/v1/brackets/b1/reverse", headers=AUTH)
        assert (again.status_code, again.json()["detail"]) == (
            422,
            "bracket b1 is already being closed",
        )
        # Back in reach, the close goes through, and nothing was opened the other way.
        monkeypatch.setattr(paper, "place", place)
        await settle(engine, paper)
        assert engine.get("b1").terminal
        assert [f["role"] for f in await fills(http)] == ["FLATTEN", "ENTRY"]
    await engine.stop()


def filled(**changes: Any) -> Script:
    script = Script(managed(bracket_order(), BracketPolicy(**changes)))
    script.start()
    script.fill("ENTRY", 1.0, 100.0)
    return script


def test_a_stop_past_the_entry_goes_back_to_its_first_distance() -> None:
    script = filled(breakeven=BreakevenRule(after_take_profits=1))
    script.fill("TP:tp1", 0.5, 110.0)
    b = script.b
    assert b.order.stop_loss_leg.stop_price == 100.0
    order, policy = mirrored(b, b.open_qty, 108.0, order_id="n1", now=T0)
    assert (order.side, order.qty, order.stop_loss_leg.stop_price) == ("SELL", 0.5, 113.0)
    # The target that filled is gone; the other closes all that is left.
    assert [(leg.leg_id, leg.target_price, leg.qty_fraction) for leg in order.take_profit_legs] == [
        ("tp2", 88.0, 1.0)
    ]
    assert policy.breakeven == BreakevenRule(after_take_profits=1)
    assert order.issues() == []


def test_trailing_stops_are_mirrored_too() -> None:
    trail = {"trail_type": "ABSOLUTE", "trail_value": 4.0, "activation_price": 106.0}
    stop = {
        "stop_price": 95.0,
        "trigger_type": "MARKET",
        "status": "PENDING",
        "trailing_config": trail,
    }
    script = Script(managed(bracket_order(stop_loss_leg=stop, take_profit_legs=[])))
    script.start()
    script.fill("ENTRY", 1.0, 100.0)
    order, _ = mirrored(script.b, 1.0, 99.0, order_id="n1", now=T0)
    assert order.take_profit_legs == []
    config = order.stop_loss_leg.trailing_config
    assert config is not None
    assert (config.trail_value, config.activation_price) == (4.0, 93.0)
    assert order.issues() == []


async def test_a_spot_venue_cannot_go_short(tmp_path: Path) -> None:
    engine, paper = make_engine(tmp_path)
    paper.capabilities = SPOT
    await engine.start()
    transport = httpx.ASGITransport(app=create_app(engine, token=TOKEN, manage_engine=False))
    async with httpx.AsyncClient(transport=transport, base_url="http://oms") as http:
        await http.post(f"{FEED}/book", json=BOOK, headers=AUTH)
        await http.post("/v1/brackets", json=MARKET, headers=AUTH)
        await settle(engine, paper)
        with pytest.raises(InvalidRequestError, match="spot venue"):
            await reverse(engine, "b1")
        assert engine.get("b1").open_qty == 1.0
        # What it can do, it still does.
        await engine.request(FlattenRequested(ts=engine.clock(), order_id="b1"))
        await settle(engine, paper)
        assert engine.get("b1").terminal
    await engine.stop()
