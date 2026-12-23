"""Turns an open position around: closes it at the market, then opens the same quantity the other
way with the stop and the targets mirrored at the same distances.

The order of the two steps is the safety of it. The new bracket is sent only once the old one has
ended, so the two never net each other out half way, and a close the venue keeps refusing never
leaves the account with a second position. The old bracket is flattened like any other
(:class:`~quantterminal_oms.domain.FlattenRequested`), so it is retried and guarded the same way.
"""

from __future__ import annotations

import asyncio
import uuid
from dataclasses import dataclass

from quantterminal import BracketOrder

from .domain import BracketPolicy, FlattenRequested
from .engine import Engine
from .machine import InvalidRequestError, ManagedBracket
from .numeric import to_step

CLOSE_WAIT_S = 5.0
"""How long the position may take to close before the order the other way is given up."""


class StillClosingError(RuntimeError):
    """The position did not close in time. It is still being closed, and nothing else was sent."""


@dataclass(frozen=True)
class Reversal:
    closed: ManagedBracket
    opened: ManagedBracket


def mirrored(
    b: ManagedBracket, qty: float, price: float, *, order_id: str, now: int
) -> tuple[BracketOrder, BracketPolicy]:
    """The bracket that is ``b`` the other way round, entered at the market near ``price``.

    Distances are measured from the average entry of ``b``. The stop keeps the distance it has
    now, or the one it started with once it has trailed, gone to break-even or been moved past the
    entry. Targets that have filled or were given up are left out; the others keep the quantity
    they would have closed.
    """
    order, p, tick = b.order, b.progress, b.spec.tick_size
    if p.entry_avg is None or qty <= 0:
        raise InvalidRequestError(f"bracket {b.order_id} has no open position")
    entry, sign = p.entry_avg, 1 if order.side == "BUY" else -1
    side = "SELL" if order.side == "BUY" else "BUY"

    initial = max(abs(order.entry_price - p.initial_stop), tick)
    risk = sign * (entry - order.stop_loss_leg.stop_price)
    if p.trail_active or p.breakeven_applied or risk < tick:
        risk = initial

    legs = [
        leg
        for leg in order.take_profit_legs
        if leg.status not in ("FILLED", "CANCELLED") and leg.leg_id not in p.tp_cancelled
    ]
    left = [
        max(leg.qty_fraction * order.qty - p.tp_filled.get(leg.leg_id, 0.0), 0.0) for leg in legs
    ]
    # Rounding of the lots can leave the targets with a little more than the position.
    whole = max(sum(left), qty)

    stop = order.stop_loss_leg.model_dump(mode="json", exclude_none=True)
    trail = stop.get("trailing_config")
    if trail is not None and trail.get("activation_price") is not None:
        ahead = max(sign * (trail["activation_price"] - entry), 0.0)
        stop["trailing_config"] = {**trail, "activation_price": price - sign * ahead}

    policy = b.policy.model_copy(update={"entry_limit_price": None})
    rule = policy.breakeven
    if rule is not None and (rule.after_take_profits or 0) > len(legs):
        policy = policy.model_copy(update={"breakeven": None})

    return (
        BracketOrder.model_validate(
            {
                "order_id": order_id,
                "parent_id": b.order_id,
                "oco_group_id": order_id,
                "account_id": order.account_id,
                "venue": order.venue,
                "symbol": order.symbol,
                "side": side,
                "entry_type": "MARKET",
                "entry_price": price,
                "qty": qty,
                "take_profit_legs": [
                    {
                        "leg_id": leg.leg_id,
                        "target_price": price - sign * max(sign * (leg.target_price - entry), tick),
                        "qty_fraction": part / whole,
                        "status": "PENDING",
                    }
                    for leg, part in zip(legs, left, strict=True)
                    if part > 0
                ],
                "stop_loss_leg": {
                    **stop,
                    "stop_price": price + sign * max(risk, tick),
                    "status": "PENDING",
                },
                "state_machine_status": "IDLE",
                "created_at": now,
            }
        ),
        policy,
    )


async def reverse(engine: Engine, order_id: str, *, wait_s: float = CLOSE_WAIT_S) -> Reversal:
    """Closes the position of a bracket and opens it the other way.

    Raises ``InvalidRequestError`` when there is nothing to turn around, or when the venue refuses
    the new order (the position is closed then, and the message says so), and
    ``StillClosingError`` when the close takes longer than ``wait_s``.
    """
    before = engine.get(order_id)
    qty = before.open_qty
    if before.terminal or qty <= 0:
        raise InvalidRequestError(f"bracket {order_id} has no open position")
    if before.progress.flattening:
        raise InvalidRequestError(f"bracket {order_id} is already being closed")
    if before.caps.reserves_balance and before.order.side == "BUY":
        raise InvalidRequestError(
            f"{before.order.venue} is a spot venue: it cannot sell more than the account holds"
        )

    changed = asyncio.Event()

    def heard(b: ManagedBracket) -> None:
        if b.order_id == order_id:
            changed.set()

    unsubscribe = engine.listen(heard)
    try:
        await engine.request(FlattenRequested(ts=engine.clock(), order_id=order_id))
        async with asyncio.timeout(wait_s):
            while engine.is_active(order_id):
                await changed.wait()
                changed.clear()
    except TimeoutError:
        raise StillClosingError(
            f"the position of {order_id} is still being closed, so no order the other way was sent"
        ) from None
    finally:
        unsubscribe()

    closed = engine.get(order_id)
    price = to_step(_closing_price(engine, closed), closed.spec.tick_size)
    order, policy = mirrored(before, qty, price, order_id=uuid.uuid4().hex, now=engine.clock())
    try:
        opened = await engine.submit(order, policy)
    except InvalidRequestError as error:
        raise InvalidRequestError(
            f"the position was closed, but the order the other way was refused: {error}"
        ) from error
    return Reversal(closed=closed, opened=engine.get(opened.order_id))


def _closing_price(engine: Engine, b: ManagedBracket) -> float:
    """Where the position was closed, which is where the market is now."""
    fills = [f for f in engine.store.fills(order_id=b.order_id) if f.role != "ENTRY"]
    if fills:
        return max(fills, key=lambda f: f.ts).price
    p = b.progress
    return p.last_price if p.last_price is not None else p.entry_avg or b.order.entry_price
