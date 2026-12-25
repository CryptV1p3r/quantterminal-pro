"""The paper venue's fill model: book walks, latency, queues, stops, reduce-only, spot rules,
positions, persistence and previews."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from quantterminal_oms.domain import (
    Event,
    InstrumentSpec,
    OrderAccepted,
    OrderCancelled,
    OrderFilled,
    OrderRejected,
    OrderTriggered,
    PriceUpdate,
    VenueOrder,
)
from quantterminal_oms.venues.base import BookLevel, OrderBook, PreviewRequest
from quantterminal_oms.venues.paper import PaperConfig, PaperVenue

pytestmark = pytest.mark.anyio

SPEC = InstrumentSpec(symbol="BTC-USDT", tick_size=0.5, lot_size=0.001, min_qty=0.001)
BOOK = OrderBook(
    bids=(BookLevel(99.5, 1.0), BookLevel(99.0, 5.0), BookLevel(98.5, 10.0)),
    asks=(BookLevel(100.0, 1.0), BookLevel(100.5, 2.0), BookLevel(101.0, 3.0)),
    ts=1,
)


class Clock:
    def __init__(self) -> None:
        self.now = 1_765_000_000_000

    def __call__(self) -> int:
        self.now += 1
        return self.now


class Recorder:
    def __init__(self) -> None:
        self.events: list[Event] = []

    async def __call__(self, venue: str, event: Event) -> None:
        assert venue == "paper"
        self.events.append(event)

    def of(self, kind: type[Any], client_id: str | None = None) -> list[Any]:
        return [
            e
            for e in self.events
            if isinstance(e, kind)
            and (client_id is None or getattr(e, "client_id", None) == client_id)
        ]


def order(client_id: str, side: str, type_: str, qty: float, **extra: Any) -> VenueOrder:
    return VenueOrder.model_validate(
        {
            "client_id": client_id,
            "order_id": client_id.split(".")[0],
            "account_id": "acct",
            "venue": "paper",
            "symbol": "BTC-USDT",
            "slot": "ENTRY",
            "role": "ENTRY",
            "side": side,
            "type": type_,
            "qty": qty,
            **extra,
        }
    )


async def venue(
    tmp_path: Path | None = None, *, book: OrderBook | None = BOOK, **config: Any
) -> tuple[PaperVenue, Recorder]:
    v = PaperVenue(
        {"BTC-USDT": SPEC},
        config=PaperConfig(**{"latency_ms": 0, **config}),
        clock=Clock(),
        state_path=None if tmp_path is None else tmp_path / "paper.json",
    )
    sink = Recorder()
    await v.start(sink)
    if book is not None:
        await v.on_book("BTC-USDT", book)
    return v, sink


async def test_market_order_walks_the_book_one_fill_per_level() -> None:
    v, sink = await venue()
    acks = await v.place(order("m.1", "BUY", "MARKET", 3.5))
    assert isinstance(acks[0], OrderAccepted)
    await v.idle()
    fills = sink.of(OrderFilled)
    assert [(f.qty, f.price, f.liquidity) for f in fills] == [
        (1.0, 100.0, "TAKER"),
        (2.0, 100.5, "TAKER"),
        (0.5, 101.0, "TAKER"),
    ]
    assert sum(f.fee for f in fills) == pytest.approx(0.0005 * (100 + 201 + 50.5))
    snapshot = await v.lookup(order("m.1", "BUY", "MARKET", 3.5))
    assert snapshot is not None
    assert snapshot.status == "FILLED"
    assert len(snapshot.fills) == 3


async def test_depth_beyond_the_snapshot_costs_extra() -> None:
    v, sink = await venue()
    await v.place(order("m.1", "SELL", "MARKET", 20.0))
    await v.idle()
    fills = sink.of(OrderFilled)
    assert [f.price for f in fills] == [99.5, 99.0, 98.5, pytest.approx(98.5 * (1 - 0.001))]
    assert sum(f.qty for f in fills) == pytest.approx(20.0)


async def test_latency_executes_against_the_book_on_arrival() -> None:
    v, sink = await venue(latency_ms=30)
    await v.place(order("m.1", "BUY", "MARKET", 1.0))
    moved = OrderBook(bids=(BookLevel(104.5, 1),), asks=(BookLevel(105.0, 5),), ts=2)
    await v.on_book("BTC-USDT", moved)  # the market moves while the order is in flight
    assert sink.of(OrderFilled) == []
    await v.idle()
    assert [f.price for f in sink.of(OrderFilled)] == [105.0]


async def test_no_book_uses_last_trade_plus_slippage_and_no_price_rejects() -> None:
    v, sink = await venue(book=None)
    await v.place(order("m.1", "BUY", "MARKET", 1.0))
    await v.idle()
    assert sink.of(OrderRejected)[0].reason == "no market data"
    await v.on_trade("BTC-USDT", 200.0, 1.0, "BUY", 5)
    await v.place(order("m.2", "BUY", "MARKET", 1.0))
    await v.idle()
    assert sink.of(OrderFilled)[0].price == pytest.approx(200.0 * 1.0005)


async def test_marketable_limit_takes_then_rests() -> None:
    v, sink = await venue()
    await v.place(order("l.1", "BUY", "LIMIT", 4.0, price=100.5))
    await v.idle()
    assert [(f.qty, f.price, f.liquidity) for f in sink.of(OrderFilled)] == [
        (1.0, 100.0, "TAKER"),
        (2.0, 100.5, "TAKER"),
    ]
    snapshot = await v.lookup(order("l.1", "BUY", "LIMIT", 4.0, price=100.5))
    assert snapshot is not None
    assert snapshot.status == "OPEN"


async def test_resting_limit_waits_for_the_queue_ahead() -> None:
    v, sink = await venue()
    await v.place(order("l.1", "BUY", "LIMIT", 2.0, price=99.0))  # 5.0 visible ahead
    await v.idle()
    await v.on_trade("BTC-USDT", 99.0, 3.0, "SELL", 10)
    assert sink.of(OrderFilled) == []
    await v.on_trade("BTC-USDT", 99.0, 3.0, "BUY", 11)  # buyer-initiated: not against bids
    assert sink.of(OrderFilled) == []
    await v.on_trade("BTC-USDT", 99.0, 3.0, "SELL", 12)  # 2.0 left ahead, 1.0 for us
    assert [(f.qty, f.price, f.liquidity) for f in sink.of(OrderFilled)] == [(1.0, 99.0, "MAKER")]
    await v.on_trade("BTC-USDT", 98.5, 0.1, "SELL", 13)  # traded through our price
    assert [f.qty for f in sink.of(OrderFilled)] == [1.0, 1.0]


async def test_visible_size_drops_shorten_the_queue_and_crossing_books_fill() -> None:
    v, sink = await venue()
    await v.place(order("l.1", "BUY", "LIMIT", 1.0, price=99.0))
    await v.idle()
    thin = OrderBook(bids=(BookLevel(99.5, 1), BookLevel(99.0, 0.5)), asks=BOOK.asks, ts=2)
    await v.on_book("BTC-USDT", thin)
    await v.on_trade("BTC-USDT", 99.0, 1.0, "SELL", 3)
    assert [f.qty for f in sink.of(OrderFilled)] == [0.5]
    crossed = OrderBook(bids=(BookLevel(98.0, 1),), asks=(BookLevel(98.5, 1),), ts=4)
    await v.on_book("BTC-USDT", crossed)
    assert [(f.qty, f.price) for f in sink.of(OrderFilled)] == [(0.5, 99.0), (0.5, 99.0)]


async def test_stop_market_triggers_on_trades_and_executes_as_market() -> None:
    v, sink = await venue()
    await v.place(order("long.1", "BUY", "MARKET", 1.0))
    await v.idle()
    stop = order("s.1", "SELL", "STOP_MARKET", 1.0, trigger_price=97.0, reduce_only=True)
    assert isinstance((await v.place(stop))[0], OrderAccepted)
    await v.idle()
    await v.on_trade("BTC-USDT", 97.5, 1.0, "SELL", 5)
    assert sink.of(OrderTriggered) == []
    low = OrderBook(bids=(BookLevel(96.5, 0.4), BookLevel(96.0, 5)), asks=(BookLevel(97, 1),), ts=6)
    await v.on_book("BTC-USDT", low)
    await v.on_trade("BTC-USDT", 97.0, 1.0, "SELL", 7)
    await v.idle()
    assert [e.client_id for e in sink.of(OrderTriggered)] == ["s.1"]
    assert [(f.qty, f.price) for f in sink.of(OrderFilled, "s.1")] == [(0.4, 96.5), (0.6, 96.0)]
    [position] = await v.positions("acct")
    assert position.net_qty == 0.0
    assert position.realized_pnl == pytest.approx(
        0.4 * 96.5 + 0.6 * 96.0 - 100.0 - sum(f.fee for f in sink.of(OrderFilled))
    )


async def test_stop_through_the_market_is_rejected() -> None:
    v, _ = await venue()
    await v.on_trade("BTC-USDT", 99.5, 1.0, "SELL", 2)
    events = await v.place(order("s.1", "BUY", "STOP_MARKET", 1.0, trigger_price=99.0))
    assert isinstance(events[0], OrderRejected)
    assert events[0].reason == "stop would trigger immediately"


async def test_reduce_only_is_refused_flat_and_trimmed_to_the_position() -> None:
    v, sink = await venue()
    refused = await v.place(order("r.1", "SELL", "MARKET", 1.0, reduce_only=True))
    assert isinstance(refused[0], OrderRejected)
    await v.place(order("long.1", "BUY", "MARKET", 0.6))
    await v.idle()
    await v.place(order("r.2", "SELL", "MARKET", 1.0, reduce_only=True))
    await v.idle()
    assert [f.qty for f in sink.of(OrderFilled, "r.2")] == [pytest.approx(0.6)]
    assert sink.of(OrderCancelled, "r.2")[0].reason == "reduce-only: position closed"
    [position] = await v.positions("acct")
    assert position.net_qty == 0.0


async def test_spot_mode_reserves_balance_and_has_no_stops() -> None:
    v, _ = await venue(spot=True)
    assert v.capabilities.reserves_balance
    assert not v.capabilities.native_stop
    no_stop = await v.place(order("s.1", "SELL", "STOP_MARKET", 1.0, trigger_price=90.0))
    assert isinstance(no_stop[0], OrderRejected)
    short = await v.place(order("x.1", "SELL", "LIMIT", 1.0, price=110.0))
    assert isinstance(short[0], OrderRejected)
    assert short[0].reason == "insufficient balance"
    await v.place(order("buy.1", "BUY", "MARKET", 1.0))
    await v.idle()
    assert isinstance(
        (await v.place(order("tp.1", "SELL", "LIMIT", 0.6, price=110.0)))[0], OrderAccepted
    )
    over = await v.place(order("tp.2", "SELL", "LIMIT", 0.6, price=120.0))
    assert isinstance(over[0], OrderRejected)  # 0.6 of the 1.0 is already reserved
    await v.cancel(order("tp.1", "SELL", "LIMIT", 0.6, price=110.0))
    assert isinstance(
        (await v.place(order("tp.3", "SELL", "LIMIT", 1.0, price=120.0)))[0], OrderAccepted
    )


async def test_resend_with_the_same_client_id_is_deduplicated() -> None:
    v, _ = await venue()
    first = order("l.1", "BUY", "LIMIT", 1.0, price=90.0)
    a = await v.place(first)
    b = await v.place(first)
    assert isinstance(a[0], OrderAccepted)
    assert isinstance(b[0], OrderAccepted)
    assert a[0].venue_order_id == b[0].venue_order_id
    clash = await v.place(order("l.1", "BUY", "LIMIT", 2.0, price=90.0))
    assert isinstance(clash[0], OrderRejected)
    assert clash[0].reason == "duplicate client id"
    rejected = order("r.1", "SELL", "MARKET", 1.0, reduce_only=True)
    await v.place(rejected)
    assert isinstance((await v.place(rejected))[0], OrderRejected)


async def test_amend_moves_to_the_back_of_the_new_queue_and_can_cross() -> None:
    v, sink = await venue()
    resting = order("l.1", "BUY", "LIMIT", 1.0, price=98.5)
    await v.place(resting)
    await v.idle()
    await v.amend(resting.model_copy(update={"price": 99.0}))
    await v.on_trade("BTC-USDT", 99.0, 5.0, "SELL", 3)  # exactly the 5.0 queued ahead
    assert sink.of(OrderFilled) == []
    events = await v.amend(resting.model_copy(update={"price": 100.0}))
    assert [(e.qty, e.price, e.liquidity) for e in events if isinstance(e, OrderFilled)] == [
        (1.0, 100.0, "TAKER")
    ]
    gone = await v.amend(order("nope.1", "BUY", "LIMIT", 1.0, price=1.0))
    assert isinstance(gone[0], OrderRejected)


async def test_positions_use_average_cost() -> None:
    v, _ = await venue()
    await v.place(order("a.1", "BUY", "MARKET", 1.0))  # 100.0
    await v.idle()
    await v.place(order("a.2", "BUY", "MARKET", 2.0))  # 100.5 x2
    await v.idle()
    [p] = await v.positions("acct")
    assert p.net_qty == pytest.approx(3.0)
    assert p.avg_entry == pytest.approx((100.0 + 201.0) / 3)
    await v.on_trade("BTC-USDT", 102.0, 1.0, "BUY", 9)
    [p] = await v.positions("acct")
    assert p.unrealized_pnl == pytest.approx((102.0 - 301.0 / 3) * 3)
    assert p.margin_used == pytest.approx(3 * 102.0)
    await v.place(order("a.3", "SELL", "MARKET", 2.0, reduce_only=True))  # 99.5, 99.0
    await v.idle()
    [p] = await v.positions("acct")
    assert p.net_qty == pytest.approx(1.0)
    assert p.avg_entry == pytest.approx(301.0 / 3)
    fees = (301.0 + 198.5) * 0.0005
    assert p.realized_pnl == pytest.approx(198.5 - 2 * 301.0 / 3 - fees)
    assert p.issues() == []
    assert await v.positions("other") == []


async def test_a_long_and_a_short_stand_side_by_side() -> None:
    v, sink = await venue()
    await v.place(order("long.1", "BUY", "MARKET", 1.0))  # 100.0
    await v.idle()
    await v.place(order("short.1", "SELL", "MARKET", 1.0))  # 99.5
    await v.idle()
    long, short = await v.positions("acct")
    assert [(p.position_id, p.net_qty, p.avg_entry) for p in (long, short)] == [
        ("acct:paper:BTC-USDT:long", 1.0, 100.0),
        ("acct:paper:BTC-USDT:short", -1.0, 99.5),
    ]
    assert (long.issues(), short.issues()) == ([], [])
    # Each has its own stop, and one that closes leaves the other alone.
    for exit_ in (
        order("long.2", "SELL", "STOP_MARKET", 1.0, trigger_price=97.0, reduce_only=True),
        order("short.2", "BUY", "STOP_MARKET", 1.0, trigger_price=103.0, reduce_only=True),
    ):
        assert isinstance((await v.place(exit_))[0], OrderAccepted)
    await v.idle()
    await v.on_trade("BTC-USDT", 97.0, 1.0, "SELL", 5)
    await v.idle()
    assert [f.qty for f in sink.of(OrderFilled, "long.2")] == [pytest.approx(1.0)]
    assert sink.of(OrderFilled, "short.2") == []
    long, short = await v.positions("acct")
    assert (long.net_qty, short.net_qty) == (0.0, -1.0)
    assert short.unrealized_pnl == pytest.approx(2.5)


async def test_positions_from_an_older_file_are_separated(tmp_path: Path) -> None:
    v, _ = await venue(tmp_path)
    for o in (
        order("a.1", "BUY", "MARKET", 1.0),  # 100.0
        order("a.2", "SELL", "MARKET", 0.4, reduce_only=True),  # 99.5
        order("b.1", "SELL", "MARKET", 0.6),  # 99.5
    ):
        await v.place(o)
        await v.idle()
    before = await v.positions("acct")
    assert [p.net_qty for p in before] == [pytest.approx(0.6), pytest.approx(-0.6)]
    await v.stop()
    # The older file had one position for both, which came out flat.
    [file] = [p for p in tmp_path.iterdir() if p.suffix == ".json"]
    state = json.loads(file.read_text())
    state["positions"] = [
        {"account_id": "acct", "symbol": "BTC-USDT", "qty": 0, "avg": 0, "realized": 0, "fees": 0}
    ]
    file.write_text(json.dumps(state))
    again, _ = await venue(tmp_path)
    assert await again.positions("acct") == before


async def test_state_survives_a_restart(tmp_path: Path) -> None:
    v, _ = await venue(tmp_path)
    await v.place(order("a.1", "BUY", "MARKET", 1.0))
    await v.idle()
    resting = order("tp.1", "SELL", "LIMIT", 1.0, price=110.0, reduce_only=True)
    await v.place(resting)
    await v.idle()
    await v.stop()

    again, sink = await venue(tmp_path, book=None)
    [p] = await again.positions("acct")
    assert p.net_qty == pytest.approx(1.0)
    snapshot = await again.lookup(resting)
    assert snapshot is not None
    assert snapshot.status == "OPEN"
    assert (await again.lookup(order("a.1", "BUY", "MARKET", 1.0))).status == "FILLED"  # type: ignore[union-attr]
    await again.on_trade("BTC-USDT", 111.0, 1.0, "BUY", 50)
    assert [(f.qty, f.price) for f in sink.of(OrderFilled, "tp.1")] == [(1.0, 110.0)]
    assert await again.lookup(order("never.1", "BUY", "MARKET", 1.0)) is None


async def test_ended_orders_are_dropped_after_an_hour(tmp_path: Path) -> None:
    v, _ = await venue(tmp_path)
    clock = v._clock
    assert isinstance(clock, Clock)
    entry = order("a.1", "BUY", "MARKET", 1.0)
    await v.place(entry)
    await v.idle()
    resting = order("tp.1", "SELL", "LIMIT", 1.0, price=110.0, reduce_only=True)
    refused = order("no.1", "BUY", "MARKET", 0.0001)
    cancelled = order("c.1", "BUY", "LIMIT", 1.0, price=50.0)
    for o in (resting, refused, cancelled):
        await v.place(o)
        await v.idle()
    await v.cancel(cancelled)
    before = await v.positions("acct")

    clock.now += 50 * 60_000
    await v.place(order("d.1", "BUY", "LIMIT", 1.0, price=50.0))
    await v.idle()
    assert isinstance((await v.place(entry))[0], OrderAccepted)  # a re-send is still recognised
    assert (await v.lookup(entry)).status == "FILLED"  # type: ignore[union-attr]

    clock.now += 11 * 60_000
    await v.place(order("d.2", "BUY", "LIMIT", 1.0, price=50.0))
    await v.idle()
    for ended in (entry, refused, cancelled):
        assert await v.lookup(ended) is None
    assert (await v.lookup(resting)).status == "OPEN"  # type: ignore[union-attr]
    assert await v.positions("acct") == before
    saved = json.loads((tmp_path / "paper.json").read_text())
    assert [o["client_id"] for o in saved["orders"]] == ["tp.1", "d.1", "d.2"]


async def test_an_order_that_ended_before_a_long_stop_is_still_known(tmp_path: Path) -> None:
    """The engine asks for it after the start: a fill it had not stored must not be lost."""
    v, _ = await venue(tmp_path)
    entry = order("a.1", "BUY", "MARKET", 1.0)
    await v.place(entry)
    await v.idle()
    await v.stop()
    again, _ = await venue(tmp_path)
    clock = again._clock
    assert isinstance(clock, Clock)
    clock.now += 7 * 24 * 3_600_000
    await again.place(order("b.1", "BUY", "LIMIT", 1.0, price=50.0))
    await again.idle()
    assert (await again.lookup(entry)).status == "FILLED"  # type: ignore[union-attr]


@pytest.mark.parametrize(
    ("type_", "extra"),
    [("MARKET", {}), ("LIMIT", {"price": 50.0}), ("STOP_MARKET", {"trigger_price": 120.0})],
)
async def test_an_order_beyond_any_value_is_refused(type_: str, extra: dict[str, float]) -> None:
    v, sink = await venue()
    [answer] = await v.place(order("big.1", "BUY", type_, 1.7e307, **extra))
    assert isinstance(answer, OrderRejected)
    assert "too large" in answer.reason
    await v.idle()
    assert sink.events == []


async def test_a_waiting_order_beyond_any_value_ends_at_its_first_price() -> None:
    v, sink = await venue()
    big, other = (order(f"{name}.1", "BUY", "LIMIT", 1.0, price=99.0) for name in ("big", "ok"))
    for o in (big, other):
        await v.place(o)
        await v.idle()
    # Amended, or placed by an earlier version: nothing has looked at its size yet.
    await v.amend(big.model_copy(update={"qty": 1.7e307}))
    await v.on_book("BTC-USDT", OrderBook(bids=BOOK.bids, asks=(BookLevel(98.0, 1.0),), ts=2))
    assert [(c.client_id, "too large" in c.reason) for c in sink.of(OrderCancelled)] == [
        ("big.1", True)
    ]
    assert [(f.client_id, f.qty) for f in sink.of(OrderFilled)] == [("ok.1", 1.0)]


async def test_a_position_can_always_be_closed() -> None:
    v, sink = await venue()
    await v.place(order("in.1", "BUY", "MARKET", 9e15))
    await v.idle()
    await v.on_trade("BTC-USDT", 900.0, 1.0, "BUY", 2)
    [answer] = await v.place(order("out.1", "SELL", "MARKET", 9e15, reduce_only=True))
    assert isinstance(answer, OrderAccepted)
    await v.idle()
    assert sum(f.qty for f in sink.of(OrderFilled, "out.1")) == pytest.approx(9e15)


async def test_an_event_that_cannot_be_used_does_not_hold_back_the_others() -> None:
    v, sink = await venue()
    for name in ("a", "b"):
        await v.place(order(f"{name}.1", "BUY", "LIMIT", 1.0, price=99.0))
        await v.idle()

    async def picky(name: str, event: Event) -> None:
        if getattr(event, "client_id", None) == "a.1":
            raise RuntimeError("not this one")
        await sink(name, event)

    v._sink = picky
    await v.on_book("BTC-USDT", OrderBook(bids=BOOK.bids, asks=(BookLevel(98.0, 1.0),), ts=2))
    assert [f.client_id for f in sink.of(OrderFilled)] == ["b.1"]


async def test_price_updates_only_for_subscribed_symbols() -> None:
    v, sink = await venue()
    await v.on_trade("BTC-USDT", 100.0, 1.0, "BUY", 1)
    assert sink.of(PriceUpdate) == []
    await v.subscribe("BTC-USDT")
    await v.on_trade("BTC-USDT", 100.5, 1.0, "BUY", 2)
    assert [e.price for e in sink.of(PriceUpdate)] == [100.5]


async def test_preview_reports_slippage_and_fees() -> None:
    v, _ = await venue()
    preview = await v.preview(
        PreviewRequest(account_id="acct", symbol="BTC-USDT", side="BUY", qty=3.0)
    )
    avg = (100.0 + 201.0) / 3  # 1 @ 100.0 + 2 @ 100.5
    assert preview.mid_price == 99.75
    assert preview.expected_avg_price == pytest.approx(avg)
    assert preview.worst_price == 100.5
    assert preview.slippage_bps == pytest.approx((avg - 99.75) / 99.75 * 10_000)
    assert preview.fee == pytest.approx(3.0 * avg * 0.0005)
    assert preview.gas_fee == 0.0
    limited = await v.preview(
        PreviewRequest(account_id="acct", symbol="BTC-USDT", side="SELL", qty=3.0, limit_price=99.5)
    )
    assert limited.fillable_qty == 1.0
    assert limited.notes


async def test_cancel_in_flight_never_reaches_the_book() -> None:
    v, sink = await venue(latency_ms=30)
    o = order("l.1", "BUY", "LIMIT", 1.0, price=100.0)
    await v.place(o)
    cancelled = await v.cancel(o)
    assert isinstance(cancelled[0], OrderCancelled)
    await v.idle()
    assert sink.of(OrderFilled) == []
    assert await v.cancel(o) == []
    await asyncio.sleep(0)
