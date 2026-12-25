"""OMS vocabulary: instruments, venue capabilities, venue orders, events and commands.

The canonical :class:`quantterminal.BracketOrder` is the bracket's public state. Everything the
OMS needs beyond it (how much has filled, which venue orders exist, the management policy) lives
in the types here and is persisted next to it.
"""

from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

Side = Literal["BUY", "SELL"]
OrderRole = Literal["ENTRY", "TAKE_PROFIT", "STOP", "FLATTEN"]
OrderType = Literal["MARKET", "LIMIT", "STOP_MARKET", "STOP_LIMIT"]
VenueOrderStatus = Literal[
    "INTENT",  # written to the journal; sent, or about to be, but not acknowledged
    "OPEN",
    "PARTIALLY_FILLED",
    "CANCEL_REQUESTED",
    "FILLED",
    "CANCELLED",
    "REJECTED",
]
Liquidity = Literal["MAKER", "TAKER"]

WORKING: frozenset[str] = frozenset({"INTENT", "OPEN", "PARTIALLY_FILLED", "CANCEL_REQUESTED"})
TERMINAL: frozenset[str] = frozenset({"FILLED", "CANCELLED", "REJECTED"})


def opposite(side: Side) -> Side:
    return "SELL" if side == "BUY" else "BUY"


class _Model(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", frozen=True, allow_inf_nan=False)


class InstrumentSpec(_Model):
    """Trading rules of one instrument on one venue."""

    symbol: str
    tick_size: float = Field(gt=0)
    lot_size: float = Field(gt=0)
    min_qty: float = Field(default=0.0, ge=0)

    @property
    def smallest_qty(self) -> float:
        return max(self.lot_size, self.min_qty)


class VenueCapabilities(_Model):
    """What a venue does natively; everything else the OMS synthesizes server-side."""

    native_stop: bool
    """Resting stop-market orders that trigger at the venue."""
    native_stop_limit: bool
    amend: bool
    """Change quantity and prices of a working order in place."""
    amend_stops: bool = True
    """``amend`` also covers stop orders (some exchanges edit only limit orders); without it a
    moved stop is cancelled and placed again under a new client id."""
    reduce_only: bool
    reserves_balance: bool
    """Open orders lock balance (spot): a stop and a take-profit cannot rest together, so the
    stop is kept server-side and the take-profits are cancelled before it fires."""


# -- management policy ---------------------------------------------------------------------


class BreakevenRule(_Model):
    """Moves the stop to the average entry price (plus ``offset`` toward profit) once, after
    ``after_take_profits`` take-profit legs have filled or price has gone ``at_r_multiple``
    times the initial risk in the trade's favour. The stop never moves back."""

    after_take_profits: int | None = Field(default=None, ge=1)
    at_r_multiple: float | None = Field(default=None, gt=0)
    offset: float = Field(default=0.0, ge=0)

    @model_validator(mode="after")
    def _one_trigger(self) -> BreakevenRule:
        if (self.after_take_profits is None) == (self.at_r_multiple is None):
            raise ValueError("set exactly one of after_take_profits or at_r_multiple")
        return self


class AtrTrail(_Model):
    """Trails the stop ``multiplier`` ATRs behind the best price. The distance is recomputed
    by the Rust indicator engine on every closed bar of ``timeframe`` and written into the
    canonical ``trailing_config`` (``ABSOLUTE``)."""

    timeframe: str
    period: int = Field(default=14, ge=1)
    multiplier: float = Field(default=3.0, gt=0)


class BracketPolicy(_Model):
    breakeven: BreakevenRule | None = None
    atr_trail: AtrTrail | None = None
    synthetic_stop: bool = False
    """Keep the stop server-side even where the venue supports native stops."""
    entry_limit_price: float | None = None
    """Limit price of a ``STOP_LIMIT`` entry (default: ``entry_price``)."""


# -- venue orders ----------------------------------------------------------------------------


class VenueOrder(_Model):
    """One order the OMS sends (or has armed server-side) for a bracket slot.

    ``client_id`` is deterministic (``<order_id>.<slot>.<version>``) so replaying the journal
    after a crash finds or re-sends the same order instead of a duplicate.
    """

    client_id: str
    order_id: str
    account_id: str
    venue: str
    symbol: str
    slot: str
    role: OrderRole
    leg_id: str | None = None
    side: Side
    type: OrderType
    qty: float = Field(gt=0)
    price: float | None = None
    trigger_price: float | None = None
    reduce_only: bool = False
    status: VenueOrderStatus = "INTENT"
    venue_order_id: str | None = None
    filled_qty: float = 0.0
    avg_fill_price: float | None = None
    reason: str | None = None
    cancelled_at: int | None = None

    @property
    def remaining(self) -> float:
        return max(self.qty - self.filled_qty, 0.0)

    @property
    def working(self) -> bool:
        return self.status in WORKING


# -- events ------------------------------------------------------------------------------------


class _Event(_Model):
    ts: int
    """Event time, epoch milliseconds (venue time for venue events)."""


class OrderAccepted(_Event):
    kind: Literal["accepted"] = "accepted"
    client_id: str
    venue_order_id: str


class OrderRejected(_Event):
    kind: Literal["rejected"] = "rejected"
    client_id: str
    reason: str


class OrderFilled(_Event):
    kind: Literal["filled"] = "filled"
    client_id: str
    trade_id: str
    qty: float = Field(gt=0)
    price: float
    fee: float = 0.0
    """In quote currency."""
    base_fee: float = Field(default=0.0, ge=0)
    """The part of ``qty`` the venue kept as its fee (spot buys pay in the coin they buy), in
    base units; ``fee`` holds its value in quote currency."""
    liquidity: Liquidity = "TAKER"


class OrderCancelled(_Event):
    kind: Literal["cancelled"] = "cancelled"
    client_id: str
    reason: str = ""


class OrderTriggered(_Event):
    kind: Literal["triggered"] = "triggered"
    client_id: str


class PriceUpdate(_Event):
    kind: Literal["price"] = "price"
    venue: str
    symbol: str
    price: float


class AtrUpdate(_Event):
    kind: Literal["atr"] = "atr"
    venue: str
    symbol: str
    timeframe: str
    period: int = Field(default=14, ge=1)
    atr: float = Field(gt=0)


class CancelRequested(_Event):
    """Cancel the entry (and the bracket, if nothing has filled)."""

    kind: Literal["cancel"] = "cancel"
    order_id: str


class FlattenRequested(_Event):
    """Close the position at market and end the bracket."""

    kind: Literal["flatten"] = "flatten"
    order_id: str


class StopMoveRequested(_Event):
    kind: Literal["move_stop"] = "move_stop"
    order_id: str
    stop_price: float


class TargetMoveRequested(_Event):
    kind: Literal["move_target"] = "move_target"
    order_id: str
    leg_id: str
    target_price: float


class EntryMoveRequested(_Event):
    """Move a resting entry that nothing has filled yet."""

    kind: Literal["move_entry"] = "move_entry"
    order_id: str
    entry_price: float
    shift_exits: bool = False
    """Move the stop and the targets by the same distance, so the risk stays what it was."""


class RetryDue(_Event):
    """The wait after repeated rejections of a closing order is over (sent by the engine)."""

    kind: Literal["retry"] = "retry"
    order_id: str


class SendFailed(_Event):
    """A venue call failed before the venue answered (network, timeout, rate limit)."""

    kind: Literal["send_failed"] = "send_failed"
    client_id: str
    error: str


Event = Annotated[
    OrderAccepted
    | OrderRejected
    | OrderFilled
    | OrderCancelled
    | OrderTriggered
    | PriceUpdate
    | AtrUpdate
    | CancelRequested
    | FlattenRequested
    | StopMoveRequested
    | TargetMoveRequested
    | EntryMoveRequested
    | RetryDue
    | SendFailed,
    Field(discriminator="kind"),
]

OrderEvent = (
    OrderAccepted | OrderRejected | OrderFilled | OrderCancelled | OrderTriggered | SendFailed
)


# -- commands ----------------------------------------------------------------------------------


class Place(_Model):
    kind: Literal["place"] = "place"
    order: VenueOrder


class Cancel(_Model):
    kind: Literal["cancel"] = "cancel"
    order: VenueOrder


class Amend(_Model):
    kind: Literal["amend"] = "amend"
    order: VenueOrder
    """The order as it should be after the amendment (same ``client_id``)."""


Command = Place | Cancel | Amend
