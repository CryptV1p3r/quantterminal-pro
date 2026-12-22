"""The websocket behind the Hyperliquid adapter: one connection that stays up.

The official SDK opens its websocket once and never again, so after a dropped connection fills
and prices would stop without an error. This stream reconnects with backoff, subscribes again to
everything (Hyperliquid answers a ``userFills`` subscription with the recent fills, so none is
lost over a gap), sends the application ping the server expects on quiet connections, and gives
up on a connection that has gone silent.
"""

from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import time
from collections.abc import Awaitable, Callable
from typing import Any
from urllib.parse import urlsplit

from websockets.asyncio.client import ClientConnection, connect

log = logging.getLogger("quantterminal_oms.venues.hyperliquid")

PING = json.dumps({"method": "ping"})
PING_S = 50.0
"""Hyperliquid closes a connection it has sent nothing on for 60 seconds; a ping is answered."""
SILENCE_S = 70.0
"""No frame for this long, not even a pong: the connection is dead."""
BACKOFF_S = (0.5, 1.0, 2.0, 5.0, 10.0, 30.0)
STABLE_S = 30.0
"""A connection that lasted this long starts the backoff afresh."""

Handler = Callable[[dict[str, Any]], Awaitable[None]]


def websocket_url(api_url: str) -> str:
    """``https://api.hyperliquid.xyz`` streams at ``wss://api.hyperliquid.xyz/ws``."""
    return "ws" + api_url.removeprefix("http").rstrip("/") + "/ws"


def _is_loopback(url: str) -> bool:
    host = urlsplit(url).hostname or ""
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return host == "localhost"


class HyperliquidStream:
    def __init__(
        self,
        url: str,
        handler: Handler,
        *,
        ping_s: float = PING_S,
        silence_s: float = SILENCE_S,
        backoff_s: tuple[float, ...] = BACKOFF_S,
    ) -> None:
        self.url = url
        self.connections = 0
        """How many times the stream has connected."""
        self._handler = handler
        self._ping_s = ping_s
        self._silence_s = silence_s
        self._backoff_s = backoff_s
        self._subscriptions: list[str] = []
        self._ws: ClientConnection | None = None
        self._task: asyncio.Task[None] | None = None

    async def subscribe(self, subscription: dict[str, str]) -> None:
        """Subscribes now, or as soon as the stream is connected, and after every reconnect."""
        message = json.dumps({"method": "subscribe", "subscription": subscription})
        if message in self._subscriptions:
            return
        self._subscriptions.append(message)
        if self._task is None:
            self._task = asyncio.create_task(self._run(), name="hyperliquid-stream")
        elif self._ws is not None:
            try:
                await self._ws.send(message)
            except Exception as error:  # the reconnect sends it
                log.info("subscribing after a reconnect: %s", type(error).__name__)

    async def stop(self) -> None:
        task, self._task = self._task, None
        if task is not None:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def _run(self) -> None:
        failures = 0
        while True:
            started = time.monotonic()
            try:
                await self._session()
            except Exception as error:
                if time.monotonic() - started >= STABLE_S:
                    failures = 0
                delay = self._backoff_s[min(failures, len(self._backoff_s) - 1)]
                failures += 1
                log.warning(
                    "hyperliquid stream: %s; reconnecting in %.1fs", type(error).__name__, delay
                )
                await asyncio.sleep(delay)

    async def _session(self) -> None:
        """One connection; raises when it ends."""
        async with connect(
            self.url,
            proxy=None if _is_loopback(self.url) else True,
            open_timeout=15,
            close_timeout=5,
            ping_interval=None,  # Hyperliquid's own ping (below) covers both directions
            max_size=2**24,  # a userFills snapshot holds up to 2,000 fills
        ) as ws:
            sent = 0
            while sent < len(self._subscriptions):  # it can grow while this sends
                await ws.send(self._subscriptions[sent])
                sent += 1
            self._ws = ws
            self.connections += 1
            pinger = asyncio.create_task(self._ping(ws))
            try:
                await self._read(ws)
            finally:
                self._ws = None
                pinger.cancel()
                await asyncio.gather(pinger, return_exceptions=True)

    async def _read(self, ws: ClientConnection) -> None:
        while True:
            async with asyncio.timeout(self._silence_s):
                frame = await ws.recv()
            try:
                message = json.loads(frame)
                if isinstance(message, dict):
                    await self._handler(message)
            except Exception:  # one bad message must not cost the connection
                log.exception("hyperliquid stream: a message was not handled")

    async def _ping(self, ws: ClientConnection) -> None:
        while True:
            await asyncio.sleep(self._ping_s)
            await ws.send(PING)
