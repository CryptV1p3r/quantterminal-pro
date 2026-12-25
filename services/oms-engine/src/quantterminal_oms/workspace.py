"""Offline reconciliation of a user's workspace document.

Every user has a Yjs document ``workspace:<user_id>`` (only its owner and the administrator
open it). The browser keeps it in IndexedDB and syncs it over ``/v1/collab`` whenever it is
online, so drawings, alerts and layouts made offline on any device merge into it on reconnect
by the CRDT, with no server logic.

Paper orders placed offline are the one part the server acts on. The browser queues each one
in the ``orders`` map (id → the bracket body of ``POST /v1/brackets`` plus ``queued_at``,
epoch ms). When the document reaches the server, the reconciler places every queued order
that has no result yet and writes the outcome to the ``results`` map (id → ``status``
``placed``/``refused``/``expired``, ``order_id``, ``reason``, ``ts``):

* the bracket id is ``ws-<id>``, so a replayed or merged queue never places an order twice;
* only **simulated** venues and the user's **own** accounts are accepted: an order queued
  offline never reaches a live venue on reconnect;
* an order queued more than ``max_age_s`` before it arrived is ``expired``, not placed.

Updates the server itself writes are ignored by the reconciler, and an order with a result is
never looked at again; both are removed after 30 days. Documents take turns, a few orders at a
time, so a long queue does not hold up the others.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from fastapi import APIRouter
from pycrdt import Doc, Map
from pydantic import ValidationError

from .api import BracketIn
from .collab import Collab
from .engine import Engine
from .identity import ADMIN_ID, Identity, Principal, UnknownUserError
from .store import UnknownBracketError

log = logging.getLogger(__name__)

PREFIX = "workspace:"
MAX_PER_PASS = 50
"""Orders of one document handled before the next document's turn."""
MAX_ORDERS = 2_000
"""A workspace that holds more orders than this is not read."""
KEEP_MS = 30 * 86_400_000
"""How long an order stays in the document after its result."""
_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


@dataclass(frozen=True)
class WorkspaceSettings:
    """The ``[workspace]`` table of the server configuration."""

    max_age_s: float = 86_400.0
    """Offline orders queued longer ago than this are expired instead of placed."""


def _plain(value: Any) -> Any:
    """A Yjs value as plain Python (nested shared types or JSON content alike)."""
    to_py = getattr(value, "to_py", None)
    return to_py() if callable(to_py) else value


def _integral(value: Any) -> Any:
    """Whole floats as ints, recursively: Yjs numbers are doubles, and the bracket policy's
    counters are strict integers (a float field still takes an int)."""
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, dict):
        return {k: _integral(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_integral(v) for v in value]
    return value


class WorkspaceReconciler:
    """Places offline paper orders from workspace documents and records the outcomes."""

    def __init__(
        self,
        collab: Collab,
        engine: Engine,
        identity: Identity | None,
        settings: WorkspaceSettings | None = None,
    ) -> None:
        self.collab = collab
        self.engine = engine
        self.identity = identity
        self.settings = settings or WorkspaceSettings()
        self._queue: asyncio.Queue[str] | None = None
        self._waiting: set[str] = set()
        self._worker: asyncio.Task[None] | None = None
        self._unlisten: Callable[[], None] | None = None

    async def start(self) -> None:
        queue: asyncio.Queue[str] = asyncio.Queue()
        self._queue = queue
        self._waiting.clear()
        self._unlisten = self.collab.on_update(PREFIX, self._on_update)
        self._worker = asyncio.create_task(self._run(queue), name="workspace-reconciler")
        # Orders that arrived just before a restart and have no result yet.
        for name in self.collab.documents(PREFIX):
            self._put(name)

    async def stop(self) -> None:
        if self._unlisten is not None:
            self._unlisten()
            self._unlisten = None
        if self._worker is not None:
            self._worker.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._worker
            self._worker = None
        self._queue = None

    async def idle(self) -> None:
        if self._queue is not None:
            await self._queue.join()

    def routes(self, router: APIRouter) -> None:
        """The reconciler works through ``/v1/collab``; it adds no routes of its own."""

    def _on_update(self, name: str, doc: Doc[Any], principal: Principal | None) -> None:
        if principal is None or self._queue is None:
            return  # the server's own writes (results) need no reconciling
        self._put(name)

    def _put(self, name: str) -> None:
        if self._queue is not None and name not in self._waiting:
            self._waiting.add(name)
            self._queue.put_nowait(name)

    async def _run(self, queue: asyncio.Queue[str]) -> None:
        while True:
            name = await queue.get()
            self._waiting.discard(name)
            try:
                if len(await self.reconcile(name)) == MAX_PER_PASS:
                    self._put(name)
            except Exception:
                log.exception("reconciling %s failed", name)
            finally:
                queue.task_done()

    def _principal(self, user_id: str) -> Principal | None:
        if user_id == ADMIN_ID:
            return Principal(user_id=ADMIN_ID, name="admin", admin=True)
        if self.identity is None:
            return None
        try:
            user = self.identity.get(user_id)
        except UnknownUserError:
            return None
        if user.disabled:
            return None
        return Principal(
            user_id=user.user_id, name=user.name, admin=False, accounts=frozenset(user.accounts)
        )

    async def reconcile(self, name: str) -> list[dict[str, Any]]:
        """Places the document's next pending orders, at most ``MAX_PER_PASS``; returns the
        results it wrote."""
        doc = self.collab.document(name)
        orders, results = doc.get("orders", type=Map), doc.get("results", type=Map)
        if max(len(orders), len(results)) > MAX_ORDERS:
            log.warning("%s holds more than %d orders: left alone", name, MAX_ORDERS)
            return []
        settled = _plain(results)
        pending = [
            (k, _plain(orders[k])) for k in sorted(set(orders.keys()) - set(settled))[:MAX_PER_PASS]
        ]
        since = self.engine.clock() - KEEP_MS
        old = [k for k, r in settled.items() if isinstance(r, dict) and r.get("ts", since) < since]
        if not pending and not old:
            return []
        principal = self._principal(name[len(PREFIX) :])
        written: dict[str, dict[str, Any]] = {}
        for key, intent in pending:
            written[key] = await self._place(principal, key, intent)
            await asyncio.sleep(0)

        def change(d: Doc[Any]) -> None:
            queued, target = d.get("orders", type=Map), d.get("results", type=Map)
            for key, result in written.items():
                if key not in target:
                    target[key] = result
            for key in old:
                for place in (queued, target):
                    if key in place:
                        del place[key]

        self.collab.write(name, change)
        return list(written.values())

    async def _place(self, who: Principal | None, key: str, intent: Any) -> dict[str, Any]:
        now = self.engine.clock()
        order_id = f"ws-{key}"

        def result(status: str, reason: str | None = None) -> dict[str, Any]:
            return {"status": status, "order_id": order_id, "reason": reason, "ts": now}

        if who is None:
            return result("refused", "the workspace's user is unknown or disabled")
        if not _ID.match(key) or not isinstance(intent, dict):
            return result("refused", "malformed queued order")
        body = _integral(intent)
        queued_at = body.pop("queued_at", None)
        if not isinstance(queued_at, (int, float)):
            return result("refused", "a queued order needs queued_at (epoch ms)")
        if now - int(queued_at) > self.settings.max_age_s * 1000:
            return result("expired", f"queued more than {self.settings.max_age_s:g} s ago")
        body["order_id"] = order_id
        try:
            bracket = BracketIn.model_validate(body)
        except ValidationError as e:
            first = e.errors()[0]
            where = ".".join(str(p) for p in first["loc"])
            return result("refused", f"{where}: {first['msg']}")
        if not who.owns(bracket.account_id):
            return result("refused", f"account {bracket.account_id} is not yours")
        venue = self.engine.venues.get(bracket.venue)
        if venue is None:
            return result("refused", f"unknown venue {bracket.venue}")
        if not venue.simulated:
            return result("refused", "orders queued offline go to paper venues only")
        with contextlib.suppress(UnknownBracketError):
            if who.owns(self.engine.get(order_id).order.account_id):
                return result("placed")  # placed before (a merged or replayed queue)
            return result("refused", f"the order id {order_id} is already in use")
        try:
            await self.engine.submit(
                bracket.to_order(now), bracket.policy, strategy_hash=bracket.strategy_hash
            )
        except Exception as e:  # the engine's refusals carry their reason
            return result("refused", str(e) or type(e).__name__)
        return result("placed")
