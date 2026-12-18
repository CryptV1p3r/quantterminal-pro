"""Live bar feed: parsing, bar-close reconciliation, gap backfill and connection handling.

The end-to-end tests run :class:`LiveBarFeed` and the ``quantterminal live`` command against
local stand-ins for the Binance and Hyperliquid hosts (a websockets server and an HTTP server)
that replay the recorded-format sessions in ``fixtures/live`` (written by
``scripts/reference/live_fixtures.py``) and compare the closed bars with the ground truth
aggregated from every simulated trade.
"""

from __future__ import annotations

import asyncio
import json
import random
import threading
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, TypedDict
from urllib.parse import parse_qs, urlsplit

import pytest
from websockets.asyncio.server import ServerConnection, serve

from quantterminal import DataLake, NormalizedBar, PrimitiveKind
from quantterminal import live as lv
from quantterminal.cli import main

from conftest import REPO_ROOT

LIVE = REPO_ROOT / "fixtures" / "live"
MINUTE = 60_000
TRUTH_FIELDS = ("ts_open", "open", "high", "low", "close", "volume", "trades_count")


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


def frames(name: str) -> list[tuple[int, str]]:
    lines = (LIVE / name).read_text().splitlines()
    return [(int(row["recv_ms"]), str(row["frame"])) for row in map(json.loads, lines)]


def fixture(name: str) -> Any:
    return json.loads((LIVE / name).read_text())


def truth_rows(bars: list[NormalizedBar], start_ms: int) -> list[dict[str, Any]]:
    return [
        {"quote_volume": b.quote_volume, **{f: getattr(b, f) for f in TRUTH_FIELDS}}
        for b in bars
        if b.ts_open >= start_ms
    ]


def binance_row(bar: dict[str, Any], span_ms: int) -> list[Any]:
    """A truth bar as a ``/api/v3/klines`` row."""
    t = int(bar["ts_open"])
    return [
        t, repr(bar["open"]), repr(bar["high"]), repr(bar["low"]), repr(bar["close"]),
        repr(bar["volume"]), t + span_ms - 1, repr(bar["quote_volume"]),
        int(bar["trades_count"]), "0", "0", "0",
    ]  # fmt: skip


def as_coin(text: str, coin: str) -> str:
    """The recorded Hyperliquid BTC session as another coin streams it (``xyz:XYZ100``)."""
    quoted = json.dumps(coin)
    return text.replace('"coin":"BTC"', f'"coin":{quoted}').replace('"s":"BTC"', f'"s":{quoted}')


def hyperliquid_row(bar: dict[str, Any], coin: str = "BTC") -> dict[str, Any]:
    t = int(bar["ts_open"])
    return {
        "t": t, "T": t + MINUTE - 1, "s": coin, "i": "1m", "o": repr(bar["open"]),
        "c": repr(bar["close"]), "h": repr(bar["high"]), "l": repr(bar["low"]),
        "v": repr(bar["volume"]), "n": int(bar["trades_count"]),
    }  # fmt: skip


# -- pure parts ------------------------------------------------------------------------------------


def test_binance_kline_and_control_frames() -> None:
    kline = {
        "stream": "btcusdt@kline_1m",
        "data": {
            "e": "kline", "E": 1, "s": "BTCUSDT",
            "k": {
                "t": 60_000, "T": 119_999, "s": "BTCUSDT", "i": "1m", "f": 10, "L": 12,
                "o": "-1.50", "c": "2", "h": "3", "l": "-2", "v": "4", "n": 3, "x": True,
                "q": "5.5", "V": "1", "Q": "1", "B": "0",
            },
        },
    }  # fmt: skip
    (event,) = lv.parse_binance_frame(json.dumps(kline))
    assert isinstance(event, lv.Kline)
    assert event.final
    bar = event.bar()
    assert (bar.ts_open, bar.open, bar.low, bar.quote_volume, bar.trades_count) == (
        60_000,
        -1.5,
        -2.0,
        5.5,
        3,
    )  # negative prices are valid (spreads)
    shutdown = '{"stream":"!serverShutdown","data":{"e":"serverShutdown","E":5,"T":9}}'
    assert lv.parse_binance_frame(shutdown) == [lv.Shutdown(9)]
    assert lv.parse_binance_frame('{"result":null,"id":3}') == [lv.ControlReply(3, None, None)]
    (error,) = lv.parse_binance_frame('{"error":{"code":2,"msg":"bad"},"id":4}')
    assert isinstance(error, lv.ControlReply)
    assert error.error == "2: bad"
    trade = '{"stream":"btcusdt@aggTrade","data":{"e":"aggTrade","s":"BTCUSDT"}}'
    with pytest.raises(lv.LiveParseError, match="klines"):
        lv.parse_binance_frame(trade)
    with pytest.raises(lv.LiveParseError, match="JSON"):
        lv.parse_binance_frame("{nope")
    bad = json.loads(json.dumps(kline))
    bad["data"]["k"]["c"] = "NaN"
    with pytest.raises(lv.LiveParseError, match="finite"):
        lv.parse_binance_frame(json.dumps(bad))
    bad["data"]["k"]["c"] = "2"
    bad["data"]["k"]["x"] = "true"
    with pytest.raises(lv.LiveParseError, match="boolean"):
        lv.parse_binance_frame(json.dumps(bad))


def test_hyperliquid_frames() -> None:
    candle = {"t": 0, "T": 59_999, "s": "BTC", "i": "1m", "o": "10", "c": "11", "h": "12",
              "l": "9", "v": "2.5", "n": 4}  # fmt: skip
    (event,) = lv.parse_hyperliquid_frame(json.dumps({"channel": "candle", "data": candle}))
    assert isinstance(event, lv.Kline)
    assert not event.final
    assert event.quote_volume is None
    assert event.bar().quote_volume == pytest.approx(2.5 * (12 + 9 + 11) / 3)
    assert lv.parse_hyperliquid_frame('{"channel":"pong"}') == [lv.Pong()]
    sub = '{"channel":"subscriptionResponse","data":{"method":"subscribe"}}'
    assert lv.parse_hyperliquid_frame(sub) == [lv.SubscriptionReply(True, '{"method":"subscribe"}')]
    assert lv.parse_hyperliquid_frame('{"channel":"error","data":"Invalid"}') == [
        lv.SubscriptionReply(False, "Invalid")
    ]
    with pytest.raises(lv.LiveParseError, match="candles"):
        lv.parse_hyperliquid_frame('{"channel":"trades","data":[]}')
    with pytest.raises(lv.LiveParseError, match=r"candle\.n"):
        lv.parse_hyperliquid_frame(json.dumps({"channel": "candle", "data": {**candle, "n": 1.5}}))


def test_rest_pages_mark_the_forming_bar() -> None:
    rest = fixture("binance-btcusdt-rest.json")
    page = lv.parse_binance_klines(rest["1m"]["rows"], "BTCUSDT", "1m", rest["1m"]["recv_ms"])
    assert page.forming == rest["1m"]["rows"][-1][0]
    assert len(page.closed) == len(page.bars) - 1
    later = rest["1m"]["rows"][-1][6] + 1
    assert lv.parse_binance_klines(rest["1m"]["rows"], "BTCUSDT", "1m", later).forming is None
    with pytest.raises(lv.LiveParseError, match="ascending"):
        lv.parse_binance_klines(rest["1m"]["rows"][::-1], "BTCUSDT", "1m", later)

    hl = fixture("hyperliquid-btc-rest.json")
    page = lv.parse_hyperliquid_candles(hl["rows"], "BTC", "1m", hl["recv_ms"])
    assert page.forming == hl["rows"][-1]["t"]
    last = page.bars[-1]
    assert last.quote_volume == pytest.approx(last.volume * (last.high + last.low + last.close) / 3)
    with pytest.raises(lv.LiveParseError, match="interval"):
        lv.parse_hyperliquid_candles(hl["rows"], "BTC", "5m", hl["recv_ms"])
    request = lv.hyperliquid_candle_request("BTC", "1m", 1, 2)
    assert request == {
        "type": "candleSnapshot",
        "req": {"coin": "BTC", "interval": "1m", "startTime": 1, "endTime": 2},
    }
    assert lv.binance_klines_url("BTCUSDT", "1m", start_ms=5, limit=10, base="https://x") == (
        "https://x/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=10&startTime=5"
    )
    with pytest.raises(ValueError, match="limit"):
        lv.binance_klines_url("BTCUSDT", "1m", limit=1001)


def test_markets_buckets_and_backoff() -> None:
    m = lv.LiveMarket.parse("binance", " btcusdt:1m, 5m ")
    assert m == lv.LiveMarket("binance", "BTCUSDT", ("1m", "5m"))
    assert lv.LiveMarket.parse("hyperliquid", "BTC").timeframes == ("1m",)
    # Builder-dex coins carry a colon of their own (Trade[XYZ]'s S&P 500 and Nasdaq-100 perps).
    assert lv.LiveMarket.parse("hyperliquid", "xyz:SP500") == lv.LiveMarket(
        "hyperliquid", "xyz:SP500", ("1m",)
    )
    assert lv.LiveMarket.parse("hyperliquid", " xyz:XYZ100:1m,4h ") == lv.LiveMarket(
        "hyperliquid", "xyz:XYZ100", ("1m", "4h")
    )
    assert lv.LiveMarket.parse("hyperliquid", "kPEPE:5m").symbol == "kPEPE"
    assert lv.hyperliquid_candle_request("xyz:SP500", "1m", 1, 2)["req"]["coin"] == "xyz:SP500"
    for venue, text in [
        ("binance", "BTC-USDT:1m"),
        ("hyperliquid", "BTC:1s"),
        ("binance", "X:"),
        ("binance", "xyz:SP500"),
        ("hyperliquid", "XYZ:SP500"),
        ("hyperliquid", "xyz:SP 500:1m"),
        ("hyperliquid", "a:b:c"),
    ]:
        with pytest.raises(ValueError, match=r"symbol|bars"):
            lv.LiveMarket.parse(venue, text)  # type: ignore[arg-type]
    merged = lv.merge_markets([m, lv.LiveMarket("binance", "BTCUSDT", ("5m", "1h"))])
    assert merged == [lv.LiveMarket("binance", "BTCUSDT", ("1m", "5m", "1h"))]

    dec, jan, feb = 1_796_083_200_000, 1_798_761_600_000, 1_801_440_000_000  # 2026-12-01 ...
    assert lv.next_open("1M", dec) == jan  # months step by calendar month across the year
    assert lv.next_open("1M", jan) == feb
    assert lv.buckets_between("1M", dec, feb + 1) == 2
    assert lv.buckets_between("1m", 0, 59_999) == 0
    assert lv.buckets_between("1m", 0, 180_000) == 3

    rng = random.Random(1)
    for attempt, ceiling in [(0, 1.0), (1, 2.0), (3, 8.0), (10, 60.0), (40, 60.0)]:
        for _ in range(50):
            delay = lv.backoff_delay(attempt, rng)
            assert ceiling / 2 <= delay <= ceiling


def test_binance_final_klines_equal_the_truth() -> None:
    truth = fixture("binance-btcusdt-truth.json")["finals"]
    finals: dict[str, list[NormalizedBar]] = {"1m": [], "3m": []}
    for _, frame in frames("binance-btcusdt.jsonl"):
        if "@kline_" not in frame:
            continue
        for event in lv.parse_binance_frame(frame):
            assert isinstance(event, lv.Kline)
            if event.final:
                finals[event.timeframe].append(event.bar())
    for tf in finals:
        assert truth_rows(finals[tf], 0) == truth[tf]


class _Source:
    page_limit = 2

    def __init__(self, opens: list[int], now: int) -> None:
        self.opens = opens
        self.now = now
        self.calls: list[int] = []

    def now_ms(self) -> int:
        return self.now

    def _bar(self, t: int) -> NormalizedBar:
        return NormalizedBar(symbol="X", venue="binance", asset_class="CRYPTO", timeframe="1m",
                             ts_open=t, open=1, high=1, low=1, close=1, volume=0,
                             quote_volume=0, trades_count=0)  # fmt: skip

    def latest(self, symbol: str, timeframe: str, limit: int) -> lv.HistoryPage:
        self.calls.append(-1)
        return lv.HistoryPage([self._bar(t) for t in self.opens[-limit:]], self.opens[-1])

    def since(self, symbol: str, timeframe: str, from_open_ms: int) -> lv.HistoryPage:
        self.calls.append(from_open_ms)
        rows = [t for t in self.opens if t >= from_open_ms][: self.page_limit]
        forming = self.opens[-1] if rows and rows[-1] == self.opens[-1] else None
        return lv.HistoryPage([self._bar(t) for t in rows], forming)


def test_gap_fill_pages_forward_and_resets_on_a_long_gap() -> None:
    opens = [i * MINUTE for i in range(7)]
    source = _Source(opens, now=6 * MINUTE + 10)
    page = lv.fill_gap(source, "X", "1m", MINUTE)
    assert [b.ts_open for b in page.bars] == opens[1:]
    assert page.forming == opens[-1]
    assert [b.ts_open for b in page.closed] == opens[1:-1]
    assert source.calls == [MINUTE, 3 * MINUTE, 5 * MINUTE]
    long_gap = lv.fill_gap(source, "X", "1m", 0, max_pages=2)
    assert [b.ts_open for b in long_gap.bars] == opens[-2:]
    assert source.calls[-1] == -1


# -- local venues ----------------------------------------------------------------------------------


class Urls(TypedDict):
    binance_ws: str
    binance_rest: str
    hyperliquid_ws: str
    hyperliquid_info: str


@dataclass
class VenueLog:
    ws_paths: list[str]
    rest: list[str]
    pong_rtts: list[float]
    hl_received: list[str]


class Venues:
    """Local Binance and Hyperliquid stand-ins replaying ``fixtures/live`` on a simulated clock."""

    def __init__(
        self,
        *,
        start_ms: int,
        hl_speed: float = 100.0,
        hl_confirm_fails: bool = False,
        hl_coin: str = "BTC",
    ):
        self.now_ms = float(start_ms)
        self.hl_coin = hl_coin
        self.hl_speed = hl_speed
        self.hl_confirm_fails = hl_confirm_fails
        self.log = VenueLog([], [], [], [])
        self.binance_connections = 0
        self.backfilled = threading.Event()
        self.hl_current: dict[str, Any] | None = None
        self.hl_info_calls = 0
        self.b_frames = frames("binance-btcusdt.jsonl")
        self.b_rest = fixture("binance-btcusdt-rest.json")
        self.b_truth = fixture("binance-btcusdt-truth.json")["finals"]
        self.h_frames = [(r, as_coin(f, hl_coin)) for r, f in frames("hyperliquid-btc.jsonl")]
        self.h_rest = json.loads(as_coin(json.dumps(fixture("hyperliquid-btc-rest.json")), hl_coin))
        self.h_truth = fixture("hyperliquid-btc-truth.json")["finals"]
        self.shutdown_index = next(
            i for i, (_, f) in enumerate(self.b_frames) if "serverShutdown" in f
        )
        self._loop = asyncio.new_event_loop()
        self._ready = threading.Event()
        self._stop: asyncio.Future[None] | None = None

    def clock(self) -> float:
        return self.now_ms / 1000

    # -- REST

    def _klines(self, query: dict[str, list[str]]) -> list[Any]:
        interval = query["interval"][0]
        limit = int(query["limit"][0])
        if "startTime" in query:
            start = int(query["startTime"][0])
            if interval == "1m":
                rows: list[Any] = self.b_rest["gap_1m"]["rows"]
            else:
                rows = [binance_row(b, 3 * MINUTE) for b in self.b_truth[interval]]
            return [r for r in rows if r[0] >= start][:limit]
        if interval in self.b_rest:
            served = self.b_rest[interval]["rows"][-limit:]
            self.log.rest.append(f"latest {interval}")
            if {"latest 1m", "latest 3m"} <= set(self.log.rest):
                self.backfilled.set()
            return list(served)
        return []

    def _candles(self, body: dict[str, Any]) -> list[Any]:
        req = body["req"]
        if req["coin"] != self.hl_coin:
            return []
        rows = {int(r["t"]): r for r in self.h_rest["rows"]}
        for bar in self.h_truth:
            if int(bar["ts_open"]) + MINUTE - 1 < self.now_ms:
                rows[int(bar["ts_open"])] = hyperliquid_row(bar, self.hl_coin)
        if self.hl_current is not None:
            rows.setdefault(int(self.hl_current["t"]), self.hl_current)
        return [rows[t] for t in sorted(rows) if req["startTime"] <= t <= req["endTime"]]

    def _http(self) -> ThreadingHTTPServer:
        venues = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                return

            def _send(self, status: int, payload: Any) -> None:
                data = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self) -> None:
                url = urlsplit(self.path)
                if url.path == "/api/v3/time":
                    self._send(200, {"serverTime": int(venues.now_ms)})
                elif url.path == "/api/v3/klines":
                    query = parse_qs(url.query)
                    if "startTime" in query:
                        venues.log.rest.append(
                            f"from {query['interval'][0]} {query['startTime'][0]}"
                        )
                    self._send(200, venues._klines(query))
                else:
                    self._send(404, {"code": -1, "msg": "not found"})

            def do_POST(self) -> None:
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                venues.hl_info_calls += 1
                venues.log.rest.append(f"candleSnapshot {body['req']['startTime']}")
                if venues.hl_info_calls == 1:
                    venues.backfilled.set()
                elif venues.hl_confirm_fails:
                    self._send(500, {"error": "unavailable"})
                    return
                self._send(200, venues._candles(body))

        return ThreadingHTTPServer(("127.0.0.1", 0), Handler)

    # -- WebSocket

    async def _binance(self, ws: ServerConnection) -> None:
        path = ws.request.path if ws.request is not None else ""
        self.log.ws_paths.append(path)
        streams = set(parse_qs(urlsplit(path).query)["streams"][0].split("/"))
        index = self.binance_connections
        self.binance_connections += 1
        started = time.monotonic()
        pong = await ws.ping(b"qt-ping")  # resolves only on a pong carrying this payload
        await asyncio.wait_for(pong, 5)
        self.log.pong_rtts.append(time.monotonic() - started)
        if index == 0:
            await asyncio.to_thread(self.backfilled.wait, 10)
            batch = self.b_frames[: self.shutdown_index + 1]
        else:
            batch = self.b_frames[self.shutdown_index + 1 :]
        for _, frame in batch:
            stream = str(json.loads(frame)["stream"])
            if stream in streams or stream.startswith("!"):
                if "serverShutdown" in frame:
                    self.now_ms = self.b_rest["gap_1m"]["recv_ms"]
                await ws.send(frame)
        await ws.wait_closed()

    async def _hyperliquid(self, ws: ServerConnection) -> None:
        subscribed = asyncio.Event()

        async def listen() -> None:
            async for message in ws:
                text = message if isinstance(message, str) else message.decode()
                self.log.hl_received.append(text)
                request = json.loads(text)
                if request.get("method") == "ping":
                    await ws.send('{"channel":"pong"}')
                elif request.get("method") == "subscribe":
                    reply = {"method": "subscribe", "subscription": request["subscription"]}
                    await ws.send(json.dumps({"channel": "subscriptionResponse", "data": reply}))
                    subscribed.set()

        listener = asyncio.create_task(listen())
        await subscribed.wait()
        await asyncio.to_thread(self.backfilled.wait, 10)
        previous: int | None = None
        for recv, frame in self.h_frames:
            if '"channel":"candle"' not in frame:
                continue
            if previous is not None:
                await asyncio.sleep((recv - previous) / self.hl_speed / 1000)
            previous = recv
            self.now_ms = recv
            self.hl_current = json.loads(frame)["data"]
            await ws.send(frame)
        await listener

    async def _route(self, ws: ServerConnection) -> None:
        path = ws.request.path if ws.request is not None else ""
        if path.startswith("/binance/"):
            await self._binance(ws)
        else:
            await self._hyperliquid(ws)

    def _serve(self) -> None:
        asyncio.set_event_loop(self._loop)

        async def main() -> None:
            async with serve(self._route, "127.0.0.1", 0) as server:
                self.ws_port = server.sockets[0].getsockname()[1]
                self._stop = self._loop.create_future()
                self._ready.set()
                await self._stop

        self._loop.run_until_complete(main())

    def __enter__(self) -> Venues:
        self._httpd = self._http()
        self.http_port = self._httpd.server_address[1]
        threading.Thread(target=self._httpd.serve_forever, daemon=True).start()
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()
        assert self._ready.wait(10)
        return self

    def __exit__(self, *exc: object) -> None:
        stop = self._stop
        if stop is not None:
            self._loop.call_soon_threadsafe(stop.set_result, None)
        self._thread.join(10)
        self._httpd.shutdown()

    def urls(self) -> Urls:
        return {
            "binance_ws": f"ws://127.0.0.1:{self.ws_port}/binance",
            "binance_rest": f"http://127.0.0.1:{self.http_port}",
            "hyperliquid_ws": f"ws://127.0.0.1:{self.ws_port}/hyperliquid",
            "hyperliquid_info": f"http://127.0.0.1:{self.http_port}/info",
        }


@pytest.fixture
def binance_venue() -> Iterator[Venues]:
    rest = fixture("binance-btcusdt-rest.json")
    with Venues(start_ms=rest["1m"]["recv_ms"]) as venues:
        yield venues


async def until(check: Callable[[], bool], timeout: float = 15.0) -> None:
    deadline = time.monotonic() + timeout
    while not check():
        assert time.monotonic() < deadline, "timed out"
        await asyncio.sleep(0.02)


def collector() -> tuple[dict[str, list[NormalizedBar]], Callable[[list[NormalizedBar]], None]]:
    got: dict[str, list[NormalizedBar]] = {}

    def on_bars(bars: list[NormalizedBar]) -> None:
        got.setdefault(bars[0].timeframe, []).extend(bars)

    return got, on_bars


@pytest.mark.anyio
async def test_binance_feed_reconciles_closes_and_fills_the_gap_after_shutdown(
    binance_venue: Venues,
) -> None:
    truth = fixture("binance-btcusdt-truth.json")["finals"]
    got, on_bars = collector()
    feed = lv.LiveBarFeed(
        [lv.LiveMarket("binance", "BTCUSDT", ("1m", "3m"))],
        on_bars,
        clock=binance_venue.clock,
        rng=random.Random(3),
        backoff_base_s=0.05,
        **binance_venue.urls(),
    )
    stop = asyncio.Event()
    runner = asyncio.create_task(feed.run(stop))
    last_1m, last_3m = truth["1m"][-1]["ts_open"], truth["3m"][-1]["ts_open"]
    await until(
        lambda: (
            any(b.ts_open == last_1m for b in got.get("1m", []))
            and any(b.ts_open == last_3m for b in got.get("3m", []))
        )
    )
    # The last bars can arrive in the reconnect's gap fill, which runs series by series; the
    # venue turns live once every series is filled, a moment after the last bar is handed over.
    await until(lambda: feed.status()["binance"]["state"] == "live", timeout=5.0)
    status = feed.status()["binance"]
    assert status["state"] == "live"
    stop.set()
    await runner

    log = binance_venue.log
    assert log.ws_paths[0] == "/binance/stream?streams=btcusdt@kline_1m/btcusdt@kline_3m"
    assert len(log.ws_paths) == 2  # serverShutdown -> one reconnect
    assert len(log.pong_rtts) == 2
    assert all(rtt < 1.0 for rtt in log.pong_rtts)  # protocol pings answered at once
    assert status["shutdowns"] == 1
    assert status["connects"] == 2
    assert status["parse_errors"] == 0
    # The reconnect filled the gap from the newest closed bar of each series.
    assert f"from 1m {truth['1m'][-2]['ts_open']}" in log.rest
    assert f"from 3m {last_3m}" in log.rest
    for tf in ("1m", "3m"):
        opens = [b.ts_open for b in got[tf]]
        assert opens == sorted(set(opens)), "each bar is delivered once, in order"
        assert truth_rows(got[tf], truth[tf][0]["ts_open"]) == truth[tf]
    # The backfill delivered the closed history; the snapshot's forming bar waited for its close.
    history = fixture("binance-btcusdt-rest.json")["1m"]["rows"]
    assert got["1m"][0].ts_open == history[0][0]
    assert history[-1][0] == truth["1m"][0]["ts_open"]


def _hyperliquid_feed(venues: Venues, on_bars: lv.BarsHandler) -> lv.LiveBarFeed:
    return lv.LiveBarFeed(
        [lv.LiveMarket("hyperliquid", venues.hl_coin, ("1m",))],
        on_bars,
        clock=venues.clock,
        rng=random.Random(5),
        ping_interval_s=0.2,
        confirm_delay_s=1.5 / venues.hl_speed,
        backoff_base_s=0.05,
        **venues.urls(),
    )


@pytest.mark.anyio
@pytest.mark.parametrize("coin", ["BTC", "xyz:XYZ100"])  # first dex, and a builder-dex coin
async def test_hyperliquid_feed_confirms_rolled_candles_and_pings(coin: str) -> None:
    rest = fixture("hyperliquid-btc-rest.json")
    truth = fixture("hyperliquid-btc-truth.json")["finals"]
    with Venues(start_ms=rest["recv_ms"], hl_coin=coin) as venues:
        got, on_bars = collector()
        feed = _hyperliquid_feed(venues, on_bars)
        stop = asyncio.Event()
        runner = asyncio.create_task(feed.run(stop))
        last = truth[-1]["ts_open"]
        await until(lambda: any(b.ts_open == last for b in got.get("1m", [])))
        status = feed.status()["hyperliquid"]
        stop.set()
        await runner

    subscribe = json.loads(venues.log.hl_received[0])
    assert subscribe == {
        "method": "subscribe",
        "subscription": {"type": "candle", "coin": coin, "interval": "1m"},
    }
    pings = [m for m in venues.log.hl_received if m == lv.HYPERLIQUID_PING]
    assert len(pings) >= 5
    assert status["pongs"] >= len(pings) - 1
    assert status["confirm_fallbacks"] == 0
    bars = got["1m"]
    assert {b.symbol for b in bars} == {coin}
    opens = [b.ts_open for b in bars]
    assert opens == sorted(set(opens))
    assert opens[0] == rest["rows"][0]["t"]
    assert rest["rows"][-1]["t"] == truth[0]["ts_open"]  # the backfill left it forming
    finals = [b for b in bars if b.ts_open >= truth[0]["ts_open"]]
    assert [{f: getattr(b, f) for f in TRUTH_FIELDS} for b in finals] == [
        {f: bar[f] for f in TRUTH_FIELDS} for bar in truth
    ]
    for b in finals:  # Hyperliquid candles carry no quote volume: typical-price estimate
        assert b.quote_volume == pytest.approx(b.volume * (b.high + b.low + b.close) / 3)


@pytest.mark.anyio
async def test_hyperliquid_feed_falls_back_to_the_last_push_when_rest_fails() -> None:
    rest = fixture("hyperliquid-btc-rest.json")
    truth = fixture("hyperliquid-btc-truth.json")["finals"]
    last_push: dict[int, NormalizedBar] = {}
    for _, frame in frames("hyperliquid-btc.jsonl"):
        if '"channel":"candle"' in frame:
            (k,) = lv.parse_hyperliquid_frame(frame)
            assert isinstance(k, lv.Kline)
            last_push[k.open_ms] = k.bar()
    with Venues(start_ms=rest["recv_ms"], hl_confirm_fails=True) as venues:
        got, on_bars = collector()
        feed = _hyperliquid_feed(venues, on_bars)
        stop = asyncio.Event()
        runner = asyncio.create_task(feed.run(stop))
        last = truth[-1]["ts_open"]
        await until(lambda: any(b.ts_open == last for b in got.get("1m", [])))
        status = feed.status()["hyperliquid"]
        stop.set()
        await runner
    assert status["confirm_fallbacks"] == len(truth)
    assert "confirm" in (status["last_error"] or "")
    finals = [b for b in got["1m"] if b.ts_open >= truth[0]["ts_open"]]
    assert finals == [last_push[bar["ts_open"]] for bar in truth]


def test_live_command_upserts_closed_bars(
    binance_venue: Venues, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    truth = fixture("binance-btcusdt-truth.json")["finals"]
    urls = binance_venue.urls()
    lake_path = tmp_path / "live.duckdb"
    argv = [
        "live", str(lake_path), "--binance", "btcusdt:1m,3m", "--seconds", "4",
        "--binance-ws", urls["binance_ws"], "--binance-rest", urls["binance_rest"],
    ]  # fmt: skip
    assert main(argv) == 0
    out, err = capsys.readouterr()
    summary = json.loads(out)
    assert summary["command"] == "live"
    assert summary["markets"] == [
        {"venue": "binance", "symbol": "BTCUSDT", "timeframes": ["1m", "3m"]}
    ]
    assert summary["status"]["binance"]["shutdowns"] == 1
    assert "binance:BTCUSDT:1m:" in err
    with DataLake(lake_path, read_only=True) as lake:
        rows = [b.model_dump() for b in lake.fetch(PrimitiveKind.BAR)]
    assert sum(summary["bars_written"].values()) >= len(rows)
    for tf in ("1m", "3m"):
        series = [r for r in rows if r["timeframe"] == tf]
        assert [{f: r[f] for f in (*TRUTH_FIELDS, "quote_volume")} for r in series
                if r["ts_open"] >= truth[tf][0]["ts_open"]] == truth[tf]  # fmt: skip


@pytest.mark.parametrize(
    "argv",
    [["live", "x.duckdb"], ["live", "x.duckdb", "--binance", "BTC-USDT:1m"]],
)
def test_live_command_rejects_bad_markets(argv: list[str], tmp_path: Path) -> None:
    argv = [argv[0], str(tmp_path / argv[1]), *argv[2:]]
    assert main(argv) == 1
