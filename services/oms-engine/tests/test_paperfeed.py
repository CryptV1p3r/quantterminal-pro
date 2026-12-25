"""Live prices for paper venues: symbols to markets, the exchanges' frames and trading rules, and
whole orders filled by a feed that talks to local copies of the Binance and Hyperliquid servers."""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import AsyncIterator, Callable, Sequence
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

import pytest
from helpers import bracket_order
from test_api import make_engine
from websockets.asyncio.server import ServerConnection, serve

from quantterminal import live as lv
from quantterminal_oms import paperfeed
from quantterminal_oms.domain import BracketPolicy, CancelRequested, InstrumentSpec
from quantterminal_oms.engine import Engine, RetryPolicy, now_ms
from quantterminal_oms.paperfeed import (
    BookFrame,
    Notice,
    PaperFeed,
    PriceSettings,
    TradeFrame,
    binance_spec,
    hyperliquid_spec,
    market_of,
    parse_binance,
    parse_hyperliquid,
)
from quantterminal_oms.server import ConfigError, build, describe, with_live_paper
from quantterminal_oms.store import Store
from quantterminal_oms.venues.base import OrderBook, PreviewRequest, VenueConfigError
from quantterminal_oms.venues.paper import PaperConfig, PaperTrade, PaperVenue

pytestmark = pytest.mark.anyio
LIVE = Path(__file__).parents[3] / "fixtures" / "live"


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


def recorded(name: str) -> list[str]:
    lines = (LIVE / name).read_text().splitlines()
    return [json.loads(line)["frame"] for line in lines]


# -- pure parts ------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("symbol", "market"),
    [
        ("BTC-USDT", ("binance", "BTCUSDT")),
        ("BTCTRY", ("binance", "BTCTRY")),
        ("BTC-PERP", ("hyperliquid", "BTC")),
        ("kPEPE-PERP", ("hyperliquid", "kPEPE")),
        ("xyz:SP500-PERP", ("hyperliquid", "xyz:SP500")),
        ("btc-usdt", None),
        ("AB CD", None),
        ("a:b:c-PERP", None),
    ],
)
def test_symbols_name_their_market(symbol: str, market: tuple[str, str] | None) -> None:
    assert market_of(symbol) == market


def test_recorded_binance_frames() -> None:
    events = []
    for frame in recorded("binance-btcusdt.jsonl"):
        stream = json.loads(frame).get("stream", "")
        if "@aggTrade" in stream or "@depth20" in stream or "serverShutdown" in frame:
            events += parse_binance(frame)
    trades = [e for e in events if isinstance(e, TradeFrame)]
    books = [e for e in events if isinstance(e, BookFrame)]
    assert Notice("shutdown") in events
    assert len(trades) > 100
    assert {t.aggressor for t in trades} == {"BUY", "SELL"}
    assert {t.market for t in trades} == {b.market for b in books} == {("binance", "BTCUSDT")}
    for book in books:
        assert len(book.bids) == len(book.asks) == 20
        assert book.bids[0].price < book.asks[0].price
        assert book.bids[0].price > book.bids[1].price
    raw = json.loads(next(f for f in recorded("binance-btcusdt.jsonl") if "aggTrade" in f))["data"]
    first = trades[0]
    assert (first.price, first.size, first.ts) == (float(raw["p"]), float(raw["q"]), raw["T"])
    assert first.aggressor == ("SELL" if raw["m"] else "BUY")
    assert parse_binance('{"result":null,"id":3}') == [Notice("reply")]
    assert parse_binance('{"error":{"code":2},"id":3}')[0] == Notice("error", '{"code": 2}')


def test_recorded_hyperliquid_frames() -> None:
    events = []
    for frame in recorded("hyperliquid-btc.jsonl"):
        if json.loads(frame)["channel"] in ("trades", "l2Book", "pong", "subscriptionResponse"):
            events += parse_hyperliquid(frame)
    trades = [e for e in events if isinstance(e, TradeFrame)]
    books = [e for e in events if isinstance(e, BookFrame)]
    assert len(trades) > 100
    assert {t.aggressor for t in trades} == {"BUY", "SELL"}
    assert {b.market for b in books} == {("hyperliquid", "BTC")}
    assert all(b.bids[0].price < b.asks[0].price and b.ts for b in books)
    assert Notice("pong") in events
    assert Notice("reply") in events


@pytest.mark.parametrize(
    ("parse", "frame"),
    [
        (parse_binance, "nope"),
        (parse_binance, "[]"),
        (parse_binance, '{"stream":"btcusdt@kline_1m","data":{"e":"kline"}}'),
        (parse_binance, '{"stream":"btcusdt@depth20@100ms","data":{"bids":[["1"]],"asks":[]}}'),
        (parse_binance, '{"stream":"x@aggTrade","data":{"e":"aggTrade","s":"X","p":"NaN"}}'),
        (parse_hyperliquid, '{"channel":"candle","data":{}}'),
        (parse_hyperliquid, '{"channel":"l2Book","data":{"coin":"BTC","time":1,"levels":[[]]}}'),
        (parse_hyperliquid, '{"channel":"trades","data":[{"coin":"BTC","side":"X"}]}'),
    ],
)
def test_malformed_frames_are_errors(parse: Callable[[str], Any], frame: str) -> None:
    with pytest.raises(lv.LiveParseError):
        parse(frame)


BTC_RULES = {
    "symbols": [
        {
            "symbol": "BTCUSDT",
            "status": "TRADING",
            "filters": [
                {"filterType": "PRICE_FILTER", "tickSize": "0.01000000"},
                {"filterType": "LOT_SIZE", "minQty": "0.00001000", "stepSize": "0.00001000"},
            ],
        }
    ]
}
HL_META = [
    {
        "universe": [
            {"name": "xyz:SP500", "szDecimals": 3},
            {"name": "xyz:OLD", "szDecimals": 1, "isDelisted": True},
        ]
    },
    [{"markPx": "6871.2"}, {"markPx": "1.0"}],
]


def test_trading_rules() -> None:
    assert binance_spec("BTC-USDT", "BTCUSDT", BTC_RULES) == InstrumentSpec(
        symbol="BTC-USDT", tick_size=0.01, lot_size=0.00001, min_qty=0.00001
    )
    halted = {"symbols": [{**BTC_RULES["symbols"][0], "status": "BREAK"}]}
    with pytest.raises(VenueConfigError, match="does not trade"):
        binance_spec("BTC-USDT", "BTCUSDT", halted)
    assert hyperliquid_spec("xyz:SP500-PERP", "xyz:SP500", HL_META) == InstrumentSpec(
        symbol="xyz:SP500-PERP", tick_size=0.1, lot_size=0.001, min_qty=0.001
    )
    with pytest.raises(VenueConfigError, match="does not trade"):
        hyperliquid_spec("xyz:OLD-PERP", "xyz:OLD", HL_META)


# -- a venue fed by local exchanges ---------------------------------------------------------------


class Exchanges:
    """Local Binance and Hyperliquid WebSocket servers: they answer subscriptions, remember them,
    and send what the test tells them to."""

    def __init__(self) -> None:
        self.paths: list[str] = []
        self.sent: list[dict[str, Any]] = []
        self.sockets: list[ServerConnection] = []
        self.url = ""
        self.fetched: list[str] = []

    async def handle(self, ws: ServerConnection) -> None:
        assert ws.request is not None
        self.paths.append(ws.request.path)
        self.sockets.append(ws)
        async for message in ws:
            self.sent.append(json.loads(message))

    async def push(self, frame: dict[str, Any]) -> None:
        await self.sockets[-1].send(json.dumps(frame))

    async def binance_book(self, pair: str, bid: float, ask: float, size: float = 5.0) -> None:
        data = {"lastUpdateId": 1, "bids": [[str(bid), str(size)]], "asks": [[str(ask), str(size)]]}
        await self.push({"stream": f"{pair.lower()}@depth20@100ms", "data": data})

    async def binance_trades(self, pair: str, *prices: float) -> None:
        for price in prices:
            data = {"e": "aggTrade", "s": pair, "p": str(price), "q": "1", "T": 1, "m": True}
            await self.push({"stream": f"{pair.lower()}@aggTrade", "data": data})

    def fetch(self, url: str, body: bytes | None) -> Any:
        self.fetched.append(url if body is None else f"{url} {body.decode()}")
        if "exchangeInfo" in url:
            pair = parse_qs(urlsplit(url).query)["symbol"][0]
            if pair != "BTCUSDT":
                raise lv.LiveHttpError(url, 400, None)
            return BTC_RULES
        if "ticker/price" in url:
            return [{"symbol": "BTCUSDT", "price": "1.0"}, {"symbol": "OLDUSDT", "price": "0"}]
        if body is not None and b"perpDexs" in body:
            return [None, {"name": "xyz", "fullName": "XYZ"}]
        return HL_META


@pytest.fixture
async def exchanges() -> AsyncIterator[Exchanges]:
    local = Exchanges()
    async with serve(local.handle, "127.0.0.1", 0) as server:
        port = next(iter(server.sockets)).getsockname()[1]
        local.url = f"ws://127.0.0.1:{port}"
        yield local


@pytest.fixture
async def desk(
    exchanges: Exchanges, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> AsyncIterator[tuple[Engine, PaperVenue, PaperFeed]]:
    monkeypatch.setattr(paperfeed, "CHECK_S", 0.05)
    monkeypatch.setattr(paperfeed, "BATCH_S", 0.0)
    paper = PaperVenue(
        {},
        config=PaperConfig(latency_ms=0),
        clock=now_ms,
        state_path=tmp_path / "paper.state.json",
    )
    engine = Engine(
        Store(tmp_path / "oms.sqlite"),
        {"paper": paper},
        retry=RetryPolicy(base_s=0.001, max_s=0.01),
    )
    feed = PaperFeed(
        [paper],
        lambda: [(b.order.venue, b.order.symbol) for b in engine.active()],
        PriceSettings(exchanges.url, "http://rest", f"{exchanges.url}/hl", "http://info"),
        clock=now_ms,
        fetch=exchanges.fetch,
        ready_s=2.0,
        backoff=(0.01, 0.02),
    )
    await engine.start()
    await feed.start()
    yield engine, paper, feed
    await feed.stop()
    await engine.stop()
    engine.store.close()


async def until(check: Callable[[], bool], timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while not check():
        assert time.monotonic() < deadline, "timed out"
        await asyncio.sleep(0.005)


async def test_a_market_order_waits_for_the_first_book_and_the_stop_follows_the_trades(
    desk: tuple[Engine, PaperVenue, PaperFeed], exchanges: Exchanges
) -> None:
    engine, paper, feed = desk
    await asyncio.sleep(0.1)
    assert exchanges.paths == []  # nothing to stream yet
    order = bracket_order(
        entry_type="MARKET",
        entry_price=100.0,
        qty=0.5,
        take_profit_legs=[
            {"leg_id": "tp1", "target_price": 110.0, "qty_fraction": 1.0, "status": "PENDING"}
        ],
    )
    await engine.submit(order, BracketPolicy())
    await until(lambda: len(exchanges.sockets) == 1)
    streams = parse_qs(urlsplit(exchanges.paths[0]).query)["streams"][0].split("/")
    assert streams == ["btcusdt@aggTrade", "btcusdt@depth20@100ms"]
    assert engine.get("b1").progress.entry_filled == 0
    # A trade without a book is not a price to fill at.
    await exchanges.binance_trades("BTCUSDT", 90.0)
    await asyncio.sleep(0.05)
    assert engine.get("b1").progress.entry_filled == 0
    await exchanges.binance_book("BTCUSDT", 99.98, 100.02)
    await until(lambda: engine.get("b1").state == "BRACKETS_ACTIVE")
    assert engine.get("b1").progress.entry_avg == pytest.approx(100.02)
    assert (await paper.positions("acct"))[0].net_qty == 0.5
    assert feed.status()["feeds"]["binance"]["current"] == ["BTCUSDT"]

    await exchanges.binance_trades("BTCUSDT", 97.0, 96.0)
    await until(lambda: engine.get("b1").progress.last_price == 96.0)
    assert engine.get("b1").progress.position == 0.5
    await exchanges.binance_book("BTCUSDT", 94.9, 95.0)
    await exchanges.binance_trades("BTCUSDT", 95.0, 94.9)
    await until(lambda: engine.get("b1").terminal)
    assert engine.get("b1").progress.close_reason == "stopped out"
    assert paper.in_use() == set()


async def test_a_resting_order_keeps_its_market_and_a_new_market_joins_the_socket(
    desk: tuple[Engine, PaperVenue, PaperFeed],
    exchanges: Exchanges,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine, paper, feed = desk
    preview = asyncio.create_task(paper.preview(PreviewRequest("acct", "BTC-USDT", "BUY", 1.0)))
    await until(lambda: len(exchanges.sockets) == 1)
    await exchanges.binance_book("BTCUSDT", 99.0, 101.0)
    assert (await preview).expected_avg_price == 101.0
    monkeypatch.setattr(paper, "_instruments", {**paper._instruments, "ETH-USDT": _eth()})
    limit = bracket_order(order_id="eth", symbol="ETH-USDT", entry_price=99.0)
    await engine.submit(limit, BracketPolicy())
    await until(lambda: len(exchanges.sent) == 1)
    assert exchanges.sent[0]["method"] == "SUBSCRIBE"
    assert exchanges.sent[0]["params"] == ["ethusdt@aggTrade", "ethusdt@depth20@100ms"]
    assert len(exchanges.sockets) == 1

    # The server goes away: the books are no longer current, the feed connects again.
    await exchanges.binance_book("ETHUSDT", 100.0, 100.5)
    await until(lambda: feed.status()["feeds"]["binance"]["current"] == ["BTCUSDT", "ETHUSDT"])
    await exchanges.sockets[-1].close()
    await until(lambda: len(exchanges.sockets) == 2)
    assert feed.status()["feeds"]["binance"]["current"] == []
    assert not await _ready_now(feed, "ETH-USDT")
    streams = parse_qs(urlsplit(exchanges.paths[1]).query)["streams"][0]
    assert "ethusdt@aggTrade" in streams

    await engine.request(CancelRequested(ts=now_ms(), order_id="eth"))
    await until(lambda: engine.get("eth").terminal)
    feed._held.clear()  # what a preview asked for has run out
    await until(lambda: feed.status()["feeds"]["binance"]["state"] == "idle")
    assert paper.in_use() == set()


def _eth() -> InstrumentSpec:
    return InstrumentSpec(symbol="ETH-USDT", tick_size=0.5, lot_size=0.001, min_qty=0.001)


async def _ready_now(feed: PaperFeed, symbol: str) -> bool:
    market = market_of(symbol)
    assert market is not None
    return feed._books[market].is_set()


async def test_a_hyperliquid_perp_fills_and_old_trades_are_not_replayed(
    desk: tuple[Engine, PaperVenue, PaperFeed], exchanges: Exchanges
) -> None:
    engine, paper, _ = desk
    order = bracket_order(
        symbol="xyz:SP500-PERP",
        entry_price=6870.0,
        qty=0.01,
        take_profit_legs=[
            {"leg_id": "tp1", "target_price": 6900.0, "qty_fraction": 1.0, "status": "PENDING"}
        ],
        stop_loss_leg={"stop_price": 6850.0, "trigger_type": "MARKET", "status": "PENDING"},
    )
    await engine.submit(order, BracketPolicy())
    assert '"dex": "xyz"' in exchanges.fetched[1]
    await until(lambda: len(exchanges.sent) == 2)
    assert exchanges.paths == ["/hl"]
    assert [m["subscription"]["type"] for m in exchanges.sent] == ["trades", "l2Book"]

    def trade(px: float, at: int) -> dict[str, Any]:
        return {"coin": "xyz:SP500", "side": "A", "px": str(px), "sz": "1", "time": at}

    now = 1_797_000_000_000
    old = {"channel": "trades", "data": [trade(6800.0, now - 60_000), trade(6872.0, now - 500)]}
    book = {
        "coin": "xyz:SP500",
        "time": now,
        "levels": [[{"px": "6871", "sz": "9", "n": 1}], [{"px": "6872", "sz": "9", "n": 1}]],
    }
    await exchanges.push(old)
    await exchanges.push({"channel": "l2Book", "data": book})
    await until(lambda: engine.get("b1").progress.last_price is not None or _booked(paper))
    assert engine.get("b1").progress.entry_filled == 0
    await exchanges.push({"channel": "trades", "data": [trade(6869.5, now + 100)]})
    await until(lambda: engine.get("b1").state == "BRACKETS_ACTIVE")
    assert engine.get("b1").progress.entry_avg == 6870.0


def _booked(paper: PaperVenue) -> bool:
    return "xyz:SP500-PERP" in paper._books


async def test_no_price_and_no_market(
    desk: tuple[Engine, PaperVenue, PaperFeed], monkeypatch: pytest.MonkeyPatch
) -> None:
    engine, _, feed = desk
    monkeypatch.setattr(feed, "_ready_s", 0.05)
    market = bracket_order(entry_type="MARKET")
    await engine.submit(market, BracketPolicy())
    await until(lambda: engine.get("b1").state == "REJECTED")
    assert engine.get("b1").progress.close_reason == "entry rejected: no live price"
    with pytest.raises(VenueConfigError, match="binance does not list ABCUSDT"):
        await engine.submit(bracket_order(order_id="b2", symbol="ABC-USDT"), BracketPolicy())
    with pytest.raises(VenueConfigError, match="has no live market"):
        await engine.submit(bracket_order(order_id="b3", symbol="abc"), BracketPolicy())


async def test_names_that_no_exchange_lists_ask_the_exchange_nothing(
    desk: tuple[Engine, PaperVenue, PaperFeed],
    exchanges: Exchanges,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, _, feed = desk
    unlisted = ["ABC1-USDT", "ABC2-USDT", "abc:X1-PERP", "abc:X2-PERP", "NO1-PERP", "xyz:NO-PERP"]
    answers = await asyncio.gather(
        *(feed.instrument(symbol) for symbol in unlisted * 5), return_exceptions=True
    )
    assert all("does not list" in str(a) or "does not trade" in str(a) for a in answers)
    # The lists of both exchanges, and the rules of the two perp dexes that exist.
    assert len(exchanges.fetched) == 4
    for _ in range(3):
        with pytest.raises(VenueConfigError, match="binance does not list OLDUSDT"):
            await feed.instrument("OLD-USDT")
    assert len(exchanges.fetched) == 5
    assert (await feed.instrument("BTC-USDT")).tick_size == 0.01
    assert (await feed.instrument("xyz:SP500-PERP")).tick_size == 0.1

    # An exchange that does not answer is not asked again at once either.
    asked: list[str] = []

    def down(url: str, body: bytes | None) -> Any:
        asked.append(url)
        raise OSError("no route")

    monkeypatch.setattr(feed, "_fetch", down)
    monkeypatch.setattr(paperfeed, "LISTED_S", 0.0)
    feed._answers.clear()
    for _ in range(3):
        with pytest.raises(VenueConfigError, match="no route"):
            await feed.instrument("ETH-USDT")
    assert len(asked) == 1


async def test_many_markets_are_split_over_connections(
    desk: tuple[Engine, PaperVenue, PaperFeed],
    exchanges: Exchanges,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine, paper, feed = desk
    monkeypatch.setattr(paperfeed, "MAX_MARKETS", 2)
    for name in ("A1", "A2", "A3"):
        feed.watch("paper", f"{name}-USDT")
    await until(lambda: len(exchanges.sockets) == 2)
    status = feed.status()["feeds"]
    assert status["binance"]["markets"] == ["A1USDT", "A2USDT"]
    assert status["binance 2"]["markets"] == ["A3USDT"]
    assert set(status) == {"binance", "binance 2", "hyperliquid"}
    # One connection that ends leaves the books of the other current.
    for i, path in enumerate(exchanges.paths):
        for name in ("A1", "A2", "A3"):
            if f"{name.lower()}usdt@" in path:
                monkeypatch.setattr(
                    exchanges, "sockets", [*exchanges.sockets, exchanges.sockets[i]]
                )
                await exchanges.binance_book(f"{name}USDT", 9.0, 10.0)
    await until(lambda: len(paper._books) == 3)
    second = next(i for i, p in enumerate(exchanges.paths) if "a3usdt" in p)
    await exchanges.sockets[second].close()
    await until(lambda: set(paper._books) == {"A1-USDT", "A2-USDT"})

    # A perp with an order comes before one that somebody only looked at.
    for name in ("P1", "P2", "P3"):
        feed.watch("paper", f"{name}-PERP")
    assert len(feed.status()["feeds"]["hyperliquid"]["markets"]) == 2
    monkeypatch.setattr(
        paper, "_instruments", {"P9-PERP": _eth().model_copy(update={"symbol": "P9-PERP"})}
    )
    await engine.submit(bracket_order(symbol="P9-PERP"), BracketPolicy())
    markets = feed.status()["feeds"]["hyperliquid"]["markets"]
    assert len(markets) == 2
    assert "P9" in markets


async def test_an_order_beyond_any_value_leaves_the_prices_running(
    desk: tuple[Engine, PaperVenue, PaperFeed], exchanges: Exchanges
) -> None:
    engine, _, feed = desk
    await engine.submit(bracket_order(account_id="other"), BracketPolicy())
    await engine.submit(bracket_order(order_id="big", qty=1.7e307), BracketPolicy())
    await until(lambda: len(exchanges.sockets) == 1)
    await exchanges.binance_book("BTCUSDT", 100.5, 101.0)
    await until(lambda: feed.status()["feeds"]["binance"]["current"] == ["BTCUSDT"])
    await exchanges.binance_trades("BTCUSDT", 99.0)
    await until(lambda: engine.get("b1").progress.entry_filled == 1.0)
    assert engine.get("big").state == "REJECTED"
    assert "too large" in (engine.get("big").progress.close_reason or "")


async def test_a_failure_in_one_market_leaves_the_others_running(
    desk: tuple[Engine, PaperVenue, PaperFeed],
    exchanges: Exchanges,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, paper, feed = desk
    on_book = paper.on_book

    async def broken(symbol: str, book: OrderBook) -> None:
        if symbol == "BTC-USDT":
            raise RuntimeError("no such luck")
        await on_book(symbol, book)

    monkeypatch.setattr(paper, "on_book", broken)
    feed.watch("paper", "BTC-USDT")
    feed.watch("paper", "ETH-USDT")
    await until(lambda: len(exchanges.sockets) == 1)
    await exchanges.binance_book("BTCUSDT", 99.0, 100.0)
    await exchanges.binance_book("ETHUSDT", 9.0, 10.0)
    await until(lambda: "ETH-USDT" in paper._books)
    status = feed.status()["feeds"]["binance"]
    assert (status["state"], status["connects"]) == ("live", 1)
    assert "no such luck" in status["last_error"]


async def test_the_prices_come_back_after_any_failure(
    desk: tuple[Engine, PaperVenue, PaperFeed],
    exchanges: Exchanges,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, paper, feed = desk
    deliver = feed._deliver
    failed: list[bool] = []

    async def once(events: Sequence[Any]) -> list[str]:
        if not failed:
            failed.append(True)
            raise RuntimeError("only once")
        return await deliver(events)

    monkeypatch.setattr(feed, "_deliver", once)
    feed.watch("paper", "BTC-USDT")
    await until(lambda: len(exchanges.sockets) == 1)
    await exchanges.binance_book("BTCUSDT", 99.0, 100.0)
    await until(lambda: len(exchanges.sockets) == 2)
    await exchanges.binance_book("BTCUSDT", 99.0, 100.0)
    await until(lambda: "BTC-USDT" in paper._books)


async def test_learned_rules_and_positions_survive_a_restart(
    desk: tuple[Engine, PaperVenue, PaperFeed], exchanges: Exchanges, tmp_path: Path
) -> None:
    engine, paper, _ = desk
    await engine.submit(bracket_order(entry_type="MARKET"), BracketPolicy())
    await until(lambda: len(exchanges.sockets) == 1)
    await exchanges.binance_book("BTCUSDT", 99.98, 100.0)
    await until(lambda: engine.get("b1").state == "BRACKETS_ACTIVE")
    again = PaperVenue({}, clock=now_ms, state_path=tmp_path / "paper.state.json")
    assert again.in_use() == {"BTC-USDT"}
    assert await again.instrument("BTC-USDT") == await paper.instrument("BTC-USDT")
    assert (await again.positions("acct"))[0].net_qty == 1.0


async def test_trades_that_arrive_together_tell_the_engine_only_the_extremes(
    tmp_path: Path,
) -> None:
    engine, paper = make_engine(tmp_path)
    await engine.start()
    await paper.subscribe("BTC-USDT")
    prices: list[float] = []

    async def sink(_: str, event: Any) -> None:
        prices.append(event.price)

    paper._sink = sink
    batch = [100.0, 100.5, 100.2, 99.0, 99.5, 101.0, 100.7]
    await paper.on_trades("BTC-USDT", [PaperTrade(p, 1.0, "BUY") for p in batch], 1)
    assert prices == [100.0, 100.5, 99.0, 101.0, 100.7]
    await engine.stop()
    engine.store.close()


# -- configuration --------------------------------------------------------------------------------


def _raw(tmp_path: Path, **paper: Any) -> dict[str, Any]:
    return {
        "server": {"database": str(tmp_path / "oms.sqlite")},
        "venues": {"paper": {"kind": "paper", **paper}},
    }


def test_configuration(tmp_path: Path) -> None:
    listed = {"BTC-USDT": {"tick_size": 0.1, "lot_size": 0.001}}
    off = build(_raw(tmp_path, instruments=listed))
    assert off.paper_feed is None
    off.close()
    on = build(with_live_paper(_raw(tmp_path, instruments=listed)))
    assert on.paper_feed is not None
    assert on.paper_feed in on.extensions
    assert any("venue paper" in line and "live prices" in line for line in describe(on))
    on.close()
    kept = build(with_live_paper(_raw(tmp_path, instruments=listed, live=False)))
    assert kept.paper_feed is None
    kept.close()
    any_market = build(_raw(tmp_path, live=True))
    assert any_market.paper_feed is not None
    any_market.close()
    with pytest.raises(ConfigError, match="at least one symbol"):
        build(_raw(tmp_path))
    with pytest.raises(ConfigError, match="wss://"):
        build(_raw(tmp_path, live=True, binance_ws="ws://example.com"))
    two = _raw(tmp_path, live=True)
    two["venues"]["spot"] = {"kind": "paper", "live": True, "binance_ws": "ws://127.0.0.1:1"}
    with pytest.raises(ConfigError, match="share one price feed"):
        build(two)
