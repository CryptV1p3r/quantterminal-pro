"""Keyless live bars from the public market-data feeds of Binance spot and Hyperliquid.

The web workstation streams trades, top of book and depth through ``@quantterminal/sdk/live``.
This module is the server side of the same feeds and keeps to closed bars, which is what the
lake, the screener and the smart-alert evaluator consume:

* **Binance** (``wss://data-stream.binance.vision``, ``https://data-api.binance.vision``): one
  combined connection carrying ``<symbol>@kline_<interval>`` for every series. A kline with
  ``x: true`` is the bar's final state. Server pings are answered by the websockets protocol
  layer (a pong with the ping's payload, well inside Binance's one-minute deadline); a
  ``serverShutdown`` notice and the 24-hour connection lifetime end the session, and the feed
  reconnects and fills the gap from REST.
* **Hyperliquid** (``wss://api.hyperliquid.xyz/ws``, ``POST /info``): one ``candle``
  subscription per series and an application ``{"method":"ping"}`` every 50 s (the server drops
  connections idle for 60 s). Candle pushes carry the forming bar only: a push for a newer bucket
  closes the previous one, and the closed bar is read back from ``candleSnapshot`` after a short
  delay, because the last push before the roll can miss the bucket's final trades. If that read
  fails the last push is used. Hyperliquid candles have no quote volume; it is estimated as
  volume times the typical price ``(high + low + close) / 3``.

Every (re)connection opens the socket first and buffers its frames, then backfills from REST
(the latest ``backfill_bars`` closed bars the first time, the gap since the newest closed bar
afterwards), so no bar closes unseen between the two. Each closed bar is delivered once, in
order per series. Failures back off exponentially with equal jitter (1 s base, 60 s cap).
"""

from __future__ import annotations

import asyncio
import contextlib
import ipaddress
import json
import logging
import random
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Awaitable, Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Literal, Protocol

from websockets.asyncio.client import ClientConnection, connect
from websockets.exceptions import ConnectionClosed, WebSocketException

from .primitives import NormalizedBar, is_valid_timeframe, timeframe_duration_ms

__all__ = [
    "BINANCE_INTERVALS",
    "BINANCE_KLINES_LIMIT",
    "BINANCE_MAX_STREAMS",
    "BINANCE_REST_BASE",
    "BINANCE_WS_BASE",
    "HYPERLIQUID_INFO_URL",
    "HYPERLIQUID_INTERVALS",
    "HYPERLIQUID_PING",
    "HYPERLIQUID_WS_URL",
    "LIVE_VENUES",
    "BinanceRest",
    "ControlReply",
    "HistoryPage",
    "HyperliquidRest",
    "Kline",
    "LiveBarFeed",
    "LiveHttpError",
    "LiveMarket",
    "LiveParseError",
    "LiveVenue",
    "Pong",
    "Shutdown",
    "SubscriptionReply",
    "backoff_delay",
    "binance_combined_url",
    "binance_klines_url",
    "buckets_between",
    "fill_gap",
    "http_json",
    "hyperliquid_candle_request",
    "hyperliquid_subscribe",
    "is_loopback",
    "next_open",
    "parse_binance_frame",
    "parse_binance_klines",
    "parse_hyperliquid_candles",
    "parse_hyperliquid_frame",
    "supports_interval",
]

log = logging.getLogger(__name__)

LiveVenue = Literal["binance", "hyperliquid"]
LIVE_VENUES: tuple[LiveVenue, ...] = ("binance", "hyperliquid")

BINANCE_WS_BASE = "wss://data-stream.binance.vision:443"
BINANCE_REST_BASE = "https://data-api.binance.vision"
#: Streams one Binance connection may carry.
BINANCE_MAX_STREAMS = 1024
#: Rows one ``/api/v3/klines`` request returns at most.
BINANCE_KLINES_LIMIT = 1000
#: Binance closes every connection after 24 hours; the feed reconnects ten minutes earlier.
BINANCE_ROTATE_AFTER_S = 24 * 3600 - 600
HYPERLIQUID_WS_URL = "wss://api.hyperliquid.xyz/ws"
HYPERLIQUID_INFO_URL = "https://api.hyperliquid.xyz/info"
HYPERLIQUID_PING = '{"method":"ping"}'
HYPERLIQUID_PING_INTERVAL_S = 50.0
#: Rows the feed asks one ``candleSnapshot`` request for (the venue serves the newest 5,000).
HYPERLIQUID_CANDLES_PAGE = 1000
#: Hyperliquid publishes no server time: bars closing within this margin of the local clock are
#: treated as still forming until the stream rolls past them.
HYPERLIQUID_CLOCK_SLACK_MS = 2_000

BINANCE_INTERVALS: tuple[str, ...] = (
    "1s", "1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "6h", "8h", "12h", "1d", "3d", "1w",
    "1M",
)  # fmt: skip
HYPERLIQUID_INTERVALS: tuple[str, ...] = (
    "1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "8h", "12h", "1d", "3d", "1w", "1M",
)  # fmt: skip

_BINANCE_SYMBOL = re.compile(r"[A-Z0-9]{2,20}")
#: ``BTC``, ``kPEPE``, or ``dex:COIN`` on a builder-deployed (HIP-3) perp dex (``xyz:SP500``).
_HYPERLIQUID_COIN = re.compile(r"(?:[a-z0-9]{1,16}:)?[A-Za-z0-9]{1,20}")
_TIMEFRAME = re.compile(r"\d+[smhdwM]")


class LiveParseError(ValueError):
    """A frame or REST payload that does not have the venue's documented shape."""


class LiveHttpError(OSError):
    """A REST request answered with an error status; ``retry_after_s`` from ``Retry-After``."""

    def __init__(self, url: str, status: int, retry_after_s: float | None) -> None:
        super().__init__(f"HTTP {status} from {urllib.parse.urlsplit(url).netloc}")
        self.status = status
        self.retry_after_s = retry_after_s


def supports_interval(venue: LiveVenue, timeframe: str) -> bool:
    return timeframe in (BINANCE_INTERVALS if venue == "binance" else HYPERLIQUID_INTERVALS)


# -- markets ---------------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class LiveMarket:
    """One instrument on one venue and the bar timeframes to stream for it."""

    venue: LiveVenue
    symbol: str
    timeframes: tuple[str, ...]

    def __post_init__(self) -> None:
        if self.venue not in LIVE_VENUES:
            raise ValueError(f"unknown live venue {self.venue!r} (one of {LIVE_VENUES})")
        pattern = _BINANCE_SYMBOL if self.venue == "binance" else _HYPERLIQUID_COIN
        if pattern.fullmatch(self.symbol) is None:
            raise ValueError(f"not a {self.venue} symbol: {self.symbol!r}")
        if not self.timeframes:
            raise ValueError(f"{self.venue} {self.symbol}: no timeframes")
        for tf in self.timeframes:
            if not supports_interval(self.venue, tf):
                raise ValueError(f"{self.venue} has no {tf} bars")
        if len(set(self.timeframes)) != len(self.timeframes):
            raise ValueError(f"{self.venue} {self.symbol}: repeated timeframe")

    @classmethod
    def parse(cls, venue: LiveVenue, text: str) -> LiveMarket:
        """``"BTCUSDT:1m,5m"``, ``"xyz:SP500:5m"`` (Binance symbols are upper-cased; a symbol
        alone, ``"BTC"`` or ``"xyz:SP500"``, means 1m). A Hyperliquid builder-dex coin has a
        colon of its own, so the timeframes are what follows the last colon when it lists
        timeframes (``1m``, ``4h``, ``1M``)."""
        text = text.strip()
        if venue == "binance":
            symbol, _, tfs = text.partition(":")
            symbol = symbol.strip().upper()
        else:
            head, sep, tail = text.rpartition(":")
            listed = [t.strip() for t in tail.split(",") if t.strip()]
            if sep and all(_TIMEFRAME.fullmatch(t) for t in listed):
                symbol, tfs = head.strip(), tail
            else:
                symbol, tfs = text, ""
        timeframes = tuple(t.strip() for t in tfs.split(",") if t.strip()) if tfs else ("1m",)
        return cls(venue, symbol, timeframes)


def merge_markets(markets: Iterable[LiveMarket]) -> list[LiveMarket]:
    """One entry per (venue, symbol) with the union of timeframes, in first-seen order."""
    merged: dict[tuple[LiveVenue, str], list[str]] = {}
    for m in markets:
        tfs = merged.setdefault((m.venue, m.symbol), [])
        tfs.extend(tf for tf in m.timeframes if tf not in tfs)
    return [LiveMarket(v, s, tuple(tfs)) for (v, s), tfs in merged.items()]


# -- buckets ---------------------------------------------------------------------------------------


def _add_months(open_ms: int, months: int) -> int:
    d = datetime.fromtimestamp(open_ms / 1000, tz=UTC)
    index = d.year * 12 + (d.month - 1) + months
    return int(d.replace(year=index // 12, month=index % 12 + 1).timestamp() * 1000)


def bucket_ms(timeframe: str) -> int | None:
    """Fixed bucket length in ms, ``None`` for calendar months; raises on anything else."""
    if not is_valid_timeframe(timeframe):
        raise ValueError(f"unsupported timeframe {timeframe!r}")
    return timeframe_duration_ms(timeframe)


def next_open(timeframe: str, open_ms: int) -> int:
    """Open of the bucket after the one opening at ``open_ms`` (months step by calendar month)."""
    ms = bucket_ms(timeframe)
    return open_ms + ms if ms is not None else _add_months(open_ms, int(timeframe[:-1]))


def buckets_between(timeframe: str, from_open_ms: int, to_ms: int) -> int:
    """Whole buckets from ``from_open_ms`` up to (excluding) the bucket containing ``to_ms``."""
    ms = bucket_ms(timeframe)
    if ms is not None:
        return max(0, (to_ms - from_open_ms) // ms)
    n, open_ms = 0, next_open(timeframe, from_open_ms)
    while open_ms <= to_ms:
        n, open_ms = n + 1, next_open(timeframe, open_ms)
    return n


# -- frames ----------------------------------------------------------------------------------------


def _record(value: object, name: str) -> Mapping[str, Any]:
    if not isinstance(value, dict):
        raise LiveParseError(f"{name} is not an object")
    return value


def _text(value: object, name: str) -> str:
    if not isinstance(value, str) or not value:
        raise LiveParseError(f"{name} is not a non-empty string")
    return value


def _integer(value: object, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise LiveParseError(f"{name} is not an integer")
    return value


def _number(value: object, name: str) -> float:
    """A finite number sent as a JSON number or a decimal string (venues send prices as text)."""
    if isinstance(value, bool):
        raise LiveParseError(f"{name} is not a number")
    if isinstance(value, int | float):
        number = float(value)
    elif isinstance(value, str):
        try:
            number = float(value)
        except ValueError:
            raise LiveParseError(f"{name} is not a number: {value!r}") from None
    else:
        raise LiveParseError(f"{name} is not a number")
    if number != number or number in (float("inf"), float("-inf")):
        raise LiveParseError(f"{name} is not finite")
    return number


@dataclass(frozen=True, slots=True)
class Kline:
    """A bar update as the venue pushed it; ``final`` is Binance's ``x``."""

    venue: LiveVenue
    symbol: str
    timeframe: str
    open_ms: int
    close_ms: int
    open: float
    high: float
    low: float
    close: float
    volume: float
    quote_volume: float | None
    trades: int
    final: bool

    def bar(self) -> NormalizedBar:
        quote = self.quote_volume
        if quote is None:
            quote = self.volume * (self.high + self.low + self.close) / 3
        return NormalizedBar(
            symbol=self.symbol,
            venue=self.venue,
            asset_class="CRYPTO",
            timeframe=self.timeframe,
            ts_open=self.open_ms,
            open=self.open,
            high=self.high,
            low=self.low,
            close=self.close,
            volume=self.volume,
            quote_volume=quote,
            trades_count=self.trades,
        )


@dataclass(frozen=True, slots=True)
class Shutdown:
    """Binance ``serverShutdown``: the server will close this connection soon."""

    at_ms: int


@dataclass(frozen=True, slots=True)
class ControlReply:
    """Answer to a Binance control message (``{"result", "id"}`` or ``{"error", "id"}``)."""

    id: int
    result: Any
    error: str | None


@dataclass(frozen=True, slots=True)
class Pong:
    """Hyperliquid's answer to ``{"method":"ping"}``."""


@dataclass(frozen=True, slots=True)
class SubscriptionReply:
    """Hyperliquid ``subscriptionResponse`` (``ok``) or ``error`` channel message."""

    ok: bool
    detail: str


LiveEvent = Kline | Shutdown | ControlReply | Pong | SubscriptionReply


def _loads(frame: str | bytes) -> Mapping[str, Any]:
    try:
        value = json.loads(frame)
    except ValueError:
        raise LiveParseError("frame is not JSON") from None
    return _record(value, "frame")


def parse_binance_frame(frame: str | bytes) -> list[LiveEvent]:
    """Parses one frame of a combined (``{"stream", "data"}``) or raw Binance connection.

    The feed subscribes to klines only, so any other market payload is an error here.
    """
    message = _loads(frame)
    if "id" in message and ("result" in message or "error" in message):
        error = message.get("error")
        detail = None
        if error is not None:
            err = _record(error, "error")
            detail = f"{err.get('code')}: {err.get('msg', '')}"
        return [ControlReply(_integer(message["id"], "id"), message.get("result"), detail)]
    payload = _record(message["data"], "data") if "stream" in message else message
    kind = payload.get("e")
    if kind == "kline":
        k = _record(payload.get("k"), "k")
        final = k.get("x")
        if not isinstance(final, bool):
            raise LiveParseError("k.x is not a boolean")
        return [
            Kline(
                venue="binance",
                symbol=_text(k.get("s"), "k.s"),
                timeframe=_text(k.get("i"), "k.i"),
                open_ms=_integer(k.get("t"), "k.t"),
                close_ms=_integer(k.get("T"), "k.T"),
                open=_number(k.get("o"), "k.o"),
                high=_number(k.get("h"), "k.h"),
                low=_number(k.get("l"), "k.l"),
                close=_number(k.get("c"), "k.c"),
                volume=_number(k.get("v"), "k.v"),
                quote_volume=_number(k.get("q"), "k.q"),
                trades=_integer(k.get("n"), "k.n"),
                final=final,
            )
        ]
    if kind == "serverShutdown":
        return [Shutdown(_integer(payload.get("T", payload.get("E")), "T"))]
    stream = message.get("stream")
    where = f" on {stream}" if isinstance(stream, str) else ""
    raise LiveParseError(f"unexpected Binance payload {kind!r}{where}: this feed streams klines")


def _hyperliquid_candle(value: object) -> Kline:
    c = _record(value, "candle")
    return Kline(
        venue="hyperliquid",
        symbol=_text(c.get("s"), "candle.s"),
        timeframe=_text(c.get("i"), "candle.i"),
        open_ms=_integer(c.get("t"), "candle.t"),
        close_ms=_integer(c.get("T"), "candle.T"),
        open=_number(c.get("o"), "candle.o"),
        high=_number(c.get("h"), "candle.h"),
        low=_number(c.get("l"), "candle.l"),
        close=_number(c.get("c"), "candle.c"),
        volume=_number(c.get("v"), "candle.v"),
        quote_volume=None,
        trades=_integer(c.get("n"), "candle.n"),
        final=False,
    )


def parse_hyperliquid_frame(frame: str | bytes) -> list[LiveEvent]:
    """Parses one Hyperliquid frame: ``candle``, ``pong``, ``subscriptionResponse``, ``error``."""
    message = _loads(frame)
    channel = message.get("channel")
    data = message.get("data")
    if channel == "candle":
        rows = data if isinstance(data, list) else [data]
        return [_hyperliquid_candle(row) for row in rows]
    if channel == "pong":
        return [Pong()]
    if channel == "subscriptionResponse":
        return [SubscriptionReply(True, json.dumps(data, separators=(",", ":")))]
    if channel == "error":
        detail = data if isinstance(data, str) else json.dumps(data, separators=(",", ":"))
        return [SubscriptionReply(False, detail)]
    raise LiveParseError(f"unexpected Hyperliquid channel {channel!r}: this feed streams candles")


def binance_combined_url(streams: Sequence[str], base: str = BINANCE_WS_BASE) -> str:
    if not streams:
        raise ValueError("no streams")
    if len(streams) > BINANCE_MAX_STREAMS:
        raise ValueError(f"{len(streams)} streams exceed {BINANCE_MAX_STREAMS} per connection")
    return f"{base.rstrip('/')}/stream?streams={'/'.join(streams)}"


def hyperliquid_subscribe(coin: str, interval: str) -> str:
    sub = {"type": "candle", "coin": coin, "interval": interval}
    return json.dumps({"method": "subscribe", "subscription": sub}, separators=(",", ":"))


# -- REST ------------------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class HistoryPage:
    """REST bars oldest first; ``forming`` is the open of the last bar if it has not closed."""

    bars: list[NormalizedBar]
    forming: int | None

    @property
    def closed(self) -> list[NormalizedBar]:
        return [b for b in self.bars if b.ts_open != self.forming]


def binance_klines_url(
    symbol: str,
    interval: str,
    *,
    start_ms: int | None = None,
    end_ms: int | None = None,
    limit: int = BINANCE_KLINES_LIMIT,
    base: str = BINANCE_REST_BASE,
) -> str:
    if _BINANCE_SYMBOL.fullmatch(symbol) is None:
        raise ValueError(f"not a Binance symbol: {symbol!r}")
    if not supports_interval("binance", interval):
        raise ValueError(f"Binance has no {interval} klines")
    if not 1 <= limit <= BINANCE_KLINES_LIMIT:
        raise ValueError(f"limit must be 1..{BINANCE_KLINES_LIMIT}")
    params = {"symbol": symbol, "interval": interval, "limit": str(limit)}
    if start_ms is not None:
        params["startTime"] = str(start_ms)
    if end_ms is not None:
        params["endTime"] = str(end_ms)
    return f"{base.rstrip('/')}/api/v3/klines?{urllib.parse.urlencode(params)}"


def parse_binance_klines(
    rows: object, symbol: str, interval: str, server_now_ms: int
) -> HistoryPage:
    """Parses ``/api/v3/klines`` rows ``[openTime, open, high, low, close, volume, closeTime,
    quoteVolume, trades, ...]``. The last row is forming when its close time is at or after
    ``server_now_ms`` (pass the earliest the server clock can be)."""
    if not isinstance(rows, list):
        raise LiveParseError("klines response is not an array")
    bars: list[NormalizedBar] = []
    forming: int | None = None
    for i, row in enumerate(rows):
        if not isinstance(row, list) or len(row) < 9:
            raise LiveParseError(f"klines row {i} has fewer than 9 fields")
        ts = _integer(row[0], f"row {i} openTime")
        if bars and ts <= bars[-1].ts_open:
            raise LiveParseError("klines rows are not in ascending open time")
        bars.append(
            NormalizedBar(
                symbol=symbol,
                venue="binance",
                asset_class="CRYPTO",
                timeframe=interval,
                ts_open=ts,
                open=_number(row[1], f"row {i} open"),
                high=_number(row[2], f"row {i} high"),
                low=_number(row[3], f"row {i} low"),
                close=_number(row[4], f"row {i} close"),
                volume=_number(row[5], f"row {i} volume"),
                quote_volume=_number(row[7], f"row {i} quoteVolume"),
                trades_count=_integer(row[8], f"row {i} trades"),
            )
        )
        if i == len(rows) - 1 and _integer(row[6], f"row {i} closeTime") >= server_now_ms:
            forming = ts
    return HistoryPage(bars, forming)


def hyperliquid_candle_request(
    coin: str, interval: str, start_ms: int, end_ms: int
) -> dict[str, Any]:
    if _HYPERLIQUID_COIN.fullmatch(coin) is None:
        raise ValueError(f"not a Hyperliquid coin: {coin!r}")
    if not supports_interval("hyperliquid", interval):
        raise ValueError(f"Hyperliquid has no {interval} candles")
    req = {"coin": coin, "interval": interval, "startTime": start_ms, "endTime": end_ms}
    return {"type": "candleSnapshot", "req": req}


def parse_hyperliquid_candles(rows: object, coin: str, interval: str, now_ms: int) -> HistoryPage:
    """``candleSnapshot`` rows to bars, oldest first; the newest is forming when its close time
    (``T``) is at or after ``now_ms``. Quote volume is the typical-price estimate."""
    if not isinstance(rows, list):
        raise LiveParseError("candleSnapshot response is not an array")
    by_open: dict[int, Kline] = {}
    for row in rows:
        k = _hyperliquid_candle(row)
        if k.timeframe != interval:
            raise LiveParseError(f"candle interval {k.timeframe} is not {interval}")
        by_open[k.open_ms] = k
    candles = [by_open[t] for t in sorted(by_open)]
    forming = candles[-1].open_ms if candles and candles[-1].close_ms >= now_ms else None
    return HistoryPage([_rename(k.bar(), coin) for k in candles], forming)


def _rename(bar: NormalizedBar, symbol: str) -> NormalizedBar:
    return bar if bar.symbol == symbol else bar.model_copy(update={"symbol": symbol})


JsonFetch = Callable[[str, bytes | None], Any]


def is_loopback(url: str) -> bool:
    """Whether ``url`` points at this machine (no proxy applies there)."""
    host = urllib.parse.urlsplit(url).hostname or ""
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


_DIRECT = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def http_json(url: str, body: bytes | None = None, *, timeout: float = 15.0) -> Any:
    """GET (or POST ``body`` as JSON) and decode the JSON answer. Proxies from the environment
    apply except for loopback hosts. Error statuses raise :class:`LiveHttpError`."""
    headers = {"Accept": "application/json", "User-Agent": "quantterminal-live"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=body, headers=headers)
    opener = _DIRECT if is_loopback(url) else urllib.request.build_opener()
    try:
        with opener.open(request, timeout=timeout) as response:
            return json.loads(response.read())
    except urllib.error.HTTPError as error:
        retry = error.headers.get("Retry-After") if error.headers else None
        retry_s = float(retry) if retry is not None and retry.isdigit() else None
        raise LiveHttpError(url, error.code, retry_s) from None


class HistorySource(Protocol):
    page_limit: int

    def latest(self, symbol: str, timeframe: str, limit: int) -> HistoryPage: ...

    def since(self, symbol: str, timeframe: str, from_open_ms: int) -> HistoryPage: ...

    def now_ms(self) -> int: ...


class BinanceRest:
    """Binance klines over ``data-api.binance.vision``. ``sync_clock`` measures the server
    clock offset so the newest row is only called closed when the server is surely past it."""

    page_limit = BINANCE_KLINES_LIMIT

    def __init__(
        self,
        base: str = BINANCE_REST_BASE,
        fetch: JsonFetch = http_json,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.base = base.rstrip("/")
        self._fetch = fetch
        self._clock = clock
        self.offset_ms = 0.0
        self.error_ms = 1_000.0

    def _local_ms(self) -> float:
        return self._clock() * 1000

    def sync_clock(self) -> None:
        sent = self._local_ms()
        body = _record(self._fetch(f"{self.base}/api/v3/time", None), "time response")
        server = _integer(body.get("serverTime"), "serverTime")
        half = (self._local_ms() - sent) / 2
        self.offset_ms = server - (sent + half)
        self.error_ms = half

    def now_ms(self) -> int:
        """The earliest the server clock can read now."""
        return int(self._local_ms() + self.offset_ms - self.error_ms)

    def _page(self, url: str, symbol: str, timeframe: str) -> HistoryPage:
        rows = self._fetch(url, None)
        return parse_binance_klines(rows, symbol, timeframe, self.now_ms())

    def latest(self, symbol: str, timeframe: str, limit: int) -> HistoryPage:
        url = binance_klines_url(symbol, timeframe, limit=limit, base=self.base)
        return self._page(url, symbol, timeframe)

    def since(self, symbol: str, timeframe: str, from_open_ms: int) -> HistoryPage:
        url = binance_klines_url(symbol, timeframe, start_ms=from_open_ms, base=self.base)
        return self._page(url, symbol, timeframe)


class HyperliquidRest:
    """Hyperliquid ``candleSnapshot`` over ``POST /info`` (no server clock: local clock with
    :data:`HYPERLIQUID_CLOCK_SLACK_MS`)."""

    page_limit = HYPERLIQUID_CANDLES_PAGE

    def __init__(
        self,
        url: str = HYPERLIQUID_INFO_URL,
        fetch: JsonFetch = http_json,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.url = url
        self._fetch = fetch
        self._clock = clock

    def now_ms(self) -> int:
        return int(self._clock() * 1000) - HYPERLIQUID_CLOCK_SLACK_MS

    def _span(self, timeframe: str, bars: int) -> int:
        return (bucket_ms(timeframe) or 31 * 86_400_000) * bars

    def _range(self, coin: str, timeframe: str, start_ms: int, end_ms: int) -> HistoryPage:
        request = hyperliquid_candle_request(coin, timeframe, start_ms, end_ms)
        rows = self._fetch(self.url, json.dumps(request, separators=(",", ":")).encode())
        return parse_hyperliquid_candles(rows, coin, timeframe, self.now_ms())

    def latest(self, symbol: str, timeframe: str, limit: int) -> HistoryPage:
        now = int(self._clock() * 1000)
        page = self._range(symbol, timeframe, now - self._span(timeframe, limit), now)
        return HistoryPage(page.bars[-limit:], page.forming)

    def since(self, symbol: str, timeframe: str, from_open_ms: int) -> HistoryPage:
        end = from_open_ms + self._span(timeframe, self.page_limit) - 1
        page = self._range(symbol, timeframe, from_open_ms, end)
        bars = [b for b in page.bars if b.ts_open >= from_open_ms][: self.page_limit]
        forming = page.forming if any(b.ts_open == page.forming for b in bars) else None
        return HistoryPage(bars, forming)


def fill_gap(
    source: HistorySource, symbol: str, timeframe: str, from_open_ms: int, max_pages: int = 20
) -> HistoryPage:
    """Bars from ``from_open_ms`` (normally the newest closed bar) up to now, page by page. A gap
    longer than ``max_pages`` pages fetches only the newest page."""
    now = source.now_ms()
    if buckets_between(timeframe, from_open_ms, now) + 1 > max_pages * source.page_limit:
        return source.latest(symbol, timeframe, source.page_limit)
    by_open: dict[int, NormalizedBar] = {}
    forming: int | None = None
    start = from_open_ms
    for _ in range(max_pages):
        page = source.since(symbol, timeframe, start)
        by_open.update((b.ts_open, b) for b in page.bars)
        forming = page.forming
        if not page.bars or page.forming is not None or len(page.bars) < source.page_limit:
            break
        start = next_open(timeframe, page.bars[-1].ts_open)
        if start > now:
            break
    return HistoryPage([by_open[t] for t in sorted(by_open)], forming)


# -- the feed --------------------------------------------------------------------------------------


def backoff_delay(
    attempt: int, rng: random.Random, base_s: float = 1.0, cap_s: float = 60.0
) -> float:
    """Equal-jitter exponential backoff: half of ``min(cap, base * 2**attempt)`` plus a uniform
    draw over the other half."""
    ceiling = min(cap_s, base_s * 2.0 ** min(attempt, 30))
    return ceiling / 2 + rng.uniform(0, ceiling / 2)


BarsHandler = Callable[[list[NormalizedBar]], Awaitable[None] | None]


@dataclass(slots=True)
class _Series:
    venue: LiveVenue
    symbol: str
    timeframe: str
    last_closed: int | None = None
    current: Kline | None = None
    confirm: asyncio.Task[None] | None = None
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)


@dataclass(slots=True)
class _VenueState:
    state: str = "idle"
    url: str | None = None
    connects: int = 0
    reconnects: int = 0
    shutdowns: int = 0
    rotations: int = 0
    last_frame_ms: int | None = None
    closed_bars: int = 0
    parse_errors: int = 0
    pings: int = 0
    pongs: int = 0
    confirm_fallbacks: int = 0
    last_error: str | None = None
    wake: asyncio.Event = field(default_factory=asyncio.Event)


class _Wake:
    pass


_WAKE = _Wake()
_FEED_ERRORS = (OSError, WebSocketException, TimeoutError, LiveParseError)


class LiveBarFeed:
    """Streams closed bars for ``markets`` to ``on_bars`` (one call per series and batch, oldest
    first) until :meth:`run`'s ``stop`` event is set. ``set_markets`` changes the markets of a
    running feed (the affected venues reconnect and backfill)."""

    def __init__(
        self,
        markets: Sequence[LiveMarket],
        on_bars: BarsHandler,
        *,
        backfill_bars: int = BINANCE_KLINES_LIMIT,
        binance_ws: str = BINANCE_WS_BASE,
        binance_rest: str = BINANCE_REST_BASE,
        hyperliquid_ws: str = HYPERLIQUID_WS_URL,
        hyperliquid_info: str = HYPERLIQUID_INFO_URL,
        fetch: JsonFetch = http_json,
        clock: Callable[[], float] = time.time,
        rng: random.Random | None = None,
        ping_interval_s: float = HYPERLIQUID_PING_INTERVAL_S,
        rotate_after_s: float = BINANCE_ROTATE_AFTER_S,
        confirm_delay_s: float = 1.5,
        backoff_base_s: float = 1.0,
        backoff_cap_s: float = 60.0,
    ) -> None:
        if not 1 <= backfill_bars <= BINANCE_KLINES_LIMIT:
            raise ValueError(f"backfill_bars must be 1..{BINANCE_KLINES_LIMIT}")
        self._on_bars = on_bars
        self._backfill_bars = backfill_bars
        self._binance_ws = binance_ws
        self._hyperliquid_ws = hyperliquid_ws
        self._rest: dict[LiveVenue, BinanceRest | HyperliquidRest] = {
            "binance": BinanceRest(binance_rest, fetch, clock),
            "hyperliquid": HyperliquidRest(hyperliquid_info, fetch, clock),
        }
        self._clock = clock
        self._rng = rng or random.Random()
        self._ping_interval_s = ping_interval_s
        self._rotate_after_s = rotate_after_s
        self._confirm_delay_s = confirm_delay_s
        self._backoff = (backoff_base_s, backoff_cap_s)
        self._markets: list[LiveMarket] = merge_markets(markets)
        self._series: dict[tuple[LiveVenue, str, str], _Series] = {}
        self._venues: dict[LiveVenue, _VenueState] = {v: _VenueState() for v in LIVE_VENUES}
        self._queues: dict[LiveVenue, asyncio.Queue[str | bytes | BaseException | _Wake]] = {}
        self._stopping = False
        self._sync_series()

    # -- public ---------------------------------------------------------------------------------

    @property
    def markets(self) -> list[LiveMarket]:
        return list(self._markets)

    def set_markets(self, markets: Sequence[LiveMarket]) -> None:
        merged = merge_markets(markets)
        before = {v: self._wanted(v) for v in LIVE_VENUES}
        self._markets = merged
        self._sync_series()
        for venue in LIVE_VENUES:
            if self._wanted(venue) != before[venue]:
                self._wake(venue)

    def status(self) -> dict[str, dict[str, Any]]:
        out: dict[str, dict[str, Any]] = {}
        for venue, s in self._venues.items():
            out[venue] = {
                "state": s.state,
                "url": s.url,
                "series": sorted(f"{sym}:{tf}" for (v, sym, tf) in self._series if v == venue),
                "connects": s.connects,
                "reconnects": s.reconnects,
                "shutdowns": s.shutdowns,
                "rotations": s.rotations,
                "last_frame_ms": s.last_frame_ms,
                "closed_bars": s.closed_bars,
                "parse_errors": s.parse_errors,
                "pings": s.pings,
                "pongs": s.pongs,
                "confirm_fallbacks": s.confirm_fallbacks,
                "last_error": s.last_error,
            }
        return out

    async def run(self, stop: asyncio.Event | None = None) -> None:
        stop = stop or asyncio.Event()
        self._stopping = False
        tasks = [asyncio.create_task(self._venue_loop(v), name=f"live-{v}") for v in LIVE_VENUES]
        try:
            await stop.wait()
        finally:
            self._stopping = True
            for venue in LIVE_VENUES:
                self._wake(venue)
            for task in tasks:
                task.cancel()
            for s in self._series.values():
                if s.confirm is not None:
                    s.confirm.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            for state in self._venues.values():
                state.state = "stopped"

    # -- internals ------------------------------------------------------------------------------

    def _wanted(self, venue: LiveVenue) -> tuple[tuple[str, str], ...]:
        return tuple(
            (m.symbol, tf) for m in self._markets if m.venue == venue for tf in m.timeframes
        )

    def _sync_series(self) -> None:
        wanted = {(v, s, tf) for v in LIVE_VENUES for s, tf in self._wanted(v)}
        for key in list(self._series):
            if key not in wanted:
                stale = self._series.pop(key)
                if stale.confirm is not None:
                    stale.confirm.cancel()
        for venue, symbol, tf in sorted(wanted):
            self._series.setdefault((venue, symbol, tf), _Series(venue, symbol, tf))

    def _wake(self, venue: LiveVenue) -> None:
        self._venues[venue].wake.set()
        queue = self._queues.get(venue)
        if queue is not None:
            queue.put_nowait(_WAKE)

    async def _venue_loop(self, venue: LiveVenue) -> None:
        state = self._venues[venue]
        attempt = 0
        while not self._stopping:
            wanted = self._wanted(venue)
            if not wanted:
                state.state = "idle"
                state.wake.clear()
                await state.wake.wait()
                continue
            state.wake.clear()
            try:
                ended = await self._session(venue, wanted)
                attempt = 0
                if ended == "closed":
                    await self._pause(venue, backoff_delay(0, self._rng, *self._backoff))
            except _FEED_ERRORS as error:
                if self._stopping:
                    break
                state.last_error = f"{type(error).__name__}: {error}"
                state.state = "reconnecting"
                log.warning("live %s: %s", venue, state.last_error)
                delay = backoff_delay(attempt, self._rng, *self._backoff)
                if isinstance(error, LiveHttpError) and error.retry_after_s is not None:
                    delay = max(delay, error.retry_after_s)
                attempt += 1
                await self._pause(venue, delay)
            state.reconnects += 1

    async def _pause(self, venue: LiveVenue, seconds: float) -> None:
        wake = self._venues[venue].wake
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(wake.wait(), timeout=seconds)

    def _connection_plan(
        self, venue: LiveVenue, wanted: Sequence[tuple[str, str]]
    ) -> tuple[str, list[str]]:
        if venue == "binance":
            streams = [f"{s.lower()}@kline_{tf}" for s, tf in wanted]
            return binance_combined_url(streams, self._binance_ws), []
        return self._hyperliquid_ws, [hyperliquid_subscribe(s, tf) for s, tf in wanted]

    async def _session(self, venue: LiveVenue, wanted: Sequence[tuple[str, str]]) -> str:
        """One connection: returns ``"rotate"`` (shutdown notice, lifetime, market change, stop)
        or ``"closed"`` (the server closed it); raises on failure."""
        state = self._venues[venue]
        url, subscriptions = self._connection_plan(venue, wanted)
        state.url = url
        state.state = "connecting" if state.connects == 0 else "reconnecting"
        queue: asyncio.Queue[str | bytes | BaseException | _Wake] = asyncio.Queue()
        proxy: Literal[True] | None = None if is_loopback(url) else True
        async with connect(
            url,
            proxy=proxy,
            open_timeout=15,
            close_timeout=5,
            ping_interval=20,
            ping_timeout=20,
            max_size=2**22,
        ) as ws:
            state.connects += 1
            self._queues[venue] = queue
            reader = asyncio.create_task(self._read(ws, queue))
            pinger = asyncio.create_task(self._ping(ws, state)) if venue == "hyperliquid" else None
            try:
                for message in subscriptions:
                    await ws.send(message)
                await self._backfill(venue)
                state.state = "live"
                state.last_error = None
                return await self._consume(venue, queue)
            finally:
                self._queues.pop(venue, None)
                reader.cancel()
                if pinger is not None:
                    pinger.cancel()
                await asyncio.gather(reader, *([pinger] if pinger else []), return_exceptions=True)

    async def _read(
        self, ws: ClientConnection, queue: asyncio.Queue[str | bytes | BaseException | _Wake]
    ) -> None:
        try:
            async for message in ws:
                queue.put_nowait(message)
            queue.put_nowait(ConnectionResetError("closed by the server"))
        except ConnectionClosed as closed:
            queue.put_nowait(closed)

    async def _ping(self, ws: ClientConnection, state: _VenueState) -> None:
        while True:
            await asyncio.sleep(self._ping_interval_s)
            await ws.send(HYPERLIQUID_PING)
            state.pings += 1

    async def _consume(
        self, venue: LiveVenue, queue: asyncio.Queue[str | bytes | BaseException | _Wake]
    ) -> str:
        state = self._venues[venue]
        deadline = time.monotonic() + self._rotate_after_s
        wanted = self._wanted(venue)
        while True:
            if self._stopping or self._wanted(venue) != wanted:
                return "rotate"
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                state.rotations += 1
                return "rotate"
            try:
                item = await asyncio.wait_for(queue.get(), timeout=remaining)
            except TimeoutError:
                continue
            if isinstance(item, _Wake):
                continue
            if isinstance(item, ConnectionClosed):
                if item.rcvd is not None and item.rcvd.code in (1000, 1001):
                    return "closed"
                raise item
            if isinstance(item, BaseException):
                if isinstance(item, ConnectionResetError):
                    return "closed"
                raise item
            state.last_frame_ms = int(self._clock() * 1000)
            parse = parse_binance_frame if venue == "binance" else parse_hyperliquid_frame
            try:
                events = parse(item)
            except LiveParseError as error:
                state.parse_errors += 1
                state.last_error = f"parse: {error}"
                log.warning("live %s: %s", venue, error)
                continue
            for event in events:
                if isinstance(event, Shutdown):
                    state.shutdowns += 1
                    return "rotate"
                if isinstance(event, Pong):
                    state.pongs += 1
                elif isinstance(event, SubscriptionReply) and not event.ok:
                    state.last_error = f"subscription: {event.detail}"
                elif isinstance(event, ControlReply) and event.error is not None:
                    state.last_error = f"control: {event.error}"
                elif isinstance(event, Kline):
                    await self._on_kline(event)

    async def _on_kline(self, k: Kline) -> None:
        series = self._series.get((k.venue, k.symbol, k.timeframe))
        if series is None:
            return
        if k.venue == "binance":
            if k.final:
                await self._emit(series, [k.bar()])
            return
        current = series.current
        if current is not None and k.open_ms < current.open_ms:
            return
        series.current = k
        # A push for a newer bucket closes the previous one: read it back from REST.
        rolled = current is not None and k.open_ms > current.open_ms
        if (
            current is not None
            and rolled
            and (series.last_closed is None or current.open_ms > series.last_closed)
            and (series.confirm is None or series.confirm.done())
        ):
            series.confirm = asyncio.create_task(self._confirm(series, current))

    async def _confirm(self, series: _Series, rolled: Kline) -> None:
        state = self._venues[series.venue]
        rest = self._rest[series.venue]
        while True:
            await asyncio.sleep(self._confirm_delay_s)
            current = series.current
            newest = current.open_ms if current is not None else rolled.open_ms + 1
            start = series.last_closed if series.last_closed is not None else rolled.open_ms
            try:
                page = await asyncio.to_thread(
                    fill_gap, rest, series.symbol, series.timeframe, start
                )
            except _FEED_ERRORS as error:
                state.confirm_fallbacks += 1
                state.last_error = f"confirm: {type(error).__name__}: {error}"
                log.warning("live %s %s: %s", series.venue, series.symbol, state.last_error)
                await self._emit(series, [rolled.bar()])
            else:
                # The roll proves every bucket before the newest pushed one has closed.
                bars = [b for b in page.bars if b.ts_open < newest]
                if not any(b.ts_open == rolled.open_ms for b in bars):
                    state.confirm_fallbacks += 1
                    bars = sorted([*bars, rolled.bar()], key=lambda b: b.ts_open)
                await self._emit(series, bars)
            # Another roll while this one was confirmed: confirm the bucket it closed too.
            latest = series.current
            if current is None or latest is None or latest.open_ms == current.open_ms:
                return
            rolled = current

    async def _backfill(self, venue: LiveVenue) -> None:
        rest = self._rest[venue]
        if isinstance(rest, BinanceRest):
            await asyncio.to_thread(rest.sync_clock)
        for (v, symbol, tf), series in list(self._series.items()):
            if v != venue:
                continue
            if series.last_closed is None:
                page = await asyncio.to_thread(rest.latest, symbol, tf, self._backfill_bars)
            else:
                page = await asyncio.to_thread(fill_gap, rest, symbol, tf, series.last_closed)
            await self._emit(series, page.closed)

    async def _emit(self, series: _Series, bars: Sequence[NormalizedBar]) -> None:
        async with series.lock:
            fresh = [
                b
                for b in sorted(bars, key=lambda b: b.ts_open)
                if series.last_closed is None or b.ts_open > series.last_closed
            ]
            if not fresh:
                return
            series.last_closed = fresh[-1].ts_open
            self._venues[series.venue].closed_bars += len(fresh)
            try:
                result = self._on_bars(fresh)
                if result is not None:
                    await result
            except Exception as error:  # a failing consumer must not stop the feed
                self._venues[series.venue].last_error = f"handler: {error}"
                log.exception("live %s %s: bar handler failed", series.venue, series.symbol)
