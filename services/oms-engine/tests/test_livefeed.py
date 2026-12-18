"""Live bars in the OMS: ``[live]`` configuration, closed bars written into the alerts lake (in
the writer's turn, retried when the lake cannot be written), smart alerts evaluated as soon as
their bar lands (an armed alert sends a paper bracket), the market list following the alerts,
and the ``/v1/live`` route."""

from __future__ import annotations

import asyncio
import threading
import time
from collections.abc import AsyncIterator, Callable, Sequence
from pathlib import Path
from typing import Any

import httpx
import pytest
from test_api import AUTH, TOKEN, make_engine
from test_smart_alerts import RULE, T0, Clock, H, action, add_bars, below

from quantterminal import NormalizedBar
from quantterminal import live as lv
from quantterminal_oms import livefeed
from quantterminal_oms.alerts import AlertSettings
from quantterminal_oms.api import create_app
from quantterminal_oms.engine import Engine
from quantterminal_oms.lakelock import TurnLock, reading
from quantterminal_oms.livefeed import LiveFeeder, LiveSettings, parse_market
from quantterminal_oms.server import ConfigError, build, describe
from quantterminal_oms.smart_alerts import SmartAlerts
from quantterminal_oms.venues.paper import PaperVenue

pytestmark = pytest.mark.anyio


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


@pytest.fixture
def lake_path(tmp_path: Path) -> Path:
    path = tmp_path / "lake.duckdb"
    add_bars(path, 0, below(150))
    return path


@pytest.fixture
async def engine(tmp_path: Path) -> AsyncIterator[tuple[Engine, PaperVenue]]:
    oms, paper = make_engine(tmp_path)
    await oms.start()
    yield oms, paper
    await oms.stop()
    oms.store.close()


class ScriptedFeed:
    """Stands in for :class:`quantterminal.live.LiveBarFeed`: delivers ``script`` once."""

    def __init__(
        self,
        markets: Sequence[lv.LiveMarket],
        on_bars: lv.BarsHandler,
        script: Sequence[list[NormalizedBar]] = (),
    ) -> None:
        self._markets = list(markets)
        self.initial = list(markets)
        self.changes: list[list[lv.LiveMarket]] = []
        self.on_bars = on_bars
        self.script = script

    @property
    def markets(self) -> list[lv.LiveMarket]:
        return list(self._markets)

    def set_markets(self, markets: Sequence[lv.LiveMarket]) -> None:
        self._markets = list(markets)
        self.changes.append(list(markets))

    def status(self) -> dict[str, dict[str, Any]]:
        return {"binance": {"state": "live"}}

    async def run(self, stop: asyncio.Event | None = None) -> None:
        for bars in self.script:
            result = self.on_bars(bars)
            if result is not None:
                await result
        if stop is not None:
            await stop.wait()


def factory(
    feeds: list[ScriptedFeed], script: Sequence[list[NormalizedBar]] = ()
) -> livefeed.FeedFactory:
    def make(
        markets: Sequence[lv.LiveMarket], on_bars: lv.BarsHandler, settings: LiveSettings
    ) -> ScriptedFeed:
        feed = ScriptedFeed(markets, on_bars, script)
        feeds.append(feed)
        return feed

    return make


def hour_bar(hour: int, close: float, symbol: str = "BTCUSDT") -> NormalizedBar:
    return NormalizedBar(
        symbol=symbol,
        venue="binance",
        asset_class="CRYPTO",
        timeframe="1h",
        ts_open=T0 + hour * H,
        open=close,
        high=close + 50,
        low=close - 50,
        close=close,
        volume=100.0,
        quote_volume=100.0 * close,
        trades_count=10,
    )


async def until(check: Callable[[], bool], timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while not check():
        assert time.monotonic() < deadline, "timed out"
        await asyncio.sleep(0.01)


async def test_a_live_bar_fires_an_armed_alert_into_a_paper_bracket(
    tmp_path: Path, lake_path: Path, engine: tuple[Engine, PaperVenue]
) -> None:
    oms, _ = engine
    smart = SmartAlerts(
        tmp_path / "oms.sqlite", AlertSettings(lake=lake_path), engine=oms, clock=Clock()
    )
    alert = smart.create(RULE, action=action(), interval_s=3600)
    assert (alert.symbol, alert.venue, alert.timeframe) == ("BTCUSDT", "binance", "1h")
    await smart.run(alert.alert_id)  # the first evaluation looks at the latest bar only
    feeds: list[ScriptedFeed] = []
    feeder = LiveFeeder(
        LiveSettings(refresh_s=0.05),
        lake_path,
        smart,
        feed_factory=factory(feeds, [[hour_bar(150, 68_500.0)]]),
    )
    await feeder.start()
    order_id = f"alert-{alert.alert_id[:16]}-{T0 + 150 * H}"
    await until(lambda: smart.get(alert.alert_id).fired_count == 1)
    await until(lambda: smart.events(alert_id=alert.alert_id)[0].action is not None)
    await until(lambda: smart.events(alert_id=alert.alert_id)[0].action.status != "pending")  # type: ignore[union-attr]
    await feeder.stop()

    assert feeds[0].initial == [lv.LiveMarket("binance", "BTCUSDT", ("1h",))]
    fired = smart.events(alert_id=alert.alert_id)[0]  # newest first
    assert fired.kind == "fired"
    assert fired.bar_ts == T0 + 150 * H
    assert fired.action is not None
    assert (fired.action.status, fired.action.order_id) == ("submitted", order_id)
    assert oms.get(order_id).order.venue == "paper"
    with reading(lake_path) as lake:
        newest = lake.bars("BTCUSDT", "binance", "1h", T0, T0 + 200 * H)
    assert newest.num_rows == 151
    assert newest.column("close")[-1].as_py() == 68_500.0
    status = feeder.status()
    assert status["bars_written"] == {"binance:BTCUSDT:1h": 1}
    assert status["alert_evaluations"] == 1
    assert status["pending_bars"] == 0
    assert status["write_error"] is None
    smart.close()


def test_market_specs_take_builder_dex_coins() -> None:
    assert parse_market("hyperliquid:xyz:SP500:1m,5m") == lv.LiveMarket(
        "hyperliquid", "xyz:SP500", ("1m", "5m")
    )
    assert parse_market("hyperliquid:xyz:XYZ100") == lv.LiveMarket(
        "hyperliquid", "xyz:XYZ100", ("1m",)
    )
    assert parse_market("hyperliquid:BTC:1h") == lv.LiveMarket("hyperliquid", "BTC", ("1h",))
    with pytest.raises(ValueError, match="symbol"):
        parse_market("hyperliquid:XYZ:SP500:1m")


async def test_the_market_list_follows_enabled_alerts_on_live_venues(
    tmp_path: Path, lake_path: Path
) -> None:
    smart = SmartAlerts(tmp_path / "oms.sqlite", AlertSettings(lake=lake_path), clock=Clock())
    fixed = parse_market("binance:ETHUSDT:5m,1m")
    feeds: list[ScriptedFeed] = []
    feeder = LiveFeeder(
        LiveSettings(markets=(fixed,), refresh_s=0.02),
        lake_path,
        smart,
        feed_factory=factory(feeds),
    )
    await feeder.start()
    assert feeds[0].initial == [fixed]
    hl = smart.create("BTC closes above 100k", symbol="BTC", venue="hyperliquid", timeframe="1m")
    smart.create("BTC closes above 100k", symbol="BTC-USDT", venue="binance", timeframe="1m")
    smart.create("BTC closes above 100k", symbol="BTC", venue="coinbase", timeframe="1m")
    # Trade[XYZ]'s S&P 500 perp on a Hyperliquid builder dex: its coin carries the dex prefix.
    spx = smart.create("closes above 7000", symbol="xyz:SP500", venue="hyperliquid", timeframe="5m")
    await until(lambda: len(feeds[0].markets) == 3)
    assert feeds[0].markets == [
        fixed,
        lv.LiveMarket("hyperliquid", "BTC", ("1m",)),
        lv.LiveMarket("hyperliquid", "xyz:SP500", ("5m",)),
    ]
    status = feeder.status()
    assert len(status["skipped_alerts"]) == 1
    assert "not a binance symbol" in status["skipped_alerts"][0]
    smart.update(hl.alert_id, {"enabled": False})
    smart.update(spx.alert_id, {"enabled": False})
    await until(lambda: feeds[0].markets == [fixed])
    await feeder.stop()
    smart.close()


async def test_writes_wait_for_readers_and_are_retried(
    tmp_path: Path, lake_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The writer waits for a reader's turn to end; new readers wait behind a waiting writer.
    turns = TurnLock()
    order: list[str] = []
    reader_in = threading.Event()
    release = threading.Event()

    def reader() -> None:
        with turns.read():
            reader_in.set()
            release.wait(5)
            order.append("reader")

    def writer() -> None:
        with turns.write():
            order.append("writer")

    def late_reader() -> None:
        with turns.read():
            order.append("late reader")

    threads = [threading.Thread(target=reader)]
    threads[0].start()
    assert reader_in.wait(5)
    threads.append(threading.Thread(target=writer))
    threads[1].start()
    await asyncio.sleep(0.05)
    threads.append(threading.Thread(target=late_reader))
    threads[2].start()
    await asyncio.sleep(0.05)
    assert order == []
    release.set()
    for t in threads:
        t.join(5)
    assert order == ["reader", "writer", "late reader"]

    # A lake that cannot be written keeps the bars and retries.
    monkeypatch.setattr(livefeed, "RETRY_WRITE_S", 0.05)
    missing = tmp_path / "later" / "lake.duckdb"
    feeds: list[ScriptedFeed] = []
    feeder = LiveFeeder(
        LiveSettings(markets=(parse_market("binance:BTCUSDT:1h"),), follow_alerts=False),
        missing,
        None,
        feed_factory=factory(feeds, [[hour_bar(1, 1.0), hour_bar(2, 2.0)]]),
    )
    await feeder.start()
    await until(lambda: feeder.status()["write_error"] is not None)
    assert feeder.status()["pending_bars"] == 2
    missing.parent.mkdir()
    await until(lambda: feeder.status()["pending_bars"] == 0)
    assert feeder.status()["write_error"] is None
    assert feeder.status()["bars_written"] == {"binance:BTCUSDT:1h": 2}
    await feeder.stop()
    with reading(missing) as lake:
        assert lake.bars("BTCUSDT", "binance", "1h", T0, T0 + 3 * H).num_rows == 2


def _raw(tmp_path: Path, lake_path: Path, **live: Any) -> dict[str, Any]:
    return {
        "server": {"database": str(tmp_path / "oms.sqlite")},
        "venues": {
            "paper": {
                "kind": "paper",
                "instruments": {"BTC-USDT": {"tick_size": 0.1, "lot_size": 0.001}},
            }
        },
        "alerts": {"lake": str(lake_path)},
        "live": live,
    }


def test_configuration(tmp_path: Path, lake_path: Path) -> None:
    built = build(_raw(tmp_path, lake_path, markets=["binance:BTCUSDT:1m,5m"], backfill_bars=500))
    try:
        assert built.live is not None
        assert built.live in built.extensions
        assert built.live.settings.markets == (lv.LiveMarket("binance", "BTCUSDT", ("1m", "5m")),)
        assert built.live.settings.backfill_bars == 500
        assert built.live.lake == lake_path
        assert any(
            line.startswith("live bars: 1 market + smart alert series") for line in describe(built)
        )
    finally:
        built.close()
    off = build(_raw(tmp_path, lake_path, enabled=False))
    assert off.live is None
    assert "live bars: off (no [live])" in describe(off)
    off.close()
    local = build(_raw(tmp_path, lake_path, binance_ws="ws://127.0.0.1:9000"))
    assert local.live is not None
    assert local.live.settings.binance_ws == "ws://127.0.0.1:9000"
    local.close()
    bad: list[tuple[dict[str, Any], str]] = [
        ({"markets": ["kraken:XBT:1m"]}, "VENUE"),
        ({"markets": ["binance:BTC-USDT:1m"]}, "not a binance symbol"),
        ({"markets": ["hyperliquid:BTC:1s"]}, "no 1s bars"),
        ({"backfill_bars": 5000}, "1..1000"),
        ({"binance_ws": "ws://example.com/ws"}, "wss://"),
        ({"hyperliquid_info": "http://example.com/info"}, "https://"),
        ({"stream_trades": True}, "unknown keys"),
    ]
    for table, message in bad:
        with pytest.raises(ConfigError, match=message):
            build(_raw(tmp_path, lake_path, **table))
    raw = _raw(tmp_path, lake_path)
    del raw["alerts"]
    with pytest.raises(ConfigError, match=r"\[alerts\] lake"):
        build(raw)


async def test_live_route(tmp_path: Path, lake_path: Path) -> None:
    oms, _ = make_engine(tmp_path)
    feeds: list[ScriptedFeed] = []
    feeder = LiveFeeder(
        LiveSettings(markets=(parse_market("hyperliquid:BTC:1m"),)),
        lake_path,
        None,
        feed_factory=factory(feeds),
    )
    app = create_app(oms, token=TOKEN, manage_engine=False, extensions=[feeder])
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://oms"
    ) as http:
        assert (await http.get("/v1/live")).status_code == 401
        response = await http.get("/v1/live", headers=AUTH)
        assert response.status_code == 200
        body = response.json()
        assert body["running"] is False
        assert body["markets"] == [{"venue": "hyperliquid", "symbol": "BTC", "timeframes": ["1m"]}]
        await feeder.start()
        body = (await http.get("/v1/live", headers=AUTH)).json()
        assert body["running"] is True
        assert body["venues"] == {"binance": {"state": "live"}}
        await feeder.stop()
    oms.store.close()


def test_the_example_configures_live_bars() -> None:
    from quantterminal_oms.server import alerts_of, live_of, load

    raw = load(Path(__file__).resolve().parents[1] / "oms.example.toml")
    settings = live_of(raw, alerts_of(raw))
    assert settings is not None
    assert settings.markets == (lv.LiveMarket("binance", "BTCUSDT", ("1m",)),)
    assert settings.follow_alerts
