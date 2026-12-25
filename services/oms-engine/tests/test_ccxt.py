"""Centralized exchanges through CCXT Pro: request translation (checked against real ccxt for
Binance USD-M), stops in conditional books, contract sizes, lost responses, refused amends,
stream reconnects, and a bracket run end to end through the engine."""

from __future__ import annotations

import asyncio
import dataclasses
import logging
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, urlsplit

import ccxt
import ccxt.pro
import pytest
from fake_ccxt import MAKER, TAKER, FakeExchange
from helpers import bracket_order

from quantterminal_oms.domain import (
    BracketPolicy,
    BreakevenRule,
    Event,
    OrderAccepted,
    OrderCancelled,
    OrderFilled,
    OrderRejected,
    OrderTriggered,
    PriceUpdate,
    VenueOrder,
)
from quantterminal_oms.engine import Engine, RetryPolicy
from quantterminal_oms.store import Store
from quantterminal_oms.venues import ccxt_venue
from quantterminal_oms.venues.base import (
    BookLevel,
    OrderBook,
    PreviewRequest,
    VenueConfigError,
    VenueUnavailableError,
)
from quantterminal_oms.venues.ccxt_venue import CcxtVenue, exchange_client_id

pytestmark = pytest.mark.anyio


class Clock:
    def __init__(self) -> None:
        self.now = 1_765_000_000_000

    def __call__(self) -> int:
        self.now += 1
        return self.now


def venue_for(fake: FakeExchange, *, streams: bool = False, **kwargs: Any) -> CcxtVenue:
    market_type = "swap" if fake.symbol.endswith(":USDT") else "spot"
    return CcxtVenue(
        fake,
        name="cex",
        account_id="main",
        market_type=market_type,  # type: ignore[arg-type]
        clock=Clock(),
        streams=streams,
        **kwargs,
    )


def order(slot: str = "ENTRY", **changes: Any) -> VenueOrder:
    raw: dict[str, Any] = {
        "client_id": f"b1.{slot}.1",
        "order_id": "b1",
        "account_id": "main",
        "venue": "cex",
        "symbol": "BTC-USDT",
        "slot": slot,
        "role": "ENTRY",
        "side": "BUY",
        "type": "LIMIT",
        "qty": 0.02,
        "price": 99_000.0,
    }
    raw.update(changes)
    return VenueOrder.model_validate(raw)


def stop(**changes: Any) -> VenueOrder:
    base = {
        "role": "STOP",
        "side": "SELL",
        "type": "STOP_MARKET",
        "price": None,
        "trigger_price": 97_000.0,
        "reduce_only": True,
    }
    return order("STOP", **{**base, **changes})


class Sink:
    def __init__(self) -> None:
        self.events: list[Event] = []

    async def __call__(self, venue: str, event: Event) -> None:
        self.events.append(event)


async def drain(fake: FakeExchange, *engines: Engine) -> None:
    for _ in range(200):
        for engine in engines:
            await engine.idle()
        await asyncio.sleep(0)
        if fake.quiet():
            for engine in engines:
                await engine.idle()
            await asyncio.sleep(0)
            if fake.quiet():
                return
    raise AssertionError("streams did not settle")


# -- translation ----------------------------------------------------------------------------------


def test_client_ids_are_short_alphanumeric_and_stable() -> None:
    cid = exchange_client_id("b1.STOP.2")
    assert cid == exchange_client_id("b1.STOP.2") != exchange_client_id("b1.STOP.3")
    assert len(cid) == 32
    assert cid.isalnum()


async def test_symbols_capabilities_and_contract_sizes() -> None:
    swap = venue_for(FakeExchange(contract_size=0.01))
    assert swap.market_symbol("BTC-USDT") == "BTC/USDT:USDT"
    assert swap.canonical("BTC/USDT:USDT") == "BTC-USDT"
    caps = swap.capabilities
    assert (caps.native_stop, caps.reduce_only, caps.reserves_balance) == (True, True, False)
    assert caps.amend
    assert not caps.amend_stops
    spec = await swap.instrument("BTC-USDT")
    # 0.1 contracts of 0.01 BTC: the OMS works in BTC.
    assert spec.lot_size == pytest.approx(0.001)
    assert spec.min_qty == pytest.approx(0.001)
    assert spec.tick_size == pytest.approx(0.1)
    with pytest.raises(VenueConfigError, match="does not list"):
        await swap.instrument("ETH-USDT")
    with pytest.raises(VenueConfigError, match="BASE-QUOTE"):
        swap.market_symbol("BTCUSDT")

    spot = venue_for(FakeExchange(market_type="spot"))
    assert spot.market_symbol("BTC-USDT") == "BTC/USDT"
    caps = spot.capabilities
    assert (caps.native_stop, caps.reduce_only, caps.reserves_balance) == (False, False, True)


async def test_orders_are_sent_in_contracts_with_reduce_only_stop_losses() -> None:
    fake = FakeExchange(contract_size=0.01)
    venue = venue_for(fake)
    events = await venue.place(order())
    assert isinstance(events[0], OrderAccepted)
    name, (symbol, kind, side, amount, price, params) = fake.calls[-1]
    assert (name, symbol, kind, side, amount, price) == (
        "create_order",
        "BTC/USDT:USDT",
        "limit",
        "buy",
        2.0,
        99_000.0,
    )
    assert params == {"clientOrderId": exchange_client_id("b1.ENTRY.1")}

    fake.trade(98_900.0)  # the entry fills, so the stop may reduce the position
    events = await venue.place(stop())
    assert isinstance(events[0], OrderAccepted)
    _, (_, kind, side, amount, price, params) = fake.calls[-1]
    assert (kind, side, amount, price) == ("market", "sell", 2.0, None)
    assert params == {
        "clientOrderId": exchange_client_id("b1.STOP.1"),
        "reduceOnly": True,
        "stopLossPrice": 97_000.0,
    }
    entry_stop = order(
        "ENTRY", client_id="b2.ENTRY.1", type="STOP_MARKET", price=None, trigger_price=101_000.0
    )
    await venue.place(entry_stop)
    _, (_, kind, _, _, _, params) = fake.calls[-1]
    assert kind == "market"
    assert params["triggerPrice"] == 101_000.0
    assert "stopLossPrice" not in params


async def test_refusals_reject_and_lost_responses_are_found_by_client_id() -> None:
    fake = FakeExchange()
    venue = venue_for(fake)
    fake.refuse["create_order"] = ccxt.InsufficientFunds("fakex Margin is insufficient.")
    events = await venue.place(order())
    assert isinstance(events[0], OrderRejected)
    assert "InsufficientFunds" in events[0].reason

    # The exchange takes the order but the response never arrives.
    fake.lose_response = ccxt.RequestTimeout("fakex POST timed out")
    with pytest.raises(VenueUnavailableError):
        await venue.place(order())
    fresh = venue_for(fake)  # e.g. after a restart: no memory of the exchange order id
    snapshot = await fresh.lookup(order())
    assert snapshot is not None
    assert snapshot.status == "OPEN"
    assert snapshot.venue_order_id == next(iter(fake.orders))
    # Sending it again would be refused as a duplicate rather than doubling the position.
    with pytest.raises(VenueUnavailableError, match="already at the exchange"):
        await fresh.place(order())
    assert len(fake.orders) == 1


async def test_stops_are_cancelled_and_looked_up_in_the_conditional_book() -> None:
    fake = FakeExchange()
    venue = venue_for(fake)
    await venue.place(order(price=100_000.0))
    fake.trade(99_990.0)
    await venue.place(stop())
    stop_id = next(iter(fake.algo))
    snapshot = await venue_for(fake).lookup(stop())
    assert snapshot is not None
    assert (snapshot.status, snapshot.venue_order_id, snapshot.trigger_price) == (
        "OPEN",
        stop_id,
        97_000.0,
    )
    events = await venue.cancel(stop())
    assert isinstance(events[0], OrderCancelled)
    assert fake.calls[-1] == ("cancel_order", (stop_id, "BTC/USDT:USDT", {"trigger": True}))
    with pytest.raises(VenueUnavailableError, match="cancel not confirmed"):
        await venue.cancel(stop())  # already gone: the engine looks it up


async def test_a_fired_stop_reports_the_fills_of_the_order_it_placed() -> None:
    fake = FakeExchange()
    venue = venue_for(fake)
    await venue.place(order(price=100_000.0))
    fake.trade(99_990.0)
    await venue.place(stop())
    fake.trade(96_500.0)
    snapshot = await venue_for(fake).lookup(stop())
    assert snapshot is not None
    assert snapshot.status == "FILLED"
    assert snapshot.triggered
    [fill] = snapshot.fills
    assert fill.qty == pytest.approx(0.02)
    assert fill.price == 96_500.0
    assert fake.position == pytest.approx(0.0)


async def test_refused_amend_withdraws_the_old_order() -> None:
    fake = FakeExchange()
    venue = venue_for(fake)
    await venue.place(order(price=100_000.0))
    fake.trade(99_990.0)
    tp = order(
        "TP:tp1", role="TAKE_PROFIT", side="SELL", price=103_000.0, reduce_only=True, qty=0.01
    )
    await venue.place(tp)
    tp_id = next(i for i, o in fake.orders.items() if o["side"] == "sell")
    events = await venue.amend(tp.model_copy(update={"price": 104_000.0}))
    assert isinstance(events[0], OrderAccepted)
    assert fake.orders[tp_id]["price"] == 104_000.0

    fake.refuse["edit_order"] = ccxt.InvalidOrder("fakex Price out of range.")
    events = await venue.amend(tp.model_copy(update={"price": 1.0}))
    assert isinstance(events[0], OrderRejected)
    assert fake.orders[tp_id]["status"] == "canceled"


async def test_streams_deliver_events_and_reconnect(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setattr(ccxt_venue, "_STREAM_BACKOFF_S", (0.001,))
    fake = FakeExchange()
    venue = venue_for(fake, streams=True)
    sink = Sink()
    await venue.start(sink)
    await venue.subscribe("BTC-USDT")
    fake.drop.add("orders")  # the first watch of the order stream fails
    with caplog.at_level(logging.WARNING, logger="quantterminal_oms.venues.ccxt"):
        await venue.place(order(price=100_000.0))
        fake.trade(99_990.0)
        await venue.place(stop())
        fake.trade(96_000.0)
        for _ in range(100):
            await asyncio.sleep(0.002)
            if fake.quiet():
                break
    assert "orders stream: NetworkError; reconnecting" in caplog.text
    kinds = [type(e).__name__ for e in sink.events if not isinstance(e, PriceUpdate)]
    assert "OrderTriggered" in kinds
    fills = {e.trade_id: e for e in sink.events if isinstance(e, OrderFilled)}
    assert sorted((f.client_id, f.price) for f in fills.values()) == [
        ("b1.ENTRY.1", 100_000.0),
        ("b1.STOP.1", 96_000.0),
    ]
    assert any(isinstance(e, OrderTriggered) and e.client_id == "b1.STOP.1" for e in sink.events)
    prices = [e.price for e in sink.events if isinstance(e, PriceUpdate)]
    assert prices[-1] == 96_000.0
    await venue.stop()
    assert fake.closed


@pytest.mark.parametrize(
    ("side", "fees", "expected"),
    [
        ("buy", [{"cost": 5.0, "currency": "USDT"}], (5.0, 0.0)),
        ("buy", [{"cost": 0.0001, "currency": "BTC"}], (10.0, 0.0001)),
        # A sell pays out of the proceeds; a fee in coins could only be an extra charge.
        ("sell", [{"cost": 0.0001, "currency": "BTC"}], (10.0, 0.0)),
        # Paid in the exchange's token: valued at the listed taker rate.
        ("buy", [{"cost": 0.008, "currency": "BNB"}], (0.1 * 100_000 * TAKER, 0.0)),
        ("buy", [{"cost": 0.0001, "currency": "BTC"}, {"cost": 1, "currency": "USDT"}], (11, 1e-4)),
        ("buy", [{"cost": 3.0, "currency": None}], (3.0, 0.0)),
        ("buy", [], (0.0, 0.0)),
    ],
)
async def test_fees_are_read_in_the_currency_they_were_charged_in(
    side: str, fees: list[dict[str, Any]], expected: tuple[float, float]
) -> None:
    trade = {
        "id": "T1",
        "order": "7",
        "symbol": "BTC/USDT",
        "side": side,
        "amount": 0.1,
        "price": 100_000.0,
        "timestamp": 1,
        "takerOrMaker": "taker",
        "fee": fees[0] if fees else None,
        "fees": fees,
    }
    spot = venue_for(FakeExchange(market_type="spot"))
    spot._track("b1.ENTRY.1", "7")
    fill = spot._fill_event(trade)
    assert fill is not None
    assert (fill.fee, fill.base_fee) == pytest.approx(expected)
    # A contract position does not shrink, whatever currency the fee is in.
    swap = venue_for(FakeExchange())
    swap._track("b1.ENTRY.1", "7")
    fill = swap._fill_event({**trade, "symbol": "BTC/USDT:USDT"})
    assert fill is not None
    assert (fill.fee, fill.base_fee) == pytest.approx((expected[0], 0.0))


async def test_a_fill_that_beats_the_answer_to_its_order_is_not_lost() -> None:
    fake = FakeExchange()
    fake.has["watchOrders"] = False
    fake.watch_orders = asyncio.Event().wait  # type: ignore[method-assign,assignment]
    fake.hold_answers = asyncio.Event()
    venue = venue_for(fake, streams=True)
    sink = Sink()
    await venue.start(sink)
    placing = asyncio.create_task(venue.place(order(type="MARKET", price=None)))
    for _ in range(20):
        await asyncio.sleep(0)
    assert fake.position == pytest.approx(0.02)
    assert sink.events == []  # whose fill this is, nobody knows yet
    fake.hold_answers.set()
    accepted, filled = await placing
    assert isinstance(accepted, OrderAccepted)
    assert isinstance(filled, OrderFilled)
    assert (filled.client_id, filled.qty) == ("b1.ENTRY.1", 0.02)
    await venue.stop()


async def test_preview_positions_and_history() -> None:
    fake = FakeExchange(contract_size=0.01)
    venue = venue_for(fake)
    preview = await venue.preview(
        PreviewRequest(account_id="main", symbol="BTC-USDT", side="BUY", qty=0.03)
    )
    # Levels of 2 contracts are 0.02 BTC each: 0.03 BTC takes one and a half levels.
    assert preview.fee_rate == TAKER
    assert preview.gas_fee == 0.0
    assert preview.worst_price == pytest.approx(100_001.5)
    assert preview.fillable_qty == pytest.approx(0.03)
    deep = await venue.preview(
        PreviewRequest(account_id="main", symbol="BTC-USDT", side="BUY", qty=3.0)
    )
    assert deep.fillable_qty == pytest.approx(0.1)  # five levels of 0.02 BTC
    assert any("no gas" in note for note in preview.notes)

    await venue.place(order(type="MARKET", price=None))
    [position] = await venue.positions("main")
    assert position.net_qty == pytest.approx(0.02)
    assert position.symbol == "BTC-USDT"
    assert await venue.positions("other") == []

    bars = await venue.history("BTC-USDT", "1m", 5)
    assert len(bars) == 5
    assert all(b.ts_open % 60_000 == 0 for b in bars)
    assert await venue.history("BTC-USDT", "7m", 5) == []


async def test_spot_positions_come_from_balances() -> None:
    fake = FakeExchange(market_type="spot")
    venue = venue_for(fake)
    await venue.subscribe("BTC-USDT")
    await venue.place(order(type="MARKET", price=None))
    [position] = await venue.positions("main")
    assert position.net_qty == pytest.approx(0.02)


async def test_bracket_runs_end_to_end_on_a_cex(tmp_path: Path) -> None:
    fake = FakeExchange(contract_size=0.01)
    clock = Clock()
    venue = CcxtVenue(
        fake, name="okx", account_id="main", market_type="swap", clock=clock, streams=True
    )
    engine = Engine(
        Store(tmp_path / "oms.sqlite"),
        {"okx": venue},
        clock=clock,
        retry=RetryPolicy(base_s=0.001, max_s=0.01),
    )
    await engine.start()
    bracket = bracket_order(
        venue="okx",
        account_id="main",
        entry_price=100_000.0,
        qty=0.02,
        take_profit_legs=[
            {"leg_id": "tp1", "target_price": 103_000.0, "qty_fraction": 0.5, "status": "PENDING"},
            {"leg_id": "tp2", "target_price": 106_000.0, "qty_fraction": 0.5, "status": "PENDING"},
        ],
        stop_loss_leg={"stop_price": 97_000.0, "trigger_type": "MARKET", "status": "PENDING"},
    )
    await engine.submit(bracket, BracketPolicy(breakeven=BreakevenRule(after_take_profits=1)))
    await drain(fake, engine)
    fake.trade(99_990.0)
    await drain(fake, engine)
    b = engine.get("b1")
    assert b.state == "BRACKETS_ACTIVE"
    assert sorted(o.slot for o in b.working_orders()) == ["STOP", "TP:tp1", "TP:tp2"]
    resting = sorted(
        (o["side"], o["amount"], o["price"]) for o in fake.orders.values() if o["status"] == "open"
    )
    assert resting == [("sell", 1.0, 103_000.0), ("sell", 1.0, 106_000.0)]
    [algo] = [o for o in fake.algo.values() if o["status"] == "open"]
    assert (algo["amount"], algo["triggerPrice"], algo["reduceOnly"]) == (2.0, 97_000.0, True)

    fake.trade(103_100.0)  # first target: the stop moves to breakeven for the rest
    await drain(fake, engine)
    b = engine.get("b1")
    assert b.order.stop_loss_leg.stop_price == 100_000.0
    open_stops = [o for o in fake.algo.values() if o["status"] == "open"]
    assert [(o["amount"], o["triggerPrice"]) for o in open_stops] == [(1.0, 100_000.0)]
    assert open_stops[0]["clientOrderId"] == exchange_client_id("b1.STOP.2")

    fake.trade(99_900.0)  # the stop fires at the exchange
    await drain(fake, engine)
    b = engine.get("b1")
    assert b.state == "CLOSED"
    assert b.progress.close_reason == "stopped out"
    assert fake.position == pytest.approx(0.0)
    assert not [o for o in fake.orders.values() if o["status"] == "open"]
    assert b.progress.realized_pnl == pytest.approx(0.01 * 3_000 - 0.01 * 100 - b.progress.fees)
    await engine.stop()


async def spot_bracket(tmp_path: Path, fake: FakeExchange) -> Engine:
    """An engine with a filled 0.02 BTC spot bracket: stop 97,000, targets 103,000 and 106,000."""
    fake.markets[fake.symbol]["precision"]["amount"] = 0.00001
    fake.markets[fake.symbol]["limits"]["amount"]["min"] = 0.00001
    clock = Clock()
    venue = CcxtVenue(
        fake, name="cex", account_id="main", market_type="spot", clock=clock, streams=True
    )
    engine = Engine(
        Store(tmp_path / "oms.sqlite"),
        {"cex": venue},
        clock=clock,
        retry=RetryPolicy(base_s=0.001, max_s=0.01),
    )
    await engine.start()
    bracket = bracket_order(
        venue="cex",
        account_id="main",
        entry_price=100_000.0,
        qty=0.02,
        take_profit_legs=[
            {"leg_id": "tp1", "target_price": 103_000.0, "qty_fraction": 0.5, "status": "PENDING"},
            {"leg_id": "tp2", "target_price": 106_000.0, "qty_fraction": 0.5, "status": "PENDING"},
        ],
        stop_loss_leg={"stop_price": 97_000.0, "trigger_type": "MARKET", "status": "PENDING"},
    )
    fake.trade(100_500.0)
    await engine.submit(bracket, BracketPolicy())
    await drain(fake, engine)
    fake.trade(99_990.0)
    await drain(fake, engine)
    assert engine.get("b1").state == "BRACKETS_ACTIVE"
    return engine


async def test_spot_exits_sell_the_coins_left_after_the_fee(tmp_path: Path) -> None:
    fake = FakeExchange(market_type="spot")
    fake.coin_fees = True
    engine = await spot_bracket(tmp_path, fake)
    held = 0.02 * (1 - MAKER)
    assert fake.balance["BTC"] == pytest.approx(held)
    targets = [o["amount"] for o in fake.orders.values() if o["status"] == "open"]
    assert sum(targets) == pytest.approx(0.01999)
    fake.trade(96_900.0)
    await drain(fake, engine)
    b = engine.get("b1")
    assert b.state == "CLOSED"
    assert b.progress.close_reason == "stopped out"
    assert not [a for a in b.progress.alerts if "rejected" in a]
    assert fake.balance["BTC"] == pytest.approx(held - 0.01999)
    # What the account made: the bracket's figure, less the 0.000006 BTC it still holds.
    spent = 100_000.0 - fake.balance["USDT"]
    assert -spent == pytest.approx(b.progress.realized_pnl - fake.balance["BTC"] * 100_000.0)
    await engine.stop()


async def test_a_stop_kept_here_sees_every_trade_of_a_batch(tmp_path: Path) -> None:
    fake = FakeExchange(market_type="spot")
    engine = await spot_bracket(tmp_path, fake)
    fake.trade(99_000.0, 96_900.0, 98_500.0)  # through the stop and back in one message
    await drain(fake, engine)
    b = engine.get("b1")
    assert b.state == "CLOSED"
    assert b.progress.close_reason == "stopped out"
    await engine.stop()


# -- real ccxt ----------------------------------------------------------------------------------

BINANCE_BTCUSDT = {
    "id": "BTCUSDT",
    "symbol": "BTC/USDT:USDT",
    "base": "BTC",
    "quote": "USDT",
    "settle": "USDT",
    "baseId": "BTC",
    "quoteId": "USDT",
    "settleId": "USDT",
    "type": "swap",
    "spot": False,
    "margin": False,
    "swap": True,
    "future": False,
    "option": False,
    "active": True,
    "contract": True,
    "linear": True,
    "inverse": False,
    "contractSize": 1.0,
    "taker": 0.0005,
    "maker": 0.0002,
    "precision": {"amount": 0.001, "price": 0.1},
    "limits": {"amount": {"min": 0.001}, "price": {}, "cost": {"min": 5}, "leverage": {}},
    "info": {
        "symbol": "BTCUSDT",
        "contractType": "PERPETUAL",
        "orderTypes": [
            "LIMIT",
            "MARKET",
            "STOP",
            "STOP_MARKET",
            "TAKE_PROFIT",
            "TAKE_PROFIT_MARKET",
            "TRAILING_STOP_MARKET",
        ],
    },
}


async def test_real_ccxt_sends_binance_the_requests_we_mean() -> None:
    """The adapter's params through ccxt's own Binance USD-M code, network replaced."""
    exchange = ccxt.pro.binanceusdm({"apiKey": "test-key", "secret": "test-secret"})
    exchange.set_markets([BINANCE_BTCUSDT])
    sent: list[tuple[str, str, dict[str, str]]] = []

    async def fetch(
        url: str, method: str = "GET", headers: Any = None, body: Any = None
    ) -> dict[str, Any]:
        parts = urlsplit(url)
        query = dict(parse_qsl(parts.query or (body or "")))
        sent.append((method, parts.path, query))
        if parts.path.endswith("/algoOrder"):
            return {
                "algoId": 3358,
                "clientAlgoId": query.get("clientAlgoId"),
                "algoType": "CONDITIONAL",
                "orderType": "STOP_MARKET",
                "symbol": "BTCUSDT",
                "side": query.get("side", "SELL"),
                "positionSide": "BOTH",
                "quantity": query.get("quantity", "0.02"),
                "algoStatus": "CANCELED" if method == "DELETE" else "NEW",
                "triggerPrice": query.get("triggerPrice", "97000"),
                "reduceOnly": True,
                "createTime": 1765000000000,
                "updateTime": 1765000000000,
            }
        return {
            "orderId": 42,
            "clientOrderId": query.get("newClientOrderId") or query.get("origClientOrderId"),
            "symbol": "BTCUSDT",
            "status": "CANCELED" if method == "DELETE" else "NEW",
            "price": query.get("price", "0"),
            "avgPrice": "0",
            "origQty": query.get("quantity", "0.01"),
            "executedQty": "0",
            "cumQuote": "0",
            "type": "LIMIT",
            "side": query.get("side", "SELL"),
            "positionSide": "BOTH",
            "reduceOnly": True,
            "timeInForce": "GTC",
            "updateTime": 1765000000000,
        }

    exchange.fetch = fetch
    venue = CcxtVenue(
        exchange,
        name="binance",
        account_id="main",
        market_type="swap",
        clock=Clock(),
        streams=False,
    )
    binance_order = order(venue="binance")
    binance_stop = stop(venue="binance")
    events = await venue.place(binance_stop)
    assert events == [OrderAccepted(ts=events[0].ts, client_id="b1.STOP.1", venue_order_id="3358")]
    method, path, query = sent[-1]
    assert (method, path) == ("POST", "/fapi/v1/algoOrder")
    assert query["clientAlgoId"] == exchange_client_id("b1.STOP.1")
    assert (query["type"], query["triggerPrice"], query["reduceOnly"], query["quantity"]) == (
        "STOP_MARKET",
        "97000",
        "true",
        "0.02",
    )
    await venue.cancel(binance_stop)
    method, path, query = sent[-1]
    assert (method, path, query["algoId"]) == ("DELETE", "/fapi/v1/algoOrder", "3358")

    tp = order(
        "TP:tp1",
        venue="binance",
        role="TAKE_PROFIT",
        side="SELL",
        price=103_000.0,
        qty=0.01,
        reduce_only=True,
    )
    await venue.place(tp)
    method, path, query = sent[-1]
    assert (method, path, query["type"], query["timeInForce"]) == (
        "POST",
        "/fapi/v1/order",
        "LIMIT",
        "GTC",
    )
    assert query["newClientOrderId"] == exchange_client_id("b1.TP:tp1.1")
    assert (query["reduceOnly"], query["price"]) == ("true", "103000")
    await venue.amend(tp.model_copy(update={"price": 104_000.0}))
    method, path, query = sent[-1]
    assert (method, path, query["orderId"], query["price"]) == (
        "PUT",
        "/fapi/v1/order",
        "42",
        "104000",
    )
    assert binance_order.client_id == "b1.ENTRY.1"
    await exchange.close()


async def test_a_venue_trades_only_the_kind_of_market_it_was_set_up_for() -> None:
    fake = FakeExchange(market_type="spot")
    spot = venue_for(fake)
    for symbol in ("BTC-USDT:USDT", "BTC-USDT:USDT-261225", "BTC/USDT-USDT"):
        with pytest.raises(VenueConfigError, match="BASE-QUOTE"):
            await spot.instrument(symbol)
    # An exchange that answers with another kind of market than the one asked for.
    for kind in ("swap", "future"):
        fake.markets["BTC/USDT"]["type"] = kind
        with pytest.raises(VenueConfigError, match="is not a spot market"):
            await spot.instrument("BTC-USDT")
    swap = venue_for(inverse := FakeExchange())
    inverse.markets["BTC/USDT:USDT"]["linear"] = False
    with pytest.raises(VenueConfigError, match="is not a linear swap market"):
        await swap.instrument("BTC-USDT")


async def test_a_preview_uses_no_old_book_and_only_its_own_account(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = FakeExchange()
    venue = venue_for(fake)
    old = OrderBook(bids=(BookLevel(1.0, 1.0),), asks=(BookLevel(3.0, 1.0),))
    venue._books.put("BTC-USDT", old)
    request = PreviewRequest(account_id="main", symbol="BTC-USDT", side="BUY", qty=0.01)
    assert (await venue.preview(request)).mid_price == 2.0
    venue.clock.now += 5_000  # type: ignore[attr-defined]
    assert (await venue.preview(request)).mid_price == pytest.approx(100_000.0, rel=1e-3)

    engine = Engine(Store(tmp_path / "oms.sqlite"), {"cex": venue}, clock=Clock())
    await engine.start()
    asked: list[str] = []
    for name in ("load_markets", "fetch_order_book", "create_order"):
        monkeypatch.setattr(fake, name, lambda *_, name=name: asked.append(name))
    foreign = dataclasses.replace(request, account_id="someone")
    with pytest.raises(VenueConfigError, match="does not trade account someone"):
        await engine.preview("cex", foreign)
    with pytest.raises(VenueConfigError, match="does not trade account someone"):
        await engine.submit(bracket_order(venue="cex", account_id="someone"), BracketPolicy())
    [refused] = await venue.place(order(account_id="someone"))
    assert isinstance(refused, OrderRejected)
    assert asked == []
    await engine.stop()
