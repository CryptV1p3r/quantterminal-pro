"""Random event sequences against the state machine, with a venue that answers late.

The venue may also fill an entry whose cancel it has confirmed, cancel a stop it has triggered,
keep its fee out of the coins bought, and refuse any order.

Whatever happens, the canonical bracket stays valid, the acknowledged take-profits never cover
more than the open position, an acknowledged stop never covers more than it either, an open
position always has something that will close it, and flattening always ends the bracket.
"""

from __future__ import annotations

import contextlib
from collections import deque
from typing import Any

from helpers import NO_AMEND, PERP, SPEC, SPOT, T0, bracket_order, managed
from hypothesis import HealthCheck, given, settings
from hypothesis import strategies as st

from quantterminal_oms.domain import (
    Amend,
    BracketPolicy,
    BreakevenRule,
    Cancel,
    CancelRequested,
    Command,
    EntryMoveRequested,
    Event,
    FlattenRequested,
    OrderAccepted,
    OrderCancelled,
    OrderFilled,
    OrderRejected,
    OrderTriggered,
    Place,
    PriceUpdate,
    RetryDue,
    VenueCapabilities,
    VenueOrder,
)
from quantterminal_oms.machine import (
    RETRY_MAX_MS,
    InvalidRequestError,
    ManagedBracket,
    _open_qty,
    _stop_is_server_side,
    start,
    step,
)
from quantterminal_oms.numeric import to_step

LOT = SPEC.lot_size


@st.composite
def brackets(draw: st.DrawFn) -> ManagedBracket:
    side = draw(st.sampled_from(["BUY", "SELL"]))
    sign = 1 if side == "BUY" else -1
    n_legs = draw(st.integers(1, 3))
    fractions = draw(st.lists(st.integers(1, 10), min_size=n_legs, max_size=n_legs))
    scale = draw(st.integers(sum(fractions), sum(fractions) + 10))
    legs = [
        {
            "leg_id": f"tp{i}",
            "target_price": 100.0 + sign * 5.0 * (i + 1),
            "qty_fraction": f / scale,
            "status": "PENDING",
        }
        for i, f in enumerate(fractions)
    ]
    trailing: dict[str, Any] | None = draw(
        st.sampled_from(
            [
                None,
                {"trail_type": "PERCENT", "trail_value": 2.0},
                {
                    "trail_type": "ABSOLUTE",
                    "trail_value": 3.0,
                    "activation_price": 100 + sign * 2.0,
                },
            ]
        )
    )
    stop: dict[str, Any] = {
        "stop_price": 100.0 - sign * 5.0,
        "trigger_type": draw(st.sampled_from(["MARKET", "LIMIT"])),
        "status": "PENDING",
    }
    if trailing is not None:
        stop["trailing_config"] = trailing
    order = bracket_order(
        side=side,
        entry_type=draw(st.sampled_from(["MARKET", "LIMIT"])),
        qty=draw(st.sampled_from([0.003, 0.01, 1.0, 2.5])),
        take_profit_legs=legs,
        stop_loss_leg=stop,
    )
    breakeven = draw(
        st.sampled_from(
            [
                None,
                BreakevenRule(after_take_profits=1),
                BreakevenRule(at_r_multiple=0.5, offset=0.5),
            ]
        )
    )
    caps: VenueCapabilities = draw(st.sampled_from([PERP, NO_AMEND, SPOT]))
    return managed(order, BracketPolicy(breakeven=breakeven), caps)


actions = st.lists(
    st.one_of(
        st.tuples(st.just("deliver"), st.integers(0, 5)),
        st.tuples(st.just("fill"), st.integers(0, 10), st.floats(0.1, 1.0)),
        st.tuples(st.just("price"), st.floats(-8.0, 8.0)),
        st.tuples(st.just("reject"), st.integers(0, 10)),
        st.tuples(st.just("late"), st.floats(0.1, 1.0)),
        st.tuples(st.just("trigger"), st.booleans()),
        st.tuples(st.just("move"), st.floats(-6.0, 6.0), st.booleans()),
        st.tuples(
            st.just("cancel"),
        ),
    ),
    max_size=60,
)


class LateVenue:
    """Queues its answers; the test decides when each arrives."""

    def __init__(self, b: ManagedBracket) -> None:
        self.b = b
        self.ts = T0
        self.pending: deque[Event] = deque()
        self.trade = 0
        self.price = 100.0
        self.fee = 0.0
        """Share of every spot buy the venue keeps in the coin bought."""

    def tick(self) -> int:
        self.ts += 1
        return self.ts

    def take(self, commands: list[Command]) -> None:
        for command in commands:
            match command:
                case Place(order=order):
                    self.pending.append(
                        OrderAccepted(ts=self.tick(), client_id=order.client_id, venue_order_id="v")
                    )
                case Cancel(order=order):
                    self.pending.append(OrderCancelled(ts=self.tick(), client_id=order.client_id))
                case Amend():
                    pass

    def send(self, event: Event) -> None:
        self.take(step(self.b, event))
        check(self.b)

    def fill(self, order: VenueOrder, qty: float) -> None:
        self.trade += 1
        fee = self.fee * qty if order.role == "ENTRY" else 0.0
        self.send(
            OrderFilled(
                ts=self.tick(),
                client_id=order.client_id,
                trade_id=f"t{self.trade}",
                qty=qty,
                price=order.price or order.trigger_price or self.price,
                base_fee=fee,
            )
        )


def check(b: ManagedBracket) -> None:
    assert b.order.is_valid()
    position = b.progress.position
    assert position >= -LOT / 2, f"position reversed: {position}"
    # Acknowledged orders are resized as soon as the position changes. An order the venue has
    # not acknowledged yet is resized once it is (amending an unknown order is impossible).
    live = [o for o in b.working_orders() if o.status in ("OPEN", "PARTIALLY_FILLED")]
    covered = sum(o.remaining for o in live if o.role == "TAKE_PROFIT")
    assert covered <= position + LOT / 2
    for o in live:
        if o.role == "STOP" and b.progress.stop_triggered_at_venue and o.reduce_only:
            continue  # executing: it is left to finish, and reduce-only closes no more than is held
        if o.role in ("STOP", "FLATTEN"):
            assert o.remaining <= max(position, 0.0) + LOT / 2 or o.filled_qty > 0


def check_protected(b: ManagedBracket) -> None:
    """Once the venue has answered everything, an open position has a stop: at the venue, watched
    here, or a closing order that is on its way or waits to be sent again."""
    if _open_qty(b) == 0:
        return
    closing = any(o.role in ("STOP", "FLATTEN") for o in b.working_orders())
    watched = _stop_is_server_side(b) and not b.progress.stop_fired
    assert closing or watched or b.progress.retry_at, (b.state, b.progress)


@settings(max_examples=300, deadline=None, suppress_health_check=[HealthCheck.too_slow])
@given(brackets(), actions, st.sampled_from([0.0, 0.001, 0.3]))
def test_random_sequences_keep_the_invariants(
    b: ManagedBracket, script: list[tuple[Any, ...]], fee: float
) -> None:
    venue = LateVenue(b)
    venue.fee = fee if b.caps.reserves_balance and b.order.side == "BUY" else 0.0
    venue.take(start(b, venue.tick()))
    check(b)
    for action in script:
        match action:
            case ("deliver", n):
                for _ in range(min(n, len(venue.pending))):
                    venue.send(venue.pending.popleft())
            case ("fill", index, fraction):
                fill(venue, index, fraction)
            case ("price", move):
                venue.price = max(1.0, venue.price + move)
                venue.send(
                    PriceUpdate(
                        ts=venue.tick(), venue="paper", symbol="BTC-USDT", price=venue.price
                    )
                )
            case ("reject", index):
                orders = [o for o in b.working_orders() if o.status == "INTENT"]
                if orders:
                    target = orders[index % len(orders)]
                    venue.send(
                        OrderRejected(ts=venue.tick(), client_id=target.client_id, reason="no")
                    )
            case ("late", fraction):
                ended = [
                    o
                    for o in b.orders.values()
                    if o.role == "ENTRY" and o.status == "CANCELLED" and o.remaining > LOT / 2
                ]
                if ended:
                    venue.fill(ended[-1], to_step(ended[-1].remaining * fraction, LOT, "up"))
            case ("trigger", cancelled):
                stop = b.slot_order("STOP")
                if stop is not None and stop.type.startswith("STOP_") and stop.status == "OPEN":
                    venue.send(OrderTriggered(ts=venue.tick(), client_id=stop.client_id))
                    if cancelled:
                        venue.send(
                            OrderCancelled(
                                ts=venue.tick(), client_id=stop.client_id, reason="margin"
                            )
                        )
            case ("move", by, shift):
                with contextlib.suppress(InvalidRequestError):
                    venue.send(
                        EntryMoveRequested(
                            ts=venue.tick(),
                            order_id=b.order_id,
                            entry_price=b.order.entry_price + by,
                            shift_exits=shift,
                        )
                    )
                assert len([o for o in b.working_orders() if o.role == "ENTRY"]) <= 1
            case ("cancel",):
                with contextlib.suppress(InvalidRequestError):
                    venue.send(CancelRequested(ts=venue.tick(), order_id=b.order_id))
    while venue.pending:
        venue.send(venue.pending.popleft())
    check_protected(b)
    # Wind down: flatten, let the venue answer and fill whatever closes the position.
    with contextlib.suppress(InvalidRequestError):
        venue.send(FlattenRequested(ts=venue.tick(), order_id=b.order_id))
    for _ in range(50):
        while venue.pending:
            venue.send(venue.pending.popleft())
        if b.progress.retry_at:
            venue.ts += RETRY_MAX_MS
            venue.send(RetryDue(ts=venue.tick(), order_id=b.order_id))
            continue
        closing = [
            o
            for o in b.working_orders()
            if o.role in ("FLATTEN", "STOP") and o.status in ("OPEN", "PARTIALLY_FILLED")
        ]
        if not closing:
            break
        fill(venue, 0, 1.0, closing[0].client_id)
    assert b.state in ("CLOSED", "REJECTED"), (b.state, b.progress, b.working_orders())
    assert b.terminal
    assert _open_qty(b) == 0
    assert b.progress.position >= -LOT / 2


def fill(venue: LateVenue, index: int, fraction: float, client_id: str | None = None) -> None:
    b = venue.b
    candidates = [
        o
        for o in b.working_orders()
        if o.status in ("OPEN", "PARTIALLY_FILLED", "CANCEL_REQUESTED")
    ]
    if client_id is not None:
        candidates = [o for o in candidates if o.client_id == client_id]
    if not candidates:
        return
    order = candidates[index % len(candidates)]
    qty = to_step(order.remaining * fraction, LOT, "up")
    if order.role != "ENTRY":
        # Venues never let a closing order exceed what is held (reduce-only or balance).
        qty = min(qty, _open_qty(b))
    qty = min(qty, order.remaining)
    if qty < LOT / 2:
        return
    venue.fill(order, qty)
