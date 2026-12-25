"""Tradovate through REST and its websockets against a simulated Tradovate: sign-in and token
renewal, order translation, refusals and exchange rejections, lost responses, changes and
cancels, fills with fees, reconnects with heartbeats, positions, previews, history, and a
bracket run end to end."""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import httpx
import pytest
from fake_tradovate import FEES, PASSWORD, FakeTradovate
from helpers import bracket_order

from quantterminal_oms.domain import (
    BracketPolicy,
    BreakevenRule,
    Event,
    OrderAccepted,
    OrderCancelled,
    OrderFilled,
    OrderRejected,
    PriceUpdate,
    VenueOrder,
)
from quantterminal_oms.engine import Engine, RetryPolicy
from quantterminal_oms.keys import Secret
from quantterminal_oms.store import Store
from quantterminal_oms.venues import tradovate
from quantterminal_oms.venues.base import PreviewRequest, VenueConfigError, VenueUnavailableError
from quantterminal_oms.venues.tradovate import (
    TradovateCredentials,
    TradovateVenue,
    tradovate_client_id,
)

pytestmark = pytest.mark.anyio

ES = "ESH6"
FEE_PER_CONTRACT = sum(FEES.values())


def clock() -> int:
    return int(time.time() * 1000)


def credentials(password: str = PASSWORD) -> TradovateCredentials:
    return TradovateCredentials(
        name="trader",
        password=Secret(password),
        app_id="QuantTerminal",
        app_version="0.1.0",
        cid="1234",
        sec=Secret("sec-abcdef"),
        device_id="device-1",
    )


class Sink:
    def __init__(self) -> None:
        self.events: list[Event] = []

    async def __call__(self, venue: str, event: Event) -> None:
        self.events.append(event)

    def of(self, kind: type[Any]) -> list[Any]:
        return [e for e in self.events if isinstance(e, kind)]


@pytest.fixture
async def fake() -> AsyncIterator[FakeTradovate]:
    exchange = FakeTradovate()
    await exchange.start()
    yield exchange
    await exchange.stop()


def make(fake: FakeTradovate, **kwargs: Any) -> TradovateVenue:
    options: dict[str, Any] = {"fee_wait_s": 0.05, "heartbeat_s": 0.05, "renew_floor_s": 0.01}
    options.update(kwargs)
    return TradovateVenue(
        options.pop("credentials", credentials()),
        account="DEMO123",
        clock=clock,
        http=httpx.AsyncClient(
            base_url="https://demo.tradovateapi.com/v1", transport=fake.transport()
        ),
        connect=fake.connect,
        **options,
    )


async def started(fake: FakeTradovate, **kwargs: Any) -> tuple[TradovateVenue, Sink]:
    venue = make(fake, **kwargs)
    sink = Sink()
    await venue.start(sink)
    if venue.user_socket is not None and venue.md_socket is not None:
        await asyncio.wait_for(venue.user_socket.ready.wait(), 2)
        await asyncio.wait_for(venue.md_socket.ready.wait(), 2)
    await venue.subscribe(ES)
    return venue, sink


async def settle(predicate: Any = None, timeout: float = 2.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        await asyncio.sleep(0.01)
        if predicate is not None and predicate():
            return
    if predicate is not None:
        raise AssertionError("condition not reached")


def order(slot: str = "ENTRY", **changes: Any) -> VenueOrder:
    raw: dict[str, Any] = {
        "client_id": f"b1.{slot}.1",
        "order_id": "b1",
        "account_id": "DEMO123",
        "venue": "tradovate",
        "symbol": ES,
        "slot": slot,
        "role": "ENTRY",
        "side": "BUY",
        "type": "LIMIT",
        "qty": 2,
        "price": 5_990.0,
    }
    raw.update(changes)
    return VenueOrder.model_validate(raw)


def stop(**changes: Any) -> VenueOrder:
    base = {"role": "STOP", "side": "SELL", "type": "STOP_MARKET", "price": None}
    return order("STOP", **{**base, "trigger_price": 5_950.0, **changes})


async def test_sign_in_is_retried_after_a_penalty_and_secrets_stay_out_of_logs(
    fake: FakeTradovate, caplog: pytest.LogCaptureFixture
) -> None:
    fake.throttle_once = True
    with caplog.at_level(logging.DEBUG):
        venue, _ = await started(fake)
    assert [("p-ticket" in s) for s in fake.sign_ins] == [False, True]
    assert fake.sign_ins[-1]["password"] == PASSWORD
    assert fake.sign_ins[-1]["sec"] == "sec-abcdef"
    assert PASSWORD not in caplog.text
    assert "tok-" not in caplog.text
    assert "********" in repr(venue.credentials)
    spec = await venue.instrument(ES)
    assert (spec.tick_size, spec.lot_size, spec.min_qty) == (0.25, 1.0, 1.0)
    with pytest.raises(VenueConfigError, match="does not list"):
        await venue.instrument("NQH6")
    await venue.stop()

    with pytest.raises(VenueConfigError, match="refused the sign-in"):
        await make(fake, credentials=credentials("wrong")).start(Sink())
    fake.captcha = True
    with pytest.raises(VenueConfigError, match="captcha"):
        await make(fake).start(Sink())


async def test_orders_carry_the_client_id_and_whole_contracts(fake: FakeTradovate) -> None:
    venue, sink = await started(fake)
    [accepted] = await venue.place(order())
    assert isinstance(accepted, OrderAccepted)
    _, path, body = fake.requests[-1]
    assert path == "order/placeorder"
    assert body == {
        "accountSpec": "DEMO123",
        "accountId": 7001,
        "action": "Buy",
        "symbol": ES,
        "clOrdId": tradovate_client_id("b1.ENTRY.1"),
        "orderQty": 2,
        "timeInForce": "GTC",
        "isAutomated": True,
        "orderType": "Limit",
        "price": 5_990.0,
    }
    await venue.place(stop(client_id="b1.STOP.1"))
    assert fake.requests[-1][2]["orderType"] == "Stop"
    assert fake.requests[-1][2]["stopPrice"] == 5_950.0
    await venue.place(stop(client_id="b1.STOP.2", type="STOP_LIMIT", price=5_945.0))
    assert {k: fake.requests[-1][2][k] for k in ("orderType", "price", "stopPrice")} == {
        "orderType": "StopLimit",
        "price": 5_945.0,
        "stopPrice": 5_950.0,
    }
    [fractional] = await venue.place(order(client_id="b2.ENTRY.1", qty=1.5))
    assert isinstance(fractional, OrderRejected)
    assert "whole contracts" in fractional.reason
    await settle(lambda: len(sink.of(OrderAccepted)) == 3)
    assert {e.venue_order_id for e in sink.of(OrderAccepted)} == {
        str(o["id"]) for o in fake.orders.values()
    }
    await venue.stop()


async def test_refusals_and_exchange_rejections(fake: FakeTradovate) -> None:
    venue, sink = await started(fake)
    fake.refuse_next = ("RiskCheck", "Exceeds max position")
    [refused] = await venue.place(order())
    assert isinstance(refused, OrderRejected)
    assert refused.reason == "RiskCheck: Exceeds max position"
    fake.refuse_next = ("AnotherCommandPending", "busy")
    with pytest.raises(VenueUnavailableError, match="busy"):
        await venue.place(order())

    fake.exchange_reject_next = "Price outside of daily limits"
    await venue.place(order(client_id="b2.ENTRY.1"))
    await settle(lambda: sink.of(OrderRejected))
    [rejected] = sink.of(OrderRejected)
    assert (rejected.client_id, rejected.reason) == ("b2.ENTRY.1", "Price outside of daily limits")
    snapshot = await venue.lookup(order(client_id="b2.ENTRY.1"))
    assert snapshot is not None
    assert snapshot.status == "REJECTED"
    await venue.stop()


async def test_lost_responses_are_found_by_client_id(fake: FakeTradovate) -> None:
    venue, _ = await started(fake)
    fake.lose_place_response = True
    with pytest.raises(VenueUnavailableError, match="ReadTimeout"):
        await venue.place(order())
    fresh, _ = await started(fake)
    snapshot = await fresh.lookup(order())
    assert snapshot is not None
    assert (snapshot.status, snapshot.qty, snapshot.price) == ("OPEN", 2.0, 5_990.0)
    assert snapshot.venue_order_id == str(next(iter(fake.orders)))
    assert await fresh.lookup(order(client_id="b9.ENTRY.1")) is None
    await venue.stop()
    await fresh.stop()


async def test_fills_carry_their_fees(fake: FakeTradovate) -> None:
    venue, sink = await started(fake)
    await venue.place(order())
    fake.trade(5_989.0)
    await settle(lambda: sink.of(OrderFilled))
    [fill] = sink.of(OrderFilled)
    assert (fill.client_id, fill.qty, fill.price) == ("b1.ENTRY.1", 2.0, 5_990.0)
    assert fill.fee == pytest.approx(2 * FEE_PER_CONTRACT)
    snapshot = await venue.lookup(order())
    assert snapshot is not None
    assert snapshot.status == "FILLED"
    assert [(f.trade_id, f.fee) for f in snapshot.fills] == [(fill.trade_id, fill.fee)]

    fake.withhold_fees = True
    await venue.place(stop())
    fake.trade(5_940.0)
    await settle(lambda: len(sink.of(OrderFilled)) == 2)
    assert sink.of(OrderFilled)[-1].fee == 0.0  # reported without the fees that never came
    snapshot = await venue.lookup(stop())
    assert snapshot is not None
    assert (snapshot.status, snapshot.triggered, snapshot.trigger_price) == (
        "FILLED",
        True,
        5_950.0,
    )
    await venue.stop()


async def test_changes_and_cancels(fake: FakeTradovate) -> None:
    venue, sink = await started(fake)
    await venue.place(order(price=5_900.0))
    [order_id] = fake.orders
    [accepted] = await venue.amend(order(price=5_910.0))
    assert isinstance(accepted, OrderAccepted)
    assert fake.versions[order_id][-1]["price"] == 5_910.0

    fake.refuse_modify = ("InvalidPrice", "Limit price is too far from the market")
    [refused] = await venue.amend(order(price=1.0))
    assert isinstance(refused, OrderRejected)
    assert "too far" in refused.reason
    assert fake.orders[order_id]["ordStatus"] == "Canceled"  # withdrawn, not left working
    await settle()
    assert sink.of(OrderCancelled) == []
    with pytest.raises(VenueUnavailableError, match="TooLate"):
        await venue.amend(order(price=5_920.0))

    await venue.place(order(client_id="b2.ENTRY.1", price=5_900.0))
    [cancelled] = await venue.cancel(order(client_id="b2.ENTRY.1"))
    assert isinstance(cancelled, OrderCancelled)
    with pytest.raises(VenueUnavailableError, match="TooLate"):
        await venue.cancel(order(client_id="b2.ENTRY.1"))
    await settle()
    assert sink.of(OrderCancelled) == []  # reported by the requests, not again by the socket
    await venue.stop()


async def test_tokens_are_renewed_and_replaced_when_rejected(fake: FakeTradovate) -> None:
    fake.token_life = __import__("datetime").timedelta(seconds=1)
    venue, _ = await started(fake, renew_before_s=0.8)
    await settle(lambda: fake.renewals >= 1)
    fake.expire_tokens()  # e.g. a session closed elsewhere: the next request signs in again
    signed_in = len(fake.sign_ins)
    spec = await venue.instrument(ES)
    assert spec.tick_size == 0.25
    await venue.place(order())
    assert len(fake.sign_ins) == signed_in + 1
    await venue.stop()


async def test_sockets_heartbeat_reconnect_and_sync_again(
    fake: FakeTradovate, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(tradovate, "_RECONNECT_BACKOFF_S", (0.01,))
    venue, sink = await started(fake)
    await settle(lambda: fake.heartbeats >= 2)
    await venue.place(order())
    fake.drop("user")
    assert venue.user_socket is not None
    await settle(lambda: fake.connections["user"] == 2 and venue.user_socket.ready.is_set())
    fake.trade(5_989.0)  # the fill arrives on the new connection
    await settle(lambda: sink.of(OrderFilled))
    fake.drop("md")
    await settle(lambda: fake.connections["md"] == 2)
    fake.trade(5_995.0)
    await settle(lambda: sink.of(PriceUpdate) and sink.of(PriceUpdate)[-1].price == 5_995.0)
    await venue.stop()


async def test_positions_preview_and_history(fake: FakeTradovate) -> None:
    venue, _ = await started(fake, fee_per_contract=2.09)
    await venue.place(order(type="MARKET", price=None, qty=3))
    await venue.place(order(client_id="b2.ENTRY.1", side="SELL", type="MARKET", price=None, qty=1))
    fake.trade(6_004.0)
    await settle(lambda: venue._last.get(ES) == 6_004.0)
    [position] = await venue.positions("DEMO123")
    assert (position.symbol, position.asset_class, position.net_qty) == (ES, "FUTURES", 2.0)
    assert position.avg_entry == 6_000.0
    assert position.mark_price == 6_004.0
    assert position.unrealized_pnl == pytest.approx(4 * 2 * 50)
    assert position.realized_pnl == pytest.approx(0.0)  # bought and sold at 6,000
    assert await venue.positions("OTHER") == []

    preview = await venue.preview(
        PreviewRequest(account_id="DEMO123", symbol=ES, side="BUY", qty=4)
    )
    assert (preview.mid_price, preview.worst_price) == (6_004.0, 6_004.25)
    assert preview.fee == pytest.approx(4 * 2.09)
    assert "top of book only" in preview.notes

    bars = await venue.history(ES, "5m", 6)
    assert len(bars) == 6
    assert all(b.ts_open % 300_000 == 0 for b in bars)
    assert bars[0].volume == 100
    assert bars[-1].ts_open + 300_000 <= clock()
    assert await venue.history(ES, "7m", 5) == []
    await venue.stop()


async def test_bracket_runs_end_to_end_on_tradovate(fake: FakeTradovate, tmp_path: Path) -> None:
    venue = make(fake)
    engine = Engine(
        Store(tmp_path / "oms.sqlite"),
        {"tradovate": venue},
        clock=clock,
        retry=RetryPolicy(base_s=0.001, max_s=0.01),
    )
    await engine.start()
    assert venue.user_socket is not None
    await asyncio.wait_for(venue.user_socket.ready.wait(), 2)

    async def until(state_check: Any) -> None:
        for _ in range(200):
            await engine.idle()
            await asyncio.sleep(0.01)
            if state_check(engine.get("b1")):
                return
        raise AssertionError(f"bracket stuck in {engine.get('b1').state}")

    bracket = bracket_order(
        venue="tradovate",
        symbol=ES,
        account_id="DEMO123",
        entry_price=6_000.0,
        qty=2,
        take_profit_legs=[
            {"leg_id": "tp1", "target_price": 6_030.0, "qty_fraction": 0.5, "status": "PENDING"},
            {"leg_id": "tp2", "target_price": 6_060.0, "qty_fraction": 0.5, "status": "PENDING"},
        ],
        stop_loss_leg={"stop_price": 5_970.0, "trigger_type": "MARKET", "status": "PENDING"},
    )
    await engine.submit(bracket, BracketPolicy(breakeven=BreakevenRule(after_take_profits=1)))
    fake.trade(5_999.0)
    await until(lambda b: b.state == "BRACKETS_ACTIVE" and len(b.working_orders()) == 3)

    fake.trade(6_031.0)  # first target: the stop is changed in place to breakeven
    await until(lambda b: b.order.stop_loss_leg.stop_price == 6_000.0)
    stops = [o for o in fake.orders.values() if fake.versions[o["id"]][-1]["orderType"] == "Stop"]
    assert len(stops) == 1
    assert fake.versions[stops[0]["id"]][-1]["stopPrice"] == 6_000.0

    fake.trade(5_998.0)
    await until(lambda b: b.state == "CLOSED")
    b = engine.get("b1")
    assert b.progress.close_reason == "stopped out"
    assert fake.position["netPos"] == 0
    assert not [o for o in fake.orders.values() if o["ordStatus"] == "Working"]
    assert b.progress.fees == pytest.approx(4 * FEE_PER_CONTRACT)
    await engine.stop()


async def test_one_refused_quote_leaves_the_others_running(
    fake: FakeTradovate, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(tradovate, "_RECONNECT_BACKOFF_S", (0.01,))
    venue, sink = await started(fake)
    fake.contracts["NQH6"] = {"id": 4002, "name": "NQH6", "contractMaturityId": 3001}
    fake.no_quotes.add("NQH6")
    await venue.subscribe("NQH6")
    fake.drop("md")
    await settle(lambda: fake.connections["md"] == 2)
    assert venue.md_socket is not None
    await asyncio.wait_for(venue.md_socket.ready.wait(), 2)
    fake.trade(5_995.0)
    await settle(lambda: sink.of(PriceUpdate) and sink.of(PriceUpdate)[-1].price == 5_995.0)
    # Asked for again when it is needed again, and after the next connection.
    fake.no_quotes.clear()
    await venue.subscribe("NQH6")
    assert fake.quoted[-1] == "NQH6"
    fake.drop("md")
    await settle(lambda: fake.connections["md"] == 3 and venue.md_socket.ready.is_set())
    assert sorted(fake.quoted[-2:]) == [ES, "NQH6"]
    await venue.stop()


async def test_contracts_go_by_the_name_tradovate_gives_them(fake: FakeTradovate) -> None:
    venue, sink = await started(fake)
    fake.contracts["esh6"] = fake.contract
    with pytest.raises(VenueConfigError, match="is called ESH6"):
        await venue.instrument("esh6")
    fake.trade(5_995.0)
    await settle(lambda: sink.of(PriceUpdate) and sink.of(PriceUpdate)[-1].price == 5_995.0)
    assert {p.symbol for p in sink.of(PriceUpdate)} == {ES}

    def finds() -> int:
        return sum(path == "contract/find" for _, path, _ in fake.requests)

    before = finds()
    for _ in range(3):
        with pytest.raises(VenueConfigError, match="does not list"):
            await venue.instrument("NOPE")
        with pytest.raises(VenueConfigError, match="is called ESH6"):
            await venue.instrument("esh6")
    assert finds() == before + 1
    foreign = PreviewRequest(account_id="OTHER", symbol="WHAT", side="BUY", qty=1)
    assert not venue.holds("OTHER")
    with pytest.raises(VenueConfigError, match="does not trade account OTHER"):
        await venue.preview(foreign)
    assert finds() == before + 1
    await venue.stop()


async def test_a_quote_from_before_a_lost_connection_is_not_a_preview(
    fake: FakeTradovate, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(tradovate, "_RECONNECT_BACKOFF_S", (0.3,))
    venue, _ = await started(fake)
    request = PreviewRequest(account_id="DEMO123", symbol=ES, side="BUY", qty=1)
    await settle(lambda: venue._books.latest(ES) is not None)
    await venue.preview(request)
    fake.drop("md")
    assert venue.md_socket is not None
    await settle(lambda: not venue.md_socket.ready.is_set())
    with pytest.raises(VenueUnavailableError, match="no quote"):
        await venue.preview(request)
    await venue.stop()
