"""Verified copy trading: followers mirror a marketplace strategy's brackets through the OMS.

A strategy listing names a **leader account** (owned by its creator). A bracket on that account
that carries the listing's module hash as its ``strategy_hash`` is copied when the strategy itself
signalled it: the router asks the marketplace, which runs the module on the server's own bars
(:mod:`quantterminal_oms.signals`). Discretionary brackets are never copied, with the hash or
without it, and neither is anything while the server lacks current bars of the listing's audit
series; an order that comes just before the bar that signals it is looked at again for
``SIGNAL_WAIT_MS``. For each active copy subscription the router submits a follower bracket with
the same entry type and prices, targets, stop and policy (break-even and trailing rules apply to
the follower's own fills), ``parent_id`` set to the leader's order id and the module hash as
``strategy_hash``, so the OMS graduation lock also guards the copy. The module says when to be
long or short; prices, stop and size stay the leader's, within the limits of the follower.

**Sizing.** ``qty = leader_qty * follower_equity / leader_equity * multiplier``, capped so the
entry notional stays under ``max_fraction * follower_equity`` and the quantity under
``max_qty``, then rounded down to ``lot``; a copy smaller than one lot is skipped. The notional
counts at the higher of the leader's reference price (its average fill, or its entry price before
a fill) and the price the copy is expected to fill at, because a leader may write down any entry
price on a market order.

**Slippage guard.** Before sending, the router previews the copy on the follower's venue: when
the expected fill is worse by more than ``max_slippage_bps`` than the leader's reference price or
than the venue's mid price, the copy is skipped.

**Whose account.** A copy opens only while the follower is an enabled user who owns the account
it goes to; otherwise it is skipped. Copies already open keep following the leader's cancel and
flatten and count towards the circuit breaker, and a subscription resumes only once the account
is the follower's again.

**Circuit breaker.** The router marks each subscription's copy equity (declared equity plus
the net P&L of its copies, open ones at the last price). When it falls more than
``max_drawdown`` below its peak the subscription trips: no new copies, unfilled copies are
cancelled and, with ``on_trip = "flatten"``, open copies are closed.

**Live trading.** Copies go to a non-simulated venue only when the listing is ``live`` in the
marketplace's graduation pipeline (and the follower is entitled to the listing).

Every decision is journaled (``GET /v1/copy/subscriptions/{id}/events``).
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import math
import secrets
import sqlite3
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Annotated, Any, Literal

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from quantterminal import BracketOrder

from .auth import Caller, own
from .domain import CancelRequested, FlattenRequested
from .engine import Engine
from .graduation import StrategyNotGraduatedError
from .identity import ADMIN_ID, Principal, UnknownUserError
from .machine import InvalidRequestError, ManagedBracket
from .marketplace import Marketplace
from .signals import Verdict
from .venues.base import PreviewRequest

log = logging.getLogger(__name__)

SIGNAL_WAIT_MS = 15_000
"""How long an order may wait for the server's bar of the close that signalled it."""
RETRY_S = 1.0
MAX_ACTIVE = 20
"""Active copy subscriptions of one user."""

_SCHEMA = """
CREATE TABLE IF NOT EXISTS copy_subscriptions (
    sub_id TEXT PRIMARY KEY,
    listing_id TEXT NOT NULL,
    follower_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    venue TEXT NOT NULL,
    settings TEXT NOT NULL,
    status TEXT NOT NULL,
    peak_equity REAL NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    trip_reason TEXT
);
CREATE INDEX IF NOT EXISTS copy_subscriptions_listing ON copy_subscriptions (listing_id, status);
CREATE TABLE IF NOT EXISTS copy_orders (
    sub_id TEXT NOT NULL,
    leader_order_id TEXT NOT NULL,
    copy_order_id TEXT,
    status TEXT NOT NULL,
    reason TEXT,
    qty REAL,
    ts INTEGER NOT NULL,
    PRIMARY KEY (sub_id, leader_order_id)
);
CREATE INDEX IF NOT EXISTS copy_orders_copy ON copy_orders (copy_order_id);
CREATE TABLE IF NOT EXISTS copy_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    sub_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    kind TEXT NOT NULL,
    detail TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS copy_events_sub ON copy_events (sub_id, seq);
"""


class CopyError(ValueError):
    """A copy subscription the server refuses."""


LARGEST = 1e15
"""Bound of a follower's equity and quantities: whole lots of it are still exact in a float."""


class CopySettings(BaseModel):
    """A follower's risk settings."""

    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    follower_equity: float = Field(gt=0, le=LARGEST)
    multiplier: float = Field(default=1.0, gt=0, le=10)
    max_fraction: float = Field(default=0.25, gt=0, le=5)
    """Largest entry notional of one copy, as a fraction of ``follower_equity``."""
    max_qty: float | None = Field(default=None, gt=0, le=LARGEST)
    lot: float = Field(default=0.001, ge=1e-12, le=LARGEST)
    max_slippage_bps: float = Field(default=50.0, ge=0, le=10_000)
    max_drawdown: float = Field(default=0.2, gt=0, lt=1)
    on_trip: Literal["cancel", "flatten"] = "flatten"


class SubscriptionIn(CopySettings):
    listing_id: str = Field(min_length=1, max_length=64)
    account_id: str = Field(min_length=1, max_length=64)
    venue: str = Field(min_length=1, max_length=64)


def copy_qty(leader_qty: float, leader_equity: float, price: float, s: CopySettings) -> float:
    """The follower's quantity (0 when below one lot, or without a price to cap it at)."""
    if price == 0:
        return 0.0
    qty = leader_qty * s.follower_equity / leader_equity * s.multiplier
    qty = min(qty, s.max_fraction * s.follower_equity / abs(price))
    if s.max_qty is not None:
        qty = min(qty, s.max_qty)
    if not math.isfinite(qty):
        return 0.0
    lots = math.floor(qty / s.lot + 1e-9)
    return round(lots * s.lot, 12) if lots >= 1 else 0.0


def _problem(settings: dict[str, Any]) -> str | None:
    """What is wrong with stored settings (``None``: nothing)."""
    try:
        CopySettings.model_validate(settings)
    except ValidationError as error:
        first = error.errors()[0]
        return f"{'.'.join(str(p) for p in first['loc'])}: {first['msg']}"
    return None


def copy_order_id(sub_id: str, leader_id: str) -> str:
    """The bracket id of a subscription's copy of a leader bracket: one copy, one id."""
    return "cp" + hashlib.sha256(f"{sub_id}\n{leader_id}".encode()).hexdigest()[:22]


def slippage_bps(side: str, reference: float, expected: float) -> float:
    """How much worse than ``reference`` the expected fill is, in basis points (a cost is
    positive)."""
    sign = 1.0 if side == "BUY" else -1.0
    return sign * (expected - reference) / abs(reference) * 1e4


class CopyRouter:
    """Mirrors leader brackets into follower accounts."""

    def __init__(
        self,
        path: str | Path,
        engine: Engine,
        marketplace: Marketplace,
        *,
        mark_every_s: float | None = 1.0,
    ) -> None:
        self.engine = engine
        self.marketplace = marketplace
        self.mark_every_s = mark_every_s
        """How often open copies are marked to their last price for the circuit breakers (price
        ticks update brackets quietly, without a committed state to react to)."""
        self._lock = threading.RLock()
        self._con = sqlite3.connect(str(path), isolation_level=None, check_same_thread=False)
        self._con.execute("PRAGMA busy_timeout=5000")
        with self._transaction() as con:
            for statement in _SCHEMA.split(";"):
                if statement.strip():
                    con.execute(statement)
        self._unlisten: Callable[[], None] | None = None
        self._queue: asyncio.Queue[ManagedBracket] | None = None
        self._tasks: list[asyncio.Task[None]] = []
        self._ended: dict[str, tuple[float, float]] = {}
        self._waiting: set[str] = set()
        self._retire_unusable()
        marketplace.copy_pnl = self.listing_pnl

    def close(self) -> None:
        with self._lock:
            self._con.close()

    @contextmanager
    def _transaction(self) -> Iterator[sqlite3.Connection]:
        with self._lock:
            self._con.execute("BEGIN IMMEDIATE")
            try:
                yield self._con
            except BaseException:
                self._con.execute("ROLLBACK")
                raise
            self._con.execute("COMMIT")

    def _read(self, sql: str, params: tuple[Any, ...] = ()) -> list[tuple[Any, ...]]:
        with self._lock:
            return self._con.execute(sql, params).fetchall()

    # -- lifecycle ---------------------------------------------------------------------------------

    async def start(self) -> None:
        self._queue = asyncio.Queue()
        queue = self._queue
        self._unlisten = self.engine.listen(queue.put_nowait)
        self._tasks = [asyncio.create_task(self._run(queue), name="copy-router")]
        if self.mark_every_s:
            self._tasks.append(
                asyncio.create_task(self._mark_loop(self.mark_every_s), name="copy-marks")
            )
        # Leader brackets that opened while the router was down are copied now (working ones).
        for b in self.engine.active():
            queue.put_nowait(b)

    async def stop(self) -> None:
        if self._unlisten is not None:
            self._unlisten()
            self._unlisten = None
        for task in self._tasks:
            task.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks = []
        self._queue = None

    async def idle(self) -> None:
        """Waits until every queued bracket state is handled."""
        if self._queue is not None:
            await self._queue.join()

    async def _run(self, queue: asyncio.Queue[ManagedBracket]) -> None:
        while True:
            b = await queue.get()
            try:
                await self._on_bracket(b)
            except Exception:
                log.exception("copy router failed on bracket %s", b.order_id)
            finally:
                queue.task_done()

    async def _mark_loop(self, every_s: float) -> None:
        while True:
            await asyncio.sleep(every_s)
            try:
                await self.check_breakers()
            except Exception:
                log.exception("copy circuit breaker check failed")

    async def check_breakers(self) -> None:
        """Marks every active subscription and trips those past their drawdown limit."""
        for (sub_id,) in self._read(
            "SELECT sub_id FROM copy_subscriptions WHERE status = 'active'"
        ):
            try:
                await self._breaker(sub_id)
            except Exception:  # the others still need theirs
                log.exception("the circuit breaker of copy subscription %s failed", sub_id)

    # -- subscriptions -----------------------------------------------------------------------------

    def _event(
        self, con: sqlite3.Connection, sub_id: str, kind: str, detail: dict[str, Any]
    ) -> None:
        con.execute(
            "INSERT INTO copy_events (sub_id, ts, kind, detail) VALUES (?, ?, ?, ?)",
            (sub_id, self.engine.clock(), kind, json.dumps(detail)),
        )

    def _retire_unusable(self) -> None:
        """Stops active subscriptions whose stored settings are not (or no longer) valid."""
        for sub_id, stored in self._read(
            "SELECT sub_id, settings FROM copy_subscriptions WHERE status = 'active'"
        ):
            problem = _problem(json.loads(stored))
            if problem is None:
                continue
            reason = f"the settings are not valid: {problem}"
            log.error("copy subscription %s is stopped, %s", sub_id, reason)
            with self._transaction() as con:
                con.execute(
                    "UPDATE copy_subscriptions SET status = 'stopped', trip_reason = ?,"
                    " updated_at = ?, peak_equity = 0 WHERE sub_id = ?",
                    (reason, self.engine.clock(), sub_id),
                )
                self._event(con, sub_id, "stopped", {"reason": reason})

    def subscribe(self, who: Principal, body: SubscriptionIn) -> dict[str, Any]:
        own(who, body.account_id)
        try:
            listing = self.marketplace.listing(body.listing_id)
        except KeyError:
            raise CopyError(f"unknown listing {body.listing_id}") from None
        if listing["kind"] != "strategy" or listing["status"] != "listed":
            raise CopyError("copy trading follows listed strategies")
        if not self.marketplace.entitled(body.listing_id, who.user_id):
            raise CopyError("subscribe to the listing in the marketplace first")
        venue = self.engine.venues.get(body.venue)
        if venue is None:
            raise CopyError(f"unknown venue {body.venue}")
        if not venue.simulated and listing["stage"] != "live":
            raise CopyError(
                f"the strategy is {listing['stage']}: copies go to live venues only once it"
                " has graduated to live"
            )
        if body.account_id == listing["leader_account"]:
            raise CopyError("a leader account cannot copy itself")
        self._check_room(who.user_id, body.listing_id, body.account_id, body.venue)
        sub_id = "s_" + secrets.token_hex(8)
        settings = CopySettings.model_validate(
            body.model_dump(include=set(CopySettings.model_fields))
        )
        now = self.engine.clock()
        with self._transaction() as con:
            con.execute(
                "INSERT INTO copy_subscriptions (sub_id, listing_id, follower_id, account_id,"
                " venue, settings, status, peak_equity, created_at, updated_at)"
                " VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)",
                (
                    sub_id,
                    body.listing_id,
                    who.user_id,
                    body.account_id,
                    body.venue,
                    settings.model_dump_json(),
                    settings.follower_equity,
                    now,
                    now,
                ),
            )
            self._event(con, sub_id, "subscribed", {"settings": settings.model_dump()})
        return self.subscription(sub_id)

    def _check_room(self, follower: str, listing_id: str, account_id: str, venue: str) -> None:
        """An account copies a listing once per venue, and a follower has ``MAX_ACTIVE``
        subscriptions at most (the administrator any number)."""
        active = self._read(
            "SELECT sub_id, listing_id, account_id, venue FROM copy_subscriptions"
            " WHERE follower_id = ? AND status = 'active'",
            (follower,),
        )
        for sub_id, *copied in active:
            if copied == [listing_id, account_id, venue]:
                raise CopyError(f"subscription {sub_id} copies this listing to that account")
        if follower != ADMIN_ID and len(active) >= MAX_ACTIVE:
            raise CopyError(f"you have {len(active)} active copy subscriptions; stop one first")

    def subscription(self, sub_id: str) -> dict[str, Any]:
        rows = self._read(
            "SELECT sub_id, listing_id, follower_id, account_id, venue, settings, status,"
            " peak_equity, created_at, updated_at, trip_reason FROM copy_subscriptions"
            " WHERE sub_id = ?",
            (sub_id,),
        )
        if not rows:
            raise KeyError(sub_id)
        r = rows[0]
        view = {
            "sub_id": r[0],
            "listing_id": r[1],
            "follower_id": r[2],
            "account_id": r[3],
            "venue": r[4],
            "settings": json.loads(r[5]),
            "status": r[6],
            "peak_equity": r[7],
            "created_at": r[8],
            "updated_at": r[9],
            "trip_reason": r[10],
        }
        equity, net, open_copies = self._equity(view)
        view["equity"] = equity
        view["net_pnl"] = net
        view["drawdown"] = 0.0 if r[7] <= 0 else max(0.0, 1.0 - equity / r[7])
        view["open_copies"] = open_copies
        view["copies"] = [
            {
                "leader_order_id": c[0],
                "copy_order_id": c[1],
                "status": c[2],
                "reason": c[3],
                "qty": c[4],
                "ts": c[5],
            }
            for c in self._read(
                "SELECT leader_order_id, copy_order_id, status, reason, qty, ts FROM copy_orders"
                " WHERE sub_id = ? ORDER BY ts",
                (sub_id,),
            )
        ]
        return view

    def _mine(self, who: Principal, sub_id: str) -> dict[str, Any]:
        view = self.subscription(sub_id)
        if not (who.admin or view["follower_id"] == who.user_id):
            raise KeyError(sub_id)
        return view

    def subscriptions(self, who: Principal) -> list[dict[str, Any]]:
        if who.admin:
            rows = self._read("SELECT sub_id FROM copy_subscriptions ORDER BY created_at DESC")
        else:
            rows = self._read(
                "SELECT sub_id FROM copy_subscriptions WHERE follower_id = ?"
                " ORDER BY created_at DESC",
                (who.user_id,),
            )
        return [self.subscription(r[0]) for r in rows]

    def set_status(
        self, who: Principal, sub_id: str, status: Literal["active", "stopped"]
    ) -> dict[str, Any]:
        view = self._mine(who, sub_id)
        if status == "active" and not self._holds_account(view):
            raise HTTPException(403, f"account {view['account_id']} is not the follower's")
        problem = _problem(view["settings"]) if status == "active" else None
        if problem is not None:
            raise CopyError(f"the settings are not valid: {problem}; subscribe again")
        if status == "active" and view["status"] != "active":
            self._check_room(
                view["follower_id"], view["listing_id"], view["account_id"], view["venue"]
            )
        equity = view["equity"]
        with self._transaction() as con:
            # Re-arming starts a fresh drawdown measurement from the current equity.
            con.execute(
                "UPDATE copy_subscriptions SET status = ?, updated_at = ?, trip_reason = NULL,"
                " peak_equity = ? WHERE sub_id = ?",
                (status, self.engine.clock(), equity, sub_id),
            )
            self._event(con, sub_id, status, {"by": who.user_id, "equity": equity})
        return self.subscription(sub_id)

    def events(self, who: Principal, sub_id: str, after: int, limit: int) -> list[dict[str, Any]]:
        self._mine(who, sub_id)
        rows = self._read(
            "SELECT seq, ts, kind, detail FROM copy_events WHERE sub_id = ? AND seq > ?"
            " ORDER BY seq LIMIT ?",
            (sub_id, after, limit),
        )
        return [
            {
                "seq": r[0],
                "ts": r[1],
                "kind": r[2],
                "detail": json.loads(r[3], parse_constant=lambda _: None),
            }
            for r in rows
        ]

    # -- accounting --------------------------------------------------------------------------------

    def _copy_ids(self, sub_id: str) -> list[str]:
        rows = self._read(
            "SELECT copy_order_id FROM copy_orders WHERE sub_id = ? AND copy_order_id IS NOT NULL",
            (sub_id,),
        )
        return [order_id for (order_id,) in rows]

    def _pnl(self, order_id: str) -> tuple[float, float]:
        """``(realized, unrealized)`` P&L of a copy, fees deducted. An ended copy's is read from
        the store once: the breakers ask every second, for every copy a subscription ever made."""
        if not self.engine.is_active(order_id) and order_id in self._ended:
            return self._ended[order_id]
        try:
            b = self.engine.get(order_id)
        except KeyError:
            return 0.0, 0.0
        pnl = b.progress.realized_pnl, b.unrealized_pnl
        if b.terminal:
            self._ended[order_id] = pnl
        return pnl

    def _equity(self, view: dict[str, Any]) -> tuple[float, float, int]:
        """``(equity, net realized P&L, open copies)`` of a subscription."""
        declared = float(view["settings"].get("follower_equity") or 0.0)
        net = 0.0
        unrealized = 0.0
        copies = self._copy_ids(view["sub_id"])
        for order_id in copies:
            realized, open_pnl = self._pnl(order_id)
            net += realized
            unrealized += open_pnl
        return declared + net + unrealized, net, sum(map(self.engine.is_active, copies))

    def listing_pnl(self, listing_id: str, follower_id: str) -> float:
        """A follower's net realized copy P&L on a listing (for performance fees)."""
        total = 0.0
        for (sub_id,) in self._read(
            "SELECT sub_id FROM copy_subscriptions WHERE listing_id = ? AND follower_id = ?",
            (listing_id, follower_id),
        ):
            ended = (c for c in self._copy_ids(sub_id) if not self.engine.is_active(c))
            total += sum(self._pnl(order_id)[0] for order_id in ended)
        return total

    # -- the router --------------------------------------------------------------------------------

    def _holds_account(self, sub: dict[str, Any]) -> bool:
        """Whether the follower may trade the account of its subscription now."""
        if sub["follower_id"] == ADMIN_ID:
            return True
        identity = self.marketplace.identity
        if identity is None:
            return False
        try:
            follower = identity.get(sub["follower_id"])
        except UnknownUserError:
            return False
        return not follower.disabled and sub["account_id"] in follower.accounts

    def _leader_listings(self, b: ManagedBracket) -> list[dict[str, Any]]:
        if b.strategy_hash is None:
            return []
        return self.marketplace.led_by(b.order.account_id, b.strategy_hash)

    async def _on_bracket(self, b: ManagedBracket) -> None:
        copy = self._read("SELECT sub_id FROM copy_orders WHERE copy_order_id = ?", (b.order_id,))
        if copy:
            if b.terminal:
                self._ended.pop(b.order_id, None)  # it may have been reopened by a late fill
            await self._breaker(copy[0][0])
            return
        for listing in self._leader_listings(b):
            await self._mirror(listing, b)

    async def _mirror(self, listing: dict[str, Any], leader: ManagedBracket) -> None:
        subs = self._read(
            "SELECT s.sub_id, o.copy_order_id, o.status FROM copy_subscriptions s"
            " LEFT JOIN copy_orders o ON o.sub_id = s.sub_id AND o.leader_order_id = ?"
            " WHERE s.listing_id = ? AND s.status = 'active'",
            (leader.order_id, listing["listing_id"]),
        )
        opens = not leader.terminal and leader.state not in ("CLOSED", "REJECTED")
        verdict = Verdict()
        if opens and any(status is None for _, _, status in subs):
            verdict = await self.marketplace.signalled(listing["listing_id"], leader)
            if not verdict.settled and self._look_again(leader):
                opens = False
        for sub_id, copy_id, status in subs:
            try:
                sent = None
                if status is None:
                    sent = self._unrecorded(sub_id, leader.order_id)
                elif status == "placed" and copy_id is not None:
                    sent = self.engine.get(copy_id)
                if sent is not None:
                    await self._follow(sub_id, leader, sent)
                elif status is None and opens:
                    sub = self.subscription(sub_id)  # it may have ended during the check
                    if sub["status"] != "active":
                        continue
                    if verdict.reason is None:
                        await self._open(listing, sub, leader)
                    else:
                        self._record(
                            sub_id, leader.order_id, "skipped", None, None, verdict.reason, {}
                        )
            except Exception:  # the other followers still get theirs
                log.exception("copying %s for subscription %s failed", leader.order_id, sub_id)

    def _look_again(self, leader: ManagedBracket) -> bool:
        """Has a leader's order looked at again in a moment, while it is new enough."""
        if self.engine.clock() >= leader.order.created_at + SIGNAL_WAIT_MS:
            return False
        if leader.order_id not in self._waiting:
            self._waiting.add(leader.order_id)
            asyncio.get_running_loop().call_later(RETRY_S, self._requeue, leader.order_id)
        return True

    def _requeue(self, order_id: str) -> None:
        self._waiting.discard(order_id)
        if self._queue is not None:
            self._queue.put_nowait(self.engine.get(order_id))

    def _unrecorded(self, sub_id: str, leader_id: str) -> ManagedBracket | None:
        """A copy that was sent just before the OMS stopped, now recorded: it must follow the
        leader and count towards the breaker like any other."""
        try:
            sent = self.engine.get(copy_order_id(sub_id, leader_id))
        except KeyError:
            return None
        qty = sent.order.qty
        detail = {"copy": sent.order_id, "qty": qty, "recovered": True}
        self._record(sub_id, leader_id, "placed", sent.order_id, qty, None, detail)
        return sent

    async def _follow(self, sub_id: str, leader: ManagedBracket, copy: ManagedBracket) -> None:
        """Mirrors the leader's cancel and flatten on a copy."""
        if copy.terminal:
            return
        p = leader.progress
        now = self.engine.clock()
        request: CancelRequested | FlattenRequested | None = None
        if copy.progress.entry_filled == 0 and (
            p.cancel_requested or (leader.terminal and p.entry_filled == 0)
        ):
            request = CancelRequested(ts=now, order_id=copy.order_id)
        elif p.flattening and copy.progress.position > 0 and not copy.progress.flattening:
            request = FlattenRequested(ts=now, order_id=copy.order_id)
        if request is None:
            return
        with contextlib.suppress(InvalidRequestError):
            await self.engine.request(request)
            with self._transaction() as con:
                self._event(
                    con, sub_id, "mirrored", {"leader": leader.order_id, "action": request.kind}
                )

    def _record(
        self,
        sub_id: str,
        leader_id: str,
        status: str,
        copy_id: str | None,
        qty: float | None,
        reason: str | None,
        detail: dict[str, Any],
    ) -> None:
        with self._transaction() as con:
            con.execute(
                "INSERT OR IGNORE INTO copy_orders (sub_id, leader_order_id, copy_order_id,"
                " status, reason, qty, ts) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (sub_id, leader_id, copy_id, status, reason, qty, self.engine.clock()),
            )
            self._event(con, sub_id, status, {"leader": leader_id, **detail})

    async def _open(
        self, listing: dict[str, Any], sub: dict[str, Any], leader: ManagedBracket
    ) -> None:
        sub_id = sub["sub_id"]
        settings = CopySettings.model_validate(sub["settings"])
        if not self._holds_account(sub):
            reason = "the account is no longer the follower's"
            self._record(sub_id, leader.order_id, "skipped", None, None, reason, {})
            return
        venue = self.engine.venues.get(sub["venue"])
        if venue is None:
            self._record(sub_id, leader.order_id, "skipped", None, None, "unknown venue", {})
            return
        if not venue.simulated:
            current = self.marketplace.listing(listing["listing_id"])
            if current["stage"] != "live":
                self._record(
                    sub_id,
                    leader.order_id,
                    "skipped",
                    None,
                    None,
                    f"strategy is {current['stage']}, not live",
                    {},
                )
                return
        if not self.marketplace.entitled(listing["listing_id"], sub["follower_id"]):
            self._record(sub_id, leader.order_id, "skipped", None, None, "entitlement lapsed", {})
            return
        order = leader.order
        p = leader.progress
        reference = (
            p.entry_avg if p.entry_filled > 0 and p.entry_avg is not None else order.entry_price
        )
        if reference == 0:
            self._record(sub_id, leader.order_id, "skipped", None, None, "no price to size by", {})
            return
        leader_equity = float(listing["leader_equity"])

        def too_small(at: float) -> None:
            detail = {"reference": reference, "price": at}
            self._record(sub_id, leader.order_id, "skipped", None, 0.0, "below one lot", detail)

        qty = copy_qty(order.qty, leader_equity, reference, settings)
        if qty <= 0:
            too_small(reference)
            return
        try:
            preview = await self.engine.preview(
                sub["venue"],
                PreviewRequest(
                    account_id=sub["account_id"],
                    symbol=order.symbol,
                    side=order.side,
                    qty=qty,
                    limit_price=None,
                ),
            )
        except Exception as error:  # a venue without a book cannot price the copy
            self._record(sub_id, leader.order_id, "skipped", None, qty, f"no preview: {error}", {})
            return
        expected = preview.expected_avg_price
        if order.entry_type != "MARKET":
            # A limit (or stop-limit) copy never fills worse than its limit price. The entry
            # price of a stop-limit is its trigger; the policy may allow a limit beyond it.
            limit = order.entry_price
            if order.entry_type == "STOP_LIMIT" and leader.policy.entry_limit_price is not None:
                limit = leader.policy.entry_limit_price
            expected = min(expected, limit) if order.side == "BUY" else max(expected, limit)
        mid = preview.mid_price
        if mid == 0:
            reason = "no market price to measure slippage from"
            self._record(sub_id, leader.order_id, "skipped", None, qty, reason, {})
            return
        # The reference is what the leader wrote down until its entry fills, so the market's own
        # price counts too: for the size of the copy and for what it may cost.
        price = max(abs(reference), abs(expected))
        qty = copy_qty(order.qty, leader_equity, price, settings)
        if qty <= 0:
            too_small(price)
            return
        slip = max(
            slippage_bps(order.side, reference, expected), slippage_bps(order.side, mid, expected)
        )
        if slip > settings.max_slippage_bps:
            self._record(
                sub_id,
                leader.order_id,
                "skipped",
                None,
                qty,
                f"slippage {slip:.1f} bps over {settings.max_slippage_bps:g}",
                {"expected": expected, "reference": reference, "slippage_bps": slip},
            )
            return
        copy_id = copy_order_id(sub_id, leader.order_id)
        copy = BracketOrder.model_validate(
            {
                "order_id": copy_id,
                "parent_id": leader.order_id,
                "oco_group_id": copy_id,
                "account_id": sub["account_id"],
                "venue": sub["venue"],
                "symbol": order.symbol,
                "side": order.side,
                "entry_type": order.entry_type,
                "entry_price": order.entry_price,
                "qty": qty,
                "take_profit_legs": [
                    {
                        "leg_id": leg.leg_id,
                        "target_price": leg.target_price,
                        "qty_fraction": leg.qty_fraction,
                        "status": "PENDING",
                    }
                    for leg in order.take_profit_legs
                ],
                "stop_loss_leg": {
                    **order.stop_loss_leg.model_dump(mode="json", exclude_none=True),
                    "stop_price": p.initial_stop,
                    "status": "PENDING",
                },
                "state_machine_status": "IDLE",
                "created_at": self.engine.clock(),
            }
        )
        if not self._active(sub_id):  # it ended while the venue was asked for a preview
            return
        try:
            await self.engine.submit(copy, leader.policy, strategy_hash=leader.strategy_hash)
        except StrategyNotGraduatedError as error:
            self._record(sub_id, leader.order_id, "skipped", None, qty, str(error), {})
            return
        except Exception as error:
            self._record(sub_id, leader.order_id, "skipped", None, qty, f"refused: {error}", {})
            return
        self._record(
            sub_id,
            leader.order_id,
            "placed",
            copy_id,
            qty,
            None,
            {"copy": copy_id, "qty": qty, "expected": expected, "slippage_bps": slip},
        )
        if not self._active(sub_id):  # nobody who stopped waits for this copy
            await self._end(self.engine.get(copy_id), flatten=True)

    def _active(self, sub_id: str) -> bool:
        return bool(
            self._read(
                "SELECT 1 FROM copy_subscriptions WHERE sub_id = ? AND status = 'active'", (sub_id,)
            )
        )

    async def _end(self, copy: ManagedBracket, *, flatten: bool) -> None:
        """Closes a copy, whatever of it has filled; without ``flatten`` only one that nothing has
        filled yet."""
        now = self.engine.clock()
        request: CancelRequested | FlattenRequested
        if flatten:
            request = FlattenRequested(ts=now, order_id=copy.order_id)
        elif copy.progress.entry_filled == 0:
            request = CancelRequested(ts=now, order_id=copy.order_id)
        else:
            return
        with contextlib.suppress(InvalidRequestError):
            await self.engine.request(request)

    async def _breaker(self, sub_id: str) -> None:
        view = self.subscription(sub_id)
        if view["status"] != "active":
            return
        equity = view["equity"]
        peak = max(view["peak_equity"], equity)
        drawdown = 1.0 - equity / peak if peak > 0 else 0.0
        limit = float(view["settings"]["max_drawdown"])
        if drawdown < limit:
            if peak > view["peak_equity"]:
                with self._transaction() as con:
                    con.execute(
                        "UPDATE copy_subscriptions SET peak_equity = ? WHERE sub_id = ?",
                        (peak, sub_id),
                    )
            return
        reason = f"drawdown {drawdown:.1%} reached the {limit:.0%} limit"
        with self._transaction() as con:
            con.execute(
                "UPDATE copy_subscriptions SET status = 'tripped', trip_reason = ?,"
                " updated_at = ?, peak_equity = ? WHERE sub_id = ?",
                (reason, self.engine.clock(), peak, sub_id),
            )
            self._event(
                con, sub_id, "tripped", {"equity": equity, "peak": peak, "drawdown": drawdown}
            )
        flatten = view["settings"]["on_trip"] == "flatten"
        for order_id in filter(self.engine.is_active, self._copy_ids(sub_id)):
            await self._end(self.engine.get(order_id), flatten=flatten)

    # -- routes ------------------------------------------------------------------------------------

    def routes(self, router: APIRouter) -> None:
        copier = self

        @router.post("/v1/copy/subscriptions", status_code=201)
        async def subscribe(body: SubscriptionIn, who: Caller) -> dict[str, Any]:
            try:
                return copier.subscribe(who, body)
            except CopyError as e:
                raise HTTPException(422, str(e)) from None

        @router.get("/v1/copy/subscriptions")
        async def subscriptions(who: Caller) -> list[dict[str, Any]]:
            return copier.subscriptions(who)

        @router.get("/v1/copy/subscriptions/{sub_id}")
        async def subscription(sub_id: str, who: Caller) -> dict[str, Any]:
            try:
                return copier._mine(who, sub_id)
            except KeyError:
                raise HTTPException(404, f"unknown subscription {sub_id}") from None

        @router.post("/v1/copy/subscriptions/{sub_id}/stop")
        async def stop(sub_id: str, who: Caller) -> dict[str, Any]:
            try:
                return copier.set_status(who, sub_id, "stopped")
            except KeyError:
                raise HTTPException(404, f"unknown subscription {sub_id}") from None

        @router.post("/v1/copy/subscriptions/{sub_id}/resume")
        async def resume(sub_id: str, who: Caller) -> dict[str, Any]:
            try:
                return copier.set_status(who, sub_id, "active")
            except KeyError:
                raise HTTPException(404, f"unknown subscription {sub_id}") from None
            except CopyError as e:
                raise HTTPException(422, str(e)) from None

        @router.get("/v1/copy/subscriptions/{sub_id}/events")
        async def events(
            sub_id: str,
            who: Caller,
            after: Annotated[int, Query(ge=0)] = 0,
            limit: Annotated[int, Query(ge=1, le=1_000)] = 200,
        ) -> list[dict[str, Any]]:
            try:
                return copier.events(who, sub_id, after, limit)
            except KeyError:
                raise HTTPException(404, f"unknown subscription {sub_id}") from None
