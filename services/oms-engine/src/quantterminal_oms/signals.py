"""The orders that a strategy module gave, told from those that someone typed in.

Whoever sends a bracket writes the ``strategy_hash`` on it, so the hash alone does not say that the
strategy wanted the order. The server has the module, and runs it on its own closed bars: a module
decides on the close of a bar and trades in the next one. An order is the module's when it is on
the module's market and on the side of a position that the module opens, was sent within the bar
in which it opens it, and is the first such order: a signal is one trade.

The entry price, the targets, the stop and the size stay the sender's: a module says when to be
long or short, a bracket how.
"""

from __future__ import annotations

from bisect import bisect_right
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from itertools import pairwise

import pyarrow as pa

from quantterminal import sandbox
from quantterminal.live import next_open

from .machine import ManagedBracket
from .markets import same_market

DAY_MS = 86_400_000
SKEW_MS = 5_000
"""How far the clock of the exchange that closes a bar may be from the server's."""
RECENT_BARS = 250

_SIDES = {"BUY": "LONG", "SELL": "SHORT"}


@dataclass(frozen=True)
class Signals:
    opens: tuple[int, ...]
    """Opens of the closed bars, then of the bar after them."""
    ends: int
    """End of that bar: what the module does later depends on bars that are not here."""
    waits: int
    """A signal of the last closed bar is traded until then, over a weekend for a stock."""
    entries: frozenset[tuple[int, str]]
    """The bars in which the module opens a position, and its side."""

    def settled(self, ts: int) -> bool:
        """Whether the bars say what the module did at ``ts``."""
        return bool(self.opens) and self.opens[0] <= ts < self.ends

    def opened(self, side: str, ts: int) -> int | None:
        """The bar in which an order on ``side`` sent at ``ts`` follows the module, by its open;
        ``None`` when the module opened no such position."""
        for at in (ts, ts + SKEW_MS):
            i = bisect_right(self.opens, at) - 1
            if i >= 0 and at < self.waits and (self.opens[i], _SIDES[side]) in self.entries:
                return self.opens[i]
        return None


NO_SIGNALS = Signals((), 0, 0, frozenset())
"""What a server without bars knows."""


@dataclass(frozen=True)
class Verdict:
    """Whether an order is the strategy's own."""

    reason: str | None = None
    """Why it is not; ``None``: it is."""
    settled: bool = True
    """``False``: newer bars may show that it is."""


def judge(signals: Signals, symbol: str, brackets: Iterable[ManagedBracket]) -> dict[str, Verdict]:
    """Which of a leader's brackets the strategy audited on ``symbol`` signalled, by order id. The
    first one of a signal is the strategy's, unless it ended without ever filling."""
    verdicts: dict[str, Verdict] = {}
    taken: set[int] = set()
    for b in sorted(brackets, key=lambda b: (b.order.created_at, b.order_id)):
        sent = b.order.created_at
        bar = signals.opened(b.order.side, sent)
        if not same_market(symbol, b.order.symbol):
            verdict = Verdict("the strategy was audited on another market")
        elif bar in taken:
            verdict = Verdict("the strategy signalled one order here, and it was sent before")
        elif bar is not None:
            verdict = Verdict()
            if b.progress.entry_filled > 0 or not b.terminal:
                taken.add(bar)
        elif signals.settled(sent):
            verdict = Verdict("the strategy did not signal this order")
        else:
            verdict = Verdict(
                "the server has no bars of that time to check this order with, or the strategy"
                " does not run on them",
                settled=False,
            )
        verdicts[b.order_id] = verdict
    return verdicts


def read_signals(
    module: bytes,
    bars: pa.Table,
    timeframe: str,
    now: int,
    limits: Mapping[str, int] | None = None,
) -> Signals:
    """Runs a strategy module on the bars that are closed at ``now``."""
    ts: list[int] = bars.column("ts_open").cast(pa.int64()).to_pylist()
    while ts and next_open(timeframe, ts[-1]) > now:
        ts.pop()
    if not ts:
        return NO_SIGNALS
    # The bar in which a signal of the last close is traded: only its open counts.
    opening = next_open(timeframe, ts[-1])
    columns = {
        name: bars.column(name).slice(0, len(ts)).cast(pa.float64()).to_pylist()
        for name in ("open", "high", "low", "close", "volume")
    }
    last = columns["close"][-1]
    table = pa.table(
        {
            "ts_open": pa.array([*ts, opening], pa.int64()),
            **{n: [*c, 0.0 if n == "volume" else last] for n, c in columns.items()},
        }
    )
    trades = sandbox.backtest(module, table, limits=limits)["trades"]
    bar = opening - ts[-1]
    gap = max((b - a for a, b in pairwise(ts[-RECENT_BARS:])), default=bar)
    return Signals(
        opens=(*ts, opening),
        ends=next_open(timeframe, opening),
        waits=ts[-1] + max(bar, min(gap, bar + 4 * DAY_MS)) + bar,
        entries=frozenset((int(t["entry_ts"]), str(t["side"])) for t in trades),
    )
