"""Runs brackets against venues: the asyncio half of the OMS.

Every event goes through the same path, one bracket at a time:

1. the bracket's lock is taken and the pure state machine computes the next state and the venue
   commands it implies;
2. the new state, the event and the commands are committed to SQLite in one transaction;
3. only then are the commands handed to the bracket's outbox, which sends them in order.

Because the intent is durable before anything is sent, a crash at any point loses nothing: on
start the engine asks each venue about every order that was still working (by client id), feeds
what happened in the meantime back through the state machine, and re-sends whatever never
arrived. A send that fails (timeout, disconnect) is treated the same way after a backoff, so
the engine keeps a bracket protected through venue outages without ever double-placing.

A cancel can cross a fill. A fill reported for a bracket that has ended brings the bracket back,
and every cancelled entry or take-profit is looked up once more a few seconds later, in case the
venue's stream never reported the fill.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections import defaultdict
from collections.abc import Callable, Coroutine, Mapping
from dataclasses import dataclass
from typing import Any

from quantterminal import BracketOrder, PortfolioPosition

from .domain import (
    Amend,
    AtrUpdate,
    BracketPolicy,
    Cancel,
    CancelRequested,
    Command,
    EntryMoveRequested,
    Event,
    FlattenRequested,
    OrderCancelled,
    OrderFilled,
    Place,
    PriceUpdate,
    RetryDue,
    SendFailed,
    StopMoveRequested,
    TargetMoveRequested,
    VenueOrder,
)
from .graduation import GraduationLock, StrategyNotGraduatedError
from .machine import (
    CANCELLED_MS,
    InvalidRequestError,
    InvariantViolationError,
    ManagedBracket,
    prepare,
    start,
    step,
)
from .marketdata import AtrFeed
from .store import DuplicateFillError, Store
from .venues.base import ExecutionPreview, PreviewRequest, Venue

log = logging.getLogger("quantterminal_oms.engine")

UserRequest = (
    CancelRequested
    | FlattenRequested
    | StopMoveRequested
    | TargetMoveRequested
    | EntryMoveRequested
)
Listener = Callable[[ManagedBracket], None]
Guard = Callable[[UserRequest], None]
"""Raises ``InvalidRequestError`` for a user request another part of the server must refuse."""

LATE_FILL_MS = CANCELLED_MS
"""A fill this old for a bracket that has ended is not acted on: the position may have been
closed by hand since (streams replay past fills when they connect)."""
CONFIRM_ATTEMPTS = 5
MAX_ACTIVE = 200
"""Active brackets of one account: every price works through all of them on its market."""


def now_ms() -> int:
    return time.time_ns() // 1_000_000


@dataclass(frozen=True)
class RetryPolicy:
    """Backoff between attempts to reach a venue about one order. There is no last attempt:
    a working bracket is never abandoned, the delay just stops growing at ``max_s``."""

    base_s: float = 0.25
    max_s: float = 30.0

    def delay(self, attempt: int) -> float:
        return float(min(self.base_s * 2 ** max(attempt - 1, 0), self.max_s))


class UnknownVenueError(KeyError):
    """A bracket names a venue the engine was not configured with."""


class Engine:
    def __init__(
        self,
        store: Store,
        venues: Mapping[str, Venue],
        *,
        clock: Callable[[], int] = now_ms,
        retry: RetryPolicy | None = None,
        quiet_save_ms: int = 1000,
        audit_s: float | None = 30.0,
        confirm_s: float | None = 5.0,
        graduation: GraduationLock | None = None,
        max_active: int = MAX_ACTIVE,
    ) -> None:
        self.store = store
        self.graduation = graduation
        self.venues = dict(venues)
        self.clock = clock
        self.retry = retry or RetryPolicy()
        self.quiet_save_ms = quiet_save_ms
        self.max_active = max_active
        self.audit_s = audit_s
        self.confirm_s = confirm_s
        """How long after an order is cancelled it is looked up once more for missed fills."""
        self._audit: asyncio.Task[None] | None = None
        self.atr = AtrFeed()
        self._brackets: dict[str, ManagedBracket] = {}
        self._by_client: dict[str, str] = {}
        self._locks: defaultdict[str, asyncio.Lock] = defaultdict(asyncio.Lock)
        self._outboxes: dict[str, asyncio.Queue[list[Command]]] = {}
        self._workers: dict[str, asyncio.Task[None]] = {}
        self._retries: dict[str, asyncio.Task[None]] = {}
        self._attempts: defaultdict[str, int] = defaultdict(int)
        self._wakes: dict[str, asyncio.Task[None]] = {}
        self._background: set[asyncio.Task[None]] = set()
        self._quiet_saved: dict[str, int] = {}
        self._dirty: set[str] = set()
        self._listeners: list[Listener] = []
        self._guards: list[Guard] = []
        self._batches = 0
        self._subscribed: set[tuple[str, str]] = set()
        self._started = False

    # -- lifecycle --------------------------------------------------------------------------------

    async def start(self) -> None:
        """Connects venues, reloads working brackets and reconciles them with the venues."""
        for venue in self.venues.values():
            await venue.start(self._on_venue_event)
        for b in self.store.active():
            self._remember(b)
        self._started = True
        for b in list(self._brackets.values()):
            await self._watch_market(b)
            self._wake_for_retry(b)
            for order in b.working_orders():
                self._schedule_resync(b.order_id, order.client_id, delay=0.0)
        if self.audit_s:
            self._audit = asyncio.get_running_loop().create_task(self._audit_loop(self.audit_s))

    async def _audit_loop(self, every_s: float) -> None:
        """Looks every working order up again now and then: a venue stream that dropped a
        message (a reconnect, a missed fill) is caught up within ``audit_s``."""
        while True:
            await asyncio.sleep(every_s)
            for b in list(self._brackets.values()):
                for order in b.working_orders():
                    if order.status != "INTENT" or order.client_id not in self._attempts:
                        self._schedule_resync(b.order_id, order.client_id, delay=0.0)

    async def stop(self) -> None:
        """Flushes bookkeeping, stops retries and outboxes, disconnects venues. Resting orders
        (and the server-side logic's durable state) stay as they are."""
        self._flush_quiet()
        tasks = [
            *self._retries.values(),
            *self._workers.values(),
            *self._wakes.values(),
            *self._background,
        ]
        if self._audit is not None:
            tasks.append(self._audit)
            self._audit = None
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self._retries.clear()
        self._workers.clear()
        self._outboxes.clear()
        self._wakes.clear()
        for venue in self.venues.values():
            await venue.stop()
        self._started = False

    async def idle(self) -> None:
        """Waits until every outbox is empty and no retry is pending (for tests and shutdown)."""
        while True:
            await asyncio.sleep(0)
            if not self._batches and not self._retries:
                return
            for queue in list(self._outboxes.values()):
                await queue.join()
            pending = list(self._retries.values())
            if pending:
                await asyncio.wait(pending)

    def listen(self, listener: Listener) -> Callable[[], None]:
        """Calls ``listener`` with every committed bracket state; returns an unsubscribe."""
        self._listeners.append(listener)
        return lambda: self._listeners.remove(listener)

    def guard(self, guard: Guard) -> None:
        """Asks ``guard`` about every user request before the bracket sees it."""
        self._guards.append(guard)

    # -- user API ---------------------------------------------------------------------------------

    async def submit(
        self, order: BracketOrder, policy: BracketPolicy, *, strategy_hash: str | None = None
    ) -> ManagedBracket:
        """Accepts a new bracket. A bracket with a ``strategy_hash`` goes to a live venue only
        if the graduation lock holds a current passing validation of that strategy on that
        market (without a lock, only to simulated venues); raises ``StrategyNotGraduatedError``
        otherwise."""
        venue = self._venue(order.venue)
        venue.require_account(order.account_id)
        now = self.clock()
        if self.graduation is not None:
            self.graduation.require(
                strategy_hash, order.account_id, order.symbol, simulated=venue.simulated, now=now
            )
        elif strategy_hash is not None and not venue.simulated:
            raise StrategyNotGraduatedError(
                "no graduation lock is configured: strategies trade only on simulated venues"
            )
        spec = await venue.instrument(order.symbol)
        b = prepare(order, policy, spec, venue.capabilities, now)
        if strategy_hash is not None:
            b = b.model_copy(update={"strategy_hash": strategy_hash})
        if b.order_id in self._brackets:
            raise InvalidRequestError(f"bracket {b.order_id} already exists")
        active = sum(o.order.account_id == order.account_id for o in self._brackets.values())
        if active >= self.max_active:
            raise InvalidRequestError(
                f"account {order.account_id} has {active} active brackets, the most this server"
                " manages for one account"
            )
        async with self._locks[b.order_id]:
            commands = start(b, now)
            self.store.create(b, commands)
            self._remember(b)
            self._notify(b)
            self._send(b.order_id, commands)
        await self._watch_market(b)
        return b

    async def request(self, event: UserRequest) -> ManagedBracket:
        """Applies a user request; raises ``InvalidRequestError`` if the bracket refuses it."""
        if event.order_id not in self._brackets:
            self.store.load(event.order_id)  # raises UnknownBracketError for unknown ids
            raise InvalidRequestError(f"bracket {event.order_id} is closed")
        for guard in self._guards:
            guard(event)
        await self._apply(event.order_id, event, raise_invalid=True)
        return self._brackets.get(event.order_id) or self.store.load(event.order_id)

    def get(self, order_id: str) -> ManagedBracket:
        return self._brackets.get(order_id) or self.store.load(order_id)

    def is_active(self, order_id: str) -> bool:
        """Whether the bracket is being managed now (not ended, or unknown)."""
        return order_id in self._brackets

    def active(self) -> list[ManagedBracket]:
        return list(self._brackets.values())

    async def positions(self, account_id: str, venue: str | None = None) -> list[PortfolioPosition]:
        names = (
            [venue]
            if venue is not None
            else [name for name in sorted(self.venues) if self.venues[name].holds(account_id)]
        )
        out: list[PortfolioPosition] = []
        for name in names:
            out += await self._venue(name).positions(account_id)
        return out

    async def preview(self, venue: str, request: PreviewRequest) -> ExecutionPreview:
        found = self._venue(venue)
        found.require_account(request.account_id)
        return await found.preview(request)

    # -- events -----------------------------------------------------------------------------------

    async def _on_venue_event(self, venue: str, event: Event) -> None:
        if isinstance(event, PriceUpdate):
            await self._on_price(event)
            return
        client_id = getattr(event, "client_id", None)
        if client_id is None:
            log.warning("%s sent an event the engine does not route: %s", venue, event.kind)
            return
        order_id = self._by_client.get(client_id) or self.store.bracket_of(client_id)
        if order_id is None or (
            order_id not in self._brackets and not self._is_late_fill(venue, order_id, event)
        ):
            log.info(
                "%s reported %s for order %s, not a working bracket", venue, event.kind, client_id
            )
            return
        self._attempts.pop(client_id, None)
        await self._apply(order_id, event)

    def _is_late_fill(self, venue: str, order_id: str, event: Event) -> bool:
        """Whether ``event`` is a new fill of a bracket that has only just ended."""
        if not isinstance(event, OrderFilled) or self.store.has_fill(order_id, event.trade_id):
            return False
        if self.clock() - event.ts <= LATE_FILL_MS:
            return True
        log.error(
            "%s reported a fill of %s for %s, whose bracket had ended, too late to act on:"
            " check the position",
            venue,
            event.qty,
            event.client_id,
        )
        return False

    async def _on_price(self, event: PriceUpdate) -> None:
        updates: list[AtrUpdate] = self.atr.on_price(event)
        for b in [b for b in self._brackets.values() if _on(b, event.venue, event.symbol)]:
            try:
                await self._apply(b.order_id, event)
                for update in updates:
                    if _trails(b, update.venue, update.symbol, update.timeframe, update.period):
                        await self._apply(b.order_id, update)
            except Exception:  # the other brackets on this instrument still need the price
                log.exception("bracket %s: price %s was not applied", b.order_id, event.price)

    async def _apply(self, order_id: str, event: Event, *, raise_invalid: bool = False) -> None:
        async with self._locks[order_id]:
            current = self._brackets.get(order_id)
            if current is None:
                if not isinstance(event, OrderFilled):
                    return
                current = self.store.load(order_id)
            if isinstance(event, OrderFilled) and self.store.has_fill(order_id, event.trade_id):
                return
            nxt = current.model_copy(deep=True)
            try:
                commands = step(nxt, event)
            except InvalidRequestError:
                if raise_invalid:
                    raise
                log.warning("bracket %s refused %s", order_id, event.kind)
                return
            except InvariantViolationError:
                log.exception(
                    "bracket %s: %s would break an invariant; dropped", order_id, event.kind
                )
                return
            if not commands and _quiet(event, current, nxt):
                self._brackets[order_id] = nxt
                self._save_quietly(nxt)
                return
            try:
                self.store.commit(nxt, event, commands)
            except DuplicateFillError:
                return
            self._quiet_saved[order_id] = nxt.updated_at
            self._dirty.discard(order_id)
            self._remember(nxt)
            for client_id in current.orders.keys() - nxt.orders.keys():
                self._by_client.pop(client_id, None)
            self._notify(nxt)
            self._send(order_id, commands)
            self._wake_for_retry(nxt)
            if isinstance(event, OrderCancelled):
                self._confirm_later(current, nxt, event.client_id)

    # -- sending ----------------------------------------------------------------------------------

    def _send(self, order_id: str, commands: list[Command]) -> None:
        if not commands:
            return
        queue = self._outboxes.get(order_id)
        if queue is None:
            queue = asyncio.Queue()
            self._outboxes[order_id] = queue
            self._workers[order_id] = asyncio.get_running_loop().create_task(
                self._drain(order_id, queue), name=f"outbox-{order_id}"
            )
        self._batches += 1
        queue.put_nowait(commands)

    async def _drain(self, order_id: str, queue: asyncio.Queue[list[Command]]) -> None:
        while True:
            commands = await queue.get()
            try:
                for command in commands:
                    try:
                        await self._dispatch(order_id, command)
                    except Exception:
                        # The answer could not be stored. The worker must survive: every later
                        # stop and cancel of this bracket goes through it.
                        client_id = command.order.client_id
                        log.exception("bracket %s: %s was not recorded", order_id, client_id)
                        self._schedule_resync(order_id, client_id, delay=self.retry.delay(1))
            finally:
                self._batches -= 1
                queue.task_done()
            if order_id not in self._brackets and queue.empty():
                # The bracket is finished: nothing will be sent for it again.
                self._outboxes.pop(order_id, None)
                self._workers.pop(order_id, None)
                return

    async def _dispatch(self, order_id: str, command: Command) -> None:
        order = command.order
        venue = self.venues.get(order.venue)
        if venue is None:
            log.error("bracket %s: venue %s is not configured", order_id, order.venue)
            return
        try:
            match command:
                case Place():
                    events = await venue.place(order)
                case Cancel():
                    events = await venue.cancel(order)
                case Amend():
                    events = await venue.amend(order)
        except asyncio.CancelledError:
            raise
        except Exception as error:  # the venue may or may not have it: look it up later
            self._attempts[order.client_id] += 1
            attempt = self._attempts[order.client_id]
            log.warning(
                "bracket %s: %s of %s failed (attempt %d): %s",
                order_id,
                command.kind,
                order.client_id,
                attempt,
                _describe(error),
            )
            self._schedule_resync(order_id, order.client_id, delay=self.retry.delay(attempt))
            return
        self._attempts.pop(order.client_id, None)
        for event in events:
            await self._apply(order_id, event)

    # -- reconciliation with the venue ------------------------------------------------------------

    def _schedule_resync(self, order_id: str, client_id: str, *, delay: float) -> None:
        if client_id in self._retries:
            return
        task = asyncio.get_running_loop().create_task(
            self._resync(order_id, client_id, delay), name=f"resync-{client_id}"
        )
        self._retries[client_id] = task

        def done(_: asyncio.Task[None]) -> None:
            if self._retries.get(client_id) is task:
                del self._retries[client_id]

        task.add_done_callback(done)

    async def _resync(self, order_id: str, client_id: str, delay: float) -> None:
        if delay:
            await asyncio.sleep(delay)
        try:
            await self._reconcile_order(order_id, client_id)
        except Exception as error:
            self._attempts[client_id] += 1
            attempt = self._attempts[client_id]
            log.warning(
                "lookup of %s failed (attempt %d): %s", client_id, attempt, _describe(error)
            )
            self._retries.pop(client_id, None)
            self._schedule_resync(order_id, client_id, delay=self.retry.delay(attempt))

    async def _reconcile_order(self, order_id: str, client_id: str) -> None:
        """Brings one working order up to date with the venue's view of it."""
        b = self._brackets.get(order_id)
        order = b.orders.get(client_id) if b else None
        if order is None or not order.working:
            return
        venue = self.venues.get(order.venue)
        if venue is None:
            return
        snapshot = await venue.lookup(order)
        now = self.clock()
        if snapshot is None:
            if order.status == "INTENT":
                event: Event = SendFailed(ts=now, client_id=client_id, error="not at the venue")
            elif order.status == "CANCEL_REQUESTED":
                event = OrderCancelled(ts=now, client_id=client_id, reason="not at the venue")
            else:
                event = OrderCancelled(ts=now, client_id=client_id, reason="no longer at the venue")
            self._retries.pop(client_id, None)
            await self._apply(order_id, event)
            return
        for event in snapshot.events(now, order.status):
            await self._apply(order_id, event)
        b = self._brackets.get(order_id)
        after = b.orders.get(client_id) if b else None
        self._retries.pop(client_id, None)
        if after is None or not after.working or snapshot.status != "OPEN":
            return
        if after.status == "CANCEL_REQUESTED" or not _same_terms(after, snapshot):
            # A cancel or an amendment that never arrived: let the machine send it again.
            await self._apply(
                order_id, SendFailed(ts=now, client_id=client_id, error="not applied")
            )

    def _confirm_later(self, before: ManagedBracket, after: ManagedBracket, client_id: str) -> None:
        """Looks an entry or take-profit that was just cancelled up once more after
        ``confirm_s``."""
        order = after.orders.get(client_id)
        if (
            self.confirm_s is not None
            and order is not None
            and order.status == "CANCELLED"
            and before.orders[client_id].status != "CANCELLED"
            and order.venue_order_id is not None
            and order.role in ("ENTRY", "TAKE_PROFIT")
        ):
            self._spawn(self._confirm(order, self.confirm_s), f"confirm-{client_id}")

    async def _confirm(self, order: VenueOrder, delay: float) -> None:
        venue = self.venues[order.venue]
        for attempt in range(1, CONFIRM_ATTEMPTS + 1):
            await asyncio.sleep(delay)
            try:
                snapshot = await venue.lookup(order)
                for fill in snapshot.fills if snapshot is not None else ():
                    await self._on_venue_event(order.venue, fill)
                return
            except Exception as error:
                log.warning("confirming %s failed: %s", order.client_id, _describe(error))
                delay = self.retry.delay(attempt)

    def _wake_for_retry(self, b: ManagedBracket) -> None:
        """Sees to it that a closing order the venue keeps rejecting is sent again on time, also
        when no price arrives in the meantime."""
        if b.terminal or not b.progress.retry_at or b.order_id in self._wakes:
            return
        due = min(b.progress.retry_at.values())

        async def wake() -> None:
            await asyncio.sleep(max(due - self.clock(), 0) / 1000)
            self._wakes.pop(b.order_id, None)
            event = RetryDue(ts=max(self.clock(), due), order_id=b.order_id)
            await self._apply(b.order_id, event)

        self._wakes[b.order_id] = asyncio.get_running_loop().create_task(
            wake(), name=f"retry-{b.order_id}"
        )

    # -- helpers ----------------------------------------------------------------------------------

    def _spawn(self, work: Coroutine[Any, Any, None], name: str) -> None:
        task = asyncio.get_running_loop().create_task(work, name=name)
        self._background.add(task)
        task.add_done_callback(self._background.discard)

    def _venue(self, name: str) -> Venue:
        try:
            return self.venues[name]
        except KeyError:
            raise UnknownVenueError(name) from None

    def _remember(self, b: ManagedBracket) -> None:
        for client_id in b.orders:
            self._by_client[client_id] = b.order_id
        if b.terminal:
            self._brackets.pop(b.order_id, None)
            for client_id in b.orders:
                self._by_client.pop(client_id, None)
                self._attempts.pop(client_id, None)
            self._quiet_saved.pop(b.order_id, None)
            self._dirty.discard(b.order_id)
            trail = b.policy.atr_trail
            if trail is not None:
                key = (b.order.venue, b.order.symbol, trail.timeframe, trail.period)
                if not any(_trails(other, *key) for other in self._brackets.values()):
                    self.atr.release(*key)
        else:
            self._brackets[b.order_id] = b

    async def _watch_market(self, b: ManagedBracket) -> None:
        """Subscribes to the bracket's prices (and seeds its ATR). A venue that cannot be reached
        does not fail the caller: the bracket is already working, so it is tried again until it
        succeeds."""
        try:
            await self._watch(b)
        except Exception as error:
            log.warning("no prices for bracket %s yet: %s", b.order_id, _describe(error))
            self._spawn(self._watch_later(b.order_id), f"watch-{b.order_id}")

    async def _watch_later(self, order_id: str) -> None:
        attempt = 0
        while True:
            attempt += 1
            await asyncio.sleep(self.retry.delay(attempt))
            b = self._brackets.get(order_id)
            if b is None:
                return
            try:
                await self._watch(b)
                return
            except Exception as error:
                log.warning("no prices for bracket %s yet: %s", order_id, _describe(error))

    async def _watch(self, b: ManagedBracket) -> None:
        venue = self.venues.get(b.order.venue)
        if venue is None or b.terminal:
            return
        key = (b.order.venue, b.order.symbol)
        if key not in self._subscribed:
            await venue.subscribe(b.order.symbol)
            self._subscribed.add(key)
        trail = b.policy.atr_trail
        if trail is None:
            return
        history = await venue.history(b.order.symbol, trail.timeframe, max(200, 10 * trail.period))
        if b.order_id not in self._brackets:
            return  # it ended meanwhile
        update = self.atr.track(
            b.order.venue, b.order.symbol, trail.timeframe, trail.period, history, self.clock()
        )
        if update is not None:
            await self._apply(b.order_id, update)

    def _notify(self, b: ManagedBracket) -> None:
        for listener in list(self._listeners):
            try:
                listener(b)
            except Exception:
                log.exception("bracket listener failed")

    def _save_quietly(self, b: ManagedBracket) -> None:
        last = self._quiet_saved.get(b.order_id, 0)
        if b.updated_at - last >= self.quiet_save_ms:
            self.store.save_quietly(b)
            self._quiet_saved[b.order_id] = b.updated_at
            self._dirty.discard(b.order_id)
        else:
            self._dirty.add(b.order_id)

    def _flush_quiet(self) -> None:
        for order_id in list(self._dirty):
            b = self._brackets.get(order_id)
            if b is not None:
                self.store.save_quietly(b)
        self._dirty.clear()


def _on(b: ManagedBracket, venue: str, symbol: str) -> bool:
    return b.order.venue == venue and b.order.symbol == symbol


def _trails(b: ManagedBracket, venue: str, symbol: str, timeframe: str, period: int) -> bool:
    trail = b.policy.atr_trail
    return (
        trail is not None
        and _on(b, venue, symbol)
        and trail.timeframe == timeframe
        and trail.period == period
    )


def _material(b: ManagedBracket) -> tuple[Any, ...]:
    progress = b.progress.model_dump(exclude={"last_price", "best_price"})
    return (b.order, b.orders, progress)


def _quiet(event: Event, before: ManagedBracket, after: ManagedBracket) -> bool:
    """A price tick that only moved bookkeeping (last and best price) is not journaled."""
    return isinstance(event, PriceUpdate) and _material(before) == _material(after)


def _same_terms(order: VenueOrder, snapshot: Any) -> bool:
    lot = 1e-9
    return (
        _same_price(order.price, snapshot.price)
        and _same_price(order.trigger_price, snapshot.trigger_price)
        and abs(order.qty - snapshot.qty) <= max(lot, abs(order.qty) * 1e-9)
    )


def _same_price(a: float | None, b: float | None) -> bool:
    if a is None or b is None:
        return a is None and b is None
    return abs(a - b) <= max(1e-12, abs(a) * 1e-12)


def _describe(error: BaseException) -> str:
    """An error as text for logs: its type and message only (adapters keep secrets out of
    their messages; tracebacks with locals are never logged)."""
    return f"{type(error).__name__}: {error}"


__all__ = ["Engine", "RetryPolicy", "UnknownVenueError", "UserRequest", "now_ms"]
