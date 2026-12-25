"""Interactive Brokers through ib_async against a simulated TWS: order translation, waiting
for TWS's answers, refused orders, changes and cancels, lost answers, reconnects, fills with
commissions, positions, previews, history, and a bracket run end to end."""

from __future__ import annotations

import asyncio
import logging
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest
from fake_ib import ACCOUNT, COMMISSION_PER_UNIT, FakeIB
from helpers import bracket_order
from ib_async import Future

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
from quantterminal_oms.store import Store
from quantterminal_oms.venues import ibkr
from quantterminal_oms.venues.base import PreviewRequest, VenueConfigError, VenueUnavailableError
from quantterminal_oms.venues.ibkr import IbkrVenue

pytestmark = pytest.mark.anyio

ES = "ES-2026-03"


class Clock:
    def __init__(self) -> None:
        self.now = 1_765_029_600_000  # 2025-12-06 14:00 UTC, the fake's T0

    def __call__(self) -> int:
        self.now += 1
        return self.now


class Sink:
    def __init__(self) -> None:
        self.events: list[Event] = []

    async def __call__(self, venue: str, event: Event) -> None:
        self.events.append(event)

    def of(self, kind: type[Any]) -> list[Any]:
        return [e for e in self.events if isinstance(e, kind)]


def make(fake: FakeIB, **kwargs: Any) -> IbkrVenue:
    options: dict[str, Any] = {"request_timeout_s": 0.2, "commission_wait_s": 0.05}
    options.update(kwargs)
    return IbkrVenue(
        fake,  # type: ignore[arg-type]
        account_id=ACCOUNT,
        contracts={ES: Future("ES", "202603", "CME"), "BAD": Future("NOPE", "202603", "CME")},
        clock=Clock(),
        connect=fake.connect,
        **options,
    )


async def started(fake: FakeIB, **kwargs: Any) -> tuple[IbkrVenue, Sink]:
    venue = make(fake, **kwargs)
    sink = Sink()
    await venue.start(sink)
    await venue.subscribe(ES)
    return venue, sink


def order(slot: str = "ENTRY", **changes: Any) -> VenueOrder:
    raw: dict[str, Any] = {
        "client_id": f"b1.{slot}.1",
        "order_id": "b1",
        "account_id": ACCOUNT,
        "venue": "ibkr",
        "symbol": ES,
        "slot": slot,
        "role": "ENTRY",
        "side": "BUY",
        "type": "LIMIT",
        "qty": 2,
        "price": 4_990.0,
    }
    raw.update(changes)
    return VenueOrder.model_validate(raw)


def stop(**changes: Any) -> VenueOrder:
    base = {"role": "STOP", "side": "SELL", "type": "STOP_MARKET", "price": None}
    return order("STOP", **{**base, "trigger_price": 4_950.0, **changes})


def num(value: Decimal | None) -> float:
    assert value is not None
    return float(value)


async def settle() -> None:
    for _ in range(5):
        await asyncio.sleep(0)


async def test_contracts_capabilities_and_instrument() -> None:
    fake = FakeIB()
    venue = make(fake)
    caps = venue.capabilities
    assert (caps.native_stop, caps.native_stop_limit, caps.amend, caps.amend_stops) == (
        True,
        True,
        True,
        True,
    )
    assert (caps.reduce_only, caps.reserves_balance) == (False, False)
    spec = await venue.instrument(ES)
    assert (spec.tick_size, spec.lot_size, spec.min_qty) == (0.25, 1.0, 1.0)
    with pytest.raises(VenueConfigError, match="no contract configured"):
        await venue.instrument("NQ-2026-03")
    with pytest.raises(VenueConfigError, match="does not know"):
        await venue.instrument("BAD")
    assert make(FakeIB(), reserves_balance=True).capabilities.reserves_balance


async def test_orders_are_tagged_and_wait_for_tws() -> None:
    fake = FakeIB()
    venue, sink = await started(fake)
    [accepted] = await venue.place(order())
    assert isinstance(accepted, OrderAccepted)
    sent = fake.placed[-1]
    assert (sent.orderType, sent.action, sent.tif, sent.orderRef, sent.account) == (
        "LMT",
        "BUY",
        "GTC",
        "b1.ENTRY.1",
        ACCOUNT,
    )
    assert (num(sent.totalQuantity), num(sent.lmtPrice)) == (2.0, 4_990.0)
    assert accepted.venue_order_id == str(fake.orders[sent.orderId or 10].order.permId)

    fake.trade(4_995.0)  # resting limit not reached
    await venue.place(stop(qty=2, client_id="b1.STOP.1"))
    sent = fake.placed[-1]
    assert (sent.orderType, num(sent.auxPrice), sent.tif) == ("STP", 4_950.0, "GTC")
    stop_limit = stop(client_id="b1.STOP.9", type="STOP_LIMIT", price=4_945.0)
    await venue.place(stop_limit)
    sent = fake.placed[-1]
    assert (sent.orderType, num(sent.lmtPrice), num(sent.auxPrice)) == ("STP LMT", 4_945, 4_950)
    await settle()
    assert [type(e).__name__ for e in sink.events if not isinstance(e, PriceUpdate)] == [
        "OrderAccepted"
    ] * 3
    await venue.stop()


async def test_refused_orders_are_rejected() -> None:
    fake = FakeIB()
    venue, sink = await started(fake)
    fake.refuse_next = (201, "Order rejected - reason:Insufficient margin")
    [rejected] = await venue.place(order())
    assert isinstance(rejected, OrderRejected)
    assert "Insufficient margin" in rejected.reason
    await settle()
    assert [e.reason for e in sink.of(OrderRejected)] == [rejected.reason]
    snapshot = await venue.lookup(order())
    assert snapshot is not None
    assert snapshot.status == "REJECTED"
    await venue.stop()


async def test_unanswered_orders_are_found_later_by_order_ref() -> None:
    fake = FakeIB()
    venue, _ = await started(fake)
    fake.silent = True
    with pytest.raises(VenueUnavailableError, match="no answer"):
        await venue.place(order())
    fake.answer_all()
    fake.forget()  # a restart: ib_async knows no orders yet
    fresh, _ = await started(fake)
    snapshot = await fresh.lookup(order())
    assert snapshot is not None
    assert snapshot.status == "OPEN"
    assert snapshot.price == 4_990.0
    assert await fresh.lookup(order(client_id="b9.ENTRY.1")) is None
    await venue.stop()


async def test_fills_carry_their_commission_and_lookups_find_them() -> None:
    fake = FakeIB()
    venue, sink = await started(fake)
    await venue.place(order())
    fake.trade(4_989.0)
    await settle()
    [fill] = sink.of(OrderFilled)
    assert (fill.client_id, fill.qty, fill.price, fill.liquidity) == (
        "b1.ENTRY.1",
        2.0,
        4_990.0,
        "MAKER",
    )
    assert fill.fee == pytest.approx(2 * COMMISSION_PER_UNIT)
    await venue.place(stop())
    fake.trade(4_940.0)
    await settle()
    snapshot = await venue.lookup(stop())
    assert snapshot is not None
    assert (snapshot.status, snapshot.triggered, snapshot.trigger_price) == (
        "FILLED",
        True,
        4_950.0,
    )
    assert [(f.qty, f.price, f.liquidity) for f in snapshot.fills] == [(2.0, 4_940.0, "TAKER")]
    assert snapshot.fills[0].trade_id == sink.of(OrderFilled)[-1].trade_id
    await venue.stop()


async def test_missing_commission_reports_do_not_hold_fills_back(
    caplog: pytest.LogCaptureFixture,
) -> None:
    fake = FakeIB()
    venue, sink = await started(fake)
    fake.withhold_commission = True
    await venue.place(order(type="MARKET", price=None))
    with caplog.at_level(logging.WARNING, logger="quantterminal_oms.venues.ibkr"):
        await asyncio.sleep(0.1)
    [fill] = sink.of(OrderFilled)
    assert fill.fee == 0.0
    assert "no commission report" in caplog.text
    assert fake.placed[-1].tif == "DAY"
    await venue.stop()


async def test_changes_are_confirmed_by_tws_and_refused_changes_withdraw() -> None:
    fake = FakeIB()
    venue, sink = await started(fake)
    await venue.place(order(price=4_900.0))
    [accepted] = await venue.amend(order(price=4_910.0))
    assert isinstance(accepted, OrderAccepted)
    [trade] = fake.orders.values()
    assert num(trade.order.lmtPrice) == 4_910.0

    fake.refuse_modify = (201, "Order rejected - reason:Price is out of the allowed range")
    [refused] = await venue.amend(order(price=1.0))
    assert isinstance(refused, OrderRejected)
    assert "allowed range" in refused.reason
    assert trade.orderStatus.status == "Cancelled"  # withdrawn, not left resting
    await settle()
    assert sink.of(OrderCancelled) == []  # the slot is reported rejected, once
    with pytest.raises(VenueUnavailableError, match="not open"):
        await venue.amend(order(price=4_920.0))
    await venue.stop()


async def test_cancels_wait_for_tws_and_refusals_are_looked_up() -> None:
    fake = FakeIB()
    venue, sink = await started(fake)
    await venue.place(order(price=4_900.0))
    [cancelled] = await venue.cancel(order())
    assert isinstance(cancelled, OrderCancelled)
    await settle()
    assert sink.of(OrderCancelled) == []  # reported by the request, not twice
    with pytest.raises(VenueUnavailableError, match="not open"):
        await venue.cancel(order())

    await venue.place(order(client_id="b2.ENTRY.1", price=4_900.0))
    fake.refuse_cancel = (10148, "OrderId 11 that needs to be cancelled cannot be cancelled")
    with pytest.raises(VenueUnavailableError, match="not confirmed"):
        await venue.cancel(order(client_id="b2.ENTRY.1"))
    await venue.stop()


async def test_disconnects_fail_fast_and_reconnect(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setattr(ibkr, "_RECONNECT_BACKOFF_S", (0.001,))
    fake = FakeIB()
    venue, sink = await started(fake)
    fake.refuse_connects = 2
    with caplog.at_level(logging.WARNING, logger="quantterminal_oms.venues.ibkr"):
        fake.disconnect()
        with pytest.raises(VenueUnavailableError, match="not connected"):
            await venue.place(order())
        for _ in range(50):
            await asyncio.sleep(0.002)
            if fake.connected:
                break
    assert fake.connected
    assert fake.connects == 3
    assert "reconnect failed" in caplog.text
    assert len(fake.tickers) == 2  # market data requested again on the new connection
    fake.trade(5_001.0)
    await settle()
    assert sink.of(PriceUpdate)[-1].price == 5_001.0
    await venue.stop()


async def test_positions_preview_and_history() -> None:
    fake = FakeIB()
    venue, _ = await started(fake)
    await venue.place(order(type="MARKET", price=None))
    [position] = await venue.positions(ACCOUNT)
    assert (position.symbol, position.asset_class, position.net_qty) == (ES, "FUTURES", 2.0)
    assert position.avg_entry == pytest.approx(5_000.0)  # averageCost / multiplier
    assert position.delta_exposure == pytest.approx(2 * 5_000.0 * 50)
    assert await venue.positions("U999") == []

    preview = await venue.preview(
        PreviewRequest(account_id=ACCOUNT, symbol=ES, side="BUY", qty=3.0)
    )
    assert (preview.mid_price, preview.worst_price) == (5_000.0, 5_000.25)
    assert preview.fee == pytest.approx(3 * COMMISSION_PER_UNIT)
    assert preview.fee_rate == pytest.approx(3 * COMMISSION_PER_UNIT / (3 * 5_000.25 * 50))
    assert "initial margin change 49,500.00" in preview.notes
    assert "top of book only" in preview.notes

    bars = await venue.history(ES, "1m", 5)
    assert len(bars) == 5
    assert fake.history_request == ("360 S", "1 min", "TRADES", 2)
    assert all(b.ts_open % 60_000 == 0 and b.asset_class == "FUTURES" for b in bars)
    assert bars[-1].quote_volume == pytest.approx(100 * 5_001.5)
    assert await venue.history(ES, "7m", 5) == []
    await venue.stop()


async def test_bracket_runs_end_to_end_on_ibkr(tmp_path: Path) -> None:
    fake = FakeIB()
    clock = Clock()
    venue = IbkrVenue(
        fake,  # type: ignore[arg-type]
        account_id=ACCOUNT,
        contracts={ES: Future("ES", "202603", "CME")},
        clock=clock,
        request_timeout_s=1.0,
    )
    engine = Engine(
        Store(tmp_path / "oms.sqlite"),
        {"ibkr": venue},
        clock=clock,
        retry=RetryPolicy(base_s=0.001, max_s=0.01),
    )
    await engine.start()

    async def drain() -> None:
        for _ in range(20):
            await engine.idle()
            await asyncio.sleep(0.001)
        await engine.idle()

    bracket = bracket_order(
        venue="ibkr",
        symbol=ES,
        account_id=ACCOUNT,
        entry_price=5_000.0,
        qty=2,
        take_profit_legs=[
            {"leg_id": "tp1", "target_price": 5_030.0, "qty_fraction": 0.5, "status": "PENDING"},
            {"leg_id": "tp2", "target_price": 5_060.0, "qty_fraction": 0.5, "status": "PENDING"},
        ],
        stop_loss_leg={"stop_price": 4_970.0, "trigger_type": "MARKET", "status": "PENDING"},
    )
    await engine.submit(bracket, BracketPolicy(breakeven=BreakevenRule(after_take_profits=1)))
    await drain()
    fake.trade(4_999.0)
    await drain()
    b = engine.get("b1")
    assert b.state == "BRACKETS_ACTIVE"
    working = {t.order.orderRef: t for t in fake.orders.values() if not t.isDone()}
    assert sorted((t.order.orderType, num(t.order.totalQuantity)) for t in working.values()) == [
        ("LMT", 1.0),
        ("LMT", 1.0),
        ("STP", 2.0),
    ]

    fake.trade(5_031.0)  # first target: the stop is modified in place to breakeven
    await drain()
    b = engine.get("b1")
    assert b.order.stop_loss_leg.stop_price == 5_000.0
    [stop_trade] = [t for t in fake.orders.values() if t.order.orderType == "STP"]
    assert (num(stop_trade.order.auxPrice), num(stop_trade.order.totalQuantity)) == (5_000, 1)
    assert stop_trade.order.orderRef == "b1.STOP.1"  # same order, changed

    fake.trade(4_998.0)
    await drain()
    b = engine.get("b1")
    assert b.state == "CLOSED"
    assert b.progress.close_reason == "stopped out"
    assert fake.position == pytest.approx(0.0)
    assert all(t.isDone() for t in fake.orders.values())
    assert b.progress.fees == pytest.approx(4 * COMMISSION_PER_UNIT)
    await engine.stop()


async def test_only_the_configured_account_reaches_tws() -> None:
    fake = FakeIB()
    venue, _ = await started(fake)
    assert (venue.holds(ACCOUNT), venue.holds("U999")) == (True, False)
    calls: list[str] = []
    for name in (
        "placeOrder",
        "reqAllOpenOrdersAsync",
        "reqCompletedOrdersAsync",
        "whatIfOrderAsync",
    ):
        setattr(fake, name, lambda *_, name=name: calls.append(name))
    [refused] = await venue.place(order(account_id="U999"))
    assert isinstance(refused, OrderRejected)
    assert ACCOUNT not in refused.reason
    assert await venue.lookup(order(account_id="U999")) is None
    with pytest.raises(VenueConfigError, match="does not trade account U999"):
        await venue.preview(PreviewRequest(account_id="U999", symbol=ES, side="BUY", qty=1.0))
    assert calls == []
    await venue.stop()
