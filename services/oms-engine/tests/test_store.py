"""The SQLite WAL store: durability settings, round trips, idempotent fills, atomic steps."""

from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest
from helpers import T0, bracket_order, managed

from quantterminal_oms.domain import (
    CancelRequested,
    OrderAccepted,
    OrderCancelled,
    OrderFilled,
    PriceUpdate,
)
from quantterminal_oms.machine import start, step
from quantterminal_oms.store import DuplicateFillError, Store, UnknownBracketError


@pytest.fixture
def store(tmp_path: Path) -> Store:
    return Store(tmp_path / "oms.sqlite")


def test_opens_in_wal_mode_with_full_sync(store: Store) -> None:
    assert store.pragma("journal_mode") == "wal"
    assert store.pragma("synchronous") == 2  # FULL
    assert store.pragma("foreign_keys") == 1


def test_bracket_round_trips_and_survives_reopen(tmp_path: Path) -> None:
    path = tmp_path / "oms.sqlite"
    store = Store(path)
    b = managed()
    commands = start(b, T0 + 1)
    store.create(b, commands)
    entry = commands[0].order
    accepted = OrderAccepted(ts=T0 + 2, client_id=entry.client_id, venue_order_id="v1")
    store.commit(b, accepted, step(b, accepted))
    store.close()

    reopened = Store(path)
    loaded = reopened.load(b.order_id)
    assert loaded == b
    assert loaded.orders[entry.client_id].status == "OPEN"
    assert reopened.bracket_of(entry.client_id) == b.order_id
    journal = reopened.journal(b.order_id)
    assert [j.event for j in journal] == [None, accepted]
    assert journal[0].commands == commands
    assert [x.order_id for x in reopened.active()] == [b.order_id]


def test_duplicate_fill_is_refused_and_changes_nothing(store: Store) -> None:
    b = managed()
    commands = start(b, T0 + 1)
    store.create(b, commands)
    entry = commands[0].order
    fill = OrderFilled(ts=T0 + 2, client_id=entry.client_id, trade_id="t1", qty=0.4, price=100)
    store.commit(b, fill, step(b, fill))
    before = store.load(b.order_id)
    replay = before.model_copy(deep=True)
    step(replay, fill)
    with pytest.raises(DuplicateFillError):
        store.commit(replay, fill, [])
    assert store.load(b.order_id) == before
    assert len(store.journal(b.order_id)) == 2
    assert store.has_fill(b.order_id, "t1")


def test_failed_step_rolls_back_everything(store: Store) -> None:
    ghost = managed(bracket_order(order_id="ghost"))
    fill = OrderFilled(ts=T0, client_id="ghost.ENTRY.1", trade_id="t9", qty=1, price=100)
    with pytest.raises(UnknownBracketError):
        store.commit(ghost, fill, [])
    assert store.fills() == []
    price = PriceUpdate(ts=T0, venue="paper", symbol="BTC-USDT", price=1)
    with pytest.raises(UnknownBracketError):
        store.commit(ghost, price, [])
    with pytest.raises(UnknownBracketError):
        store.load("ghost")


def test_creating_twice_is_refused(store: Store) -> None:
    b = managed()
    store.create(b, start(b, T0 + 1))
    with pytest.raises(ValueError, match="already exists"):
        store.create(b, [])


def test_closed_brackets_leave_the_active_set(store: Store) -> None:
    b = managed()
    commands = start(b, T0 + 1)
    store.create(b, commands)
    entry = commands[0].order
    accepted = OrderAccepted(ts=T0 + 2, client_id=entry.client_id, venue_order_id="v1")
    store.commit(b, accepted, step(b, accepted))
    cancel = CancelRequested(ts=T0 + 3, order_id=b.order_id)
    store.commit(b, cancel, step(b, cancel))
    assert store.active()
    done = OrderCancelled(ts=T0 + 4, client_id=entry.client_id)
    store.commit(b, done, step(b, done))
    assert b.terminal
    assert store.active() == []
    assert [x.state for x in store.brackets(state="CLOSED")] == ["CLOSED"]
    assert store.brackets(account_id="someone-else") == []


def test_a_document_that_cannot_be_read_does_not_hide_the_others(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    path = tmp_path / "oms.sqlite"
    store = Store(path)
    for order_id in ("a", "b", "c"):
        b = managed(bracket_order(order_id=order_id))
        store.create(b, start(b, T0 + 1))
    store.close()
    with sqlite3.connect(path) as con:
        con.execute("UPDATE brackets SET doc = '{}' WHERE order_id = 'b'")

    reopened = Store(path)
    assert {b.order_id for b in reopened.active()} == {"a", "c"}
    assert reopened.unreadable == ["b"]
    assert "bracket b" in caplog.text
    assert {b.order_id for b in reopened.brackets()} == {"a", "c"}
    assert {b.order_id for b in reopened.brackets(state="CLOSED")} == set()


def test_schema_version_mismatch_is_refused(tmp_path: Path) -> None:
    path = tmp_path / "oms.sqlite"
    Store(path).close()
    con = sqlite3.connect(path)
    con.execute("UPDATE meta SET value = '99' WHERE key = 'schema_version'")
    con.commit()
    con.close()
    with pytest.raises(RuntimeError, match="schema version 99"):
        Store(path)


def test_a_trade_number_counts_once_per_market(store: Store) -> None:
    btc, eth = managed(), managed(bracket_order(order_id="b2", oco_group_id="g2"))
    eth.order = eth.order.model_copy(update={"symbol": "ETH-USDT"})
    third = managed(bracket_order(order_id="b3", oco_group_id="g3"))
    third.order = eth.order.model_copy(update={"order_id": "b3"})
    fills = {}
    for b in (btc, eth, third):
        commands = start(b, T0 + 1)
        store.create(b, commands)
        fills[b.order_id] = OrderFilled(
            ts=T0 + 2, client_id=commands[0].order.client_id, trade_id="77", qty=0.4, price=100
        )
    store.commit(btc, fills["b1"], step(btc, fills["b1"]))
    assert store.has_fill("b1", "77")
    assert not store.has_fill("b2", "77")
    store.commit(eth, fills["b2"], step(eth, fills["b2"]))
    assert store.has_fill("b2", "77")
    assert store.has_fill("b3", "77")
    with pytest.raises(DuplicateFillError):
        store.commit(third, fills["b3"], step(third, fills["b3"]))
    assert {f.symbol: f.trade_id for f in store.fills()} == {"BTC-USDT": "77", "ETH-USDT": "77"}
