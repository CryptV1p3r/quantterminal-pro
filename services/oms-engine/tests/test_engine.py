"""The engine against the paper venue: full bracket lifecycles, crash recovery between commit
and send, lost responses, venue outages, fills that happen while the OMS is down, ATR trailing
from live bars, and user requests."""

from __future__ import annotations

import asyncio
import sqlite3
from pathlib import Path
from typing import Any

import pyarrow as pa
import pytest
from helpers import bracket_order

from quantterminal import NormalizedBar, indicators
from quantterminal_oms import machine
from quantterminal_oms.domain import (
    AtrTrail,
    BracketPolicy,
    BreakevenRule,
    CancelRequested,
    Event,
    FlattenRequested,
    InstrumentSpec,
    OrderFilled,
    OrderRejected,
    StopMoveRequested,
    VenueOrder,
)
from quantterminal_oms.engine import LATE_FILL_MS, Engine, RetryPolicy
from quantterminal_oms.machine import InvalidRequestError, ManagedBracket
from quantterminal_oms.store import Store, UnknownBracketError
from quantterminal_oms.venues.base import (
    BookLevel,
    ExecutionPreview,
    OrderBook,
    OrderSnapshot,
    PreviewRequest,
    Sink,
    Venue,
    VenueConfigError,
    VenueUnavailableError,
)
from quantterminal_oms.venues.paper import PaperConfig, PaperVenue

pytestmark = pytest.mark.anyio

SPEC = InstrumentSpec(symbol="BTC-USDT", tick_size=0.5, lot_size=0.001, min_qty=0.001)
FAST = RetryPolicy(base_s=0.001, max_s=0.01)


class Clock:
    def __init__(self) -> None:
        self.now = 1_765_000_000_000

    def __call__(self) -> int:
        self.now += 1
        return self.now


def book(bid: float, ask: float, size: float = 5.0) -> OrderBook:
    return OrderBook(
        bids=(BookLevel(bid, size), BookLevel(bid - 0.5, size * 4)),
        asks=(BookLevel(ask, size), BookLevel(ask + 0.5, size * 4)),
    )


class Market:
    """Drives the paper venue's market data and waits for the engine to settle."""

    def __init__(self, paper: PaperVenue, clock: Clock) -> None:
        self.paper = paper
        self.clock = clock

    async def quote(self, bid: float, ask: float) -> None:
        await self.paper.on_book("BTC-USDT", book(bid, ask))

    async def trade(self, price: float, size: float = 50.0, aggressor: str = "SELL") -> None:
        await self.paper.on_trade("BTC-USDT", price, size, aggressor, self.clock())  # type: ignore[arg-type]


async def settle(engine: Engine, paper: PaperVenue) -> None:
    for _ in range(4):
        await paper.idle()
        await engine.idle()
        await asyncio.sleep(0)


class Flaky(Venue):
    """The paper venue behind a faulty network: requests can hang, fail before arriving, or
    arrive and lose their response."""

    def __init__(self, inner: PaperVenue) -> None:
        self.inner = inner
        self.name = inner.name
        self.capabilities = inner.capabilities
        self.hang_places = 0
        self.fail_before = 0
        self.fail_after = 0
        self.fail_lookups = 0
        self.fail_subscribes = 0
        self.refuse: dict[str, int] = {}
        """How many orders of a role the venue rejects."""
        self.places = 0
        self.lookups = 0
        self.gate = asyncio.Event()

    async def start(self, sink: Sink) -> None:
        await self.inner.start(sink)

    async def stop(self) -> None:
        await self.inner.stop()

    async def instrument(self, symbol: str) -> InstrumentSpec:
        return await self.inner.instrument(symbol)

    async def place(self, order: VenueOrder) -> list[Event]:
        self.places += 1
        if self.hang_places:
            self.hang_places -= 1
            await self.gate.wait()  # never set: the process "dies" while sending
        if self.fail_before:
            self.fail_before -= 1
            raise VenueUnavailableError("connect timeout")
        if self.refuse.get(order.role):
            self.refuse[order.role] -= 1
            return [
                OrderRejected(
                    ts=self.inner._clock(), client_id=order.client_id, reason="insufficient balance"
                )
            ]
        events = await self.inner.place(order)
        if self.fail_after:
            self.fail_after -= 1
            raise VenueUnavailableError("read timeout")
        return events

    async def cancel(self, order: VenueOrder) -> list[Event]:
        return await self.inner.cancel(order)

    async def amend(self, order: VenueOrder) -> list[Event]:
        return await self.inner.amend(order)

    async def lookup(self, order: VenueOrder) -> OrderSnapshot | None:
        self.lookups += 1
        if self.fail_lookups:
            self.fail_lookups -= 1
            raise VenueUnavailableError("venue down")
        return await self.inner.lookup(order)

    async def subscribe(self, symbol: str) -> None:
        if self.fail_subscribes:
            self.fail_subscribes -= 1
            raise VenueUnavailableError("venue down")
        await self.inner.subscribe(symbol)

    async def positions(self, account_id: str) -> list[Any]:
        return await self.inner.positions(account_id)

    async def preview(self, request: PreviewRequest) -> ExecutionPreview:
        return await self.inner.preview(request)

    async def history(self, symbol: str, timeframe: str, limit: int) -> list[NormalizedBar]:
        return await self.inner.history(symbol, timeframe, limit)


def paper_venue(clock: Clock, tmp_path: Path, **config: Any) -> PaperVenue:
    return PaperVenue(
        {"BTC-USDT": SPEC},
        config=PaperConfig(**{"latency_ms": 0, **config}),
        clock=clock,
        state_path=tmp_path / "paper.json",
    )


async def running(
    tmp_path: Path, venue: Venue, clock: Clock, *, name: str = "oms.sqlite"
) -> Engine:
    engine = Engine(Store(tmp_path / name), {venue.name: venue}, clock=clock, retry=FAST)
    await engine.start()
    return engine


async def at_paper(paper: PaperVenue, b: ManagedBracket, slot: str) -> OrderSnapshot:
    order = b.slot_order(slot)
    assert order is not None, f"no working {slot}"
    snapshot = await paper.lookup(order)
    assert snapshot is not None
    return snapshot


async def test_full_lifecycle_entry_targets_breakeven_and_stop(tmp_path: Path) -> None:
    clock = Clock()
    paper = paper_venue(clock, tmp_path)
    market = Market(paper, clock)
    engine = await running(tmp_path, paper, clock)
    seen: list[str] = []
    engine.listen(lambda b: seen.append(b.state))
    await market.quote(99.5, 100.5)
    b = await engine.submit(
        bracket_order(), BracketPolicy(breakeven=BreakevenRule(after_take_profits=1))
    )
    await settle(engine, paper)
    assert engine.get(b.order_id).state == "ENTRY_SUBMITTED"

    await market.trade(100.0)  # sells hit our 100.0 bid (nothing queued ahead at 100.0)
    await settle(engine, paper)
    b = engine.get("b1")
    assert b.state == "BRACKETS_ACTIVE"
    assert sorted(o.slot for o in b.working_orders()) == ["STOP", "TP:tp1", "TP:tp2"]
    stop = await at_paper(paper, b, "STOP")
    assert (stop.status, stop.trigger_price, stop.qty) == ("OPEN", 95.0, 1.0)
    [position] = await engine.positions("acct")
    assert position.net_qty == pytest.approx(1.0)

    await market.quote(110.0, 111.0)
    await market.trade(111.0, aggressor="BUY")  # through the first target
    await settle(engine, paper)
    b = engine.get("b1")
    assert b.progress.tp_filled == {"tp1": pytest.approx(0.5)}
    assert b.order.stop_loss_leg.stop_price == 100.0  # break-even after the first target
    stop = await at_paper(paper, b, "STOP")
    assert stop.trigger_price == 100.0
    assert stop.qty == pytest.approx(0.5)

    await market.quote(98.5, 99.0)
    await market.trade(99.5)
    await settle(engine, paper)
    b = engine.get("b1")
    assert b.state == "CLOSED"
    assert b.terminal
    assert engine.active() == []
    [position] = await engine.positions("acct")
    assert position.net_qty == 0.0
    assert b.progress.realized_pnl == pytest.approx(position.realized_pnl)
    assert "CLOSED" in seen
    kinds = [j.event.kind for j in engine.store.journal("b1") if j.event is not None]
    assert kinds.count("filled") == 3  # entry, first target, stop
    await engine.stop()


async def test_crash_between_commit_and_send_resends_once(tmp_path: Path) -> None:
    clock = Clock()
    paper = paper_venue(clock, tmp_path)
    flaky = Flaky(paper)
    flaky.hang_places = 1
    engine = await running(tmp_path, flaky, clock)
    await Market(paper, clock).quote(99.5, 100.5)
    await engine.submit(bracket_order(), BracketPolicy())
    await asyncio.sleep(0.01)
    assert flaky.places == 1
    assert await paper.lookup(engine.get("b1").orders["b1.ENTRY.1"]) is None
    await engine.stop()  # the process dies while the entry is in flight

    restarted = await running(tmp_path, Flaky(paper_venue(clock, tmp_path)), clock)
    restarted_paper = restarted.venues["paper"].inner  # type: ignore[attr-defined]
    await settle(restarted, restarted_paper)
    b = restarted.get("b1")
    entry = b.orders["b1.ENTRY.1"]
    assert entry.status == "OPEN"
    assert entry.venue_order_id is not None
    snapshot = await restarted_paper.lookup(entry)
    assert snapshot is not None
    assert snapshot.status == "OPEN"
    assert any("sending ENTRY failed" in alert for alert in b.progress.alerts)
    await restarted.stop()


async def test_lost_response_is_found_by_lookup_not_placed_twice(tmp_path: Path) -> None:
    clock = Clock()
    paper = paper_venue(clock, tmp_path)
    flaky = Flaky(paper)
    flaky.fail_after = 1
    engine = await running(tmp_path, flaky, clock)
    await Market(paper, clock).quote(99.5, 100.5)
    await engine.submit(bracket_order(), BracketPolicy())
    await settle(engine, paper)
    b = engine.get("b1")
    assert b.orders["b1.ENTRY.1"].status == "OPEN"
    assert flaky.places == 1  # found at the venue: no second send
    assert flaky.lookups >= 1
    assert b.progress.alerts == []
    await engine.stop()


async def test_venue_outage_retries_until_it_is_back(tmp_path: Path) -> None:
    clock = Clock()
    paper = paper_venue(clock, tmp_path)
    flaky = Flaky(paper)
    flaky.fail_before = 3
    flaky.fail_lookups = 2
    engine = await running(tmp_path, flaky, clock)
    await Market(paper, clock).quote(99.5, 100.5)
    await engine.submit(bracket_order(), BracketPolicy())
    await settle(engine, paper)
    b = engine.get("b1")
    assert b.orders["b1.ENTRY.1"].status == "OPEN"
    assert flaky.places == 4
    assert [o.client_id for o in b.orders.values()] == ["b1.ENTRY.1"]
    await engine.stop()


async def test_fills_while_the_oms_is_down_are_recovered(tmp_path: Path) -> None:
    clock = Clock()
    paper = paper_venue(clock, tmp_path)
    market = Market(paper, clock)
    engine = await running(tmp_path, paper, clock)
    await market.quote(99.5, 100.5)
    await engine.submit(bracket_order(), BracketPolicy())
    await settle(engine, paper)
    await market.trade(100.0)
    await settle(engine, paper)
    assert engine.get("b1").state == "BRACKETS_ACTIVE"
    await engine.stop()  # OMS down; the venue keeps working the resting orders

    await paper.start(_drop)  # the exchange keeps trading, nobody is listening
    await market.quote(110.0, 111.0)
    await market.trade(111.0, aggressor="BUY")
    await paper.stop()

    engine = await running(tmp_path, paper, clock)
    await settle(engine, paper)
    b = engine.get("b1")
    assert b.progress.tp_filled == {"tp1": pytest.approx(0.5)}
    stop = await at_paper(paper, b, "STOP")
    assert stop.qty == pytest.approx(0.5)  # the stop now covers only what is left
    kinds = [j.event.kind for j in engine.store.journal("b1") if j.event is not None]
    assert kinds.count("filled") == 2
    await engine.stop()


async def _drop(venue: str, event: Event) -> None:
    return None


async def test_duplicate_fill_reports_are_applied_once(tmp_path: Path) -> None:
    clock = Clock()
    paper = paper_venue(clock, tmp_path)
    market = Market(paper, clock)
    engine = await running(tmp_path, paper, clock)
    await market.quote(99.5, 100.5)
    await engine.submit(bracket_order(), BracketPolicy())
    await settle(engine, paper)
    await market.trade(100.0)
    await settle(engine, paper)
    entry = await paper.lookup(engine.get("b1").orders["b1.ENTRY.1"])
    assert entry is not None
    [fill] = entry.fills
    await engine._on_venue_event("paper", fill)
    await engine._on_venue_event("paper", OrderFilled.model_validate(fill.model_dump()))
    assert engine.get("b1").progress.entry_filled == pytest.approx(1.0)
    await engine.stop()


async def test_atr_trailing_uses_live_bars_seeded_from_history(tmp_path: Path) -> None:
    clock = Clock()
    minute = 60_000
    start = clock.now - clock.now % minute - 40 * minute
    history = [
        NormalizedBar.model_validate(
            {
                "symbol": "BTC-USDT",
                "venue": "paper",
                "asset_class": "CRYPTO",
                "timeframe": "1m",
                "ts_open": start + i * minute,
                "open": 100.0,
                "high": 100.0 + 1 + (i % 3) * 0.5,
                "low": 99.0 - (i % 2) * 0.5,
                "close": 100.0,
                "volume": 1.0,
                "quote_volume": 100.0,
                "trades_count": 1,
            }
        )
        for i in range(40)
    ]

    async def source(symbol: str, timeframe: str, limit: int) -> list[NormalizedBar]:
        assert (symbol, timeframe) == ("BTC-USDT", "1m")
        return history[-limit:]

    paper = PaperVenue(
        {"BTC-USDT": SPEC},
        config=PaperConfig(latency_ms=0),
        clock=clock,
        history_source=source,
    )
    market = Market(paper, clock)
    engine = await running(tmp_path, paper, clock)
    await market.quote(99.5, 100.5)
    order = bracket_order(
        stop_loss_leg={
            "stop_price": 95.0,
            "trigger_type": "MARKET",
            "trailing_config": {"trail_type": "ABSOLUTE", "trail_value": 5.0},
            "status": "PENDING",
        }
    )
    policy = BracketPolicy(atr_trail=AtrTrail(timeframe="1m", period=14, multiplier=2.0))
    await engine.submit(order, policy)
    await settle(engine, paper)
    table = pa.table(
        {
            name: pa.array([getattr(bar, name) for bar in history], pa.float64())
            for name in ("open", "high", "low", "close", "volume")
        }
    )
    expected = indicators.compute("atr", table, period=14)[0].values[-1].as_py()
    trail = engine.get("b1").order.stop_loss_leg.trailing_config
    assert trail is not None
    assert trail.trail_value == pytest.approx(2.0 * expected)
    await market.trade(100.0)
    await settle(engine, paper)
    await market.trade(110.0, aggressor="BUY")
    await settle(engine, paper)
    b = engine.get("b1")
    # Long from 100, best price 110: the stop trails 2 x ATR below it, rounded down to the tick.
    assert b.order.stop_loss_leg.stop_price == pytest.approx((110.0 - 2.0 * expected) // 0.5 * 0.5)
    await engine.stop()


async def test_requests_cancel_flatten_and_refusals(tmp_path: Path) -> None:
    clock = Clock()
    paper = paper_venue(clock, tmp_path)
    market = Market(paper, clock)
    engine = await running(tmp_path, paper, clock)
    await market.quote(99.5, 100.5)
    await engine.submit(bracket_order(), BracketPolicy())
    await engine.submit(bracket_order(order_id="b2", oco_group_id="g2"), BracketPolicy())
    await settle(engine, paper)
    with pytest.raises(InvalidRequestError):
        await engine.submit(bracket_order(), BracketPolicy())

    await engine.request(CancelRequested(ts=clock(), order_id="b1"))
    await settle(engine, paper)
    assert engine.get("b1").state == "CLOSED"
    with pytest.raises(InvalidRequestError, match="closed"):
        await engine.request(CancelRequested(ts=clock(), order_id="b1"))
    with pytest.raises(UnknownBracketError):
        await engine.request(CancelRequested(ts=clock(), order_id="nope"))

    await market.trade(100.0)
    await settle(engine, paper)
    with pytest.raises(InvalidRequestError):
        await engine.request(StopMoveRequested(ts=clock(), order_id="b2", stop_price=101.0))
    await engine.request(FlattenRequested(ts=clock(), order_id="b2"))
    await settle(engine, paper)
    b2 = engine.get("b2")
    assert b2.state == "CLOSED"
    assert b2.progress.close_reason == "flattened"
    [position] = await engine.positions("acct")
    assert position.net_qty == 0.0
    await engine.stop()


async def test_spot_venue_keeps_the_stop_server_side(tmp_path: Path) -> None:
    clock = Clock()
    paper = paper_venue(clock, tmp_path, spot=True)
    market = Market(paper, clock)
    engine = await running(tmp_path, paper, clock)
    await market.quote(99.5, 100.5)
    await engine.submit(bracket_order(), BracketPolicy())
    await settle(engine, paper)
    await market.trade(100.0)
    await settle(engine, paper)
    b = engine.get("b1")
    assert sorted(o.slot for o in b.working_orders()) == ["TP:tp1", "TP:tp2"]
    await market.quote(94.0, 94.5)
    await market.trade(94.5)
    await settle(engine, paper)
    b = engine.get("b1")
    assert b.state == "CLOSED"
    assert b.progress.close_reason == "stopped out"
    [position] = await engine.positions("acct")
    assert position.net_qty == 0.0
    await engine.stop()


async def test_preview_goes_to_the_venue(tmp_path: Path) -> None:
    clock = Clock()
    paper = paper_venue(clock, tmp_path)
    engine = await running(tmp_path, paper, clock)
    await Market(paper, clock).quote(99.5, 100.5)
    preview = await engine.preview(
        "paper", PreviewRequest(account_id="acct", symbol="BTC-USDT", side="BUY", qty=1.0)
    )
    assert preview.expected_avg_price == 100.5
    assert preview.slippage_bps == pytest.approx(0.5 / 100.0 * 10_000)
    await engine.stop()


async def test_audit_catches_a_fill_the_stream_dropped(tmp_path: Path) -> None:
    clock = Clock()
    paper = paper_venue(clock, tmp_path)
    market = Market(paper, clock)
    engine = Engine(
        Store(tmp_path / "oms.sqlite"), {"paper": paper}, clock=clock, retry=FAST, audit_s=0.02
    )
    await engine.start()
    await market.quote(99.5, 100.5)
    await engine.submit(bracket_order(), BracketPolicy())
    await settle(engine, paper)
    sink = paper._sink
    paper._sink = None  # the stream drops out for a moment
    await market.trade(100.0)
    paper._sink = sink
    assert engine.get("b1").state == "ENTRY_SUBMITTED"
    for _ in range(50):
        await asyncio.sleep(0.01)
        if engine.get("b1").state == "BRACKETS_ACTIVE":
            break
    await settle(engine, paper)
    assert engine.get("b1").state == "BRACKETS_ACTIVE"
    await engine.stop()


async def until(engine: Engine, order_id: str, state: str) -> ManagedBracket:
    for _ in range(200):
        await asyncio.sleep(0.01)
        if engine.get(order_id).state == state:
            break
    b = engine.get(order_id)
    assert b.state == state, b.progress
    return b


async def cancelled_with_a_missed_fill(
    tmp_path: Path, clock: Clock, confirm_s: float | None
) -> tuple[Engine, PaperVenue]:
    """An engine whose bracket was cancelled while the stream was down and 0.4 had filled."""
    paper = paper_venue(clock, tmp_path)
    market = Market(paper, clock)
    engine = Engine(
        Store(tmp_path / "oms.sqlite"),
        {"paper": paper},
        clock=clock,
        retry=FAST,
        audit_s=0.02,
        confirm_s=confirm_s,
    )
    await engine.start()
    await market.quote(99.5, 100.5)
    await engine.submit(bracket_order(), BracketPolicy())
    await settle(engine, paper)
    sink, paper._sink = paper._sink, None
    await market.trade(100.0, size=0.4)
    await engine.request(CancelRequested(ts=clock(), order_id="b1"))
    await engine.idle()
    paper._sink = sink
    return engine, paper


async def test_a_cancelled_entry_is_checked_for_missed_fills(tmp_path: Path) -> None:
    clock = Clock()
    engine, paper = await cancelled_with_a_missed_fill(tmp_path, clock, 0.05)
    assert engine.get("b1").state == "CLOSED"
    b = await until(engine, "b1", "BRACKETS_ACTIVE")
    assert b.progress.position == pytest.approx(0.4)
    stop = await at_paper(paper, b, "STOP")
    assert stop.status == "OPEN"
    assert stop.qty == pytest.approx(0.4)
    await engine.stop()


async def test_a_late_fill_report_reopens_the_bracket_unless_it_is_old(tmp_path: Path) -> None:
    clock = Clock()
    engine, paper = await cancelled_with_a_missed_fill(tmp_path, clock, None)
    snapshot = await paper.lookup(engine.get("b1").orders["b1.ENTRY.1"])
    assert snapshot is not None
    [fill] = snapshot.fills
    old = fill.model_copy(update={"trade_id": "old", "ts": clock.now - LATE_FILL_MS - 1_000})
    await engine._on_venue_event("paper", old)
    assert engine.get("b1").state == "CLOSED"  # replayed history: nobody knows what came after
    await engine._on_venue_event("paper", fill)
    await settle(engine, paper)
    assert engine.get("b1").state == "BRACKETS_ACTIVE"
    assert [b.order_id for b in engine.active()] == ["b1"]
    await engine._on_venue_event("paper", fill)
    assert engine.get("b1").progress.position == pytest.approx(0.4)
    await engine.stop()


async def test_the_outbox_survives_a_database_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    clock = Clock()
    paper = paper_venue(clock, tmp_path)
    market = Market(paper, clock)
    engine = await running(tmp_path, paper, clock)
    await market.quote(99.5, 100.5)
    commit = engine.store.commit
    failures = 1

    def flaky_commit(b: ManagedBracket, event: Event, commands: Any) -> None:
        nonlocal failures
        if failures and event.kind == "accepted":
            failures -= 1
            raise sqlite3.OperationalError("database is locked")
        commit(b, event, commands)

    monkeypatch.setattr(engine.store, "commit", flaky_commit)
    await engine.submit(bracket_order(), BracketPolicy())
    await settle(engine, paper)
    assert failures == 0
    await market.trade(100.0)
    await settle(engine, paper)
    b = engine.get("b1")
    assert b.state == "BRACKETS_ACTIVE"
    assert (await at_paper(paper, b, "STOP")).status == "OPEN"
    await engine.stop()


async def test_a_refused_flatten_is_sent_again_without_any_price(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(machine, "RETRY_BASE_MS", 20)
    clock = Clock()
    paper = paper_venue(clock, tmp_path)
    flaky = Flaky(paper)
    flaky.refuse["FLATTEN"] = machine.MAX_REJECTIONS + 2
    market = Market(paper, clock)
    engine = await running(tmp_path, flaky, clock)
    await market.quote(99.5, 100.5)
    await engine.submit(bracket_order(), BracketPolicy())
    await settle(engine, paper)
    await market.trade(100.0)
    await settle(engine, paper)
    await engine.request(FlattenRequested(ts=clock(), order_id="b1"))
    b = await until(engine, "b1", "CLOSED")
    assert b.progress.close_reason == "flattened"
    assert flaky.refuse["FLATTEN"] == 0
    assert any("keeps rejecting the FLATTEN order" in alert for alert in b.progress.alerts)
    [position] = await engine.positions("acct")
    assert position.net_qty == 0.0
    await engine.stop()


async def test_prices_are_subscribed_once_the_venue_is_back(tmp_path: Path) -> None:
    clock = Clock()
    paper = paper_venue(clock, tmp_path, spot=True)  # the stop lives here: it needs prices
    flaky = Flaky(paper)
    flaky.fail_subscribes = 3
    engine = await running(tmp_path, flaky, clock)
    await Market(paper, clock).quote(99.5, 100.5)
    b = await engine.submit(bracket_order(), BracketPolicy())  # the entry went out: no error
    assert b.state == "ENTRY_SUBMITTED"
    for _ in range(200):
        await asyncio.sleep(0.01)
        if engine._subscribed:
            break
    assert engine._subscribed == {("paper", "BTC-USDT")}
    assert flaky.fail_subscribes == 0
    await engine.stop()


async def test_one_failing_bracket_does_not_hide_the_price_from_the_others(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    clock = Clock()
    paper = paper_venue(clock, tmp_path, spot=True)
    market = Market(paper, clock)
    engine = await running(tmp_path, paper, clock)
    await market.quote(99.5, 100.5)
    await engine.submit(bracket_order(), BracketPolicy())
    await engine.submit(bracket_order(order_id="b2", oco_group_id="g2"), BracketPolicy())
    await settle(engine, paper)
    await market.trade(100.0)
    await settle(engine, paper)
    commit = engine.store.commit

    def broken_commit(b: ManagedBracket, event: Event, commands: Any) -> None:
        if b.order_id == "b1" and event.kind == "price":
            raise sqlite3.OperationalError("disk I/O error")
        commit(b, event, commands)

    monkeypatch.setattr(engine.store, "commit", broken_commit)
    await market.quote(94.0, 94.5)
    await market.trade(94.5)
    await settle(engine, paper)
    assert engine.get("b2").progress.close_reason == "stopped out"
    assert engine.get("b1").state == "BRACKETS_ACTIVE"  # stored state is intact, retried next price
    monkeypatch.undo()
    await market.trade(94.5)
    await settle(engine, paper)
    assert engine.get("b1").progress.close_reason == "stopped out"
    await engine.stop()


def atr_order(order_id: str, account_id: str = "acct") -> Any:
    return bracket_order(
        order_id=order_id,
        oco_group_id=order_id,
        account_id=account_id,
        stop_loss_leg={
            "stop_price": 95.0,
            "trigger_type": "MARKET",
            "trailing_config": {"trail_type": "ABSOLUTE", "trail_value": 5.0},
            "status": "PENDING",
        },
    )


async def test_atr_series_last_as_long_as_a_bracket_uses_them(tmp_path: Path) -> None:
    clock = Clock()
    paper = paper_venue(clock, tmp_path)
    engine = await running(tmp_path, paper, clock)
    await Market(paper, clock).quote(99.5, 100.5)

    def policy(period: int, timeframe: str = "1m") -> BracketPolicy:
        return BracketPolicy(atr_trail=AtrTrail(timeframe=timeframe, period=period))

    await engine.submit(atr_order("a"), policy(14))
    await engine.submit(atr_order("b"), policy(14))
    await engine.submit(atr_order("c"), policy(50))
    await engine.submit(atr_order("d"), policy(14, "1h"))
    await settle(engine, paper)
    key = ("paper", "BTC-USDT", "1m")
    assert engine.atr.periods(*key) == {14, 50}
    for order_id, left in (("a", {14, 50}), ("c", {14}), ("b", set())):
        await engine.request(CancelRequested(ts=clock(), order_id=order_id))
        await settle(engine, paper)
        assert engine.atr.periods(*key) == left
    assert engine.atr.periods("paper", "BTC-USDT", "1h") == {14}

    # A bracket that ends while its history is still loading leaves nothing behind.
    async def slow(symbol: str, timeframe: str, limit: int) -> list[NormalizedBar]:
        await engine.request(CancelRequested(ts=clock(), order_id="e"))
        await paper.idle()
        await engine.idle()
        return []

    paper.history = slow  # type: ignore[method-assign]
    await engine.submit(atr_order("e"), policy(20))
    assert not engine.is_active("e")
    assert engine.atr.periods(*key) == set()
    await engine.stop()


async def test_limits_of_a_new_bracket(tmp_path: Path) -> None:
    clock = Clock()
    paper = paper_venue(clock, tmp_path)
    engine = Engine(
        Store(tmp_path / "oms.sqlite"), {"paper": paper}, clock=clock, retry=FAST, max_active=2
    )
    await engine.start()
    await Market(paper, clock).quote(99.5, 100.5)
    too_long = BracketPolicy(atr_trail=AtrTrail(timeframe="1m", period=501))
    with pytest.raises(InvalidRequestError, match="at most 500"):
        await engine.submit(atr_order("a"), too_long)
    legs = [
        {"leg_id": f"tp{i}", "target_price": 110.0 + i, "qty_fraction": 0.01, "status": "PENDING"}
        for i in range(21)
    ]
    with pytest.raises(InvalidRequestError, match="at most 20 take-profit"):
        await engine.submit(bracket_order(take_profit_legs=legs), BracketPolicy())

    await engine.submit(atr_order("a"), BracketPolicy())
    await engine.submit(atr_order("b"), BracketPolicy())
    with pytest.raises(InvalidRequestError, match="2 active brackets"):
        await engine.submit(atr_order("c"), BracketPolicy())
    await engine.submit(atr_order("c", "other"), BracketPolicy())
    await engine.request(CancelRequested(ts=clock(), order_id="a"))
    await settle(engine, paper)
    await engine.submit(atr_order("d"), BracketPolicy())
    await engine.stop()


class OneAccount(Flaky):
    """A venue that trades one account, like the adapters of real venues."""

    def holds(self, account_id: str) -> bool:
        return account_id == "theirs"


async def test_positions_come_from_the_venues_that_trade_the_account(tmp_path: Path) -> None:
    clock = Clock()
    paper = paper_venue(clock, tmp_path)
    engine = await running(tmp_path, OneAccount(paper), clock)
    asked: list[str] = []

    async def positions(account_id: str) -> list[Any]:
        asked.append(account_id)
        return []

    engine.venues["paper"].positions = positions  # type: ignore[method-assign]
    assert await engine.positions("mine") == []
    assert asked == []
    await engine.positions("theirs")
    assert asked == ["theirs"]
    with pytest.raises(VenueConfigError, match="does not trade account mine"):
        await engine.preview(
            "paper", PreviewRequest(account_id="mine", symbol="BTC-USDT", side="BUY", qty=1.0)
        )
    await engine.stop()
