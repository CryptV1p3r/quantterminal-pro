"""A venue served by the QuantTerminal execution daemon (``services/oms-engine/daemon``).

The daemon runs venues whose SDKs live in TypeScript; today that is dYdX v4, traded with a
permissioned trading key (dYdX's delegated session key: it can place and cancel orders on one
subaccount and nothing else; the owner's key never reaches the daemon or the OMS).

Transport: JSON-RPC 2.0 over a loopback WebSocket with a bearer token. Requests are the
:class:`~quantterminal_oms.venues.base.Venue` methods with the OMS's own JSON (``VenueOrder``,
the order events, ``OrderSnapshot``); venue events arrive as ``event`` notifications and go to the
engine's sink in order. Error codes keep the venue contract: ``-32001`` (outcome unknown) raises
:class:`VenueUnavailableError`, ``-32002`` raises :class:`VenueConfigError`.

The connection is kept up in the background with backoff. While it is down every request raises
:class:`VenueUnavailableError`, so the engine retries and looks orders up as for any venue
outage; events the daemon emitted meanwhile are recovered by the engine's audit lookups. Markets are
subscribed again beside the connection, one by one: a market that the daemon refuses (no longer
listed, or no answer yet) is asked for again later and keeps nothing else away.

One spelling of an account counts, ``dydx1…/<subaccount>`` without leading zeros, because the OMS
gives accounts to users by their text.
"""

from __future__ import annotations

import asyncio
import contextlib
import dataclasses
import json
import logging
import re
from collections.abc import Callable
from typing import Any, Protocol

from pydantic import TypeAdapter

from quantterminal import NormalizedBar, PortfolioPosition

from ..domain import (
    Event,
    InstrumentSpec,
    OrderFilled,
    PriceUpdate,
    VenueCapabilities,
    VenueOrder,
)
from ..keys import Secret
from .base import (
    ExecutionPreview,
    OrderSnapshot,
    PreviewRequest,
    Sink,
    Venue,
    VenueConfigError,
    VenueUnavailableError,
)

log = logging.getLogger(__name__)

# The handshake carries the bearer token; websockets logs headers at DEBUG.
_FRAMES = logging.getLogger("quantterminal_oms.venues.remote.frames")
_FRAMES.setLevel(logging.INFO)

UNAVAILABLE = -32001
CONFIG = -32002

DYDX_CAPABILITIES = VenueCapabilities(
    native_stop=True,
    native_stop_limit=True,
    amend=False,
    amend_stops=False,
    reduce_only=False,
    reserves_balance=False,
)

_EVENT: TypeAdapter[Event] = TypeAdapter(Event)
_BACKOFF_S = (0.25, 0.5, 1.0, 2.0, 5.0, 10.0)
_RESUBSCRIBE_S = 30.0
DYDX_ACCOUNT = re.compile(r"dydx1[02-9ac-hj-np-z]{38,58}/(0|[1-9][0-9]{0,5})")


class RemoteError(Exception):
    """The daemon refused a request for a reason that is not about the venue (a bad request,
    an internal error)."""

    def __init__(self, code: int, message: str) -> None:
        super().__init__(f"daemon error {code}: {message}")
        self.code = code


class SocketLike(Protocol):
    async def send(self, message: str) -> None: ...

    async def recv(self) -> str | bytes: ...

    async def close(self) -> None: ...


Connect = Callable[..., Any]


async def default_connect(url: str, token: Secret) -> SocketLike:
    from websockets.asyncio.client import connect

    socket: SocketLike = await connect(
        url,
        additional_headers={"Authorization": f"Bearer {token.reveal()}"},
        max_size=16 * 1024 * 1024,
        logger=_FRAMES,
        proxy=None,
        open_timeout=10,
    )
    return socket


class RemoteVenue(Venue):
    """A venue whose adapter runs in the execution daemon."""

    def __init__(
        self,
        url: str,
        token: Secret,
        *,
        name: str = "dydx",
        capabilities: VenueCapabilities = DYDX_CAPABILITIES,
        connect: Callable[[str, Secret], Any] | None = None,
        request_timeout_s: float = 30.0,
        backoff_s: tuple[float, ...] = _BACKOFF_S,
        resubscribe_s: float = _RESUBSCRIBE_S,
    ) -> None:
        self.name = name
        self.capabilities = capabilities
        self.url = url
        self._token = token
        self._connect = connect or default_connect
        self.request_timeout_s = request_timeout_s
        self._backoff_s = backoff_s
        self._resubscribe_s = resubscribe_s
        self._socket: SocketLike | None = None
        self._pending: dict[int, asyncio.Future[Any]] = {}
        self._next_id = 0
        self._sink: Sink | None = None
        self._runner: asyncio.Task[None] | None = None
        self._dispatcher: asyncio.Task[None] | None = None
        self._events: asyncio.Queue[Event] = asyncio.Queue()
        self._symbols: set[str] = set()
        self.connected = asyncio.Event()
        self.connections = 0
        self.daemon_info: dict[str, Any] = {}

    def holds(self, account_id: str) -> bool:
        return DYDX_ACCOUNT.fullmatch(account_id) is not None

    # -- lifecycle ---------------------------------------------------------------------------

    async def start(self, sink: Sink) -> None:
        self._sink = sink
        loop = asyncio.get_running_loop()
        self._dispatcher = loop.create_task(self._dispatch())
        self._runner = loop.create_task(self._run())

    async def stop(self) -> None:
        tasks = [t for t in (self._runner, self._dispatcher) if t is not None]
        for task in tasks:
            task.cancel()
        for task in tasks:
            with contextlib.suppress(asyncio.CancelledError):
                await task
        self._runner = self._dispatcher = None
        socket, self._socket = self._socket, None
        if socket is not None:
            with contextlib.suppress(Exception):
                await socket.close()
        self._fail_pending("venue stopped")

    async def _run(self) -> None:
        attempt = 0
        while True:
            try:
                socket = await self._connect(self.url, self._token)
            except asyncio.CancelledError:
                raise
            except Exception as error:
                delay = self._backoff_s[min(attempt, len(self._backoff_s) - 1)]
                attempt += 1
                log.warning(
                    "%s daemon unreachable (%s); retrying in %.2fs", self.name, error, delay
                )
                await asyncio.sleep(delay)
                continue
            self._socket = socket
            loop = asyncio.get_running_loop()
            reader = loop.create_task(self._read(socket))
            subscriber: asyncio.Task[None] | None = None
            try:
                await self._handshake()
                attempt = 0
                self.connections += 1
                self.connected.set()
                subscriber = loop.create_task(self._resubscribe())
                await reader
            except asyncio.CancelledError:
                reader.cancel()
                raise
            except Exception as error:
                log.warning("%s daemon connection lost: %s", self.name, _describe(error))
            finally:
                for task in (reader, subscriber):
                    if task is None:
                        continue
                    task.cancel()
                    with contextlib.suppress(asyncio.CancelledError, Exception):
                        await task
                self.connected.clear()
                self._socket = None
                self._fail_pending("daemon connection lost")
                with contextlib.suppress(Exception):
                    await socket.close()
            delay = self._backoff_s[min(attempt, len(self._backoff_s) - 1)]
            attempt += 1
            await asyncio.sleep(delay)

    async def _handshake(self) -> None:
        info = await self._request("hello", {})
        self.daemon_info = info
        caps = VenueCapabilities.model_validate(info["capabilities"])
        if caps != self.capabilities:
            log.warning("%s daemon reports capabilities %s; using them", self.name, caps)
            self.capabilities = caps

    async def _resubscribe(self) -> None:
        """Subscribes every market again on a new connection, until the daemon has taken each."""
        waiting = sorted(self._symbols)
        said: set[str] = set()
        while waiting:
            refused = []
            for symbol in waiting:
                try:
                    await self._request("subscribe", {"symbol": symbol})
                except (VenueUnavailableError, VenueConfigError, RemoteError) as error:
                    refused.append(symbol)
                    if symbol not in said:
                        said.add(symbol)
                        log.warning("%s: no prices for %s: %s", self.name, symbol, error)
            waiting = refused
            if waiting:
                await asyncio.sleep(self._resubscribe_s)

    async def _read(self, socket: SocketLike) -> None:
        try:
            await self._read_messages(socket)
        finally:
            # Requests in flight cannot be answered any more; fail them now rather than at their
            # timeout so the engine starts its lookups straight away.
            self._fail_pending("daemon connection lost")

    async def _read_messages(self, socket: SocketLike) -> None:
        while True:
            raw = await socket.recv()
            try:
                message = json.loads(raw)
            except ValueError:
                log.warning("%s daemon sent unreadable data", self.name)
                continue
            if not isinstance(message, dict):
                continue
            if "id" in message and message["id"] is not None:
                future = self._pending.pop(message["id"], None)
                if future is not None and not future.done():
                    future.set_result(message)
            elif message.get("method") == "event":
                try:
                    event = _EVENT.validate_python(message.get("params"))
                except ValueError as error:
                    log.warning("%s daemon sent an invalid event: %s", self.name, error)
                    continue
                if isinstance(event, PriceUpdate) and event.venue != self.name:
                    event = event.model_copy(update={"venue": self.name})
                self._events.put_nowait(event)

    async def _dispatch(self) -> None:
        while True:
            event = await self._events.get()
            if self._sink is None:
                continue
            try:
                await self._sink(self.name, event)
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("%s: the engine failed to apply a venue event", self.name)

    def _fail_pending(self, reason: str) -> None:
        pending, self._pending = self._pending, {}
        for future in pending.values():
            if not future.done():
                future.set_exception(VenueUnavailableError(reason))

    async def _request(self, method: str, params: dict[str, Any]) -> Any:
        socket = self._socket
        if socket is None:
            raise VenueUnavailableError(f"{self.name} daemon is not connected")
        self._next_id += 1
        request_id = self._next_id
        future: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        self._pending[request_id] = future
        try:
            await socket.send(
                json.dumps({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params})
            )
            reply = await asyncio.wait_for(future, self.request_timeout_s)
        except TimeoutError:
            raise VenueUnavailableError(f"{self.name} daemon did not answer {method}") from None
        except VenueUnavailableError:
            raise
        except Exception as error:
            raise VenueUnavailableError(f"{method}: {_describe(error)}") from error
        finally:
            self._pending.pop(request_id, None)
        failure = reply.get("error")
        if failure is not None:
            code = int(failure.get("code", 0))
            message = str(failure.get("message", ""))
            if code == UNAVAILABLE:
                raise VenueUnavailableError(message)
            if code == CONFIG:
                raise VenueConfigError(message)
            raise RemoteError(code, message)
        return reply.get("result")

    async def call(self, method: str, params: dict[str, Any] | None = None) -> Any:
        """Calls any daemon method (e.g. ``keys.prepare``)."""
        return await self._request(method, params or {})

    # -- venue -------------------------------------------------------------------------------

    async def instrument(self, symbol: str) -> InstrumentSpec:
        spec = InstrumentSpec.model_validate(await self._request("instrument", {"symbol": symbol}))
        return spec.model_copy(update={"symbol": symbol})

    async def place(self, order: VenueOrder) -> list[Event]:
        return self._events_of(await self._request("place", {"order": _order(order)}))

    async def cancel(self, order: VenueOrder) -> list[Event]:
        return self._events_of(await self._request("cancel", {"order": _order(order)}))

    async def amend(self, order: VenueOrder) -> list[Event]:
        return self._events_of(await self._request("amend", {"order": _order(order)}))

    async def lookup(self, order: VenueOrder) -> OrderSnapshot | None:
        raw = await self._request("lookup", {"order": _order(order)})
        if raw is None:
            return None
        return OrderSnapshot(
            client_id=raw["client_id"],
            venue_order_id=raw["venue_order_id"],
            status=raw["status"],
            qty=float(raw["qty"]),
            price=None if raw["price"] is None else float(raw["price"]),
            trigger_price=None if raw["trigger_price"] is None else float(raw["trigger_price"]),
            fills=tuple(OrderFilled.model_validate(f) for f in raw["fills"]),
            triggered=bool(raw["triggered"]),
            reason=str(raw["reason"]),
        )

    async def subscribe(self, symbol: str) -> None:
        self._symbols.add(symbol)
        await self._request("subscribe", {"symbol": symbol})

    async def positions(self, account_id: str) -> list[PortfolioPosition]:
        self.require_account(account_id)
        raw = await self._request("positions", {"account_id": account_id})
        return [PortfolioPosition.model_validate({**p, "venue": self.name}) for p in raw]

    async def preview(self, request: PreviewRequest) -> ExecutionPreview:
        self.require_account(request.account_id)
        raw = await self._request("preview", {"request": dataclasses.asdict(request)})
        fields = {f.name for f in dataclasses.fields(ExecutionPreview)}
        values = {k: v for k, v in raw.items() if k in fields}
        values["notes"] = tuple(raw.get("notes", ()))
        return ExecutionPreview(**values)

    async def history(self, symbol: str, timeframe: str, limit: int) -> list[NormalizedBar]:
        raw = await self._request(
            "history", {"symbol": symbol, "timeframe": timeframe, "limit": limit}
        )
        return [NormalizedBar.model_validate({**b, "venue": self.name}) for b in raw]

    def _events_of(self, raw: list[Any]) -> list[Event]:
        events = []
        for item in raw:
            event = _EVENT.validate_python(item)
            if isinstance(event, PriceUpdate) and event.venue != self.name:
                event = event.model_copy(update={"venue": self.name})
            events.append(event)
        return events


def _order(order: VenueOrder) -> dict[str, Any]:
    return order.model_dump(mode="json")


def _describe(error: BaseException) -> str:
    return f"{type(error).__name__}: {error}"
