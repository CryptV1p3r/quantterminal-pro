"""Cross-language tests: the OMS engine trading dYdX v4 through the real execution daemon.

Each test starts ``daemon/test/serve-fake.ts``: the daemon's own gateway, keystore and JSON-RPC
server in front of a simulated dYdX chain and indexer (matching, conditional triggers on the
oracle price, authenticator checks, the indexer's REST and WebSocket feeds). The OMS side is the
production :class:`~quantterminal_oms.venues.remote.RemoteVenue` and :class:`Engine`.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import shutil
import signal
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest
from helpers import bracket_order

from quantterminal_oms.domain import (
    BracketPolicy,
    BreakevenRule,
    Event,
    PriceUpdate,
    VenueOrder,
)
from quantterminal_oms.engine import Engine, RetryPolicy
from quantterminal_oms.keys import Secret
from quantterminal_oms.machine import ManagedBracket
from quantterminal_oms.store import Store
from quantterminal_oms.venues.base import PreviewRequest, VenueConfigError, VenueUnavailableError
from quantterminal_oms.venues.remote import DYDX_CAPABILITIES, RemoteError, RemoteVenue

DAEMON = Path(__file__).resolve().parents[1] / "daemon"
NODE = shutil.which("node")
READY = NODE is not None and (DAEMON / "node_modules" / "@dydxprotocol" / "v4-client-js").exists()

pytestmark = pytest.mark.anyio

BTC = "BTC-USD"
# BTC-USD on the simulated chain: atomic resolution -10, quantum conversion exponent -9, so a
# price p is p * 10^5 subticks.
SUBTICKS_PER_USD = 100_000


@dataclass
class Daemon:
    url: str
    token: Secret
    owner: str
    log: Path

    @property
    def account(self) -> str:
        return f"{self.owner}/0"


@pytest.fixture
async def daemon(tmp_path: Path) -> AsyncIterator[Daemon]:
    if not READY:
        # verify.sh sets QT_REQUIRE_CROSS_LANGUAGE=1: there a missing toolchain is a failure.
        what = "node and the daemon's node_modules (pnpm install)"
        if os.environ.get("QT_REQUIRE_CROSS_LANGUAGE") == "1":
            pytest.fail(f"{what} are required for the daemon tests")
        pytest.skip(f"{what} not available")
    assert NODE is not None
    log_path = tmp_path / "daemon.log"
    with log_path.open("wb") as log_file:
        process = await asyncio.create_subprocess_exec(
            NODE,
            "test/serve-fake.ts",
            cwd=DAEMON,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=log_file,
        )
        try:
            assert process.stdout is not None
            line = await asyncio.wait_for(process.stdout.readline(), 60)
            if not line:
                raise AssertionError(f"the daemon did not start:\n{log_path.read_text()}")
            ready = json.loads(line)
            yield Daemon(ready["url"], Secret(ready["token"]), ready["owner"], log_path)
        finally:
            if process.returncode is None:
                process.send_signal(signal.SIGTERM)
                try:
                    await asyncio.wait_for(process.wait(), 10)
                except TimeoutError:
                    process.kill()
                    await process.wait()


async def started(venue: RemoteVenue, sink: Callable[[str, Event], Any] | None = None) -> None:
    async def ignore(_venue: str, _event: Event) -> None:
        return None

    await venue.start(sink or ignore)
    await asyncio.wait_for(venue.connected.wait(), 15)


def order(daemon: Daemon, **changes: Any) -> VenueOrder:
    raw: dict[str, Any] = {
        "client_id": "x1.entry.0",
        "order_id": "x1",
        "account_id": daemon.account,
        "venue": "dydx",
        "symbol": BTC,
        "slot": "ENTRY",
        "role": "ENTRY",
        "side": "BUY",
        "type": "LIMIT",
        "qty": 0.01,
        "price": 59_000.0,
    }
    raw.update(changes)
    return VenueOrder.model_validate(raw)


async def test_bracket_runs_end_to_end_through_the_daemon(daemon: Daemon, tmp_path: Path) -> None:
    venue = RemoteVenue(daemon.url, daemon.token, backoff_s=(0.05,))
    engine = Engine(
        Store(tmp_path / "oms.sqlite"),
        {"dydx": venue},
        retry=RetryPolicy(base_s=0.001, max_s=0.01),
    )
    await engine.start()
    await asyncio.wait_for(venue.connected.wait(), 15)
    assert venue.capabilities == DYDX_CAPABILITIES
    assert venue.daemon_info["network"] == "fake"

    async def until(check: Callable[[ManagedBracket], bool]) -> ManagedBracket:
        for _ in range(1_000):
            await engine.idle()
            await asyncio.sleep(0.01)
            b = engine.get("b1")
            if check(b):
                return b
        raise AssertionError(
            f"bracket stuck in {engine.get('b1').state}; daemon log:\n{daemon.log.read_text()}"
        )

    async def oracle(price: float) -> None:
        await venue.call("test.set_oracle", {"ticker": BTC, "price": price})

    bracket = bracket_order(
        venue="dydx",
        symbol=BTC,
        account_id=daemon.account,
        entry_price=59_000.0,
        qty=0.01,
        take_profit_legs=[
            {"leg_id": "tp1", "target_price": 61_000.0, "qty_fraction": 0.5, "status": "PENDING"},
            {"leg_id": "tp2", "target_price": 62_000.0, "qty_fraction": 0.5, "status": "PENDING"},
        ],
        stop_loss_leg={"stop_price": 58_000.0, "trigger_type": "MARKET", "status": "PENDING"},
    )
    await engine.submit(bracket, BracketPolicy(breakeven=BreakevenRule(after_take_profits=1)))
    entry = await until(lambda b: any(o.status == "OPEN" for o in b.working_orders()))
    assert entry.state == "ENTRY_SUBMITTED"

    await oracle(58_900.0)  # the resting entry fills; two targets and a native stop go out
    b = await until(lambda b: b.state == "BRACKETS_ACTIVE" and len(b.working_orders()) == 3)
    assert b.progress.entry_filled == pytest.approx(0.01)

    await oracle(61_100.0)  # first target fills; the stop is re-placed at breakeven
    b = await until(
        lambda b: (
            b.order.stop_loss_leg.stop_price == 59_000.0
            and any(o.role == "STOP" and o.status == "OPEN" for o in b.working_orders())
        )
    )
    stop = next(o for o in b.working_orders() if o.role == "STOP")
    assert stop.trigger_price == 59_000.0

    await oracle(58_950.0)  # the breakeven stop triggers and fills; the last target is cancelled
    b = await until(lambda b: b.state == "CLOSED" and not b.working_orders())
    assert b.progress.close_reason == "stopped out"
    assert b.progress.fees > 0

    placed = await venue.call("test.placed")
    conditional = [p for p in placed if p["order_flags"] == 32]
    assert [int(p["trigger_subticks"]) for p in conditional] == [
        58_000 * SUBTICKS_PER_USD,
        59_000 * SUBTICKS_PER_USD,
    ]
    assert all(p["reduce_only"] for p in conditional)  # native stops are reduce-only IOC orders
    assert await venue.positions(daemon.account) == []
    await engine.stop()


async def test_venue_calls_and_errors_cross_the_wire(daemon: Daemon) -> None:
    venue = RemoteVenue(daemon.url, daemon.token, backoff_s=(0.05,))
    await started(venue)

    spec = await venue.instrument(BTC)
    assert (spec.tick_size, spec.lot_size) == (1.0, 0.0001)

    preview = await venue.preview(PreviewRequest(daemon.account, BTC, "BUY", 0.01))
    assert preview.venue == "dydx"
    assert preview.fillable_qty == pytest.approx(0.01)
    assert preview.slippage_bps >= 0
    assert preview.gas_fee == 0
    assert any("no gas" in note for note in preview.notes)

    with pytest.raises(VenueConfigError):  # dYdX cannot amend in place
        await venue.amend(order(daemon))
    with pytest.raises(VenueConfigError):
        await venue.place(order(daemon, account_id="not-a-dydx-account"))
    with pytest.raises(RemoteError) as missing:
        await venue.call("no.such.method")
    assert missing.value.code == -32601

    events = await venue.place(order(daemon))
    assert {e.kind for e in events} <= {"accepted"}
    snapshot = await _lookup_after_indexing(venue, order(daemon))
    assert snapshot.status == "OPEN"
    assert snapshot.price == 59_000.0
    cancelled = await venue.cancel(order(daemon))
    assert [e.kind for e in cancelled] == ["cancelled"]
    await venue.stop()


async def _lookup_after_indexing(venue: RemoteVenue, venue_order: VenueOrder) -> Any:
    """The daemon reports a just-sent order as unavailable until the indexer has it."""
    for _ in range(300):
        try:
            snapshot = await venue.lookup(venue_order)
        except VenueUnavailableError:
            snapshot = None
        if snapshot is not None:
            return snapshot
        await asyncio.sleep(0.02)
    raise AssertionError("the order never showed up")


async def test_reconnects_and_resubscribes_without_logging_the_token(
    daemon: Daemon, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    prices: list[PriceUpdate] = []

    async def sink(_venue: str, event: Event) -> None:
        if isinstance(event, PriceUpdate):
            prices.append(event)

    venue = RemoteVenue(daemon.url, daemon.token, name="dydx-main", backoff_s=(0.05,))
    await started(venue, sink)
    await venue.subscribe(BTC)

    socket = venue._socket
    assert socket is not None
    await socket.close()  # the link drops; the venue reconnects and subscribes again
    for _ in range(500):
        if venue.connections == 2 and venue.connected.is_set():
            break
        await asyncio.sleep(0.01)
    assert venue.connections == 2

    prices.clear()
    await venue.call("test.set_oracle", {"ticker": BTC, "price": 60_500})
    for _ in range(500):
        if any(p.price == 60_500 for p in prices):
            break
        await asyncio.sleep(0.01)
    assert any(p.price == 60_500 and p.venue == "dydx-main" for p in prices)
    await venue.stop()
    assert daemon.token.reveal() not in caplog.text


async def test_a_wrong_token_never_connects(daemon: Daemon) -> None:
    venue = RemoteVenue(daemon.url, Secret("0" * 48), backoff_s=(0.05,))
    await venue.start(_ignore)
    await asyncio.sleep(0.5)
    assert not venue.connected.is_set()
    with pytest.raises(VenueUnavailableError):
        await venue.instrument(BTC)
    await venue.stop()


async def _ignore(_venue: str, _event: Event) -> None:
    return None


class Wire:
    """A daemon of a few lines: it answers as told and refuses to stream some markets."""

    def __init__(self, refused: dict[str, int]) -> None:
        self.refused = refused
        self.asked: list[str] = []
        self.connections = 0
        self._replies: asyncio.Queue[str | None] = asyncio.Queue()

    async def connect(self, _url: str, _token: Secret) -> Wire:
        self.connections += 1
        self._replies = asyncio.Queue()
        return self

    async def send(self, message: str) -> None:
        request = json.loads(message)
        reply: dict[str, Any] = {"jsonrpc": "2.0", "id": request["id"], "result": None}
        if request["method"] == "hello":
            reply["result"] = {"capabilities": DYDX_CAPABILITIES.model_dump()}
        elif request["method"] == "subscribe":
            symbol = request["params"]["symbol"]
            self.asked.append(symbol)
            if symbol in self.refused:
                del reply["result"]
                reply["error"] = {"code": self.refused[symbol], "message": f"no {symbol}"}
        self._replies.put_nowait(json.dumps(reply))

    async def recv(self) -> str:
        reply = await self._replies.get()
        if reply is None:
            raise ConnectionError("dropped")
        return reply

    async def close(self) -> None:
        self._replies.put_nowait(None)


async def test_a_market_the_daemon_refuses_does_not_keep_the_venue_away() -> None:
    wire = Wire({})
    venue = RemoteVenue(
        "ws://127.0.0.1:1",
        Secret("test-token-0123456789"),
        connect=wire.connect,
        backoff_s=(0.01,),
        resubscribe_s=0.05,
    )
    await started(venue)
    for symbol in ("BTC-USD", "GONE-USD", "LATER-USD", "XRP-USD"):
        await venue.subscribe(symbol)

    # After a reconnect one market is no longer listed, and another has no answer yet.
    wire.refused = {"GONE-USD": -32002, "LATER-USD": -32001}
    wire.asked.clear()
    await wire.close()
    async with asyncio.timeout(5):
        while venue.connections < 2 or "XRP-USD" not in wire.asked:
            await asyncio.sleep(0.005)
        assert venue.connected.is_set()
        # The refused ones are asked for again until the daemon takes them, on the same connection.
        wire.refused = {"GONE-USD": -32002}
        while wire.asked.count("GONE-USD") < 4:
            await asyncio.sleep(0.005)
    assert wire.connections == 2
    assert wire.asked.count("BTC-USD") == wire.asked.count("XRP-USD") == 1
    assert 2 <= wire.asked.count("LATER-USD") < wire.asked.count("GONE-USD")
    await venue.stop()


async def test_one_spelling_of_an_account_counts() -> None:
    venue = RemoteVenue("ws://127.0.0.1:1", Secret("test-token-0123456789"))
    owner = "dydx1" + "q" * 38
    assert venue.holds(f"{owner}/0")
    assert venue.holds(f"{owner}/128000")
    for other in (owner, f"{owner}/00", f"{owner}/01", f"{owner}/", f"{owner}/0\n", "main", ""):
        assert not venue.holds(other)
        with pytest.raises(VenueConfigError, match="does not trade account"):
            await venue.positions(other)
        with pytest.raises(VenueConfigError, match="does not trade account"):
            await venue.preview(PreviewRequest(other, BTC, "BUY", 1.0))
