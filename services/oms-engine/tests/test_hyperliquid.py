"""Hyperliquid through the official SDK against a fake exchange that checks real signatures:
agent approval by the master wallet, orders signed by the agent only, lookups by cloid, stream
messages, previews, positions and history."""

from __future__ import annotations

import asyncio
import base64
import dataclasses
import json
import logging
import secrets
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any

import eth_account
import pytest
from eth_account.messages import encode_typed_data
from fake_hyperliquid import META, SPOT_META, FakeHyperliquid
from hyperliquid.exchange import Exchange
from hyperliquid.info import Info
from hyperliquid.utils import constants
from requests import ConnectionError, Session
from websockets.asyncio.server import ServerConnection, serve

from quantterminal_oms.domain import (
    Event,
    OrderAccepted,
    OrderCancelled,
    OrderFilled,
    OrderRejected,
    OrderTriggered,
    PriceUpdate,
    VenueOrder,
)
from quantterminal_oms.keys import DelegatedKey, KeyVault, RedactKeys, Secret, VaultError
from quantterminal_oms.venues.base import (
    BookLevel,
    OrderBook,
    PreviewRequest,
    VenueConfigError,
    VenueUnavailableError,
)
from quantterminal_oms.venues.hyperliquid import (
    HyperliquidAgents,
    HyperliquidVenue,
    cloid_of,
    round_price,
    tick_for,
)
from quantterminal_oms.venues.hyperliquid_stream import HyperliquidStream, websocket_url

pytestmark = pytest.mark.anyio

MASTER = eth_account.Account.from_key("0x" + "11" * 32)  # a throwaway test wallet
NOW = 1_765_000_000_000


class Clock:
    def __init__(self) -> None:
        self.now = NOW

    def __call__(self) -> int:
        self.now += 1
        return self.now


def browser_sign(typed_data: dict[str, Any]) -> dict[str, Any]:
    """What the user's wallet does with eth_signTypedData_v4 (test wallet only)."""
    signed = eth_account.Account.sign_message(
        encode_typed_data(full_message=typed_data), MASTER.key
    )
    return {"r": hex(signed.r), "s": hex(signed.s), "v": signed.v}


def wired(fake: FakeHyperliquid) -> tuple[Info, Any]:
    info = Info(constants.MAINNET_API_URL, skip_ws=True, meta=META, spot_meta=SPOT_META)
    info.session = fake

    def exchange(key: DelegatedKey, info: Info) -> Exchange:
        ex = Exchange(
            eth_account.Account.from_key(key.secret.reveal()),
            constants.MAINNET_API_URL,
            meta=META,
            spot_meta=SPOT_META,
            account_address=key.master_address,
        )
        ex.session = fake
        ex.info.session = fake
        return ex

    return info, exchange


@pytest.fixture
def vault(tmp_path: Path) -> KeyVault:
    return KeyVault(tmp_path / "vault.sqlite", secrets.token_bytes(32))


async def approved(vault: KeyVault, fake: FakeHyperliquid, clock: Clock) -> HyperliquidAgents:
    from hyperliquid.api import API

    api = API(constants.MAINNET_API_URL)
    api.session = fake
    agents = HyperliquidAgents(vault, clock=clock, api=api)
    approval = agents.prepare("main", MASTER.address, valid_days=7)
    await agents.approve(approval.agent_address, browser_sign(approval.typed_data))
    return agents


def order(client_id: str, side: str, type_: str, qty: float, **extra: Any) -> VenueOrder:
    return VenueOrder.model_validate(
        {
            "client_id": client_id,
            "order_id": client_id.split(".")[0],
            "account_id": "main",
            "venue": "hyperliquid",
            "symbol": "BTC-USD",
            "slot": "ENTRY",
            "role": "ENTRY",
            "side": side,
            "type": type_,
            "qty": qty,
            **extra,
        }
    )


async def test_agent_approval_is_signed_by_the_master_and_only_the_agent_is_stored(
    vault: KeyVault,
) -> None:
    fake = FakeHyperliquid()
    clock = Clock()
    agents = await approved(vault, fake, clock)
    [key] = vault.keys("hyperliquid")
    assert key.status == "ACTIVE"
    assert key.master_address == MASTER.address
    assert key.address.lower() in fake.agents
    assert fake.agents[key.address.lower()] == MASTER.address.lower()
    assert key.valid_until == NOW + 1 + 7 * 86_400_000
    assert f"valid_until {key.valid_until}" in key.label
    assert "Secret(********)" in repr(key)
    assert MASTER.key.hex() not in str(vault.keys())

    # A signature from any other wallet is refused before anything is sent.
    approval = agents.prepare("main", MASTER.address)
    intruder = eth_account.Account.from_key("0x" + "22" * 32)
    bad = eth_account.Account.sign_message(
        encode_typed_data(full_message=approval.typed_data), intruder.key
    )
    sent = len(fake.requests)
    with pytest.raises(VenueConfigError, match="not the account's master"):
        await agents.approve(approval.agent_address, {"r": hex(bad.r), "s": hex(bad.s), "v": bad.v})
    assert len(fake.requests) == sent
    with pytest.raises(VenueConfigError, match="not waiting"):
        await agents.approve(key.address, browser_sign(approval.typed_data))


async def test_typed_data_is_hyperliquids_approve_agent(vault: KeyVault) -> None:
    agents = HyperliquidAgents(vault, clock=Clock())
    approval = agents.prepare("main", MASTER.address.lower(), signature_chain_id=0xA4B1)
    typed = approval.typed_data
    assert typed["primaryType"] == "HyperliquidTransaction:ApproveAgent"
    assert typed["domain"] == {
        "name": "HyperliquidSignTransaction",
        "version": "1",
        "chainId": 0xA4B1,
        "verifyingContract": "0x0000000000000000000000000000000000000000",
    }
    assert typed["message"]["hyperliquidChain"] == "Mainnet"
    assert typed["message"]["agentAddress"] == approval.agent_address
    assert approval.master_address == MASTER.address  # checksummed
    with pytest.raises(ValueError, match="1 to 180 days"):
        agents.prepare("main", MASTER.address, valid_days=365)


async def test_vault_refuses_master_keys_and_foreign_ciphertext(tmp_path: Path) -> None:
    vault = KeyVault(tmp_path / "v.sqlite", secrets.token_bytes(32))
    with pytest.raises(VaultError, match="master key"):
        vault.put(
            DelegatedKey(
                venue="hyperliquid",
                account_id="main",
                address=MASTER.address,
                master_address=MASTER.address,
                secret=Secret(MASTER.key.hex()),
                status="ACTIVE",
                created_at=NOW,
            )
        )
    agent = eth_account.Account.create()
    vault.put(
        DelegatedKey(
            venue="hyperliquid",
            account_id="main",
            address=agent.address,
            master_address=MASTER.address,
            secret=Secret(agent.key.hex()),
            status="ACTIVE",
            created_at=NOW,
        )
    )
    raw = (tmp_path / "v.sqlite").read_bytes()
    assert agent.key.hex().removeprefix("0x").encode() not in raw
    other = KeyVault(tmp_path / "v.sqlite", secrets.token_bytes(32))
    with pytest.raises(VaultError, match="cannot be opened"):
        other.keys()
    assert vault.active("hyperliquid", "main", NOW) is not None
    vault.set_status("hyperliquid", "main", agent.address, "REVOKED")
    assert vault.active("hyperliquid", "main", NOW) is None


async def test_vault_key_file_must_be_private(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("QT_OMS_VAULT_KEY", raising=False)
    key_file = tmp_path / "vault.key"
    KeyVault.open(tmp_path / "a.sqlite", key_file).close()
    assert key_file.stat().st_mode & 0o777 == 0o600
    key_file.chmod(0o644)
    with pytest.raises(VaultError, match="readable by other users"):
        KeyVault.open(tmp_path / "a.sqlite", key_file)
    monkeypatch.setenv("QT_OMS_VAULT_KEY", base64.b64encode(secrets.token_bytes(32)).decode())
    KeyVault.open(tmp_path / "b.sqlite").close()


def test_log_redaction_masks_key_shaped_strings() -> None:
    record = logging.LogRecord("x", logging.INFO, __file__, 1, "key %s", ("0x" + "ab" * 32,), None)
    RedactKeys().filter(record)
    assert record.getMessage() == "key [redacted]"


@pytest.mark.parametrize(
    ("line", "masked"),
    [
        (
            '127.0.0.1:1 - "WebSocket /v1/stream?token=qtu_example-0123456789" [accepted]',
            '127.0.0.1:1 - "WebSocket /v1/stream?token=[redacted]" [accepted]',
        ),
        ("GET /v1/x?a=1&token=example%2Btest&b=2", "GET /v1/x?a=1&token=[redacted]&b=2"),
        ("authorization: Bearer qtu_example-0123456789", "authorization: Bearer [redacted]"),
        ("< sec-websocket-protocol: qt.v1, qt.bearer.ZXhhbXBsZQ", None),
        ("the user qtu_example-0123456789 left", "the user [redacted] left"),
        ("trades=12 tokens=3", "trades=12 tokens=3"),
    ],
)
def test_log_redaction_masks_bearer_tokens(line: str, masked: str | None) -> None:
    record = logging.LogRecord("uvicorn.error", logging.INFO, __file__, 1, "%s", (line,), None)
    RedactKeys().filter(record)
    want = masked or "< sec-websocket-protocol: qt.v1, qt.bearer.[redacted]"
    assert record.getMessage() == want


async def test_orders_are_signed_by_the_agent_for_the_master(vault: KeyVault) -> None:
    fake = FakeHyperliquid()
    clock = Clock()
    await approved(vault, fake, clock)
    info, exchange = wired(fake)
    venue = HyperliquidVenue(
        vault, clock=clock, info=info, exchange_factory=exchange, websocket=False
    )
    events: list[Event] = []

    async def sink(name: str, event: Event) -> None:
        events.append(event)

    await venue.start(sink)
    spec = await venue.instrument("BTC-USD")
    assert spec.lot_size == 0.00001
    assert spec.tick_size == 1.0  # five significant figures at 100,000
    assert spec.min_qty == pytest.approx(0.0001)

    limit = order("b1.ENTRY.1", "BUY", "LIMIT", 0.01, price=99_000.0)
    [accepted] = await venue.place(limit)
    assert isinstance(accepted, OrderAccepted)
    wire = fake.requests[-1]["body"]["action"]["orders"][0]
    assert wire["c"] == str(cloid_of("b1.ENTRY.1"))
    assert wire["t"] == {"limit": {"tif": "Gtc"}}
    assert fake.orders[int(accepted.venue_order_id)].user == MASTER.address.lower()

    [again] = await venue.place(order("b1.ENTRY.1", "BUY", "LIMIT", 0.000001, price=99_000.0))
    assert isinstance(again, OrderRejected)  # below the $10 minimum

    stop = order("b1.STOP.1", "SELL", "STOP_MARKET", 0.01, trigger_price=95_000.0, reduce_only=True)
    await venue.place(stop)
    trigger = fake.requests[-1]["body"]["action"]["orders"][0]["t"]["trigger"]
    assert trigger == {"isMarket": True, "triggerPx": "95000", "tpsl": "sl"}

    amended = await venue.amend(limit.model_copy(update={"price": 99_500.0}))
    assert isinstance(amended[0], OrderAccepted)
    fake.trade("BTC", 99_400.0)
    snapshot = await venue.lookup(limit)
    assert snapshot is not None
    assert snapshot.status == "FILLED"
    assert [(f.qty, f.price, f.liquidity) for f in snapshot.fills] == [(0.01, 99_500.0, "MAKER")]

    # A refused modify must not leave the old stop resting under a rejected slot.
    [refused] = await venue.amend(stop.model_copy(update={"qty": 0.00001}))
    assert isinstance(refused, OrderRejected)
    assert "minimum value" in refused.reason
    assert not [o for o in fake.orders.values() if o.trigger and o.status == "open"]
    with pytest.raises(VenueUnavailableError, match="not confirmed"):
        await venue.cancel(stop)
    assert await venue.lookup(order("b9.ENTRY.1", "BUY", "LIMIT", 1, price=1.0)) is None

    [position] = await venue.positions("main")
    assert position.symbol == "BTC-USD"
    assert position.net_qty == pytest.approx(0.01)
    assert position.issues() == []

    fake.down = True
    with pytest.raises(VenueUnavailableError, match="unreachable"):
        await venue.place(order("b2.ENTRY.1", "BUY", "LIMIT", 0.01, price=99_000.0))


async def test_market_orders_are_ioc_with_slippage_and_unapproved_accounts_fail(
    vault: KeyVault,
) -> None:
    fake = FakeHyperliquid()
    clock = Clock()
    info, exchange = wired(fake)
    venue = HyperliquidVenue(
        vault, clock=clock, info=info, exchange_factory=exchange, websocket=False
    )
    with pytest.raises(VenueConfigError, match="no approved"):
        await venue.place(order("m.ENTRY.1", "BUY", "MARKET", 0.01))
    await approved(vault, fake, clock)
    [accepted] = await venue.place(order("m.ENTRY.1", "BUY", "MARKET", 0.01))
    assert isinstance(accepted, OrderAccepted)
    wire = fake.requests[-1]["body"]["action"]["orders"][0]
    assert wire["t"] == {"limit": {"tif": "Ioc"}}
    assert wire["p"] == "105000"  # mid 100,000 plus 5% slippage, 5 significant figures


async def test_stream_messages_become_events(vault: KeyVault) -> None:
    fake = FakeHyperliquid()
    clock = Clock()
    await approved(vault, fake, clock)
    info, exchange = wired(fake)
    venue = HyperliquidVenue(
        vault, clock=clock, info=info, exchange_factory=exchange, websocket=False
    )
    events: list[Event] = []

    async def sink(name: str, event: Event) -> None:
        events.append(event)

    await venue.start(sink)
    await venue.subscribe("BTC-USD")
    [accepted] = await venue.place(
        order("s.STOP.1", "SELL", "STOP_MARKET", 0.01, trigger_price=95_000.0)
    )
    assert isinstance(accepted, OrderAccepted)
    oid = int(accepted.venue_order_id)
    cloid = str(cloid_of("s.STOP.1"))
    await venue.handle(
        {
            "channel": "orderUpdates",
            "data": [
                {"order": {"oid": oid, "cloid": cloid, "coin": "BTC"}, "status": "triggered"},
                {"order": {"oid": 1, "cloid": None, "coin": "BTC"}, "status": "open"},  # not ours
            ],
        }
    )
    await venue.handle(
        {
            "channel": "userFills",
            "data": {
                "isSnapshot": False,
                "fills": [
                    {
                        "oid": oid,
                        "tid": 77,
                        "px": "94990",
                        "sz": "0.01",
                        "fee": "0.38",
                        "time": NOW,
                        "crossed": True,
                    },
                ],
            },
        }
    )
    await venue.handle(
        {
            "channel": "trades",
            "data": [
                {"coin": "BTC", "px": "94980", "sz": "0.2", "time": NOW + 5, "side": "A"},
                {"coin": "ETH", "px": "3990", "sz": "1", "time": NOW + 5, "side": "B"},
            ],
        }
    )
    await venue.handle(
        {
            "channel": "orderUpdates",
            "data": [
                {"order": {"oid": oid, "cloid": cloid, "coin": "BTC"}, "status": "marginCanceled"},
            ],
        }
    )
    assert [type(e) for e in events] == [OrderTriggered, OrderFilled, PriceUpdate, OrderCancelled]
    fill = events[1]
    assert isinstance(fill, OrderFilled)
    assert (fill.trade_id, fill.qty, fill.price, fill.fee) == ("77", 0.01, 94_990.0, 0.38)
    assert isinstance(events[3], OrderCancelled)
    assert events[3].reason == "marginCanceled"


async def test_preview_history_and_price_rules(vault: KeyVault) -> None:
    fake = FakeHyperliquid()
    clock = Clock()
    await approved(vault, fake, clock)
    info, exchange = wired(fake)
    venue = HyperliquidVenue(
        vault, clock=clock, info=info, exchange_factory=exchange, websocket=False
    )
    preview = await venue.preview(
        PreviewRequest(account_id="main", symbol="BTC-USD", side="BUY", qty=1.0)
    )
    assert preview.expected_avg_price == pytest.approx((0.5 * 100_001 + 0.5 * 100_002) / 1.0)
    assert preview.fee_rate == 0.0004
    assert preview.gas_fee == 0.0
    assert any("no gas" in note for note in preview.notes)
    bars = await venue.history("BTC-USD", "1m", 5)
    assert len(bars) == 5
    assert all(b.issues() == [] for b in bars)
    assert await venue.history("BTC-USD", "7m", 5) == []
    assert round_price(100_123.4, 5) == 100_123.0  # integers are always allowed
    assert round_price(12_345.67, 5) == 12_346.0
    assert round_price(1.234567, 2) == 1.2346
    assert round_price(0.0012345678, 0) == 0.001235
    assert tick_for(3_456.0, 4) == 0.1
    with pytest.raises(VenueConfigError, match="named like"):
        await venue.instrument("BTC-USDT")


async def test_bracket_runs_end_to_end_on_hyperliquid(vault: KeyVault, tmp_path: Path) -> None:
    from helpers import bracket_order

    from quantterminal_oms.domain import BracketPolicy, BreakevenRule
    from quantterminal_oms.engine import Engine, RetryPolicy
    from quantterminal_oms.store import Store

    fake = FakeHyperliquid()
    clock = Clock()
    await approved(vault, fake, clock)
    info, exchange = wired(fake)
    venue = HyperliquidVenue(
        vault, clock=clock, info=info, exchange_factory=exchange, websocket=False
    )
    engine = Engine(
        Store(tmp_path / "oms.sqlite"),
        {"hyperliquid": venue},
        clock=clock,
        retry=RetryPolicy(base_s=0.001, max_s=0.01),
    )
    await engine.start()

    async def pump() -> None:
        for _ in range(10):
            await engine.idle()
            messages, fake.outbox = fake.outbox, []
            if not messages:
                return
            for message in messages:
                await venue.handle(message)

    order = bracket_order(
        venue="hyperliquid",
        symbol="BTC-USD",
        account_id="main",
        entry_price=100_000.0,
        qty=0.02,
        take_profit_legs=[
            {"leg_id": "tp1", "target_price": 103_000.0, "qty_fraction": 0.5, "status": "PENDING"},
            {"leg_id": "tp2", "target_price": 106_000.0, "qty_fraction": 0.5, "status": "PENDING"},
        ],
        stop_loss_leg={"stop_price": 97_000.0, "trigger_type": "MARKET", "status": "PENDING"},
    )
    await engine.submit(order, BracketPolicy(breakeven=BreakevenRule(after_take_profits=1)))
    await pump()
    fake.trade("BTC", 99_990.0)
    await pump()
    b = engine.get("b1")
    assert b.state == "BRACKETS_ACTIVE"
    assert sorted(o.slot for o in b.working_orders()) == ["STOP", "TP:tp1", "TP:tp2"]
    fake.trade("BTC", 103_100.0)
    await pump()
    b = engine.get("b1")
    assert b.order.stop_loss_leg.stop_price == 100_000.0
    stops = [o for o in fake.orders.values() if o.trigger and o.status == "open"]
    assert [(float(o.trigger["triggerPx"]), o.sz) for o in stops if o.trigger] == [
        (100_000.0, 0.01)
    ]
    fake.trade("BTC", 99_900.0)
    await pump()
    b = engine.get("b1")
    assert b.state == "CLOSED"
    assert b.progress.close_reason == "stopped out"
    assert fake.positions[(MASTER.address.lower(), "BTC")] == pytest.approx(0.0)
    await engine.stop()


class StreamServer:
    """Hyperliquid's websocket as far as the adapter uses it: it records what each connection
    subscribed to and answers pings (unless told to go silent)."""

    def __init__(self) -> None:
        self.connections: list[list[dict[str, Any]]] = []
        self.pings = 0
        self.silent = False
        self.live: ServerConnection | None = None

    async def handle(self, ws: ServerConnection) -> None:
        subscribed: list[dict[str, Any]] = []
        self.connections.append(subscribed)
        self.live = ws
        async for frame in ws:
            message = json.loads(frame)
            if message == {"method": "ping"}:
                self.pings += 1
                if not self.silent:
                    await ws.send(json.dumps({"channel": "pong"}))
            else:
                assert message["method"] == "subscribe"
                subscribed.append(message["subscription"])

    async def push(self, message: Any) -> None:
        assert self.live is not None
        await self.live.send(json.dumps(message))


async def eventually(condition: Callable[[], bool]) -> None:
    async with asyncio.timeout(5):
        while not condition():
            await asyncio.sleep(0.005)


async def test_the_stream_reconnects_and_subscribes_again(
    vault: KeyVault, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = FakeHyperliquid()
    clock = Clock()
    await approved(vault, fake, clock)
    info, exchange = wired(fake)
    server = StreamServer()
    async with serve(server.handle, "127.0.0.1", 0) as listening:
        port = listening.sockets[0].getsockname()[1]
        venue = HyperliquidVenue(
            vault,
            clock=clock,
            info=info,
            exchange_factory=exchange,
            stream_url=f"ws://127.0.0.1:{port}",
        )
        assert venue._stream is not None
        monkeypatch.setattr(venue._stream, "_backoff_s", (0.01,))
        events: list[Event] = []

        async def sink(name: str, event: Event) -> None:
            events.append(event)

        await venue.start(sink)
        await venue.subscribe("BTC-USD")
        await venue._watch_user("0x" + "33" * 20)  # a second account on the same connection
        wanted = [
            {"type": "orderUpdates", "user": MASTER.address},
            {"type": "userFills", "user": MASTER.address},
            {"type": "trades", "coin": "BTC"},
            {"type": "l2Book", "coin": "BTC"},
            {"type": "orderUpdates", "user": "0x" + "33" * 20},
            {"type": "userFills", "user": "0x" + "33" * 20},
        ]
        await eventually(lambda: server.connections == [wanted])
        [accepted] = await venue.place(order("s.ENTRY.1", "BUY", "LIMIT", 0.01, price=99_000.0))
        assert isinstance(accepted, OrderAccepted)

        assert server.live is not None
        await server.live.close()
        await eventually(lambda: server.connections == [wanted, wanted])
        # The fill made during the gap comes in the snapshot the subscription is answered with.
        fake.trade("BTC", 98_990.0)
        [fill] = fake.fills
        await server.push({"channel": "trades", "data": [{"coin": "BTC"}]})  # malformed: skipped
        await server.push({"channel": "userFills", "data": {"isSnapshot": True, "fills": [fill]}})
        await server.push(
            {"channel": "trades", "data": [{"coin": "BTC", "px": "98990", "time": NOW}]}
        )
        await eventually(lambda: len(events) == 2)
        assert [type(e) for e in events] == [OrderFilled, PriceUpdate]
        await venue.stop()


async def test_a_silent_stream_is_replaced() -> None:
    server = StreamServer()
    received: list[dict[str, Any]] = []

    async def handler(message: dict[str, Any]) -> None:
        received.append(message)

    async with serve(server.handle, "127.0.0.1", 0) as listening:
        port = listening.sockets[0].getsockname()[1]
        stream = HyperliquidStream(
            f"ws://127.0.0.1:{port}", handler, ping_s=0.05, silence_s=0.15, backoff_s=(0.01,)
        )
        await stream.subscribe({"type": "trades", "coin": "BTC"})
        await eventually(lambda: server.pings >= 5)
        assert stream.connections == 1  # quiet, but answering
        assert {"channel": "pong"} in received
        server.silent = True
        await eventually(lambda: stream.connections == 2)
        await stream.stop()
    assert websocket_url("https://api.hyperliquid.xyz") == "wss://api.hyperliquid.xyz/ws"


async def test_a_fill_that_beats_its_order_id_is_kept(vault: KeyVault) -> None:
    fake = FakeHyperliquid()
    clock = Clock()
    await approved(vault, fake, clock)
    info, exchange = wired(fake)
    venue = HyperliquidVenue(
        vault, clock=clock, info=info, exchange_factory=exchange, websocket=False
    )
    events: list[Event] = []

    async def sink(name: str, event: Event) -> None:
        events.append(event)

    await venue.start(sink)
    await venue._exchange("main")
    fill = {"tid": 5, "px": "100001", "sz": "0.01", "fee": "0.4", "time": NOW, "crossed": True}
    fills = [{**fill, "oid": fake.next_oid + 1}, {**fill, "oid": 1, "tid": 4}]
    await venue.handle({"channel": "userFills", "data": {"isSnapshot": False, "fills": fills}})
    assert events == []
    accepted, filled = await venue.place(order("e.ENTRY.1", "BUY", "MARKET", 0.01))
    assert isinstance(accepted, OrderAccepted)
    assert isinstance(filled, OrderFilled)
    assert (filled.client_id, filled.trade_id) == ("e.ENTRY.1", "5")


class Eager(FakeHyperliquid):
    """Hyperliquid whose stream is faster than its answers: what a request sets off reaches the
    venue before the answer to that request does."""

    def __init__(self) -> None:
        super().__init__()
        self.venue: HyperliquidVenue | None = None
        self.loop = asyncio.get_running_loop()
        self.lose_answers = False
        self.after: Callable[[], None] | None = None

    def post(self, url: str, json: Any = None, timeout: Any = None) -> Any:
        answer = super().post(url, json, timeout)
        if self.after is not None and url.endswith("/info"):
            after, self.after = self.after, None
            after()
        messages, self.outbox = self.outbox, []
        for message in messages:
            assert self.venue is not None
            asyncio.run_coroutine_threadsafe(self.venue.handle(message), self.loop).result(5)
        if self.lose_answers and url.endswith("/exchange"):
            raise ConnectionError("the answer was lost")
        return answer


async def watched(vault: KeyVault, fake: FakeHyperliquid) -> tuple[HyperliquidVenue, list[Event]]:
    """A started venue with an approved account, and the events that its stream gives."""
    clock = Clock()
    await approved(vault, fake, clock)
    info, exchange = wired(fake)
    venue = HyperliquidVenue(
        vault, clock=clock, info=info, exchange_factory=exchange, websocket=False
    )
    events: list[Event] = []

    async def sink(name: str, event: Event) -> None:
        events.append(event)

    await venue.start(sink)
    if isinstance(fake, Eager):
        fake.venue = venue
    return venue, events


def update(oid: int, client_id: str, status: str) -> dict[str, Any]:
    order = {"oid": oid, "cloid": str(cloid_of(client_id)), "coin": "BTC"}
    return {"channel": "orderUpdates", "data": [{"order": order, "status": status}]}


async def test_an_event_counts_only_for_an_order_id_that_the_account_was_given(
    vault: KeyVault,
) -> None:
    """Anyone may choose any cloid, so it does not say whose order a message is about."""
    venue, events = await watched(vault, FakeHyperliquid())
    [accepted] = await venue.place(order("o.TP.1", "SELL", "LIMIT", 0.01, price=101_000.0))
    assert isinstance(accepted, OrderAccepted)
    ours = int(accepted.venue_order_id)

    other = ours + 1
    await venue.handle(update(other, "o.TP.1", "open"))
    fill = {"tid": 6, "px": "9", "sz": "0.01", "fee": "0.4", "time": NOW, "crossed": True}
    for snapshot in (True, False):
        fills = [{**fill, "oid": other, "cloid": str(cloid_of("o.TP.1"))}]
        data = {"isSnapshot": snapshot, "fills": fills}
        await venue.handle({"channel": "userFills", "data": data})
    await venue.handle(update(other, "o.TP.1", "canceled"))
    assert events == []

    await venue.handle(update(ours, "o.TP.1", "marginCanceled"))
    [cancelled] = events
    assert isinstance(cancelled, OrderCancelled)
    assert (cancelled.client_id, cancelled.reason) == ("o.TP.1", "marginCanceled")


async def test_events_that_beat_the_answer_to_an_order_come_with_it(vault: KeyVault) -> None:
    fake = Eager()
    venue, events = await watched(vault, fake)
    accepted, filled = await venue.place(order("e.ENTRY.1", "BUY", "MARKET", 0.01))
    assert isinstance(accepted, OrderAccepted)
    assert isinstance(filled, OrderFilled)
    assert (filled.client_id, filled.trade_id, filled.qty) == ("e.ENTRY.1", "1", 0.01)
    assert events == []


async def test_the_cancel_of_a_replaced_order_that_beats_the_answer_is_no_cancel(
    vault: KeyVault,
) -> None:
    fake = Eager()
    venue, events = await watched(vault, fake)
    stop = order("a.STOP.1", "SELL", "STOP_MARKET", 0.01, trigger_price=95_000.0)
    [first] = await venue.place(stop)
    [second] = await venue.amend(stop.model_copy(update={"trigger_price": 96_000.0}))
    assert isinstance(first, OrderAccepted)
    assert isinstance(second, OrderAccepted)
    assert int(second.venue_order_id) == int(first.venue_order_id) + 1
    assert [e for e in events if not isinstance(e, OrderAccepted)] == []

    await venue.handle(update(int(second.venue_order_id), "a.STOP.1", "marginCanceled"))
    assert isinstance(events[-1], OrderCancelled)


async def test_a_lookup_brings_what_the_stream_said_after_a_lost_answer(vault: KeyVault) -> None:
    fake = Eager()
    venue, events = await watched(vault, fake)
    fake.lose_answers = True
    entry = order("l.ENTRY.1", "BUY", "LIMIT", 0.01, price=99_000.0)
    with pytest.raises(VenueUnavailableError):
        await venue.place(entry)
    assert events == []

    # The order fills after its status was read and before its fills are.
    fake.after = lambda: fake.trade("BTC", 98_900.0)
    snapshot = await venue.lookup(entry)
    assert snapshot is not None
    assert snapshot.status == "FILLED"
    assert [(f.trade_id, f.qty) for f in snapshot.fills] == [("1", 0.01)]

    # The same for an order that is cancelled while it is looked up.
    entry = order("l.ENTRY.2", "BUY", "LIMIT", 0.01, price=97_000.0)
    with pytest.raises(VenueUnavailableError):
        await venue.place(entry)
    oid = fake.next_oid
    fake.after = lambda: fake.outbox.append(update(oid, "l.ENTRY.2", "marginCanceled"))
    snapshot = await venue.lookup(entry)
    assert snapshot is not None
    assert (snapshot.status, snapshot.reason) == ("CANCELLED", "marginCanceled")
    assert events == []


async def test_after_a_lost_amendment_the_order_id_comes_from_the_lookup(vault: KeyVault) -> None:
    fake = Eager()
    venue, events = await watched(vault, fake)
    stop = order("q.STOP.1", "SELL", "STOP_MARKET", 0.01, trigger_price=95_000.0)
    await venue.place(stop)
    fake.lose_answers = True
    moved = stop.model_copy(update={"trigger_price": 96_000.0})
    with pytest.raises(VenueUnavailableError):
        await venue.amend(moved)
    assert [e for e in events if isinstance(e, OrderCancelled)] == []
    snapshot = await venue.lookup(moved)
    assert snapshot is not None
    assert (snapshot.status, snapshot.trigger_price) == ("OPEN", 96_000.0)
    await venue.handle(update(int(snapshot.venue_order_id), "q.STOP.1", "marginCanceled"))
    assert isinstance(events[-1], OrderCancelled)


async def test_a_lookup_finds_the_fills_of_a_replaced_order(vault: KeyVault) -> None:
    """After a restart only the live order id is known, but the fills are the account's own."""
    fake = FakeHyperliquid()
    venue, _ = await watched(vault, fake)
    entry = order("r.ENTRY.1", "BUY", "LIMIT", 0.02, price=99_000.0)
    [first] = await venue.place(entry)
    assert isinstance(first, OrderAccepted)
    await venue.amend(entry.model_copy(update={"qty": 0.01}))
    fill = {"px": "99000", "sz": "0.01", "fee": "0.1", "time": NOW, "crossed": False}
    cloid = str(cloid_of("r.ENTRY.1"))
    fake.fills += [
        {**fill, "user": MASTER.address.lower(), "oid": int(first.venue_order_id), "tid": 1}
        | {"cloid": cloid},
        {**fill, "user": MASTER.address.lower(), "oid": 7, "tid": 2, "cloid": None},
    ]
    info, exchange = wired(fake)
    restarted = HyperliquidVenue(
        vault, clock=Clock(), info=info, exchange_factory=exchange, websocket=False
    )
    snapshot = await restarted.lookup(entry)
    assert snapshot is not None
    assert snapshot.venue_order_id != first.venue_order_id
    assert [f.trade_id for f in snapshot.fills] == ["1"]


async def test_an_order_resting_at_the_rounded_price_is_in_place(vault: KeyVault) -> None:
    """The tick is taken at the entry (0.01 at 980), but above 1,000 Hyperliquid's is 0.1: the
    order rests at 1010.6, and must not look misplaced to the audit."""
    fake = FakeHyperliquid()
    fake.mids["ETH"] = 980.0
    clock = Clock()
    await approved(vault, fake, clock)
    info, exchange = wired(fake)
    venue = HyperliquidVenue(
        vault, clock=clock, info=info, exchange_factory=exchange, websocket=False
    )
    assert (await venue.instrument("ETH-USD")).tick_size == 0.01
    target = order("r.TP:tp1.1", "SELL", "LIMIT", 0.1, price=1_010.55, symbol="ETH-USD")
    stop = order("r.STOP.1", "BUY", "STOP_MARKET", 0.1, trigger_price=1_010.55, symbol="ETH-USD")
    for placed in (target, stop):
        await venue.place(placed)
        resting = await venue.lookup(placed)
        assert resting is not None
        assert (resting.price, resting.trigger_price) == (placed.price, placed.trigger_price)
    # An order asked to be somewhere else is reported where it really rests.
    elsewhere = await venue.lookup(target.model_copy(update={"price": 1_012.0}))
    assert elsewhere is not None
    assert elsewhere.price == round_price(1_010.55, 4) != 1_010.55


async def test_agent_routes_never_expose_keys(vault: KeyVault, tmp_path: Path) -> None:
    import httpx
    from hyperliquid.api import API

    from quantterminal_oms.api import create_app
    from quantterminal_oms.engine import Engine
    from quantterminal_oms.store import Store

    fake = FakeHyperliquid()
    api = API(constants.MAINNET_API_URL)
    api.session = fake
    clock = Clock()
    agents = HyperliquidAgents(vault, clock=clock, api=api)
    engine = Engine(Store(tmp_path / "oms.sqlite"), {}, clock=clock)
    app = create_app(engine, token="t", manage_engine=False, vault=vault, hyperliquid=agents)
    auth = {"Authorization": "Bearer t"}
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://oms", headers=auth) as http:
        created = await http.post(
            "/v1/dex/hyperliquid/agents",
            json={"account_id": "main", "master_address": MASTER.address, "valid_days": 14},
        )
        assert created.status_code == 201, created.text
        body = created.json()
        assert body["typed_data"]["primaryType"] == "HyperliquidTransaction:ApproveAgent"
        approved_key = await http.post(
            f"/v1/dex/hyperliquid/agents/{body['agent_address']}/approve",
            json={"signature": browser_sign(body["typed_data"])},
        )
        assert approved_key.status_code == 200, approved_key.text
        assert approved_key.json()["status"] == "ACTIVE"
        listed = await http.get("/v1/dex/keys")
        [key] = listed.json()
        assert set(key) == {
            "venue",
            "account_id",
            "address",
            "master_address",
            "status",
            "created_at",
            "valid_until",
            "label",
        }
        secret = vault.keys()[0].secret.reveal().removeprefix("0x")
        assert secret not in listed.text
        assert secret not in created.text
        no_master_key = await http.post(
            "/v1/dex/hyperliquid/agents",
            json={
                "account_id": "main",
                "master_address": MASTER.address,
                "private_key": "0x" + "11" * 32,
            },
        )
        assert no_master_key.status_code == 422  # no route accepts a private key
        revoked = await http.post(f"/v1/dex/keys/hyperliquid/main/{body['agent_address']}/revoke")
        assert revoked.json()["status"] == "REVOKED"


async def test_the_sdk_has_deadlines_and_starts_off_the_event_loop(
    vault: KeyVault, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = FakeHyperliquid()
    clock = Clock()
    asked: list[tuple[float | None, bool]] = []

    def post(session: Any, url: str, json: Any = None, timeout: float | None = None) -> Any:
        asked.append((timeout, threading.current_thread() is threading.main_thread()))
        return fake.post(url, json=json)

    monkeypatch.setattr(Session, "post", post)
    agents = HyperliquidAgents(vault, clock=clock)
    approval = agents.prepare("main", MASTER.address, valid_days=7)
    await agents.approve(approval.agent_address, browser_sign(approval.typed_data))
    venue = HyperliquidVenue(vault, clock=clock, websocket=False)
    await venue.instrument("BTC-USD")
    [accepted] = await venue.place(order("b1.ENTRY.1", "BUY", "LIMIT", 0.5, price=99_000.0))
    assert isinstance(accepted, OrderAccepted)
    assert len(asked) > 5
    assert {main for _, main in asked} == {False}
    assert all(timeout is not None and timeout <= 15 for timeout, _ in asked)


async def test_a_preview_uses_no_old_book(vault: KeyVault) -> None:
    fake = FakeHyperliquid()
    clock = Clock()
    await approved(vault, fake, clock)
    info, exchange = wired(fake)
    venue = HyperliquidVenue(
        vault, clock=clock, info=info, exchange_factory=exchange, websocket=False
    )
    old = OrderBook(bids=(BookLevel(1.0, 1.0),), asks=(BookLevel(3.0, 1.0),))
    venue._books.put("BTC-USD", old)
    request = PreviewRequest(account_id="main", symbol="BTC-USD", side="BUY", qty=0.1)
    assert (await venue.preview(request)).mid_price == 2.0
    clock.now += 5_000
    assert (await venue.preview(request)).mid_price == 100_000.0

    # A name that is not listed is looked for once a minute at most.
    fake.requests.clear()
    unknown = dataclasses.replace(request, symbol="NOPE-USD")
    for _ in range(3):
        with pytest.raises(VenueConfigError, match="does not list NOPE"):
            await venue.preview(unknown)
    assert fake.requests == []
    clock.now += 60_000
    with pytest.raises(VenueConfigError, match="does not list NOPE"):
        await venue.instrument("NOPE-USD")
    assert [r["body"]["type"] for r in fake.requests] == ["meta"]


async def test_accounts_are_those_with_an_agent(vault: KeyVault) -> None:
    fake = FakeHyperliquid()
    clock = Clock()
    info, exchange = wired(fake)
    venue = HyperliquidVenue(
        vault, clock=clock, info=info, exchange_factory=exchange, websocket=False
    )
    assert not venue.holds("main")
    with pytest.raises(VenueConfigError, match="no approved Hyperliquid agent for account main"):
        venue.require_account("main")
    await approved(vault, fake, clock)
    assert venue.holds("main")
    venue.require_account("main")
    assert not venue.holds("other")
    # Without an agent that may trade, its positions are an error and not an empty list.
    [agent] = vault.keys("hyperliquid")
    vault.set_status("hyperliquid", "main", agent.address, "REVOKED")
    assert venue.holds("main")
    with pytest.raises(VenueConfigError, match="no approved Hyperliquid agent"):
        venue.require_account("main")
