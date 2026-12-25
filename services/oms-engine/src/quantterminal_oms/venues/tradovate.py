"""Tradovate (CME futures) through its REST and websocket APIs.

Orders go through REST (``order/placeorder``, ``modifyorder``, ``cancelorder``) and carry a
compact form of the OMS client id as ``clOrdId``, which Tradovate keeps on the order, so a
lost response or a restart is resolved by looking the order up. Order, fill and fee updates
arrive on the user websocket after ``user/syncrequest``; quotes and history come from the
market data websocket.

Credentials are read from the environment by the server and held in memory only; the access
token is renewed 15 minutes before it expires (tokens live 80 minutes) and never logged.
Tradovate trades whole contracts.
"""

from __future__ import annotations

import asyncio
import contextlib
import dataclasses
import hashlib
import json
import logging
import math
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Literal, Protocol

import httpx

from quantterminal import NormalizedBar, PortfolioPosition, timeframe_duration_ms

from ..domain import (
    Event,
    InstrumentSpec,
    OrderAccepted,
    OrderCancelled,
    OrderFilled,
    OrderRejected,
    PriceUpdate,
    VenueCapabilities,
    VenueOrder,
)
from ..keys import Secret
from .base import (
    BookCache,
    BookLevel,
    ExecutionPreview,
    OrderBook,
    OrderSnapshot,
    PreviewRequest,
    Sink,
    Venue,
    VenueConfigError,
    VenueUnavailableError,
    preview_from_book,
)

log = logging.getLogger("quantterminal_oms.venues.tradovate")

Clock = Callable[[], int]
Environment = Literal["demo", "live"]
HOSTS: dict[str, tuple[str, str, str]] = {
    # REST, user websocket, market data websocket
    "demo": (
        "https://demo.tradovateapi.com/v1",
        "wss://demo.tradovateapi.com/v1/websocket",
        "wss://md-demo.tradovateapi.com/v1/websocket",
    ),
    "live": (
        "https://live.tradovateapi.com/v1",
        "wss://live.tradovateapi.com/v1/websocket",
        "wss://md.tradovateapi.com/v1/websocket",
    ),
}
UNKNOWN_MS = 60_000
"""How long a name that is no contract is not asked for again."""
_RETRY_LATER = frozenset({"TooLate", "AnotherCommandPending"})
_WORKING = frozenset({"PendingNew", "Working", "PendingReplace", "PendingCancel", "Suspended"})
_CHART_MINUTES = {
    "1m": 1,
    "2m": 2,
    "3m": 3,
    "5m": 5,
    "15m": 15,
    "30m": 30,
    "1h": 60,
    "2h": 120,
    "4h": 240,
}
_LIMITS = ("Limit", "StopLimit")
_STOPS = ("Stop", "StopLimit")
_RECONNECT_BACKOFF_S = (0.5, 1.0, 2.0, 5.0, 10.0, 30.0)


@dataclass(frozen=True)
class TradovateCredentials:
    name: str
    password: Secret
    app_id: str
    app_version: str
    cid: str
    sec: Secret
    device_id: str


class SocketLike(Protocol):
    async def send(self, message: str) -> None: ...
    async def recv(self) -> str | bytes: ...
    async def close(self) -> None: ...


Connect = Callable[[str], Awaitable[SocketLike]]


# websockets logs every frame at DEBUG, and the authorize frame carries the access token: the
# sockets log through this logger, which never goes below INFO whatever the app configures.
_FRAMES = logging.getLogger("quantterminal_oms.venues.tradovate.frames")
_FRAMES.setLevel(logging.INFO)


async def default_connect(url: str, **options: Any) -> SocketLike:
    from websockets.asyncio.client import connect

    return await connect(url, max_size=8 * 1024 * 1024, logger=_FRAMES, **options)


def tradovate_client_id(client_id: str) -> str:
    """A ``clOrdId`` for an OMS client id (alphanumeric, 32 characters)."""
    return "qt" + hashlib.sha256(client_id.encode()).hexdigest()[:30]


class TradovateError(Exception):
    """Tradovate answered a request with an error."""


class TradovateSocket:
    """One Tradovate websocket: frames, authorization, heartbeats, requests and events.

    Frames are ``o`` (open), ``h`` (server heartbeat), ``a[...]`` (messages) and ``c[...]``
    (close). Requests are ``endpoint\\nid\\nquery\\nbody`` and answered by ``{"i", "s", "d"}``;
    events are ``{"e": ..., "d": ...}``. The client sends ``[]`` every 2.5 seconds.
    """

    def __init__(
        self,
        name: str,
        url: str,
        token: Callable[[], str],
        on_event: Callable[[dict[str, Any]], None],
        connect: Connect,
        on_open: Callable[[TradovateSocket], Awaitable[None]] | None = None,
        heartbeat_s: float = 2.5,
        request_timeout_s: float = 10.0,
    ) -> None:
        self.name = name
        self.url = url
        self._token = token
        self._on_event = on_event
        self._connect = connect
        self._on_open = on_open
        self.heartbeat_s = heartbeat_s
        self.request_timeout_s = request_timeout_s
        self._ws: SocketLike | None = None
        self._next_id = 1
        self._pending: dict[int, asyncio.Future[Any]] = {}
        self.ready = asyncio.Event()
        self.connections = 0

    async def run(self) -> None:
        failures = 0
        while True:
            try:
                try:
                    await self._session()
                finally:
                    await self._closed()
                failures = 0
            except asyncio.CancelledError:
                raise
            except Exception as error:
                delay = _RECONNECT_BACKOFF_S[min(failures, len(_RECONNECT_BACKOFF_S) - 1)]
                failures += 1
                log.warning(
                    "%s socket: %s; reconnecting in %.1fs", self.name, type(error).__name__, delay
                )
                await asyncio.sleep(delay)

    async def _closed(self) -> None:
        """The connection is over: nobody waits on it any longer."""
        self.ready.clear()
        ws, self._ws = self._ws, None
        for future in self._pending.values():
            if not future.done():
                future.set_exception(ConnectionError(f"{self.name} socket closed"))
        self._pending.clear()
        if ws is not None:
            with contextlib.suppress(Exception):
                await ws.close()

    async def _session(self) -> None:
        ws = await self._connect(self.url)
        self._ws = ws
        opened = await ws.recv()
        if not str(opened).startswith("o"):
            raise ConnectionError(f"{self.name} socket did not open: {str(opened)[:40]}")
        reader = asyncio.ensure_future(self._read(ws))
        beater = asyncio.ensure_future(self._beat(ws))
        try:
            answer = await self._request(ws, "authorize", raw=self._token())
            del answer
            self.connections += 1
            if self._on_open is not None:
                await self._on_open(self)
            self.ready.set()
            done, _ = await asyncio.wait({reader, beater}, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
            raise ConnectionError(f"{self.name} socket ended")
        finally:
            for task in (reader, beater):
                task.cancel()
            await asyncio.gather(reader, beater, return_exceptions=True)

    async def _beat(self, ws: SocketLike) -> None:
        while True:
            await asyncio.sleep(self.heartbeat_s)
            await ws.send("[]")

    async def _read(self, ws: SocketLike) -> None:
        while True:
            frame = await ws.recv()
            text = frame.decode() if isinstance(frame, bytes) else frame
            kind, payload = text[:1], text[1:]
            if kind == "c":
                raise ConnectionError(f"{self.name} socket closed by server: {payload[:80]}")
            if kind != "a":
                continue  # "o" again or "h"
            for message in json.loads(payload):
                if "i" in message and message["i"] in self._pending:
                    future = self._pending.pop(message["i"])
                    if not future.done():
                        future.set_result(message)
                elif "e" in message:
                    try:
                        self._on_event(message)
                    except Exception:
                        log.exception("%s socket: event not handled", self.name)

    async def _request(
        self,
        ws: SocketLike,
        endpoint: str,
        body: Any = None,
        query: str = "",
        raw: str | None = None,
    ) -> Any:
        request_id = self._next_id
        self._next_id += 1
        future: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        self._pending[request_id] = future
        text = raw if raw is not None else ("" if body is None else json.dumps(body))
        await ws.send(f"{endpoint}\n{request_id}\n{query}\n{text}")
        try:
            message = await asyncio.wait_for(future, self.request_timeout_s)
        finally:
            self._pending.pop(request_id, None)
        if message.get("s") != 200:
            raise TradovateError(f"{endpoint}: {message.get('s')} {message.get('d')}")
        return message.get("d")

    async def request(self, endpoint: str, body: Any = None, query: str = "") -> Any:
        ws = self._ws
        if ws is None:
            raise ConnectionError(f"{self.name} socket is not connected")
        return await self._request(ws, endpoint, body, query)


class TradovateVenue(Venue):
    def __init__(
        self,
        credentials: TradovateCredentials,
        *,
        account: str,
        clock: Clock,
        environment: Environment = "demo",
        name: str = "tradovate",
        http: httpx.AsyncClient | None = None,
        connect: Connect = default_connect,
        streams: bool = True,
        fee_per_contract: float = 0.0,
        fee_wait_s: float = 2.0,
        heartbeat_s: float = 2.5,
        renew_before_s: float = 900.0,
        renew_floor_s: float = 30.0,
    ) -> None:
        """``account`` is the Tradovate account name (``DEMO123456``), which is also the OMS
        account id. ``fee_per_contract`` is used for previews only; fills carry the fees
        Tradovate reports."""
        self.credentials = credentials
        self.account_id = account
        self.clock = clock
        self.name = name
        self.environment = environment
        rest, user_ws, md_ws = HOSTS[environment]
        self.http = http or httpx.AsyncClient(base_url=rest, timeout=10.0)
        self._connect = connect
        self._user_url, self._md_url = user_ws, md_ws
        self.streams = streams
        self.fee_per_contract = fee_per_contract
        self.fee_wait_s = fee_wait_s
        self.heartbeat_s = heartbeat_s
        self.renew_before_s = renew_before_s
        self.renew_floor_s = renew_floor_s  # never renew more often (15 renewals an hour at most)
        self.capabilities = VenueCapabilities(
            native_stop=True,
            native_stop_limit=True,
            amend=True,
            amend_stops=True,
            reduce_only=False,
            reserves_balance=False,
        )
        self._token: str | None = None
        self._md_token: str | None = None
        self._user_id: int | None = None
        self._expires_ms = 0
        self._account_num: int | None = None
        self._auth_lock = asyncio.Lock()
        self._sink: Sink | None = None
        self._queue: asyncio.Queue[Event] = asyncio.Queue()
        self._tasks: set[asyncio.Task[None]] = set()
        self.user_socket: TradovateSocket | None = None
        self.md_socket: TradovateSocket | None = None
        self._contracts: dict[str, dict[str, Any]] = {}  # symbol -> contract + product
        self._symbol_of: dict[int, str] = {}
        self._client_of: dict[str, str] = {}  # clOrdId -> OMS client id
        self._order_client: dict[int, str] = {}  # Tradovate order id -> OMS client id
        self._order_of: dict[str, int] = {}  # OMS client id -> Tradovate order id
        self._accepted: set[tuple[str, int]] = set()
        self._ended: set[str] = set()
        self._rejections: dict[int, str] = {}
        self._fees: dict[int, float] = {}
        self._held: dict[int, asyncio.Task[None]] = {}
        self._held_fills: dict[int, dict[str, Any]] = {}
        self._reported: set[int] = set()
        self._books = BookCache(clock)
        self._last: dict[str, float] = {}
        self._wanted: set[str] = set()
        """Symbols whose quotes somebody needs."""
        self._subscribed: set[str] = set()
        """Those the present socket sends."""
        self._refused: dict[str, tuple[int, str]] = {}
        """Names that are no contract: until when they are not looked up again, and why."""
        self._charts: dict[int, asyncio.Queue[dict[str, Any]]] = {}

    # -- authentication ---------------------------------------------------------------------------

    async def _authenticate(self) -> None:
        c = self.credentials
        body: dict[str, Any] = {
            "name": c.name,
            "password": c.password.reveal(),
            "appId": c.app_id,
            "appVersion": c.app_version,
            "cid": c.cid,
            "sec": c.sec.reveal(),
            "deviceId": c.device_id,
        }
        for _ in range(4):
            answer = await self._post_unauthenticated("auth/accesstokenrequest", body)
            if answer.get("p-captcha"):
                raise VenueConfigError(
                    "Tradovate asks for a captcha: sign in to the Tradovate app, then retry later"
                )
            if "p-ticket" in answer:
                wait = float(answer.get("p-time") or 1)
                log.warning("%s: sign-in throttled; retrying in %.0fs", self.name, wait)
                await asyncio.sleep(wait)
                body["p-ticket"] = answer["p-ticket"]
                continue
            if answer.get("errorText") or not answer.get("accessToken"):
                raise VenueConfigError(f"Tradovate refused the sign-in: {answer.get('errorText')}")
            self._accept_token(answer)
            return
        raise VenueUnavailableError("Tradovate kept throttling the sign-in")

    async def _post_unauthenticated(self, path: str, body: dict[str, Any]) -> dict[str, Any]:
        try:
            response = await self.http.post(path, json=body)
        except httpx.HTTPError as error:
            raise VenueUnavailableError(f"{self.name}: {type(error).__name__}") from error
        if response.status_code >= 500:
            raise VenueUnavailableError(f"{self.name}: HTTP {response.status_code}")
        return dict(response.json())

    def _accept_token(self, answer: dict[str, Any]) -> None:
        self._token = str(answer["accessToken"])
        self._md_token = str(answer.get("mdAccessToken") or self._md_token or self._token)
        self._user_id = int(answer.get("userId") or self._user_id or 0)
        self._expires_ms = _epoch_ms(str(answer["expirationTime"]))

    async def _renew_forever(self) -> None:
        while True:
            wait_s = (self._expires_ms - self.renew_before_s * 1000 - self.clock()) / 1000
            await asyncio.sleep(max(wait_s, self.renew_floor_s))
            try:
                answer = await self._rest("GET", "auth/renewaccesstoken")
                if answer.get("errorText") or not answer.get("accessToken"):
                    raise VenueConfigError(str(answer.get("errorText")))
                self._accept_token(answer)
            except (VenueConfigError, VenueUnavailableError) as error:
                log.warning("%s: token renewal failed (%s); signing in again", self.name, error)
                async with self._auth_lock:
                    await self._authenticate()

    async def _rest(
        self, method: str, path: str, body: Any = None, params: dict[str, Any] | None = None
    ) -> Any:
        for attempt in (1, 2):
            if self._token is None:
                async with self._auth_lock:
                    if self._token is None:
                        await self._authenticate()
            headers = {"Authorization": f"Bearer {self._token}"}
            try:
                response = await self.http.request(
                    method, path, json=body, params=params, headers=headers
                )
            except httpx.HTTPError as error:
                raise VenueUnavailableError(f"{self.name}: {type(error).__name__}") from error
            if response.status_code == 401 and attempt == 1:
                self._token = None  # expired or revoked: sign in again once
                continue
            if response.status_code == 429 or response.status_code >= 500:
                raise VenueUnavailableError(f"{self.name}: HTTP {response.status_code}")
            if response.status_code >= 400:
                raise VenueConfigError(f"{self.name} {path}: {response.text[:200]}")
            return response.json() if response.content else None
        raise VenueUnavailableError(f"{self.name}: not authorized")

    # -- lifecycle --------------------------------------------------------------------------------

    async def start(self, sink: Sink) -> None:
        self._sink = sink
        async with self._auth_lock:
            if self._token is None:
                await self._authenticate()
        await self._account()
        self._spawn(self._pump())
        self._spawn(self._renew_forever())
        if self.streams:
            self.user_socket = TradovateSocket(
                f"{self.name} user",
                self._user_url,
                lambda: self._token or "",
                self._on_user_event,
                self._connect,
                on_open=self._sync,
                heartbeat_s=self.heartbeat_s,
            )
            self.md_socket = TradovateSocket(
                f"{self.name} market data",
                self._md_url,
                lambda: self._md_token or "",
                self._on_md_event,
                self._connect,
                on_open=self._resubscribe,
                heartbeat_s=self.heartbeat_s,
            )
            self._spawn(self.user_socket.run())
            self._spawn(self.md_socket.run())

    async def stop(self) -> None:
        for task in [*self._tasks, *self._held.values()]:
            task.cancel()
        await asyncio.gather(*self._tasks, *self._held.values(), return_exceptions=True)
        self._tasks.clear()
        self._held.clear()
        self._sink = None
        await self.http.aclose()

    def _spawn(self, work: Awaitable[None]) -> None:
        task: asyncio.Task[None] = asyncio.ensure_future(work)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _pump(self) -> None:
        while True:
            event = await self._queue.get()
            if self._sink is not None:
                try:
                    await self._sink(self.name, event)
                except Exception:
                    log.exception("%s: event %s not delivered", self.name, type(event).__name__)

    async def _sync(self, socket: TradovateSocket) -> None:
        snapshot = await socket.request("user/syncrequest", {"users": [self._user_id]})
        for order in (snapshot or {}).get("orders", []):
            client_id = self._client_of.get(str(order.get("clOrdId") or ""))
            if client_id is not None:
                self._track(client_id, int(order["id"]))

    async def _resubscribe(self, socket: TradovateSocket) -> None:
        self._books.clear()  # quotes from before the connection was lost
        self._subscribed.clear()
        asked: set[str] = set()
        while missing := self._wanted - asked:  # it can grow while this asks
            symbol = min(missing)
            asked.add(symbol)
            await self._quote(socket, symbol)

    async def _quote(self, socket: TradovateSocket, symbol: str) -> None:
        """Subscribes to a symbol's quotes. A refusal concerns this symbol only; it is asked for
        again with the next connection, or when somebody needs it again."""
        try:
            await socket.request("md/subscribeQuote", {"symbol": symbol})
        except TradovateError as error:
            log.warning("%s: quote subscription for %s failed: %s", self.name, symbol, error)
        else:
            self._subscribed.add(symbol)

    # -- account and contracts --------------------------------------------------------------------

    def holds(self, account_id: str) -> bool:
        return account_id == self.account_id

    async def _account(self) -> int:
        if self._account_num is None:
            accounts = await self._rest("GET", "account/list")
            found = [a for a in accounts if a.get("name") == self.account_id]
            if not found:
                raise VenueConfigError(f"Tradovate has no account named {self.account_id}")
            self._account_num = int(found[0]["id"])
        return self._account_num

    async def _contract(self, symbol: str) -> dict[str, Any]:
        if symbol in self._contracts:
            return self._contracts[symbol]
        until, reason = self._refused.get(symbol, (0, ""))
        if self.clock() < until:
            raise VenueConfigError(reason)
        try:
            contract = await self._rest("GET", "contract/find", params={"name": symbol})
        except VenueConfigError:
            contract = None  # 404 for a name Tradovate does not know
        if not contract or "id" not in contract:
            raise self._refuse(symbol, f"Tradovate does not list {symbol}")
        if contract["name"] != symbol:
            # One contract goes by one name here: prices and positions are matched by it.
            raise self._refuse(symbol, f"{symbol} is called {contract['name']} at Tradovate")
        maturity = await self._rest(
            "GET", "contractMaturity/item", params={"id": contract["contractMaturityId"]}
        )
        product = await self._rest("GET", "product/item", params={"id": maturity["productId"]})
        info: dict[str, Any] = {
            "id": int(contract["id"]),
            "name": str(contract["name"]),
            "tick": float(product["tickSize"]),
            "point_value": float(product["valuePerPoint"]),
        }
        self._contracts[symbol] = info
        self._symbol_of[int(contract["id"])] = symbol
        return info

    def _refuse(self, symbol: str, reason: str) -> VenueConfigError:
        now = self.clock()
        self._refused = {name: kept for name, kept in self._refused.items() if kept[0] > now}
        self._refused[symbol] = (now + UNKNOWN_MS, reason)
        return VenueConfigError(reason)

    async def instrument(self, symbol: str) -> InstrumentSpec:
        info = await self._contract(symbol)
        return InstrumentSpec(symbol=symbol, tick_size=info["tick"], lot_size=1.0, min_qty=1.0)

    async def subscribe(self, symbol: str) -> None:
        await self._contract(symbol)
        self._wanted.add(symbol)
        socket = self.md_socket
        if symbol not in self._subscribed and socket is not None and socket.ready.is_set():
            try:
                await self._quote(socket, symbol)
            except (ConnectionError, TimeoutError) as error:
                log.warning("%s: quote subscription for %s failed: %s", self.name, symbol, error)

    # -- events -----------------------------------------------------------------------------------

    def _put(self, event: Event) -> None:
        self._queue.put_nowait(event)

    def _track(self, client_id: str, order_id: int) -> None:
        self._order_of[client_id] = order_id
        self._order_client[order_id] = client_id

    def _remember(self, order: VenueOrder) -> str:
        cid = tradovate_client_id(order.client_id)
        self._client_of[cid] = order.client_id
        return cid

    def _on_user_event(self, message: dict[str, Any]) -> None:
        if message.get("e") != "props":
            return
        data = message.get("d") or {}
        entity, kind = data.get("entity") or {}, data.get("entityType")
        if kind == "order":
            self._on_order(entity)
        elif kind == "executionReport":
            text = entity.get("text") or entity.get("rejectReason")
            if entity.get("execType") == "Rejected" and text:
                self._rejections[int(entity["orderId"])] = str(text)
        elif kind == "fill":
            self._on_fill(entity)
        elif kind == "fillFee":
            self._on_fee(entity)

    def _on_order(self, entity: dict[str, Any]) -> None:
        order_id = int(entity["id"])
        client_id = self._client_of.get(str(entity.get("clOrdId") or ""))
        client_id = client_id or self._order_client.get(order_id)
        if client_id is None:
            return
        self._track(client_id, order_id)
        now = self.clock()
        status = entity.get("ordStatus")
        if status == "Working" and (client_id, order_id) not in self._accepted:
            self._accepted.add((client_id, order_id))
            self._put(OrderAccepted(ts=now, client_id=client_id, venue_order_id=str(order_id)))
        elif status in ("Canceled", "Expired") and client_id not in self._ended:
            self._ended.add(client_id)
            self._put(OrderCancelled(ts=now, client_id=client_id, reason=str(status)))
        elif status == "Rejected" and client_id not in self._ended:
            self._ended.add(client_id)
            reason = self._rejections.get(order_id, "rejected by Tradovate")
            self._put(OrderRejected(ts=now, client_id=client_id, reason=reason))

    def _on_fill(self, fill: dict[str, Any]) -> None:
        fill_id = int(fill["id"])
        if not fill.get("active", True) or fill_id in self._reported or fill_id in self._held:
            return
        if self._order_client.get(int(fill["orderId"])) is None:
            return
        if fill_id in self._fees:
            self._report(fill, self._fees.pop(fill_id))
            return

        async def report_without_fees() -> None:
            await asyncio.sleep(self.fee_wait_s)
            self._held.pop(fill_id, None)
            log.warning("%s: no fees reported for fill %s; reported without", self.name, fill_id)
            self._report(fill, 0.0)

        self._held_fills[fill_id] = fill
        self._held[fill_id] = asyncio.ensure_future(report_without_fees())

    def _on_fee(self, fee: dict[str, Any]) -> None:
        fill_id, amount = int(fee["id"]), _fees_of(fee)
        held = self._held.pop(fill_id, None)
        if held is None:
            self._fees[fill_id] = amount
            return
        held.cancel()
        self._report(self._held_fills.pop(fill_id), amount)

    def _report(self, fill: dict[str, Any], fee: float) -> None:
        fill_id = int(fill["id"])
        self._held_fills.pop(fill_id, None)
        if fill_id in self._reported:
            return
        self._reported.add(fill_id)
        client_id = self._order_client.get(int(fill["orderId"]))
        if client_id is not None:
            self._put(self._fill_event(client_id, fill, fee))

    def _fill_event(self, client_id: str, fill: dict[str, Any], fee: float) -> OrderFilled:
        return OrderFilled(
            ts=_epoch_ms(str(fill["timestamp"])),
            client_id=client_id,
            trade_id=str(fill["id"]),
            qty=float(fill["qty"]),
            price=float(fill["price"]),
            fee=fee,
            liquidity="TAKER",  # Tradovate does not report the liquidity side of a fill
        )

    def _on_md_event(self, message: dict[str, Any]) -> None:
        data = message.get("d") or {}
        if message.get("e") == "chart":
            # Buffered by chart id: bars can arrive in the frame that answers md/getChart.
            for chart in data.get("charts", []):
                self._charts.setdefault(int(chart.get("id", -1)), asyncio.Queue()).put_nowait(chart)
            return
        if message.get("e") != "md":
            return
        for quote in data.get("quotes", []):
            symbol = self._symbol_of.get(int(quote.get("contractId", -1)))
            if symbol is None:
                continue
            entries = quote.get("entries") or {}
            bid, offer, trade = entries.get("Bid"), entries.get("Offer"), entries.get("Trade")
            if bid and offer:
                book = OrderBook(
                    bids=(BookLevel(float(bid["price"]), float(bid.get("size") or 0)),),
                    asks=(BookLevel(float(offer["price"]), float(offer.get("size") or 0)),),
                    ts=_epoch_ms(str(quote["timestamp"])),
                )
                self._books.put(symbol, book)
            if trade and self._last.get(symbol) != float(trade["price"]):
                price = float(trade["price"])
                self._last[symbol] = price
                ts = _epoch_ms(str(quote["timestamp"]))
                self._put(PriceUpdate(ts=ts, venue=self.name, symbol=symbol, price=price))

    # -- requests ---------------------------------------------------------------------------------

    def _check(self, order: VenueOrder) -> int:
        self.require_account(order.account_id)
        contracts = round(order.qty)
        if contracts < 1 or abs(contracts - order.qty) > 1e-9:
            raise VenueConfigError(f"Tradovate trades whole contracts, not {order.qty}")
        return contracts

    def _terms(self, order: VenueOrder, contracts: int) -> dict[str, Any]:
        terms: dict[str, Any] = {
            "orderQty": contracts,
            "timeInForce": "Day" if order.type == "MARKET" else "GTC",
            "isAutomated": True,
        }
        match order.type:
            case "LIMIT":
                terms |= {"orderType": "Limit", "price": order.price}
            case "MARKET":
                terms |= {"orderType": "Market"}
            case "STOP_MARKET":
                terms |= {"orderType": "Stop", "stopPrice": order.trigger_price}
            case "STOP_LIMIT":
                terms |= {
                    "orderType": "StopLimit",
                    "price": order.price,
                    "stopPrice": order.trigger_price,
                }
        return terms

    async def place(self, order: VenueOrder) -> list[Event]:
        now = self.clock()
        try:
            contracts = self._check(order)
        except VenueConfigError as error:
            return [OrderRejected(ts=now, client_id=order.client_id, reason=str(error))]
        info = await self._contract(order.symbol)
        body = {
            "accountSpec": self.account_id,
            "accountId": await self._account(),
            "action": "Buy" if order.side == "BUY" else "Sell",
            "symbol": info["name"],
            "clOrdId": self._remember(order),
            **self._terms(order, contracts),
        }
        self._ended.discard(order.client_id)
        answer = await self._rest("POST", "order/placeorder", body)
        if answer.get("orderId") is None:
            reason = _failure(answer)
            if answer.get("failureReason") in _RETRY_LATER:
                raise VenueUnavailableError(f"order {order.client_id}: {reason}")
            self._ended.add(order.client_id)
            return [OrderRejected(ts=now, client_id=order.client_id, reason=reason)]
        order_id = int(answer["orderId"])
        self._track(order.client_id, order_id)
        return [OrderAccepted(ts=now, client_id=order.client_id, venue_order_id=str(order_id))]

    async def _order_id(self, order: VenueOrder) -> int:
        order_id = self._order_of.get(order.client_id)
        if order_id is None and order.venue_order_id:
            order_id = int(order.venue_order_id)
        if order_id is None:
            found = await self._find(order)
            if found is None:
                raise VenueUnavailableError(f"{order.client_id} is unknown at Tradovate")
            order_id = int(found["id"])
        self._track(order.client_id, order_id)
        return order_id

    async def amend(self, order: VenueOrder) -> list[Event]:
        contracts = self._check(order)
        order_id = await self._order_id(order)
        body = {"orderId": order_id, **self._terms(order, contracts)}
        answer = await self._rest("POST", "order/modifyorder", body)
        reason = answer.get("failureReason")
        if reason in (None, "Success"):
            # Accepted for processing; the audit compares the terms with Tradovate's.
            return [
                OrderAccepted(
                    ts=self.clock(), client_id=order.client_id, venue_order_id=str(order_id)
                )
            ]
        if reason in _RETRY_LATER:
            raise VenueUnavailableError(f"change to {order.client_id}: {_failure(answer)}")
        return await self._withdraw(order, order_id, _failure(answer))

    async def _withdraw(self, order: VenueOrder, order_id: int, reason: str) -> list[Event]:
        """A change was refused: cancel the order so the venue matches a rejected slot.

        Tradovate leaves an order working on its old terms when a change is refused; reporting
        a rejection while it rests would let the bracket place the slot again next to it.
        """
        ended = order.client_id in self._ended
        self._ended.add(order.client_id)
        answer = await self._rest(
            "POST", "order/cancelorder", {"orderId": order_id, "isAutomated": True}
        )
        if answer.get("failureReason") not in (None, "Success"):
            if not ended:
                self._ended.discard(order.client_id)
            raise VenueUnavailableError(
                f"change refused ({reason}); cancel not confirmed: {_failure(answer)}"
            )
        return [OrderRejected(ts=self.clock(), client_id=order.client_id, reason=reason)]

    async def cancel(self, order: VenueOrder) -> list[Event]:
        order_id = await self._order_id(order)
        ended = order.client_id in self._ended
        self._ended.add(order.client_id)
        answer = await self._rest(
            "POST", "order/cancelorder", {"orderId": order_id, "isAutomated": True}
        )
        if answer.get("failureReason") not in (None, "Success"):
            if not ended:
                self._ended.discard(order.client_id)
            raise VenueUnavailableError(f"cancel not confirmed: {_failure(answer)}")
        return [OrderCancelled(ts=self.clock(), client_id=order.client_id, reason="cancelled")]

    async def _find(self, order: VenueOrder) -> dict[str, Any] | None:
        cid = self._remember(order)
        orders = await self._rest("GET", "order/deps", params={"masterid": await self._account()})
        mine = [o for o in orders or [] if o.get("clOrdId") == cid]
        return max(mine, key=lambda o: int(o["id"])) if mine else None

    async def lookup(self, order: VenueOrder) -> OrderSnapshot | None:
        found = await self._find(order)
        if found is None:
            return None
        order_id = int(found["id"])
        self._track(order.client_id, order_id)
        versions = await self._rest("GET", "orderVersion/deps", params={"masterid": order_id})
        version = max(versions, key=lambda v: int(v["id"])) if versions else {}
        raw_fills = await self._rest("GET", "fill/deps", params={"masterid": order_id})
        fills_data = [f for f in raw_fills or [] if f.get("active", True)]
        fees: dict[int, float] = {}
        if fills_data:
            ids = ",".join(str(f["id"]) for f in fills_data)
            for fee in await self._rest("GET", "fillFee/items", params={"ids": ids}) or []:
                fees[int(fee["id"])] = _fees_of(fee)
        fills = tuple(
            self._fill_event(order.client_id, f, fees.get(int(f["id"]), 0.0)) for f in fills_data
        )
        qty = float(version.get("orderQty") or order.qty)
        filled = sum(f.qty for f in fills)
        status = str(found.get("ordStatus"))
        if status == "Filled" or (status == "Completed" and filled >= qty):
            snapshot_status = "FILLED"
        elif status in _WORKING:
            snapshot_status = "OPEN"
        elif status == "Rejected":
            snapshot_status = "REJECTED"
        else:
            snapshot_status = "CANCELLED"
        kind = version.get("orderType")
        return OrderSnapshot(
            client_id=order.client_id,
            venue_order_id=str(order_id),
            status=snapshot_status,  # type: ignore[arg-type]
            qty=qty,
            price=_float(version.get("price")) if kind in _LIMITS else None,
            trigger_price=_float(version.get("stopPrice"))
            if kind in ("Stop", "StopLimit")
            else None,
            fills=fills,
            triggered=bool(fills) and kind in _STOPS,
            reason=self._rejections.get(order_id, status) if snapshot_status != "OPEN" else "",
        )

    # -- account and market -----------------------------------------------------------------------

    async def positions(self, account_id: str) -> list[PortfolioPosition]:
        if account_id != self.account_id:
            return []
        rows = await self._rest("GET", "position/deps", params={"masterid": await self._account()})
        out = []
        for p in rows or []:
            net = float(p.get("netPos") or 0)
            if not net:
                continue
            symbol = self._symbol_of.get(int(p["contractId"]))
            if symbol is None:
                contract = await self._rest("GET", "contract/item", params={"id": p["contractId"]})
                symbol = str(contract["name"])
            info = await self._contract(symbol)
            point = info["point_value"]
            entry = float(p.get("netPrice") or 0.0)
            book = self._books.latest(symbol)
            mark = self._last.get(symbol) or (book.mid if book else entry)
            out.append(
                PortfolioPosition(
                    position_id=f"{account_id}:{self.name}:{symbol}",
                    account_id=account_id,
                    venue=self.name,
                    asset_class="FUTURES",
                    symbol=symbol,
                    net_qty=net,
                    avg_entry=entry,
                    mark_price=mark,
                    unrealized_pnl=(mark - entry) * net * point,
                    realized_pnl=_realized(p) * point,
                    # Tradovate reports margin for the account (marginSnapshot), not per position.
                    margin_used=0.0,
                    delta_exposure=net * mark * point,
                    beta_benchmark=1.0,
                )
            )
        return out

    async def preview(self, request: PreviewRequest) -> ExecutionPreview:
        self.require_account(request.account_id)
        info = await self._contract(request.symbol)
        await self.subscribe(request.symbol)
        # Quotes come when they change, so the last one stands as long as the connection does.
        book = self._books.latest(request.symbol)
        if book is None or self.md_socket is None or not self.md_socket.ready.is_set():
            raise VenueUnavailableError(f"{self.name}: no quote for {request.symbol} yet")
        preview = preview_from_book(self.name, request, book, 0.0)
        fee = preview.fillable_qty * self.fee_per_contract
        notional = preview.fillable_qty * preview.expected_avg_price * info["point_value"]
        notes = (*preview.notes, "top of book only", "commission from configuration", "no gas")
        return dataclasses.replace(
            preview, fee=fee, fee_rate=fee / notional if notional else 0.0, notes=notes
        )

    async def history(self, symbol: str, timeframe: str, limit: int) -> list[NormalizedBar]:
        duration = timeframe_duration_ms(timeframe)
        socket = self.md_socket
        if duration is None or socket is None or timeframe not in (*_CHART_MINUTES, "1d"):
            return []
        info = await self._contract(symbol)
        await asyncio.wait_for(socket.ready.wait(), socket.request_timeout_s)
        description = (
            {"underlyingType": "DailyBar", "elementSize": 1}
            if timeframe == "1d"
            else {"underlyingType": "MinuteBar", "elementSize": _CHART_MINUTES[timeframe]}
        )
        answer = await socket.request(
            "md/getChart",
            {
                "symbol": info["name"],
                "chartDescription": {
                    **description,
                    "elementSizeUnit": "UnderlyingUnits",
                    "withHistogram": False,
                },
                "timeRange": {"asMuchAsElements": limit + 1},
            },
        )
        chart_id, live_id = int(answer["historicalId"]), int(answer.get("realtimeId") or -1)
        queue = self._charts.setdefault(chart_id, asyncio.Queue())
        rows: list[dict[str, Any]] = []
        try:
            while True:
                chart = await asyncio.wait_for(queue.get(), socket.request_timeout_s)
                rows.extend(chart.get("bars", []))
                if chart.get("eoh"):
                    break
        finally:
            self._charts.pop(chart_id, None)
            self._charts.pop(live_id, None)
            with contextlib.suppress(ConnectionError, TimeoutError, TradovateError):
                await socket.request("md/cancelChart", {"subscriptionId": chart_id})
        now = self.clock()
        bars = []
        for row in sorted(rows, key=lambda r: str(r["timestamp"])):
            ts = _epoch_ms(str(row["timestamp"]))
            if ts + duration > now:
                continue
            volume = float(row.get("upVolume", 0)) + float(row.get("downVolume", 0))
            high, low, close = float(row["high"]), float(row["low"]), float(row["close"])
            bars.append(
                NormalizedBar.model_validate(
                    {
                        "symbol": symbol,
                        "venue": self.name,
                        "asset_class": "FUTURES",
                        "timeframe": timeframe,
                        "ts_open": ts,
                        "open": float(row["open"]),
                        "high": high,
                        "low": low,
                        "close": close,
                        "volume": volume,
                        "quote_volume": volume * (high + low + close) / 3 * info["point_value"],
                        "trades_count": 0,  # Tradovate charts count ticks, not trades
                    }
                )
            )
        return bars[-limit:]


def _failure(answer: dict[str, Any]) -> str:
    reason, text = answer.get("failureReason"), answer.get("failureText")
    return ": ".join(str(x) for x in (reason, text) if x) or "refused"


def _fees_of(fee: dict[str, Any]) -> float:
    """Sum of a FillFee's charges (commission, exchange, clearing, NFA, brokerage, routing)."""
    return sum(
        float(v)
        for k, v in fee.items()
        if (k == "commission" or k.endswith("Fee")) and isinstance(v, int | float)
    )


def _realized(p: dict[str, Any]) -> float:
    """Realized points of a position: matched buys and sells, counting yesterday's position."""
    bought, sold = float(p.get("bought") or 0), float(p.get("sold") or 0)
    bought_value, sold_value = float(p.get("boughtValue") or 0), float(p.get("soldValue") or 0)
    prev, prev_price = float(p.get("prevPos") or 0), float(p.get("prevPrice") or 0)
    if prev > 0:
        bought, bought_value = bought + prev, bought_value + prev * prev_price
    elif prev < 0:
        sold, sold_value = sold - prev, sold_value - prev * prev_price
    matched = min(bought, sold)
    if matched <= 0:
        return 0.0
    return (sold_value / sold - bought_value / bought) * matched


def _float(value: Any) -> float | None:
    if value is None:
        return None
    number = float(value)
    return number if math.isfinite(number) else None


def _epoch_ms(stamp: str) -> int:
    return int(datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp() * 1000)
