"""Live prices for paper venues: trades and order books of the keyless Binance spot and
Hyperliquid feeds, so a paper order fills at the price the chart shows and its stop works while
no browser is open.

A paper venue configured with ``live = true`` takes any market of the two exchanges. Its symbols
say which one (:func:`market_of`):

* ``BTC-USDT`` (or ``BTCUSDT``) is the Binance spot pair ``BTCUSDT``;
* ``BTC-PERP`` and ``xyz:SP500-PERP`` are the Hyperliquid perps ``BTC`` and ``xyz:SP500``.

Tick and lot sizes come from the exchange unless the configuration names the instrument; a name
that is not in the exchange's list of markets is refused without a request of its own. Only
the markets that are needed are streamed: those with a working bracket, a resting order or an
open position, and for :data:`HOLD_S` those somebody asked about (a preview, a new order). With
none of them the OMS opens no connection.

A connection carries ``<symbol>@aggTrade`` and ``<symbol>@depth20@100ms``
(Binance) or ``trades`` and the fast ``l2Book`` (Hyperliquid); markets are added and dropped on
the open socket, and Binance gets another connection when one is full. Markets with orders or
positions come before those somebody only asked about. Trades that arrive together are matched
together. When a connection ends, the books it carried are dropped, so a market order waits for
the next one instead of filling at an old price; trades made meanwhile are not replayed.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import random
import re
import time
from collections import defaultdict
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from decimal import Decimal
from typing import Any, Literal

from fastapi import APIRouter
from websockets.asyncio.client import ClientConnection, connect
from websockets.exceptions import ConnectionClosed, WebSocketException

from quantterminal import NormalizedBar
from quantterminal import live as lv

from .auth import AdminOnly
from .domain import InstrumentSpec, Side
from .venues.base import BookLevel, OrderBook, VenueConfigError
from .venues.paper import PaperTrade, PaperVenue

log = logging.getLogger("quantterminal_oms.paperfeed")

HOLD_S = 120.0
"""How long a market somebody asked about stays streamed without an order or a position."""
READY_S = 10.0
"""How long a market order waits for the first book of a market nothing streamed before."""
BATCH_S = 0.05
"""Trades and books that arrive within this time are applied together."""
CHECK_S = 2.0
"""How often the list of needed markets is compared with the streamed ones."""
LISTED_S = 300.0
"""How long the exchanges' lists of markets and their trading rules are kept."""
FAILED_S = 10.0
"""How long an exchange that did not answer is left alone."""
MAX_MARKETS = 500
"""Markets on one connection, two streams each. Binance allows 1,024 streams on a socket,
Hyperliquid 1,000 subscriptions from one address."""
CONNECTIONS: dict[lv.LiveVenue, int] = {"binance": 4, "hyperliquid": 1}
"""How many connections the markets of an exchange are split over at most."""
STALE_TRADE_MS = 2_000
"""Hyperliquid opens a ``trades`` subscription with recent trades; older ones than this before
the first book are not replayed into resting orders."""

_PERP = "-PERP"
_BINANCE = re.compile(r"[A-Z0-9]{2,20}")
_COIN = re.compile(r"(?:[a-z0-9]{1,16}:)?[A-Za-z0-9]{1,20}")


@dataclass(frozen=True)
class PriceSettings:
    binance_ws: str = lv.BINANCE_WS_BASE
    binance_rest: str = lv.BINANCE_REST_BASE
    hyperliquid_ws: str = lv.HYPERLIQUID_WS_URL
    hyperliquid_info: str = lv.HYPERLIQUID_INFO_URL


Market = tuple[lv.LiveVenue, str]


def market_of(symbol: str) -> Market | None:
    """The exchange market behind a paper symbol, ``None`` when it names none."""
    if symbol.endswith(_PERP):
        coin = symbol.removesuffix(_PERP)
        return ("hyperliquid", coin) if _COIN.fullmatch(coin) else None
    pair = symbol.replace("-", "", 1)
    return ("binance", pair) if _BINANCE.fullmatch(pair) else None


# -- frames ----------------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class BookFrame:
    market: Market
    bids: tuple[BookLevel, ...]
    asks: tuple[BookLevel, ...]
    ts: int | None
    """Venue time; Binance's partial books carry none."""


@dataclass(frozen=True, slots=True)
class TradeFrame:
    market: Market
    price: float
    size: float
    aggressor: Side
    ts: int


@dataclass(frozen=True, slots=True)
class Notice:
    """Anything else: ``kind`` is ``shutdown``, ``error``, ``pong`` or ``reply``."""

    kind: Literal["shutdown", "error", "pong", "reply"]
    detail: str = ""


PriceEvent = BookFrame | TradeFrame | Notice


def _object(value: object, name: str) -> Mapping[str, Any]:
    if not isinstance(value, dict):
        raise lv.LiveParseError(f"{name} is not an object")
    return value


def _number(value: object, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, str | int | float):
        raise lv.LiveParseError(f"{name} is not a number")
    try:
        number = float(value)
    except ValueError:
        raise lv.LiveParseError(f"{name} is not a number: {value!r}") from None
    if number != number or number in (float("inf"), float("-inf")):
        raise lv.LiveParseError(f"{name} is not finite")
    return number


def _time(value: object, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise lv.LiveParseError(f"{name} is not a time")
    return value


def _list(value: object, name: str) -> list[Any]:
    if not isinstance(value, list):
        raise lv.LiveParseError(f"{name} is not a list")
    return value


def _message(frame: str | bytes) -> Mapping[str, Any]:
    try:
        return _object(json.loads(frame), "frame")
    except ValueError as error:
        if isinstance(error, lv.LiveParseError):
            raise
        raise lv.LiveParseError("frame is not JSON") from None


def parse_binance(frame: str | bytes) -> list[PriceEvent]:
    """One frame of a combined Binance connection."""
    message = _message(frame)
    if "id" in message and "stream" not in message:
        error = message.get("error")
        return [Notice("reply") if error is None else Notice("error", json.dumps(error))]
    stream = message.get("stream")
    data = _object(message.get("data", message), "data")
    if data.get("e") == "serverShutdown":
        return [Notice("shutdown")]
    if data.get("e") == "aggTrade":
        maker = data.get("m")
        if not isinstance(maker, bool):
            raise lv.LiveParseError("aggTrade.m is not a boolean")
        return [
            TradeFrame(
                ("binance", str(data.get("s"))),
                _number(data.get("p"), "aggTrade.p"),
                _number(data.get("q"), "aggTrade.q"),
                "SELL" if maker else "BUY",
                _time(data.get("T"), "aggTrade.T"),
            )
        ]
    if isinstance(stream, str) and "@depth" in stream:
        sides = []
        for side in ("bids", "asks"):
            rows = [_list(row, f"{side} level") for row in _list(data.get(side), side)]
            if any(len(row) < 2 for row in rows):
                raise lv.LiveParseError(f"a {side} level has no size")
            sides.append(tuple(BookLevel(_number(r[0], side), _number(r[1], side)) for r in rows))
        market: Market = ("binance", stream.partition("@")[0].upper())
        return [BookFrame(market, sides[0], sides[1], None)]
    raise lv.LiveParseError(f"unexpected Binance payload on {stream!r}")


def parse_hyperliquid(frame: str | bytes) -> list[PriceEvent]:
    """One frame of a Hyperliquid connection."""
    message = _message(frame)
    channel, data = message.get("channel"), message.get("data")
    if channel == "trades":
        events: list[PriceEvent] = []
        for raw in _list(data, "trades"):
            t = _object(raw, "trade")
            if t.get("side") not in ("A", "B"):
                raise lv.LiveParseError("trade.side is neither A nor B")
            events.append(
                TradeFrame(
                    ("hyperliquid", str(t.get("coin"))),
                    _number(t.get("px"), "trade.px"),
                    _number(t.get("sz"), "trade.sz"),
                    "BUY" if t["side"] == "B" else "SELL",
                    _time(t.get("time"), "trade.time"),
                )
            )
        return events
    if channel == "l2Book":
        book = _object(data, "l2Book")
        levels = _list(book.get("levels"), "levels")
        if len(levels) != 2:
            raise lv.LiveParseError("l2Book needs two sides")
        sides = [
            tuple(
                BookLevel(_number(lvl.get("px"), "level.px"), _number(lvl.get("sz"), "level.sz"))
                for lvl in (_object(raw, "level") for raw in _list(side, "side"))
            )
            for side in levels
        ]
        market: Market = ("hyperliquid", str(book.get("coin")))
        return [BookFrame(market, sides[0], sides[1], _time(book.get("time"), "l2Book.time"))]
    if channel == "pong":
        return [Notice("pong")]
    if channel == "error":
        return [Notice("error", data if isinstance(data, str) else json.dumps(data))]
    if channel == "subscriptionResponse":
        return [Notice("reply")]
    raise lv.LiveParseError(f"unexpected Hyperliquid channel {channel!r}")


# -- instrument rules ------------------------------------------------------------------------------


def binance_spec(symbol: str, pair: str, answer: object) -> InstrumentSpec:
    """Rules of ``pair`` from ``/api/v3/exchangeInfo?symbol=…``."""
    listed = _list(_object(answer, "exchangeInfo").get("symbols"), "symbols")
    info = next((s for s in listed if isinstance(s, dict) and s.get("symbol") == pair), None)
    if info is None or info.get("status") != "TRADING":
        raise VenueConfigError(f"Binance does not trade {pair} now")
    filters = {str(f.get("filterType")): f for f in _list(info.get("filters"), "filters")}
    price, lot = filters.get("PRICE_FILTER"), filters.get("LOT_SIZE")
    if price is None or lot is None:
        raise lv.LiveParseError(f"exchangeInfo gives no price or lot filter for {pair}")
    return InstrumentSpec(
        symbol=symbol,
        tick_size=_number(price.get("tickSize"), "tickSize"),
        lot_size=_number(lot.get("stepSize"), "stepSize"),
        min_qty=_number(lot.get("minQty"), "minQty"),
    )


def hyperliquid_spec(symbol: str, coin: str, answer: object) -> InstrumentSpec:
    """Rules of ``coin`` from ``metaAndAssetCtxs``: prices have five significant figures and at
    most ``6 - szDecimals`` decimals, so the tick is the one at the present mark price."""
    from .venues.hyperliquid import tick_for

    pair = _list(answer, "metaAndAssetCtxs")
    if len(pair) != 2:
        raise lv.LiveParseError("metaAndAssetCtxs is not a pair")
    universe = _list(_object(pair[0], "meta").get("universe"), "universe")
    contexts = _list(pair[1], "asset contexts")
    for asset, context in zip(universe, contexts, strict=False):
        if asset.get("name") != coin:
            continue
        if asset.get("isDelisted"):
            break
        size = int(asset["szDecimals"])
        mark = _number(_object(context, "context").get("markPx"), "markPx")
        lot = float(Decimal(1).scaleb(-size))
        return InstrumentSpec(
            symbol=symbol, tick_size=tick_for(mark, size), lot_size=lot, min_qty=lot
        )
    raise VenueConfigError(f"Hyperliquid does not trade {coin} now")


# -- the feed --------------------------------------------------------------------------------------


@dataclass(slots=True)
class _Connection:
    live: lv.LiveVenue
    label: str
    state: str = "idle"
    connects: int = 0
    last_frame_ms: int | None = None
    last_error: str | None = None
    parse_errors: int = 0
    markets: set[str] = field(default_factory=set)
    """What it should stream."""
    streamed: set[str] = field(default_factory=set)
    """What the present socket streams."""
    changed: asyncio.Event = field(default_factory=asyncio.Event)


_ERRORS = (OSError, WebSocketException, TimeoutError, lv.LiveParseError)
_CLOSED = object()


class PaperFeed:
    """Streams prices into paper venues (an :class:`~quantterminal_oms.extension.Extension` and
    the :class:`~quantterminal_oms.venues.paper.PriceSource` of the venues it feeds)."""

    def __init__(
        self,
        venues: Iterable[PaperVenue],
        working: Callable[[], Iterable[tuple[str, str]]],
        settings: PriceSettings | None = None,
        *,
        clock: Callable[[], int],
        fetch: lv.JsonFetch = lv.http_json,
        rng: random.Random | None = None,
        ready_s: float = READY_S,
        backoff: tuple[float, float] = (1.0, 60.0),
        ping_s: float = lv.HYPERLIQUID_PING_INTERVAL_S,
        rotate_s: float = lv.BINANCE_ROTATE_AFTER_S,
    ) -> None:
        self.settings = settings or PriceSettings()
        self._venues = {v.name: v for v in venues}
        self._working = working
        """``(venue, symbol)`` of every working bracket."""
        self._clock = clock
        self._fetch = fetch
        self._rng = rng or random.Random()
        self._ready_s = ready_s
        self._backoff = backoff
        self._ping_s = ping_s
        self._rotate_s = rotate_s
        self._held: dict[tuple[str, str], float] = {}
        self._books: defaultdict[Market, asyncio.Event] = defaultdict(asyncio.Event)
        """Set while the market's book is current."""
        self._connections = [
            _Connection(v, v if i == 1 else f"{v} {i}")
            for v in lv.LIVE_VENUES
            for i in range(1, CONNECTIONS[v] + 1)
        ]
        self._answers: dict[tuple[str, bytes | None], tuple[float, asyncio.Task[Any]]] = {}
        self._rest: dict[lv.LiveVenue, lv.BinanceRest | lv.HyperliquidRest] = {
            "binance": lv.BinanceRest(self.settings.binance_rest, fetch),
            "hyperliquid": lv.HyperliquidRest(self.settings.hyperliquid_info, fetch),
        }
        self._requests = 0
        self._tasks: list[asyncio.Task[None]] = []
        for venue in self._venues.values():
            venue.follow(self)

    # -- what the paper venues ask -----------------------------------------------------------------

    def _market(self, symbol: str) -> Market:
        market = market_of(symbol)
        if market is None:
            raise VenueConfigError(
                f"paper trading has no live market for {symbol}: Binance pairs are written like"
                " BTC-USDT, Hyperliquid perps like BTC-PERP"
            )
        return market

    async def _answer(self, url: str, body: bytes | None = None) -> Any:
        """An exchange's answer, asked for once and then kept for a while."""
        now = time.monotonic()
        self._answers = {
            key: (until, task)
            for key, (until, task) in self._answers.items()
            if until > now or not task.done()
        }
        kept = self._answers.get((url, body))
        if kept is None:

            async def ask() -> Any:
                hold = FAILED_S
                try:
                    answer = await asyncio.to_thread(self._fetch, url, body)
                    hold = LISTED_S
                    return answer
                except lv.LiveHttpError as error:
                    if error.status == 400:
                        hold = LISTED_S
                    raise
                finally:
                    self._answers[(url, body)] = (time.monotonic() + hold, task)

            task = asyncio.create_task(ask())
            # Whoever asked may be gone when it fails.
            task.add_done_callback(lambda t: t.cancelled() or t.exception())
            kept = self._answers[(url, body)] = (now, task)
        return await asyncio.shield(kept[1])

    async def instrument(self, symbol: str) -> InstrumentSpec:
        live, name = self._market(symbol)
        try:
            if live == "binance":
                base = f"{self.settings.binance_rest.rstrip('/')}/api/v3"
                listed = _list(await self._answer(f"{base}/ticker/price"), "ticker/price")
                if not any(isinstance(row, dict) and row.get("symbol") == name for row in listed):
                    raise VenueConfigError(f"{live} does not list {name}")
                answer = await self._answer(f"{base}/exchangeInfo?symbol={name}")
                return binance_spec(symbol, name, answer)
            info = self.settings.hyperliquid_info
            request = {"type": "metaAndAssetCtxs"}
            if ":" in name:
                request["dex"] = dex = name.partition(":")[0]
                dexes = _list(await self._answer(info, b'{"type":"perpDexs"}'), "perpDexs")
                if not any(isinstance(row, dict) and row.get("name") == dex for row in dexes):
                    raise VenueConfigError(f"{live} does not list {name}")
            answer = await self._answer(info, json.dumps(request).encode())
            return hyperliquid_spec(symbol, name, answer)
        except lv.LiveHttpError as error:
            if error.status == 400:
                raise VenueConfigError(f"{live} does not list {name}") from None
            raise VenueConfigError(f"no trading rules for {symbol}: {error}") from None
        except (OSError, TimeoutError, lv.LiveParseError) as error:
            raise VenueConfigError(f"no trading rules for {symbol}: {error}") from None

    def watch(self, venue: str, symbol: str) -> None:
        """Streams ``symbol`` from now on, for :data:`HOLD_S` or as long as it is traded."""
        if market_of(symbol) is None:
            return
        self._held[(venue, symbol)] = time.monotonic() + HOLD_S
        self._refresh()

    async def ready(self, venue: str, symbol: str) -> bool:
        """Waits until the market's book is current; ``False`` when none came in time."""
        market = market_of(symbol)
        if market is None:
            return False
        self.watch(venue, symbol)
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(self._books[market].wait(), self._ready_s)
        return self._books[market].is_set()

    async def history(self, symbol: str, timeframe: str, limit: int) -> list[NormalizedBar]:
        live, name = self._market(symbol)
        if not lv.supports_interval(live, timeframe):
            return []
        count = min(limit, lv.BINANCE_KLINES_LIMIT)
        page = await asyncio.to_thread(self._rest[live].latest, name, timeframe, count)
        return page.closed

    # -- which markets -----------------------------------------------------------------------------

    def _wanted(self) -> dict[Market, list[tuple[PaperVenue, str]]]:
        """The markets to stream and the venues and symbols each one feeds, those with orders
        and positions first."""
        now = time.monotonic()
        self._held = {key: until for key, until in self._held.items() if until > now}
        keys = {key for key in self._working() if key[0] in self._venues}
        for venue in self._venues.values():
            keys |= {(venue.name, symbol) for symbol in venue.in_use()}
        out: dict[Market, list[tuple[PaperVenue, str]]] = {}
        for name, symbol in [*sorted(keys), *sorted(set(self._held) - keys)]:
            market = market_of(symbol)
            if market is not None:
                out.setdefault(market, []).append((self._venues[name], symbol))
        return out

    def _refresh(self) -> None:
        wanted: dict[lv.LiveVenue, list[str]] = {v: [] for v in lv.LIVE_VENUES}
        for live, name in self._wanted():
            wanted[live].append(name)
        for live, names in wanted.items():
            connections = [c for c in self._connections if c.live == live]
            chosen = names[: MAX_MARKETS * len(connections)]
            # A market stays on its connection; a new one goes to the first that has room.
            markets = [c.markets & set(chosen) for c in connections]
            placed = set().union(*markets)
            for name in chosen:
                if name not in placed:
                    next(m for m in markets if len(m) < MAX_MARKETS).add(name)
            for connection, new in zip(connections, markets, strict=True):
                if new != connection.markets:
                    connection.markets = new
                    connection.changed.set()

    # -- lifecycle ---------------------------------------------------------------------------------

    async def start(self) -> None:
        if self._tasks:
            return
        self._refresh()
        self._tasks = [
            asyncio.create_task(self._watch_markets(), name="paper-markets"),
            *(
                asyncio.create_task(self._run(c), name=f"paper-{c.label}")
                for c in self._connections
            ),
        ]

    async def stop(self) -> None:
        tasks, self._tasks = self._tasks, []
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        for connection in self._connections:
            connection.state = "stopped"

    async def _watch_markets(self) -> None:
        while True:
            await asyncio.sleep(CHECK_S)
            self._refresh()

    async def _run(self, connection: _Connection) -> None:
        attempt = 0
        while True:
            if not connection.markets:
                connection.state = "idle"
                connection.changed.clear()
                await connection.changed.wait()
                continue
            opened = connection.connects
            try:
                await self._session(connection)
                attempt = 0
                continue
            except _ERRORS as error:
                connection.last_error = f"{type(error).__name__}: {error}"
                log.warning("paper prices from %s: %s", connection.label, connection.last_error)
            except Exception as error:  # the orders of every account wait for these prices
                connection.last_error = f"{type(error).__name__}: {error}"
                log.exception("paper prices from %s stopped and start again", connection.label)
            finally:
                self._forget(connection.live, connection.streamed)
            connection.state = "reconnecting"
            attempt = 0 if connection.connects > opened else attempt + 1
            await asyncio.sleep(lv.backoff_delay(attempt, self._rng, *self._backoff))

    def _forget(self, live: lv.LiveVenue, names: set[str]) -> None:
        """The books of these markets are no longer current."""
        for market, current in self._books.items():
            if market[0] == live and market[1] in names:
                current.clear()
        for market, targets in self._wanted().items():
            if market[0] == live and market[1] in names:
                for venue, symbol in targets:
                    venue.drop_book(symbol)

    # -- one connection ----------------------------------------------------------------------------

    def _streams(self, live: lv.LiveVenue, names: Iterable[str]) -> list[str]:
        """Subscription keys: Binance stream names, or Hyperliquid subscriptions as JSON."""
        if live == "binance":
            return [f"{n.lower()}@{kind}" for n in sorted(names) for kind in _BINANCE_STREAMS]
        return [
            json.dumps(sub, separators=(",", ":"))
            for n in sorted(names)
            for sub in ({"type": "trades", "coin": n}, {"type": "l2Book", "coin": n, "fast": True})
        ]

    def _control(self, live: lv.LiveVenue, method: str, streams: Sequence[str]) -> list[str]:
        if not streams:
            return []
        if live == "binance":
            self._requests += 1
            return [json.dumps({"method": method.upper(), "params": streams, "id": self._requests})]
        return [json.dumps({"method": method, "subscription": json.loads(s)}) for s in streams]

    async def _session(self, connection: _Connection) -> None:
        """Streams until the socket ends or its lifetime is over; raises on failure."""
        live = connection.live
        names = connection.streamed = set(connection.markets)
        connection.changed.clear()
        connection.state = "connecting"
        url = self.settings.hyperliquid_ws
        if live == "binance":
            url = lv.binance_combined_url(self._streams(live, names), self.settings.binance_ws)
        frames: asyncio.Queue[Any] = asyncio.Queue()
        async with connect(
            url,
            proxy=None if lv.is_loopback(url) else True,
            open_timeout=15,
            close_timeout=5,
            ping_interval=20,
            ping_timeout=20,
            max_size=2**22,
        ) as ws:
            connection.connects += 1
            connection.state = "live"
            connection.last_error = None
            helpers = [
                asyncio.create_task(self._read(ws, frames)),
                asyncio.create_task(self._align(ws, connection)),
            ]
            if live == "hyperliquid":
                helpers.append(asyncio.create_task(self._ping(ws)))
                for message in self._control(live, "subscribe", self._streams(live, names)):
                    await ws.send(message)
            try:
                await self._consume(connection, frames)
            finally:
                for helper in helpers:
                    helper.cancel()
                await asyncio.gather(*helpers, return_exceptions=True)

    async def _read(self, ws: ClientConnection, frames: asyncio.Queue[Any]) -> None:
        with contextlib.suppress(ConnectionClosed):
            async for message in ws:
                frames.put_nowait(message)
        frames.put_nowait(_CLOSED)

    async def _ping(self, ws: ClientConnection) -> None:
        while True:
            await asyncio.sleep(self._ping_s)
            await ws.send(lv.HYPERLIQUID_PING)

    async def _align(self, ws: ClientConnection, connection: _Connection) -> None:
        """Adds and drops markets on the open socket (one control message a second at most)."""
        live, names = connection.live, connection.streamed
        while True:
            await connection.changed.wait()
            connection.changed.clear()
            added, dropped = connection.markets - names, names - connection.markets
            for method, group in (("subscribe", added), ("unsubscribe", dropped)):
                for message in self._control(live, method, self._streams(live, group)):
                    await ws.send(message)
            self._forget(live, dropped)
            names -= dropped
            names |= added
            if not names:
                await ws.close()
                return
            await asyncio.sleep(1.0)

    async def _consume(self, connection: _Connection, frames: asyncio.Queue[Any]) -> None:
        parse = parse_binance if connection.live == "binance" else parse_hyperliquid
        ends = time.monotonic() + self._rotate_s
        while True:
            left = ends - time.monotonic()
            if left <= 0:
                return
            try:
                batch = [await asyncio.wait_for(frames.get(), left)]
            except TimeoutError:
                return
            while not frames.empty():
                batch.append(frames.get_nowait())
            closed = _CLOSED in batch
            events: list[PriceEvent] = []
            for frame in batch:
                if frame is _CLOSED:
                    continue
                try:
                    events += parse(frame)
                except lv.LiveParseError as error:
                    connection.parse_errors += 1
                    connection.last_error = f"parse: {error}"
            connection.last_frame_ms = self._clock()
            for failure in await self._deliver(events):
                connection.last_error = failure
            for event in events:
                if isinstance(event, Notice) and event.kind == "error":
                    connection.last_error = event.detail
                    log.warning("paper prices from %s: %s", connection.label, event.detail)
            if closed and connection.markets:
                raise ConnectionResetError("the connection was closed")
            if closed:
                return  # nothing left to stream
            if any(isinstance(e, Notice) and e.kind == "shutdown" for e in events):
                return
            await asyncio.sleep(BATCH_S)

    async def _deliver(self, events: Sequence[PriceEvent]) -> list[str]:
        """Gives the venues a batch: per market the trades in order, then the newest book. What
        fails in one market does not keep the prices from the others; returns the failures."""
        targets = self._wanted()
        now = self._clock()
        trades: dict[Market, list[TradeFrame]] = {}
        books: dict[Market, BookFrame] = {}
        failures: list[str] = []
        for event in events:
            if isinstance(event, TradeFrame):
                trades.setdefault(event.market, []).append(event)
            elif isinstance(event, BookFrame) and event.bids and event.asks:
                books[event.market] = event
        for market in {**trades, **books}:
            current = self._books[market]
            book = books.get(market)
            made = trades.get(market, [])
            if not current.is_set():
                if book is None:
                    continue  # a price is only good with the book it belongs to
                since = book.ts
                made = [t for t in made if since is None or t.ts >= since - STALE_TRADE_MS]
            for venue, symbol in targets.get(market, []):
                try:
                    if made:
                        await venue.on_trades(
                            symbol, [PaperTrade(t.price, t.size, t.aggressor) for t in made], now
                        )
                    if book is not None:
                        await venue.on_book(symbol, OrderBook(book.bids, book.asks, now))
                except Exception as error:
                    failures.append(f"{symbol}: {type(error).__name__}: {error}")
                    log.exception("%s could not use the prices of %s", venue.name, symbol)
            if book is not None:
                current.set()
        return failures

    # -- status ------------------------------------------------------------------------------------

    def status(self) -> dict[str, Any]:
        return {
            "running": bool(self._tasks),
            "venues": sorted(self._venues),
            "feeds": {
                c.label: {
                    "state": c.state,
                    "markets": sorted(c.markets),
                    "current": sorted(
                        n
                        for (v, n), e in self._books.items()
                        if v == c.live and e.is_set() and n in c.markets
                    ),
                    "connects": c.connects,
                    "last_frame_ms": c.last_frame_ms,
                    "parse_errors": c.parse_errors,
                    "last_error": c.last_error,
                }
                for c in self._connections
                if c.label == c.live or c.markets or c.connects
            },
        }

    def routes(self, router: APIRouter) -> None:
        feed = self

        @router.get("/v1/paper/prices", dependencies=AdminOnly)
        async def paper_prices() -> dict[str, Any]:
            """The live price feed of the paper venues."""
            return feed.status()


_BINANCE_STREAMS = ("aggTrade", "depth20@100ms")

__all__ = [
    "BookFrame",
    "Market",
    "Notice",
    "PaperFeed",
    "PriceSettings",
    "TradeFrame",
    "binance_spec",
    "hyperliquid_spec",
    "market_of",
    "parse_binance",
    "parse_hyperliquid",
]
