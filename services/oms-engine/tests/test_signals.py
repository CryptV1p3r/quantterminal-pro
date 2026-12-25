"""What a strategy module signals on the server's bars, and which orders are its own."""

from __future__ import annotations

from pathlib import Path

import pyarrow as pa
from test_graduation import swing_bars

from quantterminal import sandbox
from quantterminal_oms.signals import read_signals

EMA = (Path(__file__).resolve().parents[3] / "fixtures/marketplace/qt_ema_cross.wasm").read_bytes()
HOUR = 3_600_000
DAY_MS = 24 * HOUR
BARS = swing_bars()
OPENS = BARS.column("ts_open").to_pylist()
ENTRIES = [t["entry_index"] for t in sandbox.backtest(EMA, BARS)["trades"]]


def test_a_signal_is_known_when_its_bar_has_closed() -> None:
    """The module decides on a close and trades in the next bar, which is still open then."""
    entry = ENTRIES[-1]
    before = read_signals(EMA, BARS, "1d", OPENS[entry] - 1)
    assert before.opened("BUY", OPENS[entry - 1] + HOUR) is None
    after = read_signals(EMA, BARS, "1d", OPENS[entry] + HOUR)
    assert after.opened("BUY", OPENS[entry] + HOUR) == OPENS[entry]
    # The bar that is still open, here in the table with its last price, decides nothing.
    closed = read_signals(EMA, BARS.slice(0, entry), "1d", OPENS[entry] + HOUR)
    assert closed == after
    assert after.opened("SELL", OPENS[entry] + HOUR) is None


def test_an_order_belongs_to_the_bar_that_opens_the_position() -> None:
    signals = read_signals(EMA, BARS, "1d", OPENS[-1])
    for entry in ENTRIES[-3:]:
        found = [signals.opened("BUY", OPENS[entry] + h * HOUR) for h in (-1, 0, 23, 24)]
        assert found == [None, OPENS[entry], OPENS[entry], None]
        # The clocks of the exchange and of the server are a little apart.
        assert signals.opened("BUY", OPENS[entry] - 1000) == OPENS[entry]


def test_orders_after_the_last_bar_wait_for_newer_ones() -> None:
    entry = ENTRIES[-1]
    now = OPENS[entry] + 5 * DAY_MS
    stale = read_signals(EMA, BARS.slice(0, entry - 1), "1d", now)
    assert not stale.settled(OPENS[entry] + HOUR)
    assert stale.settled(OPENS[entry - 1] + HOUR)
    assert not stale.settled(OPENS[0] - 1)
    signalling = read_signals(EMA, BARS.slice(0, entry), "1d", now)
    assert signalling.opened("BUY", OPENS[entry] + HOUR) == OPENS[entry]
    assert signalling.opened("BUY", now) is None


def test_a_signal_waits_over_a_weekend() -> None:
    """A stock's bar of Friday is followed by the one of Monday."""
    entry = ENTRIES[-1]
    weekdays = [d for d in range(3000) if d % 7 < 5]
    days = weekdays[-entry % 5 :][: len(OPENS)]  # the entry falls on a Monday
    stock = BARS.set_column(0, "ts_open", pa.array([OPENS[0] + d * DAY_MS for d in days]))
    monday = stock.column("ts_open")[entry].as_py()
    friday = stock.column("ts_open")[entry - 1].as_py()
    assert monday - friday == 3 * DAY_MS
    signals = read_signals(EMA, stock.slice(0, entry), "1d", monday + 14 * HOUR)
    assert signals.opened("BUY", monday + 14 * HOUR) is not None
    assert signals.opened("BUY", monday + 7 * DAY_MS) is None


def test_no_bars_settle_nothing() -> None:
    signals = read_signals(EMA, BARS.slice(0, 0), "1d", OPENS[-1])
    assert not signals.settled(OPENS[0])
    assert signals.opened("BUY", OPENS[0]) is None
