"""HTTP and WebSocket API of the OMS (FastAPI).

Every route needs ``Authorization: Bearer <token>`` when the server has a token; without one the
server only answers loopback clients, so a local workstation runs with no setup and nothing is
exposed on the network by accident. The stream also accepts the token as ``?token=``, since
browsers cannot set headers on WebSocket requests.

The stream carries ``{"type": "bracket"}`` updates and, when alerts are configured,
``{"type": "alert"}`` (screener) and ``{"type": "smart_alert"}`` events. Alerts take English
only: the OMS compiles screens and rules itself and never runs SQL or code from a client (see
:mod:`quantterminal_oms.alerts` and :mod:`quantterminal_oms.smart_alerts`). Smart alerts can
carry a bracket that they send when armed (``/v1/smart-alerts/{id}/arm``) and notify by webhook
and Web Push (``/v1/push/*``, see :mod:`quantterminal_oms.notify`).
"""

from __future__ import annotations

import asyncio
import hmac
import ipaddress
import re
import uuid
from collections.abc import AsyncIterator, Callable, Sequence
from contextlib import asynccontextmanager
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Query, Request, WebSocket, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field

from quantterminal import BracketOrder, PortfolioPosition
from quantterminal.screener import ScreenerError

from . import __version__
from .alerts import (
    Alert,
    AlertError,
    AlertEvent,
    ScreenerAlerts,
    UnknownAlertError,
    compile_alert_query,
)
from .domain import (
    BracketPolicy,
    CancelRequested,
    FlattenRequested,
    Side,
    StopMoveRequested,
    TargetMoveRequested,
    VenueOrder,
)
from .engine import Engine, UnknownVenueError
from .export import AccountTable, export_account
from .graduation import (
    GraduationInputError,
    GraduationRecord,
    StrategyNotGraduatedError,
    inline_bars,
)
from .keys import DelegatedKey, KeyVault, VaultError
from .machine import InvalidRequestError, ManagedBracket
from .notify import PushNotifier, PushSubscription
from .smart_alerts import (
    BracketAction,
    SmartAlert,
    SmartAlertEvent,
    SmartAlerts,
    compile_rule,
)
from .store import UnknownBracketError
from .venues.base import BookLevel, ExecutionPreview, OrderBook, PreviewRequest, VenueConfigError
from .venues.hyperliquid import HyperliquidAgents
from .venues.paper import PaperVenue

# -- request and response models ------------------------------------------------------------------


class _Body(BaseModel):
    model_config = ConfigDict(extra="forbid")


class TakeProfitIn(_Body):
    leg_id: str | None = None
    target_price: float
    qty_fraction: float = Field(gt=0, le=1)


class TrailingIn(_Body):
    trail_type: Literal["PERCENT", "ABSOLUTE"]
    trail_value: float = Field(gt=0)
    activation_price: float | None = None


class StopLossIn(_Body):
    stop_price: float
    trigger_type: Literal["MARKET", "LIMIT"] = "MARKET"
    limit_price: float | None = None
    trailing_config: TrailingIn | None = None


class BracketIn(_Body):
    """A new bracket. Ids default to fresh UUIDs and the creation time to now."""

    order_id: str | None = None
    parent_id: str | None = None
    oco_group_id: str | None = None
    account_id: str
    venue: str
    symbol: str
    side: Side
    entry_type: Literal["MARKET", "LIMIT", "STOP_LIMIT"]
    entry_price: float
    qty: float = Field(gt=0)
    take_profit_legs: list[TakeProfitIn] = Field(min_length=1)
    stop_loss_leg: StopLossIn
    policy: BracketPolicy = Field(default_factory=BracketPolicy)
    strategy_hash: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    """The strategy sending the bracket: on live venues it must have graduated."""

    def to_order(self, now: int) -> BracketOrder:
        order_id = self.order_id or uuid.uuid4().hex
        stop = self.stop_loss_leg.model_dump(exclude_none=True)
        return BracketOrder.model_validate(
            {
                "order_id": order_id,
                "parent_id": self.parent_id,
                "oco_group_id": self.oco_group_id or order_id,
                "account_id": self.account_id,
                "venue": self.venue,
                "symbol": self.symbol,
                "side": self.side,
                "entry_type": self.entry_type,
                "entry_price": self.entry_price,
                "qty": self.qty,
                "take_profit_legs": [
                    {
                        "leg_id": leg.leg_id or f"tp{i + 1}",
                        "target_price": leg.target_price,
                        "qty_fraction": leg.qty_fraction,
                        "status": "PENDING",
                    }
                    for i, leg in enumerate(self.take_profit_legs)
                ],
                "stop_loss_leg": {**stop, "status": "PENDING"},
                "state_machine_status": "IDLE",
                "created_at": now,
            }
        )


# Year 1 to year 10000 (exclusive): the range DuckDB timestamps hold.
MIN_TS_MS = -62_135_596_800_000
MAX_TS_MS = 253_402_300_800_000


class LakeBarsIn(_Body):
    symbol: str
    venue: str
    timeframe: str
    start_ms: int = Field(default=MIN_TS_MS, ge=MIN_TS_MS, le=MAX_TS_MS)
    end_ms: int = Field(default=MAX_TS_MS, ge=MIN_TS_MS, le=MAX_TS_MS)


class InlineBarsIn(_Body):
    ts_open: list[int] = Field(min_length=2)
    open: list[float]
    high: list[float]
    low: list[float]
    close: list[float]
    volume: list[float]


class GraduationIn(_Body):
    """A strategy to validate, on the server's lake or on bars in the request."""

    spec: dict[str, Any]
    lake: LakeBarsIn | None = None
    bars: InlineBarsIn | None = None
    symbol: str | None = None
    venue: str | None = None
    """Data venue of inline bars (selects the configured costs)."""
    timeframe: str | None = None


class StopIn(_Body):
    stop_price: float


class TargetIn(_Body):
    target_price: float


class PreviewIn(_Body):
    venue: str
    account_id: str
    symbol: str
    side: Side
    qty: float = Field(gt=0)
    limit_price: float | None = None


class BookIn(_Body):
    bids: list[tuple[float, float]]
    asks: list[tuple[float, float]]
    ts: int = 0


class TradeIn(_Body):
    price: float = Field(gt=0)
    size: float = Field(gt=0)
    aggressor: Side
    ts: int


class AgentIn(_Body):
    account_id: str
    master_address: str = Field(pattern=r"^0x[0-9a-fA-F]{40}$")
    valid_days: int = Field(default=30, ge=1, le=180)
    signature_chain_id: int = 42161
    name: str = Field(default="quantterminal", pattern=r"^[A-Za-z0-9_-]{1,16}$")


class ScreenIn(_Body):
    """An English screen and the compiler's timeframe options."""

    query: str = Field(min_length=1, max_length=1_000)
    timeframe: str | None = Field(default=None, max_length=8)
    intraday_timeframe: str | None = Field(default=None, max_length=8)

    def options(self) -> dict[str, str]:
        return {
            k: v
            for k, v in (
                ("timeframe", self.timeframe),
                ("intraday_timeframe", self.intraday_timeframe),
            )
            if v is not None
        }


class AlertIn(ScreenIn):
    """A screener alert: the server compiles ``query`` and re-runs it every ``interval_s``."""

    name: str | None = Field(default=None, max_length=200)
    trigger: Literal["enter", "every"] = "enter"
    interval_s: float | None = Field(default=None, gt=0)
    webhook: bool = False
    enabled: bool = True


class AlertPatch(_Body):
    """Fields to change; ``timeframe`` / ``intraday_timeframe`` set to ``null`` drop them."""

    name: str | None = Field(default=None, max_length=200)
    query: str | None = Field(default=None, min_length=1, max_length=1_000)
    timeframe: str | None = Field(default=None, max_length=8)
    intraday_timeframe: str | None = Field(default=None, max_length=8)
    trigger: Literal["enter", "every"] | None = None
    interval_s: float | None = Field(default=None, gt=0)
    webhook: bool | None = None
    enabled: bool | None = None


class AlertView(Alert):
    """An alert with what the compiler makes of its query today."""

    plan: dict[str, Any] | None = None
    matched: list[tuple[str, str]] | None = None
    """``(symbol, venue)`` of the last result (single-alert responses)."""


class RuleIn(_Body):
    """An English smart alert rule to compile (nothing is stored)."""

    text: str = Field(min_length=1, max_length=500)
    timeframe: str = Field(default="1h", max_length=8)


class SmartAlertIn(_Body):
    """A smart alert. ``symbol``, ``venue`` and ``timeframe`` default to what the rule names
    ("BTC", "on the 4h chart"), matched against the alert lake's series."""

    text: str = Field(min_length=1, max_length=500)
    name: str | None = Field(default=None, max_length=200)
    symbol: str | None = Field(default=None, max_length=64)
    venue: str | None = Field(default=None, max_length=64)
    timeframe: str | None = Field(default=None, max_length=8)
    trigger: Literal["edge", "every_bar"] = "edge"
    interval_s: float | None = Field(default=None, gt=0)
    cooldown_s: float = Field(default=0.0, ge=0)
    webhook: bool = False
    push: bool = False
    enabled: bool = True
    action: BracketAction | None = None


class SmartAlertPatch(_Body):
    """Fields to change; ``action: null`` removes the bracket action."""

    text: str | None = Field(default=None, min_length=1, max_length=500)
    name: str | None = Field(default=None, max_length=200)
    symbol: str | None = Field(default=None, max_length=64)
    venue: str | None = Field(default=None, max_length=64)
    timeframe: str | None = Field(default=None, max_length=8)
    trigger: Literal["edge", "every_bar"] | None = None
    interval_s: float | None = Field(default=None, gt=0)
    cooldown_s: float | None = Field(default=None, ge=0)
    webhook: bool | None = None
    push: bool | None = None
    enabled: bool | None = None
    action: BracketAction | None = None


class ArmIn(_Body):
    armed: bool = True


class SmartAlertView(SmartAlert):
    """A smart alert with what the compiler makes of its rule today (single-alert responses)."""

    rule: dict[str, Any] | None = None


class PushKeysIn(_Body):
    p256dh: str = Field(min_length=80, max_length=100)
    auth: str = Field(min_length=16, max_length=32)


class PushSubscriptionIn(BaseModel):
    """``PushSubscription.toJSON()`` from the browser, and a label for people."""

    model_config = ConfigDict(extra="ignore")

    endpoint: str = Field(min_length=12, max_length=2_048)
    keys: PushKeysIn
    label: str = Field(default="", max_length=100)


class PushSubscriptionView(BaseModel):
    """A subscription without its keys."""

    endpoint: str
    label: str
    created_at: int
    last_status: int | None

    @classmethod
    def of(cls, s: PushSubscription) -> PushSubscriptionView:
        return cls(
            endpoint=s.endpoint, label=s.label, created_at=s.created_at, last_status=s.last_status
        )


class SignatureIn(_Body):
    r: str
    s: str
    v: int


class ApprovalIn(_Body):
    signature: SignatureIn


class KeyView(BaseModel):
    """A delegated key's public facts. The key itself never leaves the vault."""

    venue: str
    account_id: str
    address: str
    master_address: str
    status: str
    created_at: int
    valid_until: int | None
    label: str

    @classmethod
    def of(cls, key: DelegatedKey) -> KeyView:
        return cls(
            venue=key.venue,
            account_id=key.account_id,
            address=key.address,
            master_address=key.master_address,
            status=key.status,
            created_at=key.created_at,
            valid_until=key.valid_until,
            label=key.label,
        )


class BracketView(BaseModel):
    """A bracket as clients see it: the canonical order plus how far it has got."""

    order: dict[str, Any]
    policy: BracketPolicy
    state: str
    terminal: bool
    position: float
    entry_avg: float | None
    realized_pnl: float
    fees: float
    last_price: float | None
    close_reason: str | None
    alerts: list[str]
    orders: list[VenueOrder]
    updated_at: int
    strategy_hash: str | None

    @classmethod
    def of(cls, b: ManagedBracket) -> BracketView:
        p = b.progress
        return cls(
            order=b.order.model_dump(mode="json"),
            policy=b.policy,
            state=b.state,
            terminal=b.terminal,
            position=p.position,
            entry_avg=p.entry_avg,
            realized_pnl=p.realized_pnl,
            fees=p.fees,
            last_price=p.last_price,
            close_reason=p.close_reason,
            alerts=list(p.alerts),
            orders=list(b.orders.values()),
            updated_at=b.updated_at,
            strategy_hash=b.strategy_hash,
        )


# -- authentication -------------------------------------------------------------------------------


def _loopback(host: str | None) -> bool:
    if host is None:
        return False
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return host == "localhost"


def _authorizer(token: str | None) -> Callable[[str | None, str | None], bool]:
    def allowed(header: str | None, host: str | None) -> bool:
        if token is None:
            return _loopback(host)
        if header is None:
            return False
        scheme, _, given = header.partition(" ")
        return scheme.lower() == "bearer" and hmac.compare_digest(given.encode(), token.encode())

    return allowed


# -- application ----------------------------------------------------------------------------------


def create_app(
    engine: Engine,
    *,
    token: str | None = None,
    manage_engine: bool = True,
    vault: KeyVault | None = None,
    hyperliquid: HyperliquidAgents | None = None,
    cors_origins: Sequence[str] = (),
    alerts: ScreenerAlerts | None = None,
    smart_alerts: SmartAlerts | None = None,
    push: PushNotifier | None = None,
) -> FastAPI:
    """The API over ``engine``. With ``manage_engine`` the app starts and stops the engine.
    ``vault`` and ``hyperliquid`` enable the delegated-key routes. ``cors_origins`` lists the
    browser origins (the web workstation's Strategy Tester and trading panels) allowed to call
    it; they still need the bearer token, or a loopback address without one. ``alerts``
    enables the screener alert routes and ``smart_alerts`` the smart alert routes; the app
    starts and stops their background loops. ``push`` enables the Web Push routes."""
    allowed = _authorizer(token)

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        if manage_engine:
            await engine.start()
        if alerts is not None:
            await alerts.start()
        if smart_alerts is not None:
            await smart_alerts.start()
        try:
            yield
        finally:
            if smart_alerts is not None:
                await smart_alerts.stop()
            if alerts is not None:
                await alerts.stop()
            if manage_engine:
                await engine.stop()

    app = FastAPI(title="QuantTerminal OMS", version=__version__, lifespan=lifespan)
    if cors_origins:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=list(cors_origins),
            allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
            allow_headers=["Authorization", "Content-Type"],
            allow_credentials=False,
            max_age=600,
        )

    async def authorized(request: Request) -> None:
        host = request.client.host if request.client else None
        if not allowed(request.headers.get("authorization"), host):
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "missing or invalid bearer token")

    router = APIRouter(dependencies=[Depends(authorized)])

    @app.exception_handler(InvalidRequestError)
    async def _invalid(_: Request, error: InvalidRequestError) -> JSONResponse:
        return JSONResponse({"detail": str(error)}, status_code=422)

    @app.exception_handler(UnknownBracketError)
    async def _unknown(_: Request, error: UnknownBracketError) -> JSONResponse:
        return JSONResponse({"detail": f"unknown bracket {error.args[0]}"}, status_code=404)

    @app.exception_handler(UnknownVenueError)
    async def _unknown_venue(_: Request, error: UnknownVenueError) -> JSONResponse:
        return JSONResponse({"detail": f"unknown venue {error.args[0]}"}, status_code=404)

    @app.exception_handler(VaultError)
    async def _vault(_: Request, error: VaultError) -> JSONResponse:
        return JSONResponse({"detail": str(error)}, status_code=400)

    @app.exception_handler(StrategyNotGraduatedError)
    async def _not_graduated(_: Request, error: StrategyNotGraduatedError) -> JSONResponse:
        return JSONResponse({"detail": str(error)}, status_code=403)

    @app.exception_handler(GraduationInputError)
    async def _graduation_input(_: Request, error: GraduationInputError) -> JSONResponse:
        return JSONResponse({"detail": str(error)}, status_code=422)

    @app.exception_handler(VenueConfigError)
    async def _venue_config(_: Request, error: VenueConfigError) -> JSONResponse:
        return JSONResponse({"detail": str(error)}, status_code=400)

    @app.exception_handler(ScreenerError)
    async def _screener(_: Request, error: ScreenerError) -> JSONResponse:
        detail = {"message": error.args[0], "start": error.start, "end": error.end}
        return JSONResponse({"detail": detail}, status_code=422)

    @app.exception_handler(AlertError)
    async def _alert(_: Request, error: AlertError) -> JSONResponse:
        return JSONResponse({"detail": str(error)}, status_code=422)

    @app.exception_handler(UnknownAlertError)
    async def _unknown_alert(_: Request, error: UnknownAlertError) -> JSONResponse:
        return JSONResponse({"detail": f"unknown alert {error.args[0]}"}, status_code=404)

    @router.get("/health")
    async def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "version": __version__,
            "venues": sorted(engine.venues),
            "simulated_venues": sorted(n for n, v in engine.venues.items() if v.simulated),
            "active_brackets": len(engine.active()),
            "journal_mode": engine.store.pragma("journal_mode"),
        }

    @router.post("/v1/brackets", status_code=201)
    async def submit(body: BracketIn) -> BracketView:
        b = await engine.submit(
            body.to_order(engine.clock()), body.policy, strategy_hash=body.strategy_hash
        )
        return BracketView.of(engine.get(b.order_id))

    def lock() -> Any:
        if engine.graduation is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "graduation is not configured")
        return engine.graduation

    @router.post("/v1/strategies/graduations", status_code=201)
    async def graduate(body: GraduationIn) -> GraduationRecord:
        """Runs the six checks on the server and records the outcome (passing or not)."""
        graduation = lock()
        if (body.lake is None) == (body.bars is None):
            raise HTTPException(422, "give exactly one of `lake` and `bars`")
        if body.lake is not None:
            src = body.lake
            table = await asyncio.to_thread(
                graduation.lake_bars, src.symbol, src.venue, src.timeframe, src.start_ms, src.end_ms
            )
            record: GraduationRecord = await graduation.graduate(
                body.spec,
                table,
                source="lake",
                symbol=src.symbol,
                venue=src.venue,
                timeframe=src.timeframe,
                now=engine.clock(),
            )
        else:
            assert body.bars is not None
            record = await graduation.graduate(
                body.spec,
                inline_bars(body.bars.model_dump()),
                source="inline",
                symbol=body.symbol,
                venue=body.venue,
                timeframe=body.timeframe,
                now=engine.clock(),
            )
        return record

    @router.get("/v1/strategies/graduations")
    async def graduations() -> list[dict[str, Any]]:
        """The latest record of every strategy (without reports)."""
        records: list[GraduationRecord] = lock().current()
        return [r.summary() for r in records]

    @router.get("/v1/strategies/graduations/{strategy_hash}")
    async def graduation_of(strategy_hash: str, history: bool = False) -> Any:
        """The deciding record with its report, or every record (newest first)."""
        graduation = lock()
        if history:
            return [r.summary() for r in graduation.history(strategy_hash)]
        record = graduation.latest(strategy_hash)
        if record is None:
            raise HTTPException(
                status.HTTP_404_NOT_FOUND, f"strategy {strategy_hash} has no graduation"
            )
        return record

    @router.delete("/v1/strategies/graduations/{strategy_hash}")
    async def revoke(strategy_hash: str) -> dict[str, Any]:
        """Closes the lock for a strategy until it graduates again."""
        try:
            record: GraduationRecord = lock().revoke(strategy_hash, engine.clock())
        except KeyError:
            raise HTTPException(
                status.HTTP_404_NOT_FOUND, f"strategy {strategy_hash} has no graduation"
            ) from None
        return record.summary()

    @router.get("/v1/brackets")
    async def brackets(
        account_id: str | None = None,
        state: str | None = None,
        active: bool = False,
        limit: Annotated[int, Query(ge=1, le=1000)] = 200,
    ) -> list[BracketView]:
        if active:
            found = [
                b
                for b in engine.active()
                if (account_id is None or b.order.account_id == account_id)
                and (state is None or b.state == state)
            ]
        else:
            found = engine.store.brackets(account_id=account_id, state=state, limit=limit)
            found = [engine.get(b.order_id) for b in found]
        return [BracketView.of(b) for b in found]

    @router.get("/v1/brackets/{order_id}")
    async def bracket(order_id: str) -> BracketView:
        return BracketView.of(engine.get(order_id))

    @router.get("/v1/brackets/{order_id}/journal")
    async def journal(order_id: str) -> list[dict[str, Any]]:
        engine.get(order_id)
        return [
            {
                "seq": j.seq,
                "ts": j.ts,
                "event": None if j.event is None else j.event.model_dump(mode="json"),
                "commands": [c.model_dump(mode="json") for c in j.commands],
            }
            for j in engine.store.journal(order_id)
        ]

    @router.post("/v1/brackets/{order_id}/cancel")
    async def cancel(order_id: str) -> BracketView:
        b = await engine.request(CancelRequested(ts=engine.clock(), order_id=order_id))
        return BracketView.of(b)

    @router.post("/v1/brackets/{order_id}/flatten")
    async def flatten(order_id: str) -> BracketView:
        b = await engine.request(FlattenRequested(ts=engine.clock(), order_id=order_id))
        return BracketView.of(b)

    @router.patch("/v1/brackets/{order_id}/stop")
    async def move_stop(order_id: str, body: StopIn) -> BracketView:
        event = StopMoveRequested(ts=engine.clock(), order_id=order_id, stop_price=body.stop_price)
        return BracketView.of(await engine.request(event))

    @router.patch("/v1/brackets/{order_id}/targets/{leg_id}")
    async def move_target(order_id: str, leg_id: str, body: TargetIn) -> BracketView:
        event = TargetMoveRequested(
            ts=engine.clock(), order_id=order_id, leg_id=leg_id, target_price=body.target_price
        )
        return BracketView.of(await engine.request(event))

    @router.post("/v1/accounts/{account_id}/cancel-all")
    async def cancel_all(account_id: str) -> list[BracketView]:
        out = []
        for b in [b for b in engine.active() if b.order.account_id == account_id]:
            try:
                out.append(
                    BracketView.of(
                        await engine.request(
                            CancelRequested(ts=engine.clock(), order_id=b.order_id)
                        )
                    )
                )
            except InvalidRequestError:
                continue  # already closing
        return out

    @router.get("/v1/accounts/{account_id}/positions")
    async def positions(account_id: str, venue: str | None = None) -> list[PortfolioPosition]:
        return await engine.positions(account_id, venue)

    @router.get("/v1/accounts/{account_id}/export/{table}")
    async def export(
        account_id: str,
        table: AccountTable,
        format: Literal["parquet", "csv", "arrow"] = "parquet",
        venue: str | None = None,
    ) -> Response:
        """The account's brackets (every state, from the OMS store) or open positions (from the
        venues) as one canonical Parquet, CSV or Arrow file."""
        rows: list[BracketOrder] | list[PortfolioPosition]
        if table == "brackets":
            rows = [
                b.order
                for b in engine.store.brackets(account_id=account_id, limit=None)
                if venue is None or b.order.venue == venue
            ]
        else:
            rows = await engine.positions(account_id, venue)
        file = await asyncio.to_thread(export_account, account_id, table, rows, format)
        return Response(
            file.content,
            media_type=file.media_type,
            headers={
                "Content-Disposition": f'attachment; filename="{file.filename}"',
                "X-Row-Count": str(file.rows),
            },
        )

    @router.post("/v1/preview")
    async def preview(body: PreviewIn) -> ExecutionPreview:
        request = PreviewRequest(
            account_id=body.account_id,
            symbol=body.symbol,
            side=body.side,
            qty=body.qty,
            limit_price=body.limit_price,
        )
        return await engine.preview(body.venue, request)

    def paper(name: str) -> PaperVenue:
        venue = engine.venues.get(name)
        if venue is None:
            raise UnknownVenueError(name)
        if not isinstance(venue, PaperVenue):
            raise HTTPException(400, f"{name} is not a paper venue")
        return venue

    @router.post("/v1/venues/{venue}/market/{symbol}/book", status_code=204)
    async def feed_book(venue: str, symbol: str, body: BookIn) -> None:
        """Market data for a paper venue: bar and tick replay drive paper trading with it."""
        book = OrderBook(
            bids=tuple(BookLevel(p, s) for p, s in body.bids),
            asks=tuple(BookLevel(p, s) for p, s in body.asks),
            ts=body.ts,
        )
        await paper(venue).on_book(symbol, book)

    @router.post("/v1/venues/{venue}/market/{symbol}/trade", status_code=204)
    async def feed_trade(venue: str, symbol: str, body: TradeIn) -> None:
        await paper(venue).on_trade(symbol, body.price, body.size, body.aggressor, body.ts)

    def agents() -> HyperliquidAgents:
        if hyperliquid is None:
            raise HTTPException(404, "Hyperliquid is not configured")
        return hyperliquid

    @router.post("/v1/dex/hyperliquid/agents", status_code=201)
    async def new_agent(body: AgentIn) -> dict[str, Any]:
        """Creates an agent key and returns the EIP-712 message the master wallet signs."""
        approval = agents().prepare(
            body.account_id,
            body.master_address,
            name=body.name,
            valid_days=body.valid_days,
            signature_chain_id=body.signature_chain_id,
        )
        return {
            "account_id": approval.account_id,
            "master_address": approval.master_address,
            "agent_address": approval.agent_address,
            "valid_until": approval.valid_until,
            "typed_data": approval.typed_data,
        }

    @router.post("/v1/dex/hyperliquid/agents/{agent_address}/approve")
    async def approve_agent(agent_address: str, body: ApprovalIn) -> KeyView:
        key = await agents().approve(agent_address, body.signature.model_dump())
        return KeyView.of(key)

    @router.get("/v1/dex/keys")
    async def delegated_keys(venue: str | None = None) -> list[KeyView]:
        if vault is None:
            return []
        return [KeyView.of(k) for k in vault.keys(venue)]

    @router.post("/v1/dex/keys/{venue}/{account_id}/{address}/revoke")
    async def revoke_key(venue: str, account_id: str, address: str) -> KeyView:
        """Stops using a key here. Revoke it at the venue too (Hyperliquid: approve a new
        agent under the same name; dYdX: remove the authenticator)."""
        if vault is None:
            raise HTTPException(404, "no key vault is configured")
        vault.set_status(venue, account_id, address, "REVOKED")
        return KeyView.of(vault.get(venue, account_id, address))

    @router.post("/v1/screener/compile")
    async def compile_screen(body: ScreenIn) -> dict[str, Any]:
        """What the server's compiler makes of an English screen (nothing runs)."""
        plan = compile_alert_query(body.query, body.options())
        keys = ("explain", "columns", "timeframe", "sql", "tables", "universe")
        return {k: plan[k] for k in keys if k in plan}

    def screener_alerts() -> ScreenerAlerts:
        if alerts is None:
            raise HTTPException(
                status.HTTP_404_NOT_FOUND, "screener alerts need an [alerts] lake on this server"
            )
        return alerts

    def view(alert: Alert, *, detail: bool) -> AlertView:
        store = screener_alerts()
        if not detail:
            return AlertView.model_validate(alert.model_dump())
        return AlertView.model_validate(
            {
                **alert.model_dump(),
                "plan": store.plan(alert),
                "matched": store.matches(alert.alert_id),
            }
        )

    @router.post("/v1/alerts", status_code=201)
    async def create_alert(body: AlertIn) -> AlertView:
        """Compiles the English screen on the server and scans it in the background."""
        alert = screener_alerts().create(
            body.query,
            name=body.name,
            options=body.options(),
            trigger=body.trigger,
            interval_s=body.interval_s,
            webhook=body.webhook,
            enabled=body.enabled,
        )
        return view(alert, detail=True)

    @router.get("/v1/alerts")
    async def list_alerts() -> list[AlertView]:
        return [view(a, detail=False) for a in screener_alerts().alerts()]

    @router.get("/v1/alerts/events")
    async def alert_events(
        after: Annotated[int | None, Query(ge=0)] = None,
        limit: Annotated[int, Query(ge=1, le=1_000)] = 100,
    ) -> list[AlertEvent]:
        """Events of every alert: after ``after`` oldest first, or the latest newest first."""
        return screener_alerts().events(after=after, limit=limit)

    @router.get("/v1/alerts/{alert_id}")
    async def get_alert(alert_id: str) -> AlertView:
        return view(screener_alerts().get(alert_id), detail=True)

    @router.patch("/v1/alerts/{alert_id}")
    async def patch_alert(alert_id: str, body: AlertPatch) -> AlertView:
        store = screener_alerts()
        current = store.get(alert_id)
        given = body.model_fields_set
        changes: dict[str, Any] = {
            k: getattr(body, k)
            for k in ("name", "query", "trigger", "interval_s", "webhook", "enabled")
            if k in given and getattr(body, k) is not None
        }
        if given & {"timeframe", "intraday_timeframe"}:
            options = dict(current.options)
            for key in ("timeframe", "intraday_timeframe"):
                if key in given:
                    value = getattr(body, key)
                    if value is None:
                        options.pop(key, None)
                    else:
                        options[key] = value
            changes["options"] = options
        return view(store.update(alert_id, changes), detail=True)

    @router.delete("/v1/alerts/{alert_id}", status_code=204)
    async def delete_alert(alert_id: str) -> None:
        screener_alerts().delete(alert_id)

    @router.post("/v1/alerts/{alert_id}/run")
    async def run_alert(alert_id: str) -> dict[str, Any]:
        """Scans the alert now; returns it with the event the scan raised, if any."""
        alert, event = await screener_alerts().run(alert_id)
        return {
            "alert": view(alert, detail=True).model_dump(mode="json"),
            "event": None if event is None else event.model_dump(mode="json"),
        }

    @router.get("/v1/alerts/{alert_id}/events")
    async def events_of(
        alert_id: str,
        after: Annotated[int | None, Query(ge=0)] = None,
        limit: Annotated[int, Query(ge=1, le=1_000)] = 100,
    ) -> list[AlertEvent]:
        store = screener_alerts()
        store.get(alert_id)
        return store.events(alert_id, after=after, limit=limit)

    def smart() -> SmartAlerts:
        if smart_alerts is None:
            raise HTTPException(
                status.HTTP_404_NOT_FOUND, "smart alerts need an [alerts] lake on this server"
            )
        return smart_alerts

    def smart_view(alert: SmartAlert, *, detail: bool) -> SmartAlertView:
        fields = alert.model_dump()
        if detail:
            try:
                fields["rule"] = smart().rule(alert)
            except ValueError:
                fields["rule"] = None
        return SmartAlertView.model_validate(fields)

    @router.post("/v1/smart-alerts/compile")
    async def compile_smart_rule(body: RuleIn) -> dict[str, Any]:
        """The expression tree the server compiles from an English rule (nothing is stored).
        A rule it cannot read is a 422 with the span to highlight."""
        try:
            return compile_rule(body.text, body.timeframe)
        except ValueError as error:
            message = str(error)
            start, end = _span(message)
            raise HTTPException(
                422, {"message": message.rsplit(" (at ", 1)[0], "start": start, "end": end}
            ) from None

    @router.post("/v1/smart-alerts", status_code=201)
    async def create_smart_alert(body: SmartAlertIn) -> SmartAlertView:
        """Compiles the rule on the server and evaluates it as bars arrive. A bracket action is
        stored disarmed unless it says ``armed: true``."""
        alert = smart().create(
            body.text,
            name=body.name,
            symbol=body.symbol,
            venue=body.venue,
            timeframe=body.timeframe,
            trigger=body.trigger,
            interval_s=body.interval_s,
            cooldown_s=body.cooldown_s,
            webhook=body.webhook,
            push=body.push,
            enabled=body.enabled,
            action=body.action,
        )
        return smart_view(alert, detail=True)

    @router.get("/v1/smart-alerts")
    async def list_smart_alerts() -> list[SmartAlertView]:
        return [smart_view(a, detail=False) for a in smart().alerts()]

    @router.get("/v1/smart-alerts/events")
    async def smart_alert_events(
        after: Annotated[int | None, Query(ge=0)] = None,
        limit: Annotated[int, Query(ge=1, le=1_000)] = 100,
    ) -> list[SmartAlertEvent]:
        """Events of every smart alert: after ``after`` oldest first, or the latest."""
        return smart().events(after=after, limit=limit)

    @router.get("/v1/smart-alerts/{alert_id}")
    async def get_smart_alert(alert_id: str) -> SmartAlertView:
        return smart_view(smart().get(alert_id), detail=True)

    @router.patch("/v1/smart-alerts/{alert_id}")
    async def patch_smart_alert(alert_id: str, body: SmartAlertPatch) -> SmartAlertView:
        given = body.model_fields_set
        changes: dict[str, Any] = {
            k: getattr(body, k) for k in given if k == "action" or getattr(body, k) is not None
        }
        return smart_view(smart().update(alert_id, changes), detail=True)

    @router.delete("/v1/smart-alerts/{alert_id}", status_code=204)
    async def delete_smart_alert(alert_id: str) -> None:
        smart().delete(alert_id)

    @router.post("/v1/smart-alerts/{alert_id}/arm")
    async def arm_smart_alert(alert_id: str, body: ArmIn) -> SmartAlertView:
        """One-click Alert -> Bracket: arms (or disarms) the alert's bracket action."""
        return smart_view(smart().arm(alert_id, body.armed), detail=True)

    @router.post("/v1/smart-alerts/{alert_id}/run")
    async def run_smart_alert(alert_id: str) -> dict[str, Any]:
        """Evaluates the alert now; returns it with the event this raised, if any."""
        alert, event = await smart().run(alert_id)
        return {
            "alert": smart_view(alert, detail=True).model_dump(mode="json"),
            "event": None if event is None else event.model_dump(mode="json"),
        }

    @router.get("/v1/smart-alerts/{alert_id}/events")
    async def smart_events_of(
        alert_id: str,
        after: Annotated[int | None, Query(ge=0)] = None,
        limit: Annotated[int, Query(ge=1, le=1_000)] = 100,
    ) -> list[SmartAlertEvent]:
        store = smart()
        store.get(alert_id)
        return store.events(alert_id, after=after, limit=limit)

    def notifier() -> PushNotifier:
        if push is None:
            raise HTTPException(
                status.HTTP_404_NOT_FOUND, "Web Push needs [alerts.push] on this server"
            )
        return push

    @router.get("/v1/push/vapid")
    async def vapid() -> dict[str, str]:
        """The ``applicationServerKey`` browsers subscribe with."""
        return {"public_key": notifier().public_key}

    @router.get("/v1/push/subscriptions")
    async def push_subscriptions() -> list[PushSubscriptionView]:
        return [PushSubscriptionView.of(s) for s in notifier().subscriptions()]

    @router.post("/v1/push/subscriptions", status_code=201)
    async def subscribe(body: PushSubscriptionIn) -> PushSubscriptionView:
        try:
            added = notifier().subscribe(
                body.endpoint, body.keys.p256dh, body.keys.auth, body.label
            )
        except ValueError as error:
            raise HTTPException(422, str(error)) from None
        return PushSubscriptionView.of(added)

    @router.delete("/v1/push/subscriptions", status_code=204)
    async def unsubscribe(endpoint: Annotated[str, Query(min_length=1)]) -> None:
        if not notifier().unsubscribe(endpoint):
            raise HTTPException(404, "no such subscription")

    @router.post("/v1/push/test")
    async def push_test() -> dict[str, int]:
        """Sends a test notification to every subscription."""
        return await notifier().send(
            {
                "title": "QuantTerminal",
                "body": "Push notifications from your OMS work.",
                "tag": "quantterminal-test",
                "data": {"type": "test"},
            }
        )

    app.include_router(router)

    @app.websocket("/v1/stream")
    async def stream(socket: WebSocket) -> None:
        header = socket.headers.get("authorization")
        query = socket.query_params.get("token")
        if header is None and query is not None:
            header = f"Bearer {query}"
        host = socket.client.host if socket.client else None
        if not allowed(header, host):
            await socket.close(code=4401)
            return
        await socket.accept()
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=10_000)

        def put(message: dict[str, Any]) -> None:
            if queue.full():
                queue.get_nowait()  # a slow client loses the oldest update, never the newest
            queue.put_nowait(message)

        def push(b: ManagedBracket) -> None:
            put({"type": "bracket", "data": _json(BracketView.of(b))})

        def push_alert(event: AlertEvent) -> None:
            put({"type": "alert", "data": event.model_dump(mode="json")})

        def push_smart(event: SmartAlertEvent) -> None:
            put({"type": "smart_alert", "data": event.model_dump(mode="json")})

        unsubscribe = engine.listen(push)
        unsubscribe_alerts = alerts.listen(push_alert) if alerts is not None else None
        unsubscribe_smart = smart_alerts.listen(push_smart) if smart_alerts is not None else None

        async def pump() -> None:
            for b in engine.active():
                await socket.send_json({"type": "bracket", "data": _json(BracketView.of(b))})
            while True:
                await socket.send_json(await queue.get())

        sender = asyncio.create_task(pump())
        try:
            # Reading is how a disconnect (or server shutdown) is noticed; clients send nothing.
            while (await socket.receive())["type"] != "websocket.disconnect":
                continue
        finally:
            unsubscribe()
            if unsubscribe_alerts is not None:
                unsubscribe_alerts()
            if unsubscribe_smart is not None:
                unsubscribe_smart()
            sender.cancel()
            await asyncio.gather(sender, return_exceptions=True)

    return app


def _json(view: BracketView) -> dict[str, Any]:
    return view.model_dump(mode="json")


def _span(message: str) -> tuple[int, int]:
    """The ``(at start..end)`` span the alert compiler appends to its errors."""
    match = re.search(r"\(at (\d+)\.\.(\d+)\)$", message)
    return (int(match.group(1)), int(match.group(2))) if match else (0, 0)
