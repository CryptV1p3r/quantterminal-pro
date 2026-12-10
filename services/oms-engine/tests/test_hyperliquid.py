"""Hyperliquid through the official SDK against a fake exchange that checks real signatures:
agent approval by the master wallet, orders signed by the agent only, lookups by cloid, stream
messages, previews, positions and history."""

from __future__ import annotations

import base64
import logging
import secrets
from pathlib import Path
from typing import Any

import eth_account
import pytest
from eth_account.messages import encode_typed_data
from fake_hyperliquid import META, SPOT_META, FakeHyperliquid
from hyperliquid.exchange import Exchange
from hyperliquid.info import Info
from hyperliquid.utils import constants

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
from quantterminal_oms.venues.base import PreviewRequest, VenueConfigError, VenueUnavailableError
from quantterminal_oms.venues.hyperliquid import (
    HyperliquidAgents,
    HyperliquidVenue,
    cloid_of,
    round_price,
    tick_for,
)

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
