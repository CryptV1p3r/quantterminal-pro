"""Hyperliquid perpetuals through the official SDK, traded with agent (API) wallets.

**Keys.** The OMS never sees the master wallet's key. :class:`HyperliquidAgents` generates an
agent key, returns the EIP-712 ``ApproveAgent`` message for the master wallet to sign in the
browser (WalletConnect ``eth_signTypedData_v4``), checks that the signature recovers to the
master address, and submits it. The agent can place and cancel orders for the master account
but cannot withdraw; it expires at ``valid_until`` (Hyperliquid allows up to 180 days).

**Orders.** Client ids map to Hyperliquid ``cloid``s (the first 16 bytes of
``keccak256(client_id)``), so re-sends are deduplicated by the exchange and orders are found
again after a restart with ``orderStatus`` by cloid. Market orders are IOC limits at the mid
plus ``slippage``; stops are native trigger orders. Hyperliquid charges no gas for order
actions, so previews report zero gas and the book-walk slippage and taker fee.

**Streams.** Requests go through the SDK; fills, order updates and prices come over
:class:`~.hyperliquid_stream.HyperliquidStream`, which reconnects (the SDK's websocket does not).
Every account shares that stream, and a cloid is any number its sender likes, so an event belongs
to an order only by its order id, learned from the answer to a request made for that account. What
arrives before that answer waits for it.
"""

from __future__ import annotations

import asyncio
import dataclasses
import json
import math
import secrets
import threading
from collections.abc import Callable
from dataclasses import dataclass
from decimal import ROUND_HALF_EVEN, Decimal
from typing import Any

import eth_account
from eth_utils.address import to_checksum_address
from eth_utils.crypto import keccak
from hyperliquid.api import API
from hyperliquid.exchange import Exchange
from hyperliquid.info import Info
from hyperliquid.utils import constants
from hyperliquid.utils.error import ClientError, ServerError
from hyperliquid.utils.signing import (
    recover_user_from_user_signed_action,
    user_signed_payload,
)
from hyperliquid.utils.types import Cloid
from requests import RequestException

from quantterminal import NormalizedBar, PortfolioPosition, timeframe_duration_ms

from ..domain import (
    Event,
    InstrumentSpec,
    OrderAccepted,
    OrderCancelled,
    OrderFilled,
    OrderRejected,
    OrderTriggered,
    PriceUpdate,
    VenueCapabilities,
    VenueOrder,
)
from ..keys import DelegatedKey, KeyVault, Secret
from .base import (
    BookCache,
    BookLevel,
    EarlyFills,
    ExecutionPreview,
    OrderBook,
    OrderSnapshot,
    PreviewRequest,
    Sink,
    Venue,
    VenueConfigError,
    VenueUnavailableError,
    preview_from_book,
)
from .hyperliquid_stream import HyperliquidStream, websocket_url

VENUE = "hyperliquid"
APPROVE_AGENT_TYPES = [
    {"name": "hyperliquidChain", "type": "string"},
    {"name": "agentAddress", "type": "address"},
    {"name": "agentName", "type": "string"},
    {"name": "nonce", "type": "uint64"},
]
APPROVE_AGENT = "HyperliquidTransaction:ApproveAgent"
MAX_AGENT_DAYS = 180
DAY_MS = 86_400_000
DEFAULT_TAKER_FEE = 0.00045
TIMEOUT_S = 10.0
"""How long an answer may take."""
META_MS = 60_000
"""How often the list of markets is asked for again because a name is not in it."""
MIN_ORDER_VALUE = 10.0
"""Hyperliquid's minimum order value in USDC."""
_TIMEFRAMES = {"1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "8h", "12h", "1d", "3d", "1w"}

Clock = Callable[[], int]


def cloid_of(client_id: str) -> Cloid:
    """The Hyperliquid cloid of an OMS client id: 16 bytes of its keccak-256."""
    return Cloid("0x" + keccak(text=client_id)[:16].hex())


def coin_of(symbol: str) -> str:
    """``BTC-USD`` (the canonical symbol of a Hyperliquid perp) is coin ``BTC``."""
    if not symbol.endswith("-USD"):
        raise VenueConfigError(f"{symbol}: Hyperliquid perps are named like BTC-USD")
    return symbol.removesuffix("-USD")


def _decimals(price: float, sz_decimals: int) -> int:
    """Decimals Hyperliquid allows at ``price``: five significant figures, at most
    ``6 - szDecimals`` decimals, and integers are always allowed."""
    significant = 5 - math.floor(math.log10(price)) - 1
    return max(min(significant, 6 - sz_decimals), 0)


def round_price(price: float, sz_decimals: int) -> float:
    """``price`` rounded to a price Hyperliquid accepts."""
    if price <= 0:
        raise ValueError("price must be positive")
    step = Decimal(1).scaleb(-_decimals(price, sz_decimals))
    return float(Decimal(repr(price)).quantize(step, ROUND_HALF_EVEN))


def tick_for(price: float, sz_decimals: int) -> float:
    """The price increment around ``price``."""
    return float(Decimal(1).scaleb(-_decimals(price, sz_decimals)))


# -- agent provisioning ----------------------------------------------------------------------------


@dataclass(frozen=True)
class AgentApproval:
    """What the browser needs to have the master wallet approve a new agent."""

    account_id: str
    master_address: str
    agent_address: str
    valid_until: int
    typed_data: dict[str, Any]
    """Pass to ``eth_signTypedData_v4`` as is."""


class HyperliquidAgents:
    def __init__(
        self,
        vault: KeyVault,
        *,
        clock: Clock,
        network: str = "mainnet",
        api: API | None = None,
    ) -> None:
        self.vault = vault
        self.clock = clock
        self.mainnet = network == "mainnet"
        base = constants.MAINNET_API_URL if self.mainnet else constants.TESTNET_API_URL
        self.api = api or API(base, timeout=TIMEOUT_S)

    def prepare(
        self,
        account_id: str,
        master_address: str,
        *,
        name: str = "quantterminal",
        valid_days: int = 30,
        signature_chain_id: int = 42161,
    ) -> AgentApproval:
        """Generates an agent key (kept sealed as ``PENDING``) and the message to approve it.

        ``signature_chain_id`` is the chain the user's wallet is connected to (Arbitrum One by
        default); Hyperliquid accepts the signature from any chain id."""
        if not 1 <= valid_days <= MAX_AGENT_DAYS:
            raise ValueError(f"agents can be valid for 1 to {MAX_AGENT_DAYS} days")
        master = to_checksum_address(master_address)
        agent = eth_account.Account.from_key("0x" + secrets.token_hex(32))
        now = self.clock()
        valid_until = now + valid_days * DAY_MS
        action = {
            "type": "approveAgent",
            "signatureChainId": hex(signature_chain_id),
            "hyperliquidChain": "Mainnet" if self.mainnet else "Testnet",
            "agentAddress": agent.address,
            "agentName": f"{name} valid_until {valid_until}",
            "nonce": now,
        }
        self.vault.put(
            DelegatedKey(
                venue=VENUE,
                account_id=account_id,
                address=agent.address,
                master_address=master,
                secret=Secret(agent.key.hex()),
                status="PENDING",
                created_at=now,
                valid_until=valid_until,
                label=action["agentName"],
                extra=json.dumps(action),
            )
        )
        typed = user_signed_payload(APPROVE_AGENT, APPROVE_AGENT_TYPES, dict(action))
        return AgentApproval(
            account_id=account_id,
            master_address=master,
            agent_address=agent.address,
            valid_until=valid_until,
            typed_data=typed,
        )

    async def approve(self, agent_address: str, signature: dict[str, Any]) -> DelegatedKey:
        """Submits the master wallet's signature. The signature is checked locally first, so a
        wrong wallet or a tampered message never reaches the exchange."""
        key = self.vault.find(VENUE, to_checksum_address(agent_address))
        if key.status != "PENDING" or not key.extra:
            raise VenueConfigError(f"agent {agent_address} is not waiting for approval")
        action = json.loads(key.extra)
        signer = recover_user_from_user_signed_action(
            dict(action), signature, APPROVE_AGENT_TYPES, APPROVE_AGENT, self.mainnet
        )
        if signer.lower() != key.master_address.lower():
            raise VenueConfigError(
                f"the approval was signed by {signer}, "
                f"not the account's master {key.master_address}"
            )
        payload = {
            "action": action,
            "nonce": action["nonce"],
            "signature": signature,
            "vaultAddress": None,
            "expiresAfter": None,
        }
        response = await _call(self.api.post, "/exchange", payload)
        if not isinstance(response, dict) or response.get("status") != "ok":
            raise VenueConfigError(f"Hyperliquid refused the agent: {response}")
        self.vault.set_status(VENUE, key.account_id, key.address, "ACTIVE")
        return self.vault.get(VENUE, key.account_id, key.address)


# -- the venue -------------------------------------------------------------------------------------


class HyperliquidVenue(Venue):
    def __init__(
        self,
        vault: KeyVault,
        *,
        clock: Clock,
        network: str = "mainnet",
        slippage: float = 0.05,
        info: Info | None = None,
        exchange_factory: Callable[[DelegatedKey, Info], Exchange] | None = None,
        websocket: bool = True,
        stream_url: str | None = None,
    ) -> None:
        self.name = VENUE
        self.capabilities = VenueCapabilities(
            native_stop=True,
            native_stop_limit=True,
            amend=True,
            reduce_only=True,
            reserves_balance=False,
        )
        self.vault = vault
        self.clock = clock
        self.mainnet = network == "mainnet"
        self.base_url = constants.MAINNET_API_URL if self.mainnet else constants.TESTNET_API_URL
        self.slippage = slippage
        self._info = info
        self._starting = threading.Lock()
        self._exchange_factory = exchange_factory or self._default_exchange
        self._stream = (
            HyperliquidStream(stream_url or websocket_url(self.base_url), self.handle)
            if websocket
            else None
        )
        self._exchanges: dict[str, tuple[str, Exchange]] = {}
        self._sink: Sink | None = None
        self._clients: dict[str, str] = {}  # cloid -> client id
        self._oids: dict[int, str] = {}  # oid -> client id
        self._current: dict[str, int] = {}  # client id -> its live oid (a modify replaces it)
        self._replacing: set[str] = set()  # client ids whose modify is not answered yet
        self._early: EarlyFills[dict[str, Any]] = EarlyFills()  # fills, by oid
        self._early_updates: EarlyFills[dict[str, Any]] = EarlyFills()  # order updates, by oid
        self._books = BookCache(clock)
        self._subscriptions: set[str] = set()
        self._users: set[str] = set()
        self._meta: dict[str, dict[str, Any]] = {}
        self._meta_ms: int | None = None

    # -- plumbing ---------------------------------------------------------------------------------

    @property
    def info(self) -> Info:
        """The SDK's client. Making it asks Hyperliquid for its markets, so the first use, like
        every other, is inside :func:`_call`."""
        with self._starting:
            if self._info is None:
                self._info = Info(self.base_url, skip_ws=True, timeout=TIMEOUT_S)
            return self._info

    def _default_exchange(self, key: DelegatedKey, info: Info) -> Exchange:
        wallet = eth_account.Account.from_key(key.secret.reveal())
        exchange = Exchange(
            wallet,
            self.base_url,
            account_address=key.master_address,
            meta=info.meta(),
            spot_meta=info.spot_meta(),
            timeout=TIMEOUT_S,
        )
        return exchange

    async def _exchange(self, account_id: str) -> tuple[str, Exchange]:
        key = self.vault.active(VENUE, account_id, self.clock())
        if key is None:
            raise VenueConfigError(
                f"no approved, unexpired Hyperliquid agent for account {account_id}"
            )
        cached = self._exchanges.get(account_id)
        if cached is None or cached[0] != key.address:
            exchange = await _call(lambda: self._exchange_factory(key, self.info))
            cached = (key.address, exchange)
            self._exchanges[account_id] = cached
        return key.master_address, cached[1]

    def holds(self, account_id: str) -> bool:
        """An account that was ever given an agent; :meth:`require_account` wants one that still
        may trade."""
        return any(key.account_id == account_id for key in self.vault.keys(VENUE))

    def require_account(self, account_id: str) -> None:
        self._master(account_id)

    def _master(self, account_id: str) -> str:
        key = self.vault.active(VENUE, account_id, self.clock())
        if key is None:
            raise VenueConfigError(f"no approved Hyperliquid agent for account {account_id}")
        return key.master_address

    async def start(self, sink: Sink) -> None:
        self._sink = sink
        if self._stream is None:
            return
        for key in self.vault.keys(VENUE):
            if key.usable(self.clock()):
                await self._watch_user(key.master_address)

    async def stop(self) -> None:
        self._sink = None
        if self._stream is not None:
            await self._stream.stop()

    async def _watch_user(self, user: str) -> None:
        if user in self._users or self._stream is None:
            return
        self._users.add(user)
        for kind in ("orderUpdates", "userFills"):
            await self._stream.subscribe({"type": kind, "user": user})

    async def handle(self, message: dict[str, Any]) -> None:
        """Turns a websocket message into events for the engine."""
        if self._sink is None:
            return
        for event in self._events_of(message):
            await self._sink(self.name, event)

    def _events_of(self, message: dict[str, Any]) -> list[Event]:
        channel, data = message.get("channel"), message.get("data")
        now = self.clock()
        out: list[Event] = []
        if channel == "orderUpdates":
            for update in data or []:
                oid = int(update["order"]["oid"])
                client_id = self._oids.get(oid)
                if client_id is not None:
                    out += self._update_events(client_id, update, now)
                    out += self._claim(oid, client_id)
                elif self._perhaps_ours(update["order"]):
                    self._early_updates.keep(str(oid), update)
        elif channel == "userFills":
            snapshot = bool((data or {}).get("isSnapshot"))
            for fill in (data or {}).get("fills", []):
                client_id = self._oids.get(int(fill["oid"]))
                if client_id is not None:
                    out.append(_fill_event(client_id, fill))
                elif not snapshot or self._perhaps_ours(fill):
                    self._early.keep(str(fill["oid"]), fill)
        elif channel == "trades":
            for trade in data or []:
                symbol = f"{trade['coin']}-USD"
                if symbol in self._subscriptions:
                    out.append(
                        PriceUpdate(
                            ts=int(trade["time"]),
                            venue=self.name,
                            symbol=symbol,
                            price=float(trade["px"]),
                        )
                    )
        elif channel == "l2Book" and isinstance(data, dict):
            self._books.put(f"{data['coin']}-USD", _book(data))
        return out

    def _perhaps_ours(self, order: dict[str, Any]) -> bool:
        """Carries a cloid that was sent for one of our orders (as anyone else could)."""
        return str(order.get("cloid")).lower() in self._clients

    def _update_events(self, client_id: str, update: dict[str, Any], now: int) -> list[Event]:
        order, status = update["order"], update["status"]
        if int(order["oid"]) != self._current.get(client_id):
            return []  # the order a modify replaced: the client id lives on
        if client_id in self._replacing and status not in ("open", "triggered"):
            return []  # cancelled to be replaced, or on its own: the answer or a lookup tells
        return _status_events(client_id, order, status, now)

    def _learn(self, oid: int, client_id: str) -> None:
        """``oid`` is the order that ``client_id`` stands for, says an answer from Hyperliquid.
        Order ids only grow, so an answer that comes late does not bring a replaced one back."""
        self._oids[oid] = client_id
        self._current[client_id] = max(oid, self._current.get(client_id, oid))

    def _claim(self, oid: int, client_id: str) -> list[OrderFilled]:
        """The fills that arrived before the order id was known."""
        return [_fill_event(client_id, fill) for fill in self._early.take(str(oid))]

    def _remember(self, client_id: str) -> Cloid:
        cloid = cloid_of(client_id)
        self._clients[str(cloid).lower()] = client_id
        return cloid

    # -- instruments and market data --------------------------------------------------------------

    async def _asset(self, symbol: str) -> dict[str, Any]:
        coin = coin_of(symbol)
        now = self.clock()
        due = self._meta_ms is None or now - self._meta_ms >= META_MS
        if coin not in self._meta and due:
            meta = await _call(lambda: self.info.meta())
            for asset in meta["universe"]:
                self._meta[asset["name"]] = asset
            self._meta_ms = now
        if coin not in self._meta:
            raise VenueConfigError(f"Hyperliquid does not list {coin}")
        return self._meta[coin]

    async def _mid(self, symbol: str) -> float:
        mids = await _call(lambda: self.info.all_mids())
        coin = coin_of(symbol)
        if coin not in mids:
            raise VenueConfigError(f"no Hyperliquid price for {coin}")
        return float(mids[coin])

    async def instrument(self, symbol: str) -> InstrumentSpec:
        asset = await self._asset(symbol)
        sz = int(asset["szDecimals"])
        mid = await self._mid(symbol)
        lot = float(Decimal(1).scaleb(-sz))
        min_qty = math.ceil(MIN_ORDER_VALUE / mid / lot) * lot
        return InstrumentSpec(
            symbol=symbol, tick_size=tick_for(mid, sz), lot_size=lot, min_qty=round(min_qty, sz)
        )

    async def subscribe(self, symbol: str) -> None:
        coin = coin_of(symbol)
        if symbol in self._subscriptions:
            return
        self._subscriptions.add(symbol)
        if self._stream is not None:
            for kind in ("trades", "l2Book"):
                await self._stream.subscribe({"type": kind, "coin": coin})

    async def history(self, symbol: str, timeframe: str, limit: int) -> list[NormalizedBar]:
        duration = timeframe_duration_ms(timeframe)
        if timeframe not in _TIMEFRAMES or duration is None:
            return []
        end = self.clock()
        start = end - (limit + 1) * duration
        candles = await _call(
            lambda: self.info.candles_snapshot(coin_of(symbol), timeframe, start, end)
        )
        bars = []
        for c in candles:
            if int(c["t"]) + duration > end:
                continue  # still open
            o, h, low, close, v = (float(c[k]) for k in ("o", "h", "l", "c", "v"))
            bars.append(
                NormalizedBar.model_validate(
                    {
                        "symbol": symbol,
                        "venue": self.name,
                        "asset_class": "CRYPTO",
                        "timeframe": timeframe,
                        "ts_open": int(c["t"]),
                        "open": o,
                        "high": h,
                        "low": low,
                        "close": close,
                        "volume": v,
                        "quote_volume": v * (h + low + close) / 3,
                        "trades_count": int(c["n"]),
                    }
                )
            )
        return bars[-limit:]

    async def preview(self, request: PreviewRequest) -> ExecutionPreview:
        coin = coin_of(request.symbol)
        await self._asset(request.symbol)
        book = self._books.fresh(request.symbol)
        if book is None:
            book = _book(await _call(lambda: self.info.l2_snapshot(coin)))
        fee = DEFAULT_TAKER_FEE
        try:
            master = self._master(request.account_id)
            fees = await _call(lambda: self.info.user_fees(master))
            fee = float(fees.get("userCrossRate", fee))
        except VenueConfigError:
            fee = DEFAULT_TAKER_FEE  # no agent yet: preview with the base taker rate
        preview = preview_from_book(self.name, request, book, fee)
        return dataclasses.replace(
            preview,
            gas_asset="USDC",
            notes=(*preview.notes, "Hyperliquid charges no gas for order actions"),
        )

    # -- orders -----------------------------------------------------------------------------------

    async def _order_args(self, order: VenueOrder) -> tuple[str, float, dict[str, Any]]:
        asset = await self._asset(order.symbol)
        sz_decimals = int(asset["szDecimals"])
        buy = order.side == "BUY"
        worst = 1 + self.slippage if buy else 1 - self.slippage
        match order.type:
            case "LIMIT":
                assert order.price is not None
                return order.side, round_price(order.price, sz_decimals), {"limit": {"tif": "Gtc"}}
            case "MARKET":
                px = round_price(await self._mid(order.symbol) * worst, sz_decimals)
                return order.side, px, {"limit": {"tif": "Ioc"}}
            case "STOP_MARKET":
                assert order.trigger_price is not None
                trigger = round_price(order.trigger_price, sz_decimals)
                px = round_price(order.trigger_price * worst, sz_decimals)
                return (
                    order.side,
                    px,
                    {"trigger": {"triggerPx": trigger, "isMarket": True, "tpsl": "sl"}},
                )
            case "STOP_LIMIT":
                assert order.trigger_price is not None
                assert order.price is not None
                trigger = round_price(order.trigger_price, sz_decimals)
                return (
                    order.side,
                    round_price(order.price, sz_decimals),
                    {"trigger": {"triggerPx": trigger, "isMarket": False, "tpsl": "sl"}},
                )
            case _:
                raise VenueConfigError(f"Hyperliquid cannot place {order.type} orders")

    async def place(self, order: VenueOrder) -> list[Event]:
        master, exchange = await self._exchange(order.account_id)
        await self._watch_user(master)
        side, px, order_type = await self._order_args(order)
        cloid = self._remember(order.client_id)
        response = await _call(
            exchange.order,
            coin_of(order.symbol),
            side == "BUY",
            order.qty,
            px,
            order_type,
            order.reduce_only,
            cloid,
        )
        return self._order_response(order.client_id, response)

    async def amend(self, order: VenueOrder) -> list[Event]:
        _, exchange = await self._exchange(order.account_id)
        side, px, order_type = await self._order_args(order)
        cloid = self._remember(order.client_id)
        self._replacing.add(order.client_id)
        response = await _call(
            exchange.modify_order,
            cloid,
            coin_of(order.symbol),
            side == "BUY",
            order.qty,
            px,
            order_type,
            order.reduce_only,
            cloid,
        )
        events = self._order_response(order.client_id, response)
        if events and isinstance(events[0], OrderRejected):
            return await self._withdraw(order, events[0].reason)
        return events

    async def _withdraw(self, order: VenueOrder, reason: str) -> list[Event]:
        """A modify was refused: cancel the old order so the venue matches a rejected slot.

        Reporting a rejection while the old order still rests would let the bracket re-place
        the slot next to it. If the cancel is not confirmed, the order is looked up instead.
        """
        _, exchange = await self._exchange(order.account_id)
        cloid = self._remember(order.client_id)
        response = await _call(exchange.cancel_by_cloid, coin_of(order.symbol), cloid)
        if _statuses(response)[:1] == ["success"]:
            self._replacing.discard(order.client_id)
            return [OrderRejected(ts=self.clock(), client_id=order.client_id, reason=reason)]
        raise VenueUnavailableError(f"modify refused ({reason}); cancel not confirmed")

    async def cancel(self, order: VenueOrder) -> list[Event]:
        _, exchange = await self._exchange(order.account_id)
        cloid = self._remember(order.client_id)
        response = await _call(exchange.cancel_by_cloid, coin_of(order.symbol), cloid)
        statuses = _statuses(response)
        if statuses and statuses[0] == "success":
            return [OrderCancelled(ts=self.clock(), client_id=order.client_id, reason="cancelled")]
        # "never placed, already cancelled, or filled": the lookup that follows tells which.
        raise VenueUnavailableError(f"cancel not confirmed: {statuses or response}")

    def _order_response(self, client_id: str, response: Any) -> list[Event]:
        now = self.clock()
        if not isinstance(response, dict) or response.get("status") != "ok":
            reason = response.get("response") if isinstance(response, dict) else response
            return [OrderRejected(ts=now, client_id=client_id, reason=str(reason))]
        status = _statuses(response)[0]
        if isinstance(status, dict) and "error" in status:
            return [OrderRejected(ts=now, client_id=client_id, reason=str(status["error"]))]
        detail = status.get("resting") or status.get("filled") if isinstance(status, dict) else None
        if not detail:
            raise VenueUnavailableError(f"unexpected order status {status!r}")
        oid = int(detail["oid"])
        self._learn(oid, client_id)
        self._replacing.discard(client_id)
        out: list[Event] = [
            OrderAccepted(ts=now, client_id=client_id, venue_order_id=str(oid)),
            *self._claim(oid, client_id),
        ]
        for update in self._early_updates.take(str(oid)):
            if update["status"] != "open":
                out += _status_events(client_id, update["order"], update["status"], now)
        return out

    async def lookup(self, order: VenueOrder) -> OrderSnapshot | None:
        master = self._master(order.account_id)
        cloid = self._remember(order.client_id)
        found = await _call(lambda: self.info.query_order_by_cloid(master, cloid))
        if not isinstance(found, dict) or found.get("status") != "order":
            self._replacing.discard(order.client_id)
            return None
        detail = found["order"]["order"]
        status = found["order"]["status"]
        oid = int(detail["oid"])
        self._learn(oid, order.client_id)
        fills = await _call(lambda: self.info.user_fills(master))
        # These are the account's own, so its cloid does tell them: an amended order has had others.
        mine = [
            _fill_event(order.client_id, f)
            for f in fills
            if int(f["oid"]) == oid or str(f.get("cloid")).lower() == str(cloid).lower()
        ]
        sz_decimals = int((await self._asset(order.symbol))["szDecimals"])
        self._replacing.discard(order.client_id)
        seen = {fill.trade_id for fill in mine}
        mine += [f for f in self._claim(oid, order.client_id) if f.trade_id not in seen]
        triggered = status == "triggered"
        for update in self._early_updates.take(str(oid)):
            triggered = triggered or update["status"] == "triggered"
            if _snapshot_status(status) == "OPEN":  # said since the status above was read
                status = update["status"]
        trigger = detail.get("triggerPx") if detail.get("isTrigger") else None
        return OrderSnapshot(
            client_id=order.client_id,
            venue_order_id=str(oid),
            status=_snapshot_status(status),
            qty=float(detail.get("origSz", detail["sz"])),
            price=None
            if order.type in ("MARKET", "STOP_MARKET")
            else _as_asked(order.price, float(detail["limitPx"]), sz_decimals),
            trigger_price=_as_asked(order.trigger_price, float(trigger), sz_decimals)
            if trigger
            else None,
            fills=tuple(mine),
            triggered=triggered,
            reason="" if status in ("open", "filled", "triggered") else status,
        )

    async def positions(self, account_id: str) -> list[PortfolioPosition]:
        master = self._master(account_id)
        state = await _call(lambda: self.info.user_state(master))
        mids = await _call(lambda: self.info.all_mids())
        fills = await _call(lambda: self.info.user_fills(master))
        realized: dict[str, float] = {}
        for fill in fills:
            coin = fill["coin"]
            realized[coin] = realized.get(coin, 0.0) + float(fill["closedPnl"]) - float(fill["fee"])
        out = []
        for entry in state.get("assetPositions", []):
            p = entry["position"]
            qty = float(p["szi"])
            coin = p["coin"]
            mark = float(mids.get(coin, p.get("entryPx") or 0.0))
            out.append(
                PortfolioPosition(
                    position_id=f"{account_id}:{VENUE}:{coin}-USD",
                    account_id=account_id,
                    venue=VENUE,
                    asset_class="CRYPTO",
                    symbol=f"{coin}-USD",
                    net_qty=qty,
                    avg_entry=float(p.get("entryPx") or 0.0),
                    mark_price=mark,
                    unrealized_pnl=float(p.get("unrealizedPnl") or 0.0) if qty else 0.0,
                    realized_pnl=realized.get(coin, 0.0),
                    margin_used=float(p.get("marginUsed") or 0.0),
                    delta_exposure=qty * mark,
                    beta_benchmark=1.0,
                )
            )
        return out


# -- helpers ---------------------------------------------------------------------------------------


async def _call(fn: Callable[..., Any], *args: Any) -> Any:
    """Runs a blocking SDK call in a thread; transport failures become VenueUnavailableError."""
    try:
        return await asyncio.to_thread(fn, *args)
    except (RequestException, ServerError, TimeoutError, ConnectionError) as error:
        raise VenueUnavailableError(f"Hyperliquid unreachable: {type(error).__name__}") from error
    except ClientError as error:
        raise VenueUnavailableError(
            f"Hyperliquid refused the request: {error.error_message}"
        ) from error


def _as_asked(asked: float | None, resting: float, sz_decimals: int) -> float:
    """The price an order was asked to rest at, if ``resting`` is where Hyperliquid's rounding
    puts it (its price step grows tenfold at 1,000, 10,000, ...): the order is in place, not
    one that has to be moved."""
    return asked if asked and round_price(asked, sz_decimals) == resting else resting


def _statuses(response: Any) -> list[Any]:
    try:
        return list(response["response"]["data"]["statuses"])
    except (KeyError, TypeError):
        return []


def _snapshot_status(status: str) -> Any:
    if status in ("open", "triggered"):
        return "OPEN"
    if status == "filled":
        return "FILLED"
    if status == "rejected" or status.endswith("Rejected"):
        return "REJECTED"
    return "CANCELLED"  # canceled, marginCanceled, reduceOnlyCanceled, ...


def _status_events(client_id: str, order: dict[str, Any], status: str, now: int) -> list[Event]:
    oid = str(order["oid"])
    if status == "open":
        return [OrderAccepted(ts=now, client_id=client_id, venue_order_id=oid)]
    if status == "triggered":
        return [OrderTriggered(ts=now, client_id=client_id)]
    if status == "filled":
        return []  # the fills come on the userFills channel with their trade ids
    if status == "rejected" or status.endswith("Rejected"):
        return [OrderRejected(ts=now, client_id=client_id, reason=status)]
    return [OrderCancelled(ts=now, client_id=client_id, reason=status)]


def _fill_event(client_id: str, fill: dict[str, Any]) -> OrderFilled:
    return OrderFilled(
        ts=int(fill["time"]),
        client_id=client_id,
        trade_id=str(fill["tid"]),
        qty=float(fill["sz"]),
        price=float(fill["px"]),
        fee=float(fill["fee"]),
        liquidity="TAKER" if fill.get("crossed", True) else "MAKER",
    )


def _book(data: dict[str, Any]) -> OrderBook:
    bids, asks = data["levels"]
    return OrderBook(
        bids=tuple(BookLevel(float(level["px"]), float(level["sz"])) for level in bids),
        asks=tuple(BookLevel(float(level["px"]), float(level["sz"])) for level in asks),
        ts=int(data.get("time", 0)),
    )
