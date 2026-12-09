"""Builders and a scripted venue for state-machine tests."""

from __future__ import annotations

from typing import Any

from quantterminal import BracketOrder
from quantterminal_oms.domain import (
    Amend,
    BracketPolicy,
    Cancel,
    Command,
    Event,
    InstrumentSpec,
    OrderAccepted,
    OrderCancelled,
    OrderFilled,
    Place,
    VenueCapabilities,
    VenueOrder,
)
from quantterminal_oms.machine import ManagedBracket, prepare, start, step

SPEC = InstrumentSpec(symbol="BTC-USDT", tick_size=0.5, lot_size=0.001, min_qty=0.001)
PERP = VenueCapabilities(
    native_stop=True, native_stop_limit=True, amend=True, reduce_only=True, reserves_balance=False
)
NO_AMEND = PERP.model_copy(update={"amend": False})
SPOT = VenueCapabilities(
    native_stop=False,
    native_stop_limit=False,
    amend=False,
    reduce_only=False,
    reserves_balance=True,
)
T0 = 1_765_000_000_000


def bracket_order(**changes: Any) -> BracketOrder:
    raw: dict[str, Any] = {
        "order_id": "b1",
        "oco_group_id": "g1",
        "account_id": "acct",
        "venue": "paper",
        "symbol": "BTC-USDT",
        "side": "BUY",
        "entry_type": "LIMIT",
        "entry_price": 100.0,
        "qty": 1.0,
        "take_profit_legs": [
            {"leg_id": "tp1", "target_price": 110.0, "qty_fraction": 0.5, "status": "PENDING"},
            {"leg_id": "tp2", "target_price": 120.0, "qty_fraction": 0.5, "status": "PENDING"},
        ],
        "stop_loss_leg": {"stop_price": 95.0, "trigger_type": "MARKET", "status": "PENDING"},
        "state_machine_status": "IDLE",
        "created_at": T0,
    }
    raw.update(changes)
    return BracketOrder.model_validate(raw)


def managed(
    order: BracketOrder | None = None,
    policy: BracketPolicy | None = None,
    caps: VenueCapabilities = PERP,
    spec: InstrumentSpec = SPEC,
) -> ManagedBracket:
    return prepare(order or bracket_order(), policy or BracketPolicy(), spec, caps, T0)


class Script:
    """Drives one bracket like a venue would: acknowledges what it is sent, confirms cancels,
    and fills on request. Every command and event is recorded."""

    def __init__(self, bracket: ManagedBracket) -> None:
        self.b = bracket
        self.ts = T0
        self.trade = 0
        self.log: list[Command] = []
        self.venue: dict[str, VenueOrder] = {}

    def run(self, commands: list[Command], *, auto: bool = True) -> list[Command]:
        self.log += commands
        if auto:
            for command in commands:
                self.answer(command)
        return commands

    def answer(self, command: Command) -> None:
        match command:
            case Place(order=order):
                self.venue[order.client_id] = order
                self.send(
                    OrderAccepted(
                        ts=self.tick(),
                        client_id=order.client_id,
                        venue_order_id=f"v-{order.client_id}",
                    )
                )
            case Cancel(order=order):
                self.venue.pop(order.client_id, None)
                self.send(OrderCancelled(ts=self.tick(), client_id=order.client_id))
            case Amend(order=order):
                self.venue[order.client_id] = order

    def tick(self) -> int:
        self.ts += 1
        return self.ts

    def start(self) -> list[Command]:
        return self.run(start(self.b, self.tick()))

    def send(self, event: Event, *, auto: bool = True) -> list[Command]:
        return self.run(step(self.b, event), auto=auto)

    def fill(
        self, slot: str, qty: float | None = None, price: float | None = None
    ) -> list[Command]:
        order = self.b.slot_order(slot)
        assert order is not None, f"no working order in {slot}"
        self.trade += 1
        return self.send(
            OrderFilled(
                ts=self.tick(),
                client_id=order.client_id,
                trade_id=f"t{self.trade}",
                qty=order.remaining if qty is None else qty,
                price=price
                if price is not None
                else (
                    order.price
                    or order.trigger_price
                    or self.b.progress.last_price
                    or self.b.order.entry_price
                ),
            )
        )

    def working(self) -> dict[str, VenueOrder]:
        return {o.slot: o for o in self.b.working_orders()}
