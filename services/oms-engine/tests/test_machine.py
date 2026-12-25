"""The bracket state machine, one behaviour per test."""

from __future__ import annotations

import pytest
from helpers import NO_AMEND, PERP, SPEC, SPOT, Script, bracket_order, managed

from quantterminal_oms.domain import (
    Amend,
    AtrTrail,
    AtrUpdate,
    BracketPolicy,
    BreakevenRule,
    Cancel,
    CancelRequested,
    Command,
    EntryMoveRequested,
    FlattenRequested,
    OrderCancelled,
    OrderFilled,
    OrderRejected,
    OrderTriggered,
    Place,
    PriceUpdate,
    RetryDue,
    SendFailed,
    StopMoveRequested,
    TargetMoveRequested,
)
from quantterminal_oms.machine import (
    CANCELLED_MS,
    MAX_CANCELLED,
    MAX_REJECTIONS,
    InvalidRequestError,
    start,
    step,
)


def price(script: Script, value: float) -> None:
    script.send(PriceUpdate(ts=script.tick(), venue="paper", symbol="BTC-USDT", price=value))


def legs(script: Script) -> list[str]:
    o = script.b.order
    return [str(leg.status) for leg in o.take_profit_legs] + [str(o.stop_loss_leg.status)]


# -- creation and entry ----------------------------------------------------------------------------


def test_prepare_rounds_to_tick_and_lot() -> None:
    b = managed(
        bracket_order(
            entry_price=100.26,
            qty=1.0004,
            stop_loss_leg={"stop_price": 95.1, "trigger_type": "MARKET", "status": "PENDING"},
        )
    )
    assert (b.order.entry_price, b.order.qty, b.order.stop_loss_leg.stop_price) == (
        100.5,
        1.0,
        95.0,
    )
    assert b.state == "IDLE"


@pytest.mark.parametrize(
    ("changes", "message"),
    [
        ({"qty": 0.0004}, "below the minimum"),
        ({"state_machine_status": "ENTRY_SUBMITTED"}, "must start in IDLE"),
        (
            {"stop_loss_leg": {"stop_price": 105.0, "trigger_type": "MARKET", "status": "PENDING"}},
            "STOP_WRONG_SIDE",
        ),
        ({"symbol": "ETH-USDT"}, "instrument rules are for BTC-USDT"),
    ],
)
def test_prepare_refuses_bad_brackets(changes: dict[str, object], message: str) -> None:
    with pytest.raises(InvalidRequestError, match=message):
        managed(bracket_order(**changes))


def test_atr_trail_needs_an_absolute_trailing_config() -> None:
    with pytest.raises(InvalidRequestError, match="ABSOLUTE trailing_config"):
        managed(policy=BracketPolicy(atr_trail=AtrTrail(timeframe="1h")))


def test_entry_then_exits_then_active() -> None:
    s = Script(managed())
    placed = s.start()
    assert [c.order.slot for c in placed if isinstance(c, Place)] == ["ENTRY"]
    entry = s.b.slot_order("ENTRY")
    assert entry is not None
    assert entry.status == "OPEN"
    assert entry.type == "LIMIT"
    assert entry.client_id == "b1.ENTRY.1"
    assert s.b.state == "ENTRY_SUBMITTED"

    s.fill("ENTRY")
    working = s.working()
    assert sorted(working) == ["STOP", "TP:tp1", "TP:tp2"]
    assert (working["TP:tp1"].qty, working["TP:tp1"].price, working["TP:tp1"].reduce_only) == (
        0.5,
        110.0,
        True,
    )
    assert (working["STOP"].type, working["STOP"].trigger_price, working["STOP"].qty) == (
        "STOP_MARKET",
        95.0,
        1.0,
    )
    assert s.b.state == "BRACKETS_ACTIVE"
    assert legs(s) == ["PENDING", "PENDING", "PENDING"]


def test_take_profits_then_close() -> None:
    s = Script(managed())
    s.start()
    s.fill("ENTRY")
    commands = s.fill("TP:tp1")
    amend = [c for c in commands if isinstance(c, Amend)]
    assert [(c.order.slot, c.order.qty) for c in amend] == [("STOP", 0.5)]
    assert legs(s) == ["FILLED", "PENDING", "PENDING"]
    commands = s.fill("TP:tp2")
    assert [c.order.slot for c in commands if isinstance(c, Cancel)] == ["STOP"]
    assert s.b.state == "CLOSED"
    assert legs(s) == ["FILLED", "FILLED", "CANCELLED"]
    assert s.b.progress.close_reason == "take-profits filled"
    assert s.b.progress.realized_pnl == pytest.approx(0.5 * 10 + 0.5 * 20)
    assert s.b.terminal


def test_stop_out_cancels_the_take_profits() -> None:
    s = Script(managed())
    s.start()
    s.fill("ENTRY")
    commands = s.fill("STOP", price=94.5)
    assert sorted(c.order.slot for c in commands if isinstance(c, Cancel)) == ["TP:tp1", "TP:tp2"]
    assert s.b.state == "CLOSED"
    assert legs(s) == ["CANCELLED", "CANCELLED", "FILLED"]
    assert s.b.progress.realized_pnl == pytest.approx(-5.5)
    assert s.b.progress.close_reason == "stopped out"


def test_without_amend_exits_are_cancelled_then_replaced() -> None:
    s = Script(managed(caps=NO_AMEND))
    s.start()
    s.fill("ENTRY")
    first_stop = s.b.slot_order("STOP")
    assert first_stop is not None
    commands = s.fill("TP:tp1")
    assert [type(c).__name__ for c in commands] == ["Cancel"]
    # The cancel confirmation (answered by the script) let the replacement through.
    stop = s.b.slot_order("STOP")
    assert stop is not None
    assert stop.client_id == "b1.STOP.2"
    assert stop.qty == 0.5
    assert s.b.orders[first_stop.client_id].status == "CANCELLED"


def test_stops_replaced_where_only_limits_amend() -> None:
    caps = PERP.model_copy(update={"amend_stops": False})
    s = Script(managed(caps=caps))
    s.start()
    s.fill("ENTRY")
    commands = s.send(
        TargetMoveRequested(ts=s.tick(), order_id="b1", leg_id="tp2", target_price=125)
    )
    assert [(type(c).__name__, c.order.slot) for c in commands] == [("Amend", "TP:tp2")]
    commands = s.fill("TP:tp1")
    assert [(type(c).__name__, c.order.slot) for c in commands] == [("Cancel", "STOP")]
    stop = s.b.slot_order("STOP")
    assert stop is not None
    assert (stop.client_id, stop.qty) == ("b1.STOP.2", 0.5)


def test_runner_keeps_its_stop() -> None:
    order = bracket_order(
        take_profit_legs=[
            {"leg_id": "tp1", "target_price": 110.0, "qty_fraction": 0.3, "status": "PENDING"},
            {"leg_id": "tp2", "target_price": 120.0, "qty_fraction": 0.3, "status": "PENDING"},
        ]
    )
    s = Script(managed(order))
    s.start()
    s.fill("ENTRY")
    s.fill("TP:tp1")
    s.fill("TP:tp2")
    stop = s.b.slot_order("STOP")
    assert stop is not None
    assert stop.remaining == pytest.approx(0.4)
    assert s.b.state == "BRACKETS_ACTIVE"
    assert legs(s) == ["FILLED", "FILLED", "PENDING"]


def test_partial_entry_fills_size_the_exits() -> None:
    s = Script(managed())
    s.start()
    s.fill("ENTRY", qty=0.301)
    working = s.working()
    # 0.301 split 50/50 in lots of 0.001: 0.150 + 0.151 (largest remainder, earlier leg first).
    assert (working["TP:tp1"].qty, working["TP:tp2"].qty, working["STOP"].qty) == (
        0.151,
        0.15,
        0.301,
    )
    assert s.b.state == "BRACKETS_ACTIVE"
    s.fill("ENTRY", qty=0.699)
    working = s.working()
    assert [
        working["TP:tp1"].remaining,
        working["TP:tp2"].remaining,
        working["STOP"].remaining,
    ] == pytest.approx([0.5, 0.5, 1.0])
    assert s.b.progress.entry_done


def test_take_profits_never_exceed_the_position() -> None:
    s = Script(managed())
    s.start()
    s.fill("ENTRY", qty=0.6)
    s.fill("STOP", qty=0.4, price=95.0)  # a partially filled stop-market (thin book)
    working = s.working()
    covered = sum(o.remaining for o in working.values() if o.role == "TAKE_PROFIT")
    assert covered <= s.b.progress.position + 1e-12
    assert working["STOP"].remaining == pytest.approx(0.2)
    assert "ENTRY" not in working  # a stop fill ends the entry


# -- break-even and trailing -----------------------------------------------------------------------


def test_breakeven_after_first_target() -> None:
    policy = BracketPolicy(breakeven=BreakevenRule(after_take_profits=1, offset=0.5))
    s = Script(managed(policy=policy))
    s.start()
    s.fill("ENTRY")
    price(s, 111)
    s.fill("TP:tp1")
    stop = s.b.slot_order("STOP")
    assert stop is not None
    assert stop.trigger_price == 100.5
    assert s.b.order.stop_loss_leg.stop_price == 100.5
    assert s.b.order.is_valid()


def test_breakeven_at_r_multiple_waits_for_price() -> None:
    policy = BracketPolicy(breakeven=BreakevenRule(at_r_multiple=1.0))
    s = Script(managed(policy=policy))
    s.start()
    s.fill("ENTRY")
    price(s, 104.5)
    assert s.b.order.stop_loss_leg.stop_price == 95.0
    price(s, 105.0)  # 1R = 5
    assert s.b.order.stop_loss_leg.stop_price == 100.0
    price(s, 101.0)
    assert s.b.order.stop_loss_leg.stop_price == 100.0  # never moves back


def test_percent_trail_with_activation_ratchets_up_only() -> None:
    order = bracket_order(
        stop_loss_leg={
            "stop_price": 95.0,
            "trigger_type": "MARKET",
            "trailing_config": {
                "trail_type": "PERCENT",
                "trail_value": 2.0,
                "activation_price": 105.0,
            },
            "status": "PENDING",
        }
    )
    s = Script(managed(order))
    s.start()
    s.fill("ENTRY")
    price(s, 104.0)
    assert s.b.order.stop_loss_leg.stop_price == 95.0  # not active yet
    price(s, 106.0)  # 106 * 0.98 = 103.88 -> 103.5 (rounded down for a long)
    assert s.b.order.stop_loss_leg.stop_price == 103.5
    price(s, 104.0)
    assert s.b.order.stop_loss_leg.stop_price == 103.5
    price(s, 110.0)  # 107.8 -> 107.5
    stop = s.b.slot_order("STOP")
    assert stop is not None
    assert stop.trigger_price == 107.5


def test_atr_updates_the_absolute_trail() -> None:
    order = bracket_order(
        side="SELL",
        entry_price=100.0,
        take_profit_legs=[
            {"leg_id": "tp1", "target_price": 80.0, "qty_fraction": 1.0, "status": "PENDING"},
        ],
        stop_loss_leg={
            "stop_price": 105.0,
            "trigger_type": "MARKET",
            "trailing_config": {"trail_type": "ABSOLUTE", "trail_value": 4.0},
            "status": "PENDING",
        },
    )
    policy = BracketPolicy(atr_trail=AtrTrail(timeframe="1h", multiplier=2.0))
    s = Script(managed(order, policy))
    s.start()
    s.fill("ENTRY")
    price(s, 98.0)  # best 98 + 4 = 102
    assert s.b.order.stop_loss_leg.stop_price == 102.0
    s.send(AtrUpdate(ts=s.tick(), venue="paper", symbol="BTC-USDT", timeframe="1h", atr=1.2))
    # 98 + 2 * 1.2 = 100.4 -> rounded up for a short: 100.5
    assert s.b.order.stop_loss_leg.stop_price == 100.5
    trail = s.b.order.stop_loss_leg.trailing_config
    assert trail is not None
    assert trail.trail_value == pytest.approx(2.4)
    s.send(AtrUpdate(ts=s.tick(), venue="paper", symbol="BTC-USDT", timeframe="4h", atr=9.0))
    assert s.b.order.stop_loss_leg.stop_price == 100.5  # other timeframe ignored


# -- server-side stops -----------------------------------------------------------------------------


def test_spot_keeps_the_stop_server_side_and_clears_balance_first() -> None:
    s = Script(managed(caps=SPOT))
    s.start()
    s.fill("ENTRY")
    assert sorted(s.working()) == ["TP:tp1", "TP:tp2"]
    assert s.b.state == "BRACKETS_ACTIVE"
    price(s, 96.0)
    assert sorted(s.working()) == ["TP:tp1", "TP:tp2"]
    s.ts += 1
    commands = s.send(
        PriceUpdate(ts=s.ts, venue="paper", symbol="BTC-USDT", price=94.0), auto=False
    )
    assert sorted(type(c).__name__ for c in commands) == ["Cancel", "Cancel"]
    assert "STOP" not in s.working()
    for command in commands:
        s.answer(command)  # take-profits confirmed cancelled: now the market stop goes out
    stop = s.b.slot_order("STOP")
    assert stop is not None
    assert (stop.type, stop.qty, stop.reduce_only) == ("MARKET", 1.0, False)
    assert legs(s) == ["CANCELLED", "CANCELLED", "TRIGGERED"]
    s.fill("STOP", price=93.5)
    assert s.b.state == "CLOSED"


def test_rejected_native_stop_falls_back_to_server_side() -> None:
    s = Script(managed())
    s.start()
    price(s, 100.0)
    s.ts += 1
    commands = s.fill("ENTRY")
    stop = next(c.order for c in commands if isinstance(c, Place) and c.order.slot == "STOP")
    price(s, 94.0)
    rejected = OrderRejected(
        ts=s.tick(), client_id=stop.client_id, reason="would immediately trigger"
    )
    commands = s.send(rejected, auto=False)
    assert s.b.progress.native_stop_failed
    assert s.b.progress.stop_fired
    # Perps do not lock balance: the market stop goes out with the take-profit cancels.
    assert sorted((type(c).__name__, c.order.slot, c.order.type) for c in commands) == [
        ("Cancel", "TP:tp1", "LIMIT"),
        ("Cancel", "TP:tp2", "LIMIT"),
        ("Place", "STOP", "MARKET"),
    ]


def test_stop_limit_entry_armed_server_side() -> None:
    order = bracket_order(entry_type="STOP_LIMIT", entry_price=102.0)
    s = Script(managed(order, BracketPolicy(entry_limit_price=102.5), caps=SPOT))
    commands = s.start()
    assert commands == []
    assert s.b.state == "ENTRY_SUBMITTED"
    price(s, 101.5)
    assert s.working() == {}
    price(s, 102.0)
    entry = s.b.slot_order("ENTRY")
    assert entry is not None
    assert (entry.type, entry.price) == ("LIMIT", 102.5)


# -- user requests and failures --------------------------------------------------------------------


def test_cancel_before_fill_closes() -> None:
    s = Script(managed())
    s.start()
    s.send(CancelRequested(ts=s.tick(), order_id="b1"))
    assert s.b.state == "CLOSED"
    assert legs(s) == ["CANCELLED", "CANCELLED", "CANCELLED"]
    assert s.b.progress.close_reason == "cancelled before any fill"
    with pytest.raises(InvalidRequestError, match="closed"):
        step(s.b, CancelRequested(ts=s.tick(), order_id="b1"))


def test_cancel_after_partial_fill_keeps_the_exits() -> None:
    s = Script(managed())
    s.start()
    s.fill("ENTRY", qty=0.4)
    s.send(CancelRequested(ts=s.tick(), order_id="b1"))
    working = s.working()
    assert "ENTRY" not in working
    assert working["STOP"].remaining == pytest.approx(0.4)
    assert s.b.state == "BRACKETS_ACTIVE"


def test_flatten_cancels_exits_then_sells_at_market() -> None:
    s = Script(managed())
    s.start()
    s.fill("ENTRY")
    s.ts += 1
    commands = s.send(FlattenRequested(ts=s.ts, order_id="b1"), auto=False)
    assert sorted(c.order.slot for c in commands) == ["STOP", "TP:tp1", "TP:tp2"]
    assert all(isinstance(c, Cancel) for c in commands)
    for command in commands:
        s.answer(command)
    flatten = s.b.slot_order("FLATTEN")
    assert flatten is not None
    assert (flatten.type, flatten.side, flatten.qty) == (
        "MARKET",
        "SELL",
        1.0,
    )
    s.fill("FLATTEN", price=101.0)
    assert s.b.state == "CLOSED"
    assert s.b.progress.close_reason == "flattened"
    assert legs(s) == ["CANCELLED", "CANCELLED", "CANCELLED"]


def test_rejected_entry_rejects_the_bracket() -> None:
    s = Script(managed())
    s.start()
    entry = s.b.slot_order("ENTRY")
    assert entry is not None
    s.send(OrderRejected(ts=s.tick(), client_id=entry.client_id, reason="insufficient margin"))
    assert s.b.state == "REJECTED"
    assert legs(s) == ["CANCELLED", "CANCELLED", "CANCELLED"]
    assert s.b.progress.close_reason == "entry rejected: insufficient margin"


def test_failed_send_retries_with_the_same_client_id() -> None:
    s = Script(managed())
    commands = s.run(start(s.b, s.tick()), auto=False)
    entry = commands[0].order
    retry = s.send(SendFailed(ts=s.tick(), client_id=entry.client_id, error="timeout"), auto=False)
    assert [type(c).__name__ for c in retry] == ["Place"]
    assert retry[0].order.client_id == entry.client_id
    assert s.b.progress.alerts == ["sending ENTRY failed: timeout"]


def test_manual_moves() -> None:
    s = Script(managed())
    s.start()
    with pytest.raises(InvalidRequestError, match="risk side"):
        step(s.b, StopMoveRequested(ts=s.tick(), order_id="b1", stop_price=101.0))
    s.fill("ENTRY")
    price(s, 104.0)
    s.send(StopMoveRequested(ts=s.tick(), order_id="b1", stop_price=102.0))
    stop = s.b.slot_order("STOP")
    assert stop is not None
    assert stop.trigger_price == 102.0
    with pytest.raises(InvalidRequestError, match="through the market"):
        step(s.b, StopMoveRequested(ts=s.tick(), order_id="b1", stop_price=104.5))
    s.send(TargetMoveRequested(ts=s.tick(), order_id="b1", leg_id="tp2", target_price=125.2))
    tp2 = s.b.slot_order("TP:tp2")
    assert tp2 is not None
    assert tp2.price == 125.0
    with pytest.raises(InvalidRequestError, match="in profit"):
        step(s.b, TargetMoveRequested(ts=s.tick(), order_id="b1", leg_id="tp1", target_price=99.0))
    with pytest.raises(InvalidRequestError, match="no take-profit leg"):
        step(s.b, TargetMoveRequested(ts=s.tick(), order_id="b1", leg_id="tp9", target_price=130.0))


def move_entry(s: Script, price_: float, *, shift: bool = False) -> list[Command]:
    return s.send(
        EntryMoveRequested(ts=s.tick(), order_id="b1", entry_price=price_, shift_exits=shift)
    )


def exits(s: Script) -> tuple[float, list[float]]:
    o = s.b.order
    return o.stop_loss_leg.stop_price, [leg.target_price for leg in o.take_profit_legs]


def test_moving_the_entry_amends_the_resting_order() -> None:
    s = Script(managed())
    s.start()
    commands = move_entry(s, 98.3)
    assert [(type(c).__name__, c.order.slot, c.order.price) for c in commands] == [
        ("Amend", "ENTRY", 98.5)
    ]
    assert s.b.order.entry_price == 98.5
    assert exits(s) == (95.0, [110.0, 120.0])
    s.fill("ENTRY")
    assert s.b.state == "BRACKETS_ACTIVE"
    assert s.b.progress.entry_avg == 98.5


def test_moving_the_entry_can_take_the_exits_along() -> None:
    order = bracket_order(
        stop_loss_leg={
            "stop_price": 95.0,
            "trigger_type": "MARKET",
            "status": "PENDING",
            "trailing_config": {
                "trail_type": "ABSOLUTE",
                "trail_value": 5.0,
                "activation_price": 105.0,
            },
        }
    )
    s = Script(managed(order))
    s.start()
    move_entry(s, 90.0, shift=True)
    assert exits(s) == (85.0, [100.0, 110.0])
    trail = s.b.order.stop_loss_leg.trailing_config
    assert trail is not None
    assert (trail.activation_price, trail.trail_value) == (95.0, 5.0)
    assert s.b.progress.initial_stop == 85.0


def test_the_entry_cannot_pass_the_price_where_the_stop_starts_to_trail() -> None:
    order = bracket_order(
        stop_loss_leg={
            "stop_price": 95.0,
            "trigger_type": "MARKET",
            "status": "PENDING",
            "trailing_config": {
                "trail_type": "ABSOLUTE",
                "trail_value": 5.0,
                "activation_price": 105.0,
            },
        }
    )
    s = Script(managed(order))
    s.start()
    before = s.b.order
    with pytest.raises(InvalidRequestError, match="starts to trail"):
        move_entry(s, 105.5)
    assert s.b.order == before
    move_entry(s, 105.0)
    assert s.b.order.entry_price == 105.0


def test_moving_the_entry_replaces_it_where_orders_cannot_be_amended() -> None:
    s = Script(managed(caps=NO_AMEND))
    s.start()
    commands = move_entry(s, 97.0)
    assert [(type(c).__name__, c.order.slot) for c in commands] == [("Cancel", "ENTRY")]
    entry = s.b.slot_order("ENTRY")
    assert entry is not None
    assert (entry.client_id, entry.price, entry.status) == ("b1.ENTRY.2", 97.0, "OPEN")
    assert s.b.state == "ENTRY_SUBMITTED"
    # A cancellation nobody asked for still ends the entry.
    s.send(OrderCancelled(ts=s.tick(), client_id="b1.ENTRY.2", reason="expired"))
    assert s.b.state == "CLOSED"


def test_a_partial_fill_while_the_entry_is_replaced_is_kept() -> None:
    s = Script(managed(caps=NO_AMEND))
    s.start()
    s.send(
        EntryMoveRequested(ts=s.tick(), order_id="b1", entry_price=97.0, shift_exits=False),
        auto=False,
    )
    s.fill("ENTRY", 0.4, 100.0)
    s.send(OrderCancelled(ts=s.tick(), client_id="b1.ENTRY.1"))
    entry = s.b.slot_order("ENTRY")
    assert entry is not None
    assert (entry.client_id, entry.qty, entry.price) == ("b1.ENTRY.2", 0.6, 97.0)
    stop = s.b.slot_order("STOP")
    assert stop is not None
    assert stop.qty == 0.4
    s.fill("ENTRY")
    assert s.b.progress.entry_avg == pytest.approx(0.4 * 100 + 0.6 * 97)


def test_a_cancel_during_the_replacement_wins() -> None:
    s = Script(managed(caps=NO_AMEND))
    s.start()
    s.send(
        EntryMoveRequested(ts=s.tick(), order_id="b1", entry_price=97.0, shift_exits=False),
        auto=False,
    )
    s.send(CancelRequested(ts=s.tick(), order_id="b1"))
    s.send(OrderCancelled(ts=s.tick(), client_id="b1.ENTRY.1"))
    assert s.b.state == "CLOSED"
    assert s.b.slot_order("ENTRY") is None


def test_a_stop_limit_entry_moves_its_trigger_and_limit() -> None:
    order = bracket_order(entry_type="STOP_LIMIT", entry_price=102.0)
    s = Script(managed(order, BracketPolicy(entry_limit_price=102.5)))
    s.start()
    price(s, 100.0)
    commands = move_entry(s, 104.0)
    assert [(type(c).__name__, c.order.trigger_price, c.order.price) for c in commands] == [
        ("Amend", 104.0, 104.5)
    ]
    with pytest.raises(InvalidRequestError, match="through the market"):
        move_entry(s, 99.5)


def test_entry_moves_that_are_refused() -> None:
    s = Script(managed())
    s.start()
    with pytest.raises(InvalidRequestError, match=r"profit side of the stop 95\.0"):
        move_entry(s, 95.0)
    with pytest.raises(InvalidRequestError, match="risk side of every take-profit"):
        move_entry(s, 110.0)
    assert s.b.order.entry_price == 100.0
    s.fill("ENTRY", 0.1)
    with pytest.raises(InvalidRequestError, match="started to fill"):
        move_entry(s, 99.0)
    market = Script(managed(bracket_order(entry_type="MARKET")))
    market.start()
    with pytest.raises(InvalidRequestError, match="market entry has no price"):
        move_entry(market, 99.0)


def test_late_events_for_unknown_orders_are_alerted() -> None:
    s = Script(managed())
    s.start()
    s.send(OrderRejected(ts=s.tick(), client_id="b1.STOP.7", reason="?"))
    assert s.b.progress.alerts == ["event for unknown order b1.STOP.7"]
    assert SPEC.smallest_qty == 0.001


# -- races and refusals that must not leave a position unprotected ---------------------------------


def late_entry_fill(script: Script, qty: float, *, base_fee: float = 0.0, fee: float = 0.0) -> None:
    script.trade += 1
    script.send(
        OrderFilled(
            ts=script.tick(),
            client_id="b1.ENTRY.1",
            trade_id=f"late{script.trade}",
            qty=qty,
            price=100.0,
            base_fee=base_fee,
            fee=fee,
        )
    )


def refuse(script: Script, slot: str, reason: str = "insufficient balance") -> None:
    order = script.b.slot_order(slot)
    assert order is not None, f"no working order in {slot}"
    script.send(OrderRejected(ts=script.tick(), client_id=order.client_id, reason=reason))


def test_an_entry_fill_that_crossed_the_cancel_is_protected() -> None:
    s = Script(managed())
    s.start()
    s.send(CancelRequested(ts=s.tick(), order_id="b1"))
    assert s.b.terminal
    late_entry_fill(s, 0.4)
    assert s.b.state == "BRACKETS_ACTIVE"
    assert not s.b.terminal
    assert s.b.progress.close_reason is None
    assert s.working()["STOP"].remaining == pytest.approx(0.4)
    assert s.working()["STOP"].trigger_price == 95.0
    assert "after the bracket ended" in s.b.progress.alerts[-1]
    s.fill("TP:tp1")
    s.fill("TP:tp2")
    assert s.b.state == "CLOSED"
    assert s.b.progress.close_reason == "take-profits filled"


def test_an_entry_fill_that_crossed_a_flatten_is_closed() -> None:
    s = Script(managed())
    s.start()
    s.send(FlattenRequested(ts=s.tick(), order_id="b1"))
    assert s.b.terminal
    late_entry_fill(s, 0.4)
    assert sorted(s.working()) == ["FLATTEN"]
    s.fill("FLATTEN", price=101.0)
    assert s.b.state == "CLOSED"
    assert s.b.progress.close_reason == "flattened"


def test_an_entry_fill_after_a_flatten_is_flattened_too() -> None:
    s = Script(managed())
    s.start()
    s.fill("ENTRY", qty=0.4)
    s.send(FlattenRequested(ts=s.tick(), order_id="b1"))
    s.fill("FLATTEN", price=101.0)
    assert s.b.state == "CLOSED"
    late_entry_fill(s, 0.6)
    assert sorted(s.working()) == ["FLATTEN"]
    assert s.working()["FLATTEN"].qty == pytest.approx(0.6)
    s.fill("FLATTEN", price=101.0)
    assert s.b.state == "CLOSED"
    assert s.b.progress.position == pytest.approx(0.0)


@pytest.mark.parametrize("reported", [True, False])
def test_an_entry_fill_after_the_stop_filled_is_closed(reported: bool) -> None:
    s = Script(managed())
    s.start()
    s.fill("ENTRY", qty=0.4)
    stop = s.b.slot_order("STOP")
    assert stop is not None
    if reported:
        s.send(OrderTriggered(ts=s.tick(), client_id=stop.client_id))
    s.fill("STOP", price=94.9)
    assert s.b.state == "CLOSED"
    late_entry_fill(s, 0.6)
    # A new stop at 95 would trigger at once: the rest goes out at market.
    closing = s.working()["STOP"]
    assert closing.type == "MARKET"
    assert closing.qty == pytest.approx(0.6)
    s.fill("STOP", price=94.5)
    assert s.b.state == "CLOSED"
    assert s.b.progress.close_reason == "stopped out"


def test_a_triggered_stop_the_venue_cancels_is_closed_from_here() -> None:
    s = Script(managed())
    s.start()
    s.fill("ENTRY")
    stop = s.b.slot_order("STOP")
    assert stop is not None
    s.send(OrderTriggered(ts=s.tick(), client_id=stop.client_id))
    s.fill("STOP", qty=0.3, price=94.9)
    s.send(OrderCancelled(ts=s.tick(), client_id=stop.client_id, reason="marginCanceled"))
    closing = s.working()["STOP"]
    assert closing.type == "MARKET"
    assert closing.qty == pytest.approx(0.7)
    assert "closing it from here" in s.b.progress.alerts[-1]
    s.fill("STOP", price=94.0)
    assert s.b.state == "CLOSED"


def test_a_refused_stop_is_sent_again_until_the_venue_takes_it() -> None:
    s = Script(managed(caps=SPOT))
    s.start()
    s.fill("ENTRY")
    price(s, 94.0)
    for _ in range(MAX_REJECTIONS):
        refuse(s, "STOP")
    assert "STOP" not in s.working()
    assert "position unprotected" in s.b.progress.alerts[-1]
    waits = []
    for _ in range(9):
        due = s.b.progress.retry_at["STOP"]
        waits.append(due - s.ts)
        s.send(RetryDue(ts=due - 1, order_id="b1"))
        assert "STOP" not in s.working()
        s.ts = due
        price(s, 93.0)  # a price is as good as the engine's own reminder
        assert s.working()["STOP"].qty == 1.0
        refuse(s, "STOP")
    assert waits == [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]
    assert s.b.progress.alerts[-1] != s.b.progress.alerts[-2]
    assert len([o for o in s.b.orders.values() if o.slot == "STOP"]) <= MAX_REJECTIONS + 1
    s.send(RetryDue(ts=s.b.progress.retry_at["STOP"], order_id="b1"))
    s.fill("STOP", price=92.0)
    assert s.b.state == "CLOSED"


def test_a_refused_flatten_is_retried_and_can_be_asked_for_again() -> None:
    s = Script(managed())
    s.start()
    s.fill("ENTRY")
    s.send(FlattenRequested(ts=s.tick(), order_id="b1"))
    for _ in range(MAX_REJECTIONS):
        refuse(s, "FLATTEN")
    assert s.working() == {}
    s.send(FlattenRequested(ts=s.tick(), order_id="b1"))  # the user does not have to wait
    assert sorted(s.working()) == ["FLATTEN"]
    with pytest.raises(InvalidRequestError):  # nothing to hurry: it is working
        step(s.b, FlattenRequested(ts=s.tick(), order_id="b1"))
    s.fill("FLATTEN", price=101.0)
    assert s.b.state == "CLOSED"


# -- fees taken in the coin bought (spot) ----------------------------------------------------------


def test_exits_sell_what_is_left_after_a_fee_in_coins() -> None:
    s = Script(managed(caps=SPOT))
    s.start()
    late_entry_fill(s, 1.0, base_fee=0.001, fee=0.1)
    p = s.b.progress
    assert p.position == pytest.approx(0.999)
    exits = s.working()
    assert exits["TP:tp1"].qty + exits["TP:tp2"].qty == pytest.approx(0.999)
    price(s, 94.0)
    assert s.working()["STOP"].qty == pytest.approx(0.999)
    s.fill("STOP", price=94.0)
    assert s.b.state == "CLOSED"
    # Paid 100.00 for 0.999 coins that sold for 93.906.
    assert p.realized_pnl == pytest.approx(0.999 * 94.0 - 100.0)


def test_a_part_of_a_lot_left_by_the_fee_does_not_hold_the_bracket_open() -> None:
    s = Script(managed(caps=SPOT))
    s.start()
    late_entry_fill(s, 1.0, base_fee=0.0004, fee=0.04)
    exits = s.working()
    assert exits["TP:tp1"].qty + exits["TP:tp2"].qty == pytest.approx(0.999)
    s.fill("TP:tp1")
    s.fill("TP:tp2")
    assert s.b.state == "CLOSED"
    assert s.b.progress.alerts[-1] == "0.0006 stays in the account: too little for an order"


def test_cancelled_orders_are_kept_only_while_a_fill_could_still_come() -> None:
    s = Script(managed(caps=NO_AMEND))
    s.start()

    def move(value: float) -> None:
        s.send(EntryMoveRequested(ts=s.tick(), order_id="b1", entry_price=value))

    move(101.0)
    move(102.0)
    old = [o.client_id for o in s.b.orders.values() if o.status == "CANCELLED"]
    assert old == ["b1.ENTRY.1", "b1.ENTRY.2"]
    s.ts += CANCELLED_MS
    move(103.0)
    move(104.0)
    # What was cancelled long ago is gone; what was cancelled just now stays.
    assert [o.client_id for o in s.b.orders.values()] == [f"b1.ENTRY.{i}" for i in (3, 4, 5)]
    for i in range(MAX_CANCELLED + 5):
        move(105.0 + i % 2)
    assert len(s.b.orders) == MAX_CANCELLED + 1
    assert s.working()["ENTRY"].price == 105.0 + (MAX_CANCELLED + 4) % 2


def test_a_cancelled_order_with_a_fill_is_kept() -> None:
    s = Script(managed(caps=NO_AMEND))
    s.start()
    s.fill("ENTRY", qty=0.4)
    s.send(StopMoveRequested(ts=s.tick(), order_id="b1", stop_price=96.0))
    first = next(o for o in s.b.orders.values() if o.slot == "STOP")
    assert first.status == "CANCELLED"
    s.b.orders[first.client_id] = first.model_copy(update={"filled_qty": 0.1})
    s.ts += CANCELLED_MS
    for value in (97.0, 98.0, 97.0):
        s.send(StopMoveRequested(ts=s.tick(), order_id="b1", stop_price=value))
        s.ts += CANCELLED_MS
    assert first.client_id in s.b.orders
    assert len([o for o in s.b.orders.values() if o.slot == "STOP"]) == 3
