"""Live bars for the OMS: closed bars from the keyless Binance spot and Hyperliquid market-data
feeds are written into the ``[alerts]`` lake as they close, and the smart alerts watching those
series are evaluated at once instead of at their next interval.

The feed is :class:`quantterminal.live.LiveBarFeed` (REST backfill, reconnects with gap fills,
Binance ``serverShutdown`` and 24-hour rotation, Hyperliquid pings). It streams the configured
``markets`` and, with ``follow_alerts``, the series of every enabled smart alert whose venue is
``binance`` or ``hyperliquid`` (``BTCUSDT`` 1m on ``binance``, ``BTC`` 1m on ``hyperliquid``);
the market list is refreshed every ``refresh_s`` seconds, so a new alert starts streaming within
a few seconds. With no market to stream the OMS opens no connection.

Brackets still follow the smart-alert rules: armed actions go to simulated venues unless
``[alerts] live_actions = true``, and a ``strategy_hash`` still meets the graduation lock.

Configuration::

    [live]                                # needs the [alerts] lake, which it writes
    markets = ["binance:BTCUSDT:1m,5m", "hyperliquid:BTC:1m"]   # streamed even without alerts
    # Builder-dex perps keep their prefix: "hyperliquid:xyz:SP500:1m" (S&P 500),
    # "hyperliquid:xyz:XYZ100:1m" (Nasdaq-100)
    follow_alerts = true
    backfill_bars = 1000                  # closed bars loaded per series on start
    refresh_s = 5

Writes take the lake's writer turn (:mod:`quantterminal_oms.lakelock`) for a moment per batch,
so the alert scans and other readers of the same file keep working. If the lake cannot be
written (another process holding it, a full disk) the bars wait in memory and the write is
retried; ``GET /v1/live`` (administrator) reports the feed, the series and any error.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol

from fastapi import APIRouter

from quantterminal import NormalizedBar
from quantterminal import live as lv

from .auth import AdminOnly
from .engine import now_ms
from .lakelock import writing
from .smart_alerts import SmartAlerts

log = logging.getLogger("quantterminal_oms.livefeed")

#: Bars kept in memory while the lake cannot be written; older ones are dropped beyond this.
MAX_PENDING_BARS = 50_000
RETRY_WRITE_S = 2.0


@dataclass(frozen=True)
class LiveSettings:
    """The ``[live]`` table of the server configuration."""

    markets: tuple[lv.LiveMarket, ...] = ()
    follow_alerts: bool = True
    backfill_bars: int = lv.BINANCE_KLINES_LIMIT
    refresh_s: float = 5.0
    binance_ws: str = lv.BINANCE_WS_BASE
    binance_rest: str = lv.BINANCE_REST_BASE
    hyperliquid_ws: str = lv.HYPERLIQUID_WS_URL
    hyperliquid_info: str = lv.HYPERLIQUID_INFO_URL


def parse_market(text: str) -> lv.LiveMarket:
    """``"binance:BTCUSDT:1m,5m"``, ``"hyperliquid:BTC:1m"`` or a builder-dex coin,
    ``"hyperliquid:xyz:SP500:1m"``."""
    venue, _, rest = text.strip().partition(":")
    if venue not in lv.LIVE_VENUES or not rest:
        venues = ", ".join(lv.LIVE_VENUES)
        raise ValueError(f"{text!r} is not VENUE:SYMBOL:TIMEFRAMES with VENUE one of {venues}")
    return lv.LiveMarket.parse(venue, rest)


class Feed(Protocol):
    @property
    def markets(self) -> list[lv.LiveMarket]: ...

    def set_markets(self, markets: Sequence[lv.LiveMarket]) -> None: ...

    def status(self) -> dict[str, dict[str, Any]]: ...

    async def run(self, stop: asyncio.Event | None = None) -> None: ...


FeedFactory = Callable[[Sequence[lv.LiveMarket], lv.BarsHandler, LiveSettings], Feed]


def default_feed(
    markets: Sequence[lv.LiveMarket], on_bars: lv.BarsHandler, settings: LiveSettings
) -> Feed:
    return lv.LiveBarFeed(
        markets,
        on_bars,
        backfill_bars=settings.backfill_bars,
        binance_ws=settings.binance_ws,
        binance_rest=settings.binance_rest,
        hyperliquid_ws=settings.hyperliquid_ws,
        hyperliquid_info=settings.hyperliquid_info,
    )


class LiveFeeder:
    """The live bar feed of the OMS (an :class:`~quantterminal_oms.extension.Extension`)."""

    def __init__(
        self,
        settings: LiveSettings,
        lake: Path,
        smart: SmartAlerts | None,
        *,
        feed_factory: FeedFactory = default_feed,
        clock: Callable[[], int] = now_ms,
    ) -> None:
        self.settings = settings
        self.lake = lake
        self.smart = smart
        self._factory = feed_factory
        self._clock = clock
        self._feed: Feed | None = None
        self._stop: asyncio.Event | None = None
        self._tasks: list[asyncio.Task[None]] = []
        self._evaluations: set[asyncio.Task[Any]] = set()
        self._pending: list[NormalizedBar] = []
        self._flushing = asyncio.Lock()
        self._retry: asyncio.Task[None] | None = None
        self._written: dict[str, int] = {}
        self._newest: dict[str, int] = {}
        self._dropped = 0
        self._skipped: list[str] = []
        self._evaluated = 0
        self._last_write_ms: int | None = None
        self._write_error: str | None = None

    # -- markets ---------------------------------------------------------------------------------

    def markets(self) -> list[lv.LiveMarket]:
        """The configured markets plus the series of enabled smart alerts on a live venue."""
        found = list(self.settings.markets)
        skipped: list[str] = []
        if self.settings.follow_alerts and self.smart is not None:
            for alert in self.smart.alerts():
                if not alert.enabled or alert.venue not in lv.LIVE_VENUES:
                    continue
                try:
                    found.append(lv.LiveMarket(alert.venue, alert.symbol, (alert.timeframe,)))
                except ValueError as error:
                    skipped.append(f"{alert.alert_id}: {error}")
        self._skipped = skipped
        return lv.merge_markets(found)

    # -- lifecycle -------------------------------------------------------------------------------

    async def start(self) -> None:
        if self._feed is not None:
            return
        self._stop = asyncio.Event()
        self._feed = self._factory(self.markets(), self._on_bars, self.settings)
        self._tasks = [
            asyncio.create_task(self._feed.run(self._stop), name="live-feed"),
            asyncio.create_task(self._refresh(), name="live-markets"),
        ]

    async def stop(self) -> None:
        if self._stop is not None:
            self._stop.set()
        tasks, self._tasks = self._tasks, []
        for task in tasks[1:]:
            task.cancel()
        if self._retry is not None:
            self._retry.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        if self._evaluations:
            await asyncio.gather(*list(self._evaluations), return_exceptions=True)
        with contextlib.suppress(Exception):
            await self._flush()
        self._feed = None

    async def _refresh(self) -> None:
        while True:
            await asyncio.sleep(self.settings.refresh_s)
            feed = self._feed
            if feed is None:
                return
            try:
                wanted = self.markets()
            except Exception:
                log.exception("live: cannot list the smart alerts")
                continue
            if wanted != feed.markets:
                feed.set_markets(wanted)

    # -- bars ------------------------------------------------------------------------------------

    async def _on_bars(self, bars: list[NormalizedBar]) -> None:
        self._pending.extend(bars)
        if len(self._pending) > MAX_PENDING_BARS:
            extra = len(self._pending) - MAX_PENDING_BARS
            del self._pending[:extra]
            self._dropped += extra
        await self._flush()

    def _write(self, bars: list[NormalizedBar]) -> None:
        with writing(self.lake) as lake:
            lake.ingest(bars, on_conflict="replace")

    async def _flush(self) -> None:
        async with self._flushing:
            if not self._pending:
                return
            batch = list(self._pending)
            try:
                await asyncio.to_thread(self._write, batch)
            except Exception as error:
                self._write_error = f"{type(error).__name__}: {error}"
                log.warning("live: cannot write %d bars to the lake: %s", len(batch), error)
                if self._retry is None or self._retry.done():
                    self._retry = asyncio.create_task(self._retry_later())
                return
            del self._pending[: len(batch)]
            self._write_error = None
            self._last_write_ms = self._clock()
            series: set[tuple[str, str, str]] = set()
            for bar in batch:
                key = f"{bar.venue}:{bar.symbol}:{bar.timeframe}"
                self._written[key] = self._written.get(key, 0) + 1
                self._newest[key] = max(self._newest.get(key, bar.ts_open), bar.ts_open)
                series.add((bar.venue, bar.symbol, bar.timeframe))
        self._evaluate(series)

    async def _retry_later(self) -> None:
        await asyncio.sleep(RETRY_WRITE_S)
        await self._flush()

    def _evaluate(self, series: set[tuple[str, str, str]]) -> None:
        """Evaluates the enabled smart alerts on the series just written."""
        if self.smart is None:
            return
        due = [
            a
            for a in self.smart.alerts()
            if a.enabled and (a.venue, a.symbol, a.timeframe) in series
        ]
        if not due:
            return
        self._evaluated += 1
        task = asyncio.create_task(self.smart.evaluate(due), name="live-smart-alerts")
        self._evaluations.add(task)
        task.add_done_callback(self._evaluation_done)

    def _evaluation_done(self, task: asyncio.Task[Any]) -> None:
        self._evaluations.discard(task)
        if not task.cancelled() and task.exception() is not None:
            log.error("live: smart alert evaluation failed", exc_info=task.exception())

    # -- status ----------------------------------------------------------------------------------

    def status(self) -> dict[str, Any]:
        feed = self._feed
        return {
            "running": feed is not None,
            "lake": str(self.lake),
            "follow_alerts": self.settings.follow_alerts,
            "markets": [
                {"venue": m.venue, "symbol": m.symbol, "timeframes": list(m.timeframes)}
                for m in (feed.markets if feed is not None else self.markets())
            ],
            "skipped_alerts": list(self._skipped),
            "venues": feed.status() if feed is not None else {},
            "bars_written": dict(self._written),
            "newest_bar": dict(self._newest),
            "pending_bars": len(self._pending),
            "dropped_bars": self._dropped,
            "last_write_ms": self._last_write_ms,
            "write_error": self._write_error,
            "alert_evaluations": self._evaluated,
        }

    def routes(self, router: APIRouter) -> None:
        feeder = self

        @router.get("/v1/live", dependencies=AdminOnly)
        async def live_status() -> dict[str, Any]:
            return feeder.status()
