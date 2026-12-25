"""The bracket state machine: pure and deterministic.

A :class:`ManagedBracket` holds the canonical :class:`~quantterminal.BracketOrder`, the
management policy, the instrument rules and venue capabilities captured at creation, the fill
progress and every venue order the bracket has sent. :func:`step` applies one event and returns
the venue commands it implies; the engine persists the new bracket and the commands' intents in
one transaction **before** sending anything.

Exit orders are managed by reconciliation: after every event the machine computes the orders the
bracket *should* have working (entry remainder, one take-profit per leg sized from the entry fills,
a stop covering the open position, or a market flatten) and converges the working orders to them
with place / amend / cancel. Partial fills, ratchets, trailing, crash recovery and manual moves
all go through the same path, so the invariants hold everywhere:

* the take-profits never cover more than the open position, and the stop always covers all of it;
* a replacement exit is only placed after the order it replaces is confirmed cancelled, so
  working exit quantity never exceeds the position (no accidental reversal);
* stops only ratchet in the trade's favour, except for an explicit manual move;
* on venues where open orders lock balance (spot), the stop is kept server-side and the
  take-profits are cancelled before it fires;
* an order that closes the position (a fired stop, a flatten) is retried until the venue takes
  it, and an entry fill that arrives after the bracket ended brings the bracket back.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from quantterminal import BracketOrder

from .domain import (
    TERMINAL,
    Amend,
    AtrUpdate,
    BracketPolicy,
    Cancel,
    CancelRequested,
    Command,
    EntryMoveRequested,
    Event,
    FlattenRequested,
    InstrumentSpec,
    OrderAccepted,
    OrderCancelled,
    OrderFilled,
    OrderRejected,
    OrderRole,
    OrderTriggered,
    OrderType,
    Place,
    PriceUpdate,
    SendFailed,
    Side,
    StopMoveRequested,
    TargetMoveRequested,
    VenueCapabilities,
    VenueOrder,
    opposite,
)
from .numeric import allocate, same, to_step

MAX_LEGS = 20
MAX_ATR_PERIOD = 500
"""Every price works through each bracket on its market, so a new one has these limits."""
MAX_REJECTIONS = 3
"""A take-profit the venue rejects this many times is not sent again (alerted instead). An order
that closes the position is, but only after a wait."""
MAX_CANCELLED = 100
CANCELLED_MS = 15 * 60_000
"""A replaced order without a fill stays in the document this long, and only the newest of a slot:
a fill that crossed its cancel still finds it (the journal keeps every order)."""
RETRY_BASE_MS = 1_000
RETRY_MAX_MS = 60_000
MAX_ALERTS = 50


class InvalidRequestError(ValueError):
    """A user request the bracket cannot accept in its current state."""


class InvariantViolationError(RuntimeError):
    """The machine produced a state that breaks a canonical rule: a bug, never persisted."""


class Progress(BaseModel):
    """What has happened to a bracket beyond its canonical fields."""

    model_config = ConfigDict(strict=True, extra="forbid")

    initial_stop: float
    entry_filled: float = 0.0
    entry_notional: float = 0.0
    base_fees: float = 0.0
    """Fees the venue took out of the coins bought: they were filled but never held."""
    entry_done: bool = False
    entry_replacing: bool = False
    """The working entry is being cancelled to be placed again at another price, so its
    cancellation does not end the entry."""
    entry_triggered: bool = False
    tp_filled: dict[str, float] = Field(default_factory=dict)
    tp_cancelled: dict[str, str] = Field(default_factory=dict)
    stop_filled: float = 0.0
    flatten_filled: float = 0.0
    stop_fired: bool = False
    """The server-side stop triggered: close the position."""
    stop_triggered_at_venue: bool = False
    native_stop_failed: bool = False
    """The venue refused the native stop; the stop is kept server-side from then on."""
    best_price: float | None = None
    trail_active: bool = False
    breakeven_applied: bool = False
    cancel_requested: bool = False
    flattening: bool = False
    realized_pnl: float = 0.0
    fees: float = 0.0
    last_price: float | None = None
    versions: dict[str, int] = Field(default_factory=dict)
    rejections: dict[str, int] = Field(default_factory=dict)
    retry_at: dict[str, int] = Field(default_factory=dict)
    """Closing slots the venue keeps rejecting, and when each may be sent again."""
    close_reason: str | None = None
    alerts: list[str] = Field(default_factory=list)

    @property
    def entry_avg(self) -> float | None:
        return self.entry_notional / self.entry_filled if self.entry_filled > 0 else None

    @property
    def exits_filled(self) -> float:
        return sum(self.tp_filled.values()) + self.stop_filled + self.flatten_filled

    @property
    def position(self) -> float:
        """Open quantity (positive; the direction is the bracket's side)."""
        return self.entry_filled - self.base_fees - self.exits_filled


class ManagedBracket(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    order: BracketOrder
    policy: BracketPolicy
    spec: InstrumentSpec
    caps: VenueCapabilities
    progress: Progress
    orders: dict[str, VenueOrder] = Field(default_factory=dict)
    updated_at: int
    strategy_hash: str | None = None
    """The graduated strategy that sent the bracket (``None`` for a discretionary order)."""

    @property
    def order_id(self) -> str:
        return self.order.order_id

    @property
    def state(self) -> str:
        return self.order.state_machine_status

    @property
    def open_qty(self) -> float:
        """The part of the position that can be closed, in whole lots."""
        return _open_qty(self)

    @property
    def unrealized_pnl(self) -> float:
        """P&L of the open position at the last price, before the fees of closing it."""
        p = self.progress
        if p.position <= 0 or p.entry_avg is None or p.last_price is None:
            return 0.0
        sign = 1.0 if self.order.side == "BUY" else -1.0
        return sign * (p.last_price - p.entry_avg) * p.position

    @property
    def terminal(self) -> bool:
        return self.state in ("CLOSED", "REJECTED") and not self.working_orders()

    def working_orders(self) -> list[VenueOrder]:
        return [o for o in self.orders.values() if o.working]

    def slot_order(self, slot: str) -> VenueOrder | None:
        """The working order of a slot, if any."""
        working = [o for o in self.orders.values() if o.slot == slot and o.working]
        return working[-1] if working else None


# -- creation --------------------------------------------------------------------------------------


def prepare(
    order: BracketOrder,
    policy: BracketPolicy,
    spec: InstrumentSpec,
    caps: VenueCapabilities,
    now: int,
) -> ManagedBracket:
    """A new bracket in ``IDLE``: prices rounded to the tick, quantity to the lot, validated."""
    if order.state_machine_status != "IDLE":
        raise InvalidRequestError("a new bracket must start in IDLE")
    if any(leg.status != "PENDING" for leg in order.take_profit_legs) or (
        order.stop_loss_leg.status != "PENDING"
    ):
        raise InvalidRequestError("a new bracket's legs must all be PENDING")
    if order.symbol != spec.symbol:
        raise InvalidRequestError(f"instrument rules are for {spec.symbol}, not {order.symbol}")
    tick, lot = spec.tick_size, spec.lot_size
    qty = to_step(order.qty, lot, "down")
    if qty < spec.smallest_qty:
        raise InvalidRequestError(f"qty {order.qty} is below the minimum {spec.smallest_qty}")
    stop = order.stop_loss_leg
    rounded = order.model_copy(
        update={
            "qty": qty,
            "entry_price": to_step(order.entry_price, tick),
            "take_profit_legs": [
                leg.model_copy(update={"target_price": to_step(leg.target_price, tick)})
                for leg in order.take_profit_legs
            ],
            "stop_loss_leg": stop.model_copy(update={"stop_price": to_step(stop.stop_price, tick)}),
        }
    )
    issues = rounded.issues()
    if issues:
        raise InvalidRequestError(
            "invalid bracket: " + ", ".join(f"{i.code.value} at {i.field}" for i in issues)
        )
    if len(rounded.take_profit_legs) > MAX_LEGS:
        raise InvalidRequestError(f"a bracket has at most {MAX_LEGS} take-profit legs")
    if policy.atr_trail is not None:
        if policy.atr_trail.period > MAX_ATR_PERIOD:
            raise InvalidRequestError(f"an ATR trail has a period of at most {MAX_ATR_PERIOD}")
        trail = rounded.stop_loss_leg.trailing_config
        if trail is None or trail.trail_type != "ABSOLUTE":
            raise InvalidRequestError(
                "an ATR trail needs an ABSOLUTE trailing_config with the initial distance"
            )
    if rounded.entry_type == "STOP_LIMIT" and policy.entry_limit_price is not None:
        sign = 1 if rounded.side == "BUY" else -1
        if sign * (policy.entry_limit_price - rounded.entry_price) < 0:
            raise InvalidRequestError("a STOP_LIMIT entry's limit must be at or beyond its trigger")
    return ManagedBracket(
        order=rounded,
        policy=policy,
        spec=spec,
        caps=caps,
        progress=Progress(initial_stop=rounded.stop_loss_leg.stop_price),
        updated_at=now,
    )


def start(b: ManagedBracket, now: int) -> list[Command]:
    """Submits the entry (or arms a server-side stop-limit entry)."""
    if b.state != "IDLE":
        raise InvalidRequestError(f"bracket {b.order_id} was already started")
    _set_state(b, "ENTRY_SUBMITTED")
    commands = _reconcile(b)
    _settle(b, now)
    return commands


# -- events ----------------------------------------------------------------------------------------


def step(b: ManagedBracket, event: Event) -> list[Command]:
    """Applies ``event`` to ``b`` (in place) and returns the venue commands it implies."""
    commands: list[Command] = []
    p = b.progress
    p.retry_at = {slot: at for slot, at in p.retry_at.items() if at > event.ts}
    match event:
        case OrderAccepted() | OrderRejected() | OrderFilled() | OrderCancelled():
            _on_order_event(b, event)
        case OrderTriggered():
            _on_triggered(b, event)
        case SendFailed():
            commands += _on_send_failed(b, event)
        case PriceUpdate():
            _on_price(b, event)
        case AtrUpdate():
            _on_atr(b, event)
        case CancelRequested():
            _on_cancel(b)
        case FlattenRequested():
            _on_flatten(b)
        case StopMoveRequested():
            _on_move_stop(b, event)
        case TargetMoveRequested():
            _on_move_target(b, event)
        case EntryMoveRequested():
            _on_move_entry(b, event)
    if b.state not in ("CLOSED", "REJECTED") or b.working_orders():
        _take_over_stop(b)
        commands += _reconcile(b)
    _settle(b, event.ts)
    return commands


def _alert(b: ManagedBracket, text: str) -> None:
    if b.progress.alerts and b.progress.alerts[-1] == text:
        return
    b.progress.alerts = [*b.progress.alerts, text][-MAX_ALERTS:]


def _sign(b: ManagedBracket) -> int:
    return 1 if b.order.side == "BUY" else -1


def _whole_lots(b: ManagedBracket, qty: float) -> float:
    """``qty`` in whole lots. Fills are whole lots, so this only removes float noise, unless
    the venue kept a fee out of the coins bought: then the last lot is not all there and
    selling it would be refused, so the quantity rounds down."""
    lot = b.spec.lot_size
    if b.progress.base_fees == 0:
        return to_step(max(qty, 0.0), lot)
    return to_step(max(qty, 0.0) + lot * 1e-6, lot, "down")


def _open_qty(b: ManagedBracket) -> float:
    """The part of the position that exit orders can close."""
    qty = _whole_lots(b, b.progress.position)
    dust = b.progress.base_fees > 0 and qty < b.spec.smallest_qty
    return 0.0 if dust else qty


def _on_order_event(
    b: ManagedBracket, event: OrderAccepted | OrderRejected | OrderFilled | OrderCancelled
) -> None:
    current = b.orders.get(event.client_id)
    if current is None:
        _alert(b, f"event for unknown order {event.client_id}")
        return
    p = b.progress
    match event:
        case OrderAccepted():
            if current.status == "INTENT":
                current = current.model_copy(
                    update={"status": "OPEN", "venue_order_id": event.venue_order_id}
                )
            elif current.venue_order_id is None:
                current = current.model_copy(update={"venue_order_id": event.venue_order_id})
        case OrderRejected():
            if current.status in TERMINAL:
                return
            current = current.model_copy(update={"status": "REJECTED", "reason": event.reason})
            p.rejections[current.slot] = p.rejections.get(current.slot, 0) + 1
            _on_rejected(b, current, event)
        case OrderCancelled():
            if current.status in TERMINAL:
                return
            current = current.model_copy(
                update={"status": "CANCELLED", "reason": event.reason, "cancelled_at": event.ts}
            )
            if current.role == "ENTRY":
                if p.entry_replacing and not p.cancel_requested:
                    p.entry_replacing = False
                else:
                    p.entry_done = True
        case OrderFilled():
            current = _apply_fill(b, current, event)
    b.orders[current.client_id] = current


def _on_rejected(b: ManagedBracket, order: VenueOrder, event: OrderRejected) -> None:
    p, reason = b.progress, event.reason
    if order.role == "ENTRY":
        p.entry_done = True
        if p.entry_filled == 0:
            p.close_reason = f"entry rejected: {reason}"
    elif order.role == "TAKE_PROFIT" and order.leg_id is not None:
        if p.rejections[order.slot] >= MAX_REJECTIONS:
            p.tp_cancelled[order.leg_id] = f"rejected: {reason}"
        _alert(b, f"take-profit {order.leg_id} rejected: {reason}")
    elif order.role == "STOP" and order.type in ("STOP_MARKET", "STOP_LIMIT"):
        # Usually "would trigger immediately": keep the stop server-side and check it now.
        p.native_stop_failed = True
        _alert(b, f"native stop rejected ({reason}); stop kept server-side")
        if p.last_price is not None:
            _check_stop(b, p.last_price)
    elif p.rejections[order.slot] < MAX_REJECTIONS:
        _alert(b, f"{order.slot} order rejected: {reason}")
    else:
        # Giving up would leave the position open with nothing working on it.
        doublings = min(p.rejections[order.slot] - MAX_REJECTIONS, 16)
        p.retry_at[order.slot] = event.ts + min(RETRY_BASE_MS << doublings, RETRY_MAX_MS)
        _alert(
            b,
            f"the venue keeps rejecting the {order.slot} order ({reason}): position unprotected,"
            " trying again until it is taken",
        )


def _apply_fill(b: ManagedBracket, order: VenueOrder, fill: OrderFilled) -> VenueOrder:
    p = b.progress
    filled = order.filled_qty + fill.qty
    avg = ((order.avg_fill_price or 0.0) * order.filled_qty + fill.price * fill.qty) / filled
    done = same(filled, order.qty, b.spec.lot_size) or filled > order.qty
    status = "FILLED" if done else order.status
    if status in ("INTENT", "OPEN"):
        status = "PARTIALLY_FILLED"
    updated = order.model_copy(
        update={"filled_qty": filled, "avg_fill_price": avg, "status": status}
    )
    p.fees += fill.fee
    p.realized_pnl -= fill.fee
    if order.role == "ENTRY":
        p.entry_filled += fill.qty
        p.entry_notional += fill.qty * fill.price
        p.base_fees += fill.base_fee
        if done:
            p.entry_done = True
        if p.best_price is None:
            p.best_price = fill.price
        if b.state in ("CLOSED", "REJECTED"):
            # The fill crossed the cancel (or its report came late): the position is real.
            _alert(b, f"entry filled {fill.qty} after the bracket ended: managing it again")
            p.close_reason = None
            _set_state(b, "ENTRY_FILLED")
        elif b.state == "ENTRY_SUBMITTED":
            _set_state(b, "ENTRY_FILLED")
        return updated
    entry_avg = p.entry_avg
    if entry_avg is not None:
        p.realized_pnl += _sign(b) * (fill.price - entry_avg) * fill.qty
    if order.role == "TAKE_PROFIT" and order.leg_id is not None:
        p.tp_filled[order.leg_id] = p.tp_filled.get(order.leg_id, 0.0) + fill.qty
        _check_breakeven_after_targets(b)
    else:
        if order.role == "STOP":
            p.stop_filled += fill.qty
        else:
            p.flatten_filled += fill.qty
        # The trade is being closed: never let the rest of the entry reopen it.
        p.cancel_requested = True
    if p.position < -b.spec.lot_size / 2:
        _alert(b, f"position reversed by {-p.position} after a fill on {order.slot}")
    return updated


def _on_triggered(b: ManagedBracket, event: OrderTriggered) -> None:
    order = b.orders.get(event.client_id)
    if order is None or order.status in TERMINAL:
        return
    if order.role == "STOP":
        b.progress.stop_triggered_at_venue = True
    elif order.role == "ENTRY":
        b.progress.entry_triggered = True


def _take_over_stop(b: ManagedBracket) -> None:
    """The venue's stop triggered and is gone, yet part of the position is open: the venue
    cancelled it (margin, no liquidity) or the entry filled more meanwhile. A new native stop
    at that price would be refused, so the rest is closed from here."""
    p = b.progress
    ended = (p.stop_triggered_at_venue or p.stop_filled > 0) and b.slot_order("STOP") is None
    if ended and not p.stop_fired and not p.flattening and _open_qty(b) > 0:
        _alert(b, f"the venue's stop left {_open_qty(b)} open: closing it from here")
        p.stop_fired = True


def _on_send_failed(b: ManagedBracket, event: SendFailed) -> list[Command]:
    order = b.orders.get(event.client_id)
    if order is None or order.status in TERMINAL:
        return []
    _alert(b, f"sending {order.slot} failed: {event.error}")
    if order.status == "INTENT":
        # Same client id: the venue deduplicates if the first attempt did arrive.
        return [Place(order=order)]
    if order.status == "CANCEL_REQUESTED":
        return [Cancel(order=order)]
    # A failed amendment: replace the order instead.
    return [_cancel_to_replace(b, order)]


# -- prices, trailing, break-even ------------------------------------------------------------------


def _matches_instrument(b: ManagedBracket, venue: str, symbol: str) -> bool:
    return venue == b.order.venue and symbol == b.order.symbol


def _on_price(b: ManagedBracket, event: PriceUpdate) -> None:
    if not _matches_instrument(b, event.venue, event.symbol):
        return
    p = b.progress
    price = event.price
    p.last_price = price
    sign = _sign(b)
    if (
        b.order.entry_type == "STOP_LIMIT"
        and not p.entry_triggered
        and p.entry_filled == 0
        and sign * (price - b.order.entry_price) >= 0
    ):
        p.entry_triggered = True
    if p.entry_filled == 0 or _open_qty(b) == 0:
        return
    if p.best_price is None or sign * (price - p.best_price) > 0:
        p.best_price = price
    _check_breakeven_at_r(b, price)
    _trail(b)
    _check_stop(b, price)


def _on_atr(b: ManagedBracket, event: AtrUpdate) -> None:
    trail_policy = b.policy.atr_trail
    trail = b.order.stop_loss_leg.trailing_config
    if (
        trail_policy is None
        or trail is None
        or not _matches_instrument(b, event.venue, event.symbol)
        or event.timeframe != trail_policy.timeframe
        or event.period != trail_policy.period
    ):
        return
    distance = event.atr * trail_policy.multiplier
    stop = b.order.stop_loss_leg
    b.order = b.order.model_copy(
        update={
            "stop_loss_leg": stop.model_copy(
                update={"trailing_config": trail.model_copy(update={"trail_value": distance})}
            )
        }
    )
    _trail(b)
    if b.progress.last_price is not None:
        _check_stop(b, b.progress.last_price)


def _stop_rounding(b: ManagedBracket) -> Literal["down", "up"]:
    # Round a computed stop away from the market: a long's stop down, a short's up.
    return "down" if b.order.side == "BUY" else "up"


def _ratchet_stop(b: ManagedBracket, candidate: float) -> bool:
    """Moves the stop to ``candidate`` if that is in the trade's favour; returns whether it did."""
    stop = b.order.stop_loss_leg
    rounded = to_step(candidate, b.spec.tick_size, _stop_rounding(b))
    if _sign(b) * (rounded - stop.stop_price) <= 0 or same(
        rounded, stop.stop_price, b.spec.tick_size
    ):
        return False
    _set_stop(b, rounded)
    return True


def _set_stop(b: ManagedBracket, price: float) -> None:
    stop = b.order.stop_loss_leg
    b.order = b.order.model_copy(
        update={"stop_loss_leg": stop.model_copy(update={"stop_price": price})}
    )


def _trail(b: ManagedBracket) -> None:
    p = b.progress
    trail = b.order.stop_loss_leg.trailing_config
    if trail is None or p.best_price is None or p.stop_fired:
        return
    sign = _sign(b)
    if not p.trail_active:
        activation = trail.activation_price
        if activation is not None and sign * (p.best_price - activation) < 0:
            return
        p.trail_active = True
    distance = (
        trail.trail_value
        if trail.trail_type == "ABSOLUTE"
        else abs(p.best_price) * trail.trail_value / 100
    )
    _ratchet_stop(b, p.best_price - sign * distance)


def _apply_breakeven(b: ManagedBracket) -> None:
    p = b.progress
    rule = b.policy.breakeven
    entry = p.entry_avg
    if rule is None or entry is None or p.breakeven_applied:
        return
    level = entry + _sign(b) * rule.offset
    if p.last_price is not None and _sign(b) * (p.last_price - level) <= 0:
        # The market is at or through break-even: a stop there would fire at once. Retry on
        # the next price.
        return
    p.breakeven_applied = True
    _ratchet_stop(b, level)


def _check_breakeven_after_targets(b: ManagedBracket) -> None:
    rule = b.policy.breakeven
    if rule is None or rule.after_take_profits is None:
        return
    allocations = _allocations(b)
    done = sum(
        1
        for leg, alloc in zip(b.order.take_profit_legs, allocations, strict=True)
        if alloc > 0 and b.progress.tp_filled.get(leg.leg_id, 0.0) >= alloc - b.spec.lot_size / 2
    )
    if done >= rule.after_take_profits:
        _apply_breakeven(b)


def _check_breakeven_at_r(b: ManagedBracket, price: float) -> None:
    p = b.progress
    rule = b.policy.breakeven
    entry = p.entry_avg
    if rule is None or entry is None or p.breakeven_applied:
        return
    if rule.at_r_multiple is None:
        _check_breakeven_after_targets(b)
        return
    risk = abs(entry - p.initial_stop)
    if risk > 0 and _sign(b) * (price - entry) >= rule.at_r_multiple * risk:
        _apply_breakeven(b)


def _stop_is_server_side(b: ManagedBracket) -> bool:
    caps, p = b.caps, b.progress
    limit = b.order.stop_loss_leg.trigger_type == "LIMIT"
    return (
        b.policy.synthetic_stop
        or caps.reserves_balance
        or p.native_stop_failed
        or not (caps.native_stop_limit if limit else caps.native_stop)
    )


def _check_stop(b: ManagedBracket, price: float) -> None:
    p = b.progress
    if p.stop_fired or not _stop_is_server_side(b) or _open_qty(b) == 0:
        return
    if _sign(b) * (price - b.order.stop_loss_leg.stop_price) <= 0:
        p.stop_fired = True


# -- user requests ---------------------------------------------------------------------------------


def _require_open(b: ManagedBracket) -> None:
    if b.state in ("CLOSED", "REJECTED") or b.progress.flattening:
        raise InvalidRequestError(f"bracket {b.order_id} is {b.state.lower()}")


def _on_cancel(b: ManagedBracket) -> None:
    _require_open(b)
    b.progress.cancel_requested = True


def _on_flatten(b: ManagedBracket) -> None:
    if b.progress.retry_at.pop("FLATTEN", None) is not None:
        return  # asked again while the venue keeps refusing: try now
    _require_open(b)
    b.progress.cancel_requested = True
    b.progress.flattening = True  # also for a fill of the entry that crosses its cancel


def _on_move_stop(b: ManagedBracket, event: StopMoveRequested) -> None:
    _require_open(b)
    p = b.progress
    price = to_step(event.stop_price, b.spec.tick_size)
    sign = _sign(b)
    if p.entry_filled == 0:
        if sign * (b.order.entry_price - price) <= 0:
            raise InvalidRequestError(
                "before the entry fills the stop must be on the risk side of entry"
            )
    elif p.last_price is not None and sign * (p.last_price - price) <= 0:
        raise InvalidRequestError(f"stop {price} is through the market ({p.last_price})")
    if p.stop_fired or p.stop_triggered_at_venue:
        raise InvalidRequestError("the stop has already triggered")
    _set_stop(b, price)


def _on_move_target(b: ManagedBracket, event: TargetMoveRequested) -> None:
    _require_open(b)
    price = to_step(event.target_price, b.spec.tick_size)
    legs = b.order.take_profit_legs
    index = next((i for i, leg in enumerate(legs) if leg.leg_id == event.leg_id), None)
    if index is None:
        raise InvalidRequestError(f"no take-profit leg {event.leg_id}")
    if legs[index].status in ("FILLED", "CANCELLED") or event.leg_id in b.progress.tp_cancelled:
        raise InvalidRequestError(f"take-profit {event.leg_id} is {legs[index].status.lower()}")
    if _sign(b) * (price - b.order.entry_price) <= 0:
        raise InvalidRequestError("a take-profit must be in profit relative to the entry price")
    moved = [
        leg.model_copy(update={"target_price": price}) if i == index else leg
        for i, leg in enumerate(legs)
    ]
    b.order = b.order.model_copy(update={"take_profit_legs": moved})


def _on_move_entry(b: ManagedBracket, event: EntryMoveRequested) -> None:
    _require_open(b)
    p, o = b.progress, b.order
    if o.entry_type == "MARKET":
        raise InvalidRequestError("a market entry has no price to move")
    if p.entry_filled > 0 or p.entry_done:
        raise InvalidRequestError("the entry has already started to fill")
    if p.cancel_requested:
        raise InvalidRequestError("the entry is being cancelled")
    if p.entry_triggered:
        raise InvalidRequestError("the entry has already triggered")
    tick, sign = b.spec.tick_size, _sign(b)
    price = to_step(event.entry_price, tick)
    if (
        o.entry_type == "STOP_LIMIT"
        and p.last_price is not None
        and sign * (p.last_price - price) >= 0
    ):
        raise InvalidRequestError(f"entry trigger {price} is through the market ({p.last_price})")
    moved = price - o.entry_price
    shift = moved if event.shift_exits else 0.0
    stop = o.stop_loss_leg
    trail = stop.trailing_config
    if trail is not None and trail.activation_price is not None:
        activation = to_step(trail.activation_price + shift, tick)
        if sign * (activation - price) < 0:
            raise InvalidRequestError(
                f"the entry must stay on the risk side of {activation}, "
                "where the stop starts to trail"
            )
        trail = trail.model_copy(update={"activation_price": activation})
    stop_price = to_step(stop.stop_price + shift, tick)
    legs = [
        leg.model_copy(update={"target_price": to_step(leg.target_price + shift, tick)})
        for leg in o.take_profit_legs
    ]
    if sign * (price - stop_price) <= 0:
        raise InvalidRequestError(
            f"the entry must stay on the profit side of the stop {stop_price}"
        )
    if any(sign * (leg.target_price - price) <= 0 for leg in legs):
        raise InvalidRequestError("the entry must stay on the risk side of every take-profit")
    p.initial_stop = to_step(p.initial_stop + shift, tick)
    if b.policy.entry_limit_price is not None:
        limit = to_step(b.policy.entry_limit_price + moved, tick)
        b.policy = b.policy.model_copy(update={"entry_limit_price": limit})
    b.order = o.model_copy(
        update={
            "entry_price": price,
            "take_profit_legs": legs,
            "stop_loss_leg": stop.model_copy(
                update={"stop_price": stop_price, "trailing_config": trail}
            ),
        }
    )


# -- reconciliation --------------------------------------------------------------------------------


@dataclass(frozen=True)
class Want:
    role: OrderRole
    side: Side
    type: OrderType
    qty: float
    price: float | None = None
    trigger_price: float | None = None
    leg_id: str | None = None
    reduce_only: bool = False


def _allocations(b: ManagedBracket) -> list[float]:
    return allocate(
        _whole_lots(b, b.progress.entry_filled - b.progress.base_fees),
        [leg.qty_fraction for leg in b.order.take_profit_legs],
        b.spec.lot_size,
    )


def _wanted(b: ManagedBracket) -> dict[str, Want]:
    p, o, spec = b.progress, b.order, b.spec
    want: dict[str, Want] = {}
    if b.state in ("CLOSED", "REJECTED"):
        return want
    if not p.entry_done and not p.cancel_requested and b.state != "IDLE":
        entry = _entry_want(b)
        if entry is not None:
            want["ENTRY"] = entry
    position = _open_qty(b)
    if position == 0:
        return want
    exit_side = opposite(o.side)
    reduce_only = b.caps.reduce_only
    if p.flattening:
        exits_working = any(
            order.role != "ENTRY" and order.slot != "FLATTEN" for order in b.working_orders()
        )
        if not exits_working and "FLATTEN" not in p.retry_at:
            want["FLATTEN"] = Want(
                "FLATTEN", exit_side, "MARKET", position, reduce_only=reduce_only
            )
        return want
    stop = o.stop_loss_leg
    server_side = _stop_is_server_side(b)
    if p.stop_fired:
        tps_working = any(order.role == "TAKE_PROFIT" for order in b.working_orders())
        if "STOP" not in p.retry_at and not (b.caps.reserves_balance and tps_working):
            limit = stop.trigger_type == "LIMIT"
            want["STOP"] = Want(
                "STOP",
                exit_side,
                "LIMIT" if limit else "MARKET",
                position,
                price=stop.stop_price if limit else None,
                reduce_only=reduce_only,
            )
        return want
    budget = position
    for leg, alloc in zip(o.take_profit_legs, _allocations(b), strict=True):
        if leg.leg_id in p.tp_cancelled:
            continue
        remaining = to_step(max(alloc - p.tp_filled.get(leg.leg_id, 0.0), 0.0), spec.lot_size)
        qty = to_step(min(remaining, budget), spec.lot_size, "down")
        if qty >= spec.smallest_qty and p.rejections.get(f"TP:{leg.leg_id}", 0) < MAX_REJECTIONS:
            want[f"TP:{leg.leg_id}"] = Want(
                "TAKE_PROFIT",
                exit_side,
                "LIMIT",
                qty,
                price=leg.target_price,
                leg_id=leg.leg_id,
                reduce_only=reduce_only,
            )
            budget -= qty
    if not server_side and not p.stop_triggered_at_venue:
        limit = stop.trigger_type == "LIMIT"
        want["STOP"] = Want(
            "STOP",
            exit_side,
            "STOP_LIMIT" if limit else "STOP_MARKET",
            position,
            price=stop.stop_price if limit else None,
            trigger_price=stop.stop_price,
            reduce_only=reduce_only,
        )
    return want


def _entry_want(b: ManagedBracket) -> Want | None:
    o, p = b.order, b.progress
    qty = to_step(max(o.qty - p.entry_filled, 0.0), b.spec.lot_size)
    if qty < b.spec.lot_size / 2:
        return None
    if o.entry_type == "MARKET":
        return Want("ENTRY", o.side, "MARKET", qty)
    if o.entry_type == "LIMIT":
        return Want("ENTRY", o.side, "LIMIT", qty, price=o.entry_price)
    limit = to_step(b.policy.entry_limit_price or o.entry_price, b.spec.tick_size)
    if b.caps.native_stop_limit:
        return Want("ENTRY", o.side, "STOP_LIMIT", qty, price=limit, trigger_price=o.entry_price)
    if p.entry_triggered:
        return Want("ENTRY", o.side, "LIMIT", qty, price=limit)
    return None  # armed server-side until price reaches the trigger


def _same_price(a: float | None, b: float | None, tick: float) -> bool:
    if a is None or b is None:
        return a is None and b is None
    return same(a, b, tick)


def _matches(order: VenueOrder, want: Want, spec: InstrumentSpec) -> bool:
    return (
        order.type == want.type
        and order.side == want.side
        and _same_price(order.price, want.price, spec.tick_size)
        and _same_price(order.trigger_price, want.trigger_price, spec.tick_size)
        and same(order.remaining, want.qty, spec.lot_size)
    )


def _prune(b: ManagedBracket, slot: str) -> None:
    """An order that is retried or moved for hours must not grow the document (the journal keeps
    it all)."""
    ended = [o for o in b.orders.values() if o.slot == slot and o.filled_qty == 0]
    cancelled = [o for o in ended if o.status == "CANCELLED"]
    # What was cancelled at `updated_at`, the time of the last event, has only just ended.
    recent = [o for o in cancelled if (o.cancelled_at or 0) > b.updated_at - CANCELLED_MS]
    kept = {o.client_id for o in recent[-MAX_CANCELLED:]}
    kept |= {o.client_id for o in [o for o in ended if o.status == "REJECTED"][-MAX_REJECTIONS:]}
    for old in ended:
        if old.status in ("CANCELLED", "REJECTED") and old.client_id not in kept:
            del b.orders[old.client_id]


def _new_order(b: ManagedBracket, slot: str, want: Want) -> VenueOrder:
    version = b.progress.versions.get(slot, 0) + 1
    b.progress.versions[slot] = version
    _prune(b, slot)
    return VenueOrder(
        client_id=f"{b.order_id}.{slot}.{version}",
        order_id=b.order_id,
        account_id=b.order.account_id,
        venue=b.order.venue,
        symbol=b.order.symbol,
        slot=slot,
        role=want.role,
        leg_id=want.leg_id,
        side=want.side,
        type=want.type,
        qty=want.qty,
        price=want.price,
        trigger_price=want.trigger_price,
        reduce_only=want.reduce_only,
    )


def _reconcile(b: ManagedBracket) -> list[Command]:
    want = _wanted(b)
    commands: list[Command] = []
    slots = list(dict.fromkeys([*want, *(o.slot for o in b.working_orders())]))
    for slot in slots:
        current = b.slot_order(slot)
        wanted = want.get(slot)
        if current is not None and current.status == "CANCEL_REQUESTED":
            continue  # wait for the venue to confirm before replacing
        if wanted is None:
            if current is not None:
                # A triggered native stop is executing: let it finish unless flattening.
                if (
                    slot == "STOP"
                    and current.role == "STOP"
                    and b.progress.stop_triggered_at_venue
                    and _open_qty(b) > 0
                    and not b.progress.flattening
                ):
                    continue
                cancelled = current.model_copy(update={"status": "CANCEL_REQUESTED"})
                b.orders[current.client_id] = cancelled
                commands.append(Cancel(order=cancelled))
            continue
        if current is None:
            placed = _new_order(b, slot, wanted)
            b.orders[placed.client_id] = placed
            commands.append(Place(order=placed))
            continue
        if _matches(current, wanted, b.spec) or current.status == "INTENT":
            continue  # in place, or not acknowledged yet: decide once the venue answers
        if (
            b.caps.amend
            and (b.caps.amend_stops or current.type not in ("STOP_MARKET", "STOP_LIMIT"))
            and current.type == wanted.type
            and current.side == wanted.side
        ):
            amended = current.model_copy(
                update={
                    "qty": current.filled_qty + wanted.qty,
                    "price": wanted.price,
                    "trigger_price": wanted.trigger_price,
                }
            )
            b.orders[current.client_id] = amended
            commands.append(Amend(order=amended))
        else:
            commands.append(_cancel_to_replace(b, current))
    return commands


def _cancel_to_replace(b: ManagedBracket, order: VenueOrder) -> Cancel:
    """Cancels a working order whose slot is filled again once the venue confirms."""
    cancelled = order.model_copy(update={"status": "CANCEL_REQUESTED"})
    b.orders[order.client_id] = cancelled
    if order.role == "ENTRY":
        b.progress.entry_replacing = True
    return Cancel(order=cancelled)


# -- canonical state -------------------------------------------------------------------------------


def _set_state(b: ManagedBracket, state: str) -> None:
    b.order = b.order.model_copy(update={"state_machine_status": state})


def _settle(b: ManagedBracket, now: int) -> None:
    """Derives the canonical state and leg statuses from the progress, then validates."""
    p, o = b.progress, b.order
    state = o.state_machine_status
    working = b.working_orders()
    if state not in ("CLOSED", "REJECTED"):
        if p.entry_filled == 0:
            if p.entry_done or (p.cancel_requested and not working):
                state = "CLOSED" if p.close_reason is None else "REJECTED"
                if p.close_reason is None:
                    p.close_reason = "cancelled before any fill"
        elif _open_qty(b) == 0 and (p.entry_done or p.cancel_requested) and not working:
            state = "CLOSED"
            if p.close_reason is None:
                p.close_reason = _close_reason(b)
            if p.base_fees > 0 and p.position > b.spec.lot_size * 1e-6:
                _alert(b, f"{p.position:.8g} stays in the account: too little for an order")
        elif state in ("ENTRY_SUBMITTED", "ENTRY_FILLED"):
            state = "BRACKETS_ACTIVE" if _exits_in_place(b) else "ENTRY_FILLED"
    legs = _leg_statuses(b, state)
    stop_status = _stop_status(b, state)
    b.order = o.model_copy(
        update={
            "state_machine_status": state,
            "take_profit_legs": [
                leg.model_copy(update={"status": status})
                for leg, status in zip(o.take_profit_legs, legs, strict=True)
            ],
            "stop_loss_leg": o.stop_loss_leg.model_copy(update={"status": stop_status}),
        }
    )
    b.updated_at = now
    issues = b.order.issues()
    if issues:
        raise InvariantViolationError(
            f"bracket {b.order_id}: "
            + ", ".join(f"{issue.code.value} at {issue.field}" for issue in issues)
        )


def _close_reason(b: ManagedBracket) -> str:
    p = b.progress
    if p.flatten_filled > 0:
        return "flattened"
    if p.stop_filled > 0:
        return "stopped out"
    return "take-profits filled"


def _exits_in_place(b: ManagedBracket) -> bool:
    if b.progress.entry_filled == 0:
        return False
    for slot, want in _wanted(b).items():
        if want.role == "ENTRY":
            continue
        order = b.slot_order(slot)
        if order is None or order.status not in ("OPEN", "PARTIALLY_FILLED"):
            return False
    return True


def _leg_statuses(b: ManagedBracket, state: str) -> list[str]:
    p, half_lot = b.progress, b.spec.lot_size / 2
    if state in ("IDLE", "ENTRY_SUBMITTED"):
        return ["PENDING"] * len(b.order.take_profit_legs)
    if state == "REJECTED":
        return ["CANCELLED"] * len(b.order.take_profit_legs)
    statuses = []
    for leg, alloc in zip(b.order.take_profit_legs, _allocations(b), strict=True):
        filled = p.tp_filled.get(leg.leg_id, 0.0)
        complete = alloc > 0 and filled >= alloc - half_lot
        if state == "CLOSED":
            statuses.append("FILLED" if complete else "CANCELLED")
        elif leg.leg_id in p.tp_cancelled or (p.stop_fired and not complete):
            statuses.append("CANCELLED" if filled == 0 else "TRIGGERED")
        elif complete and p.entry_done:
            statuses.append("FILLED")
        elif filled > 0:
            statuses.append("TRIGGERED")
        else:
            statuses.append("PENDING")
    return statuses


def _stop_status(b: ManagedBracket, state: str) -> str:
    p = b.progress
    if state in ("IDLE", "ENTRY_SUBMITTED"):
        return "PENDING"
    if state == "REJECTED":
        return "CANCELLED"
    if state == "CLOSED":
        return "FILLED" if p.stop_filled > 0 else "CANCELLED"
    if p.stop_fired or p.stop_triggered_at_venue or p.stop_filled > 0:
        return "TRIGGERED"
    return "PENDING"
