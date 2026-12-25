"""HTTP and WebSocket API of the OMS (FastAPI).

Every route needs ``Authorization: Bearer <token>`` when the server has a token; without one the
server only answers loopback clients that address it by a loopback name, and web pages only from
the listed origins (:class:`quantterminal_oms.auth.LocalOnly`), so nothing is exposed on the
network by accident. WebSocket requests may carry the token as a subprotocol, since browsers
cannot set headers on them (:func:`quantterminal_oms.auth.socket_principal`); programs may also
send ``?token=``, which the log shows masked.

The stream carries ``{"type": "bracket"}`` updates and, when alerts are configured,
``{"type": "alert"}`` (screener) and ``{"type": "smart_alert"}`` events. Alerts take English
only: the OMS compiles screens and rules itself and never runs SQL or code from a client (see
:mod:`quantterminal_oms.alerts` and :mod:`quantterminal_oms.smart_alerts`). Smart alerts can
carry a bracket that they send when armed (``/v1/smart-alerts/{id}/arm``) and notify by webhook
and Web Push (``/v1/push/*``, see :mod:`quantterminal_oms.notify`).
"""

from __future__ import annotations

import asyncio
import contextlib
import re
import uuid
from collections import Counter
from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Query, Request, WebSocket, status
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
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
from .auth import (
    AdminOnly,
    BodyLimit,
    Caller,
    KnownCaller,
    LocalOnly,
    accept,
    accept_with_first_message,
    caller,
    own,
    resolver,
    socket_principal,
)
from .collab import Collab, CollabError, ForbiddenError, Role, UnknownRoomError
from .domain import (
    BracketPolicy,
    CancelRequested,
    EntryMoveRequested,
    FlattenRequested,
    Side,
    StopMoveRequested,
    TargetMoveRequested,
    VenueOrder,
)
from .engine import Engine, UnknownVenueError
from .export import AccountTable, export_account
from .extension import Extension
from .graduation import (
    GraduationInputError,
    GraduationRecord,
    StrategyNotGraduatedError,
    inline_bars,
)
from .identity import ADMIN_ID, Identity, IdentityError, Principal, UnknownUserError, User
from .keys import DelegatedKey, KeyVault, VaultError
from .limits import Rate
from .machine import InvalidRequestError, ManagedBracket
from .notify import PushNotifier, PushSubscription
from .reverse import StillClosingError, reverse
from .smart_alerts import (
    BracketAction,
    SmartAlert,
    SmartAlertEvent,
    SmartAlerts,
    compile_rule,
)
from .store import Fill, UnknownBracketError
from .venues.base import BookLevel, ExecutionPreview, OrderBook, PreviewRequest, VenueConfigError
from .venues.hyperliquid import HyperliquidAgents
from .venues.paper import PaperVenue
from .workers import BusyError, owner_of

MAX_STREAMS = 20
"""Open ``/v1/stream`` connections of one user (the administrator has no limit)."""
STREAM_QUEUE = 1_000
"""Updates a stream may be behind before it is closed (4408)."""
MAX_MOVES = 120
"""Moved stops, targets and entries of one user in a minute."""

# -- request and response models ------------------------------------------------------------------


class _Body(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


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
    """Symbol of inline bars: the validation counts for that market."""
    venue: str | None = None
    """Data venue of inline bars (selects the configured costs)."""
    timeframe: str | None = None


class StopIn(_Body):
    stop_price: float


class TargetIn(_Body):
    target_price: float


class EntryIn(_Body):
    entry_price: float
    shift_exits: bool = False
    """Move the stop and the targets by the same distance."""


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


class ReversalView(BaseModel):
    """A position turned around: the bracket that ended and the one opened the other way."""

    closed: BracketView
    opened: BracketView


class UserIn(_Body):
    name: str = Field(min_length=1, max_length=48)
    accounts: list[str] = Field(default_factory=list, max_length=64)


class AccountsIn(_Body):
    accounts: list[str] = Field(max_length=64)


class DisableIn(_Body):
    disabled: bool = True


class RoomIn(_Body):
    name: str = Field(min_length=1, max_length=80)


class MemberIn(_Body):
    role: Role


class ThreadIn(_Body):
    """A comment thread anchored at ``(price, ts)``: the exact price and bar open time
    (epoch ms), so the pin stays on that point at any zoom or scale."""

    price: float
    ts: int = Field(ge=MIN_TS_MS, le=MAX_TS_MS)
    text: str = Field(min_length=1, max_length=2_000)
    symbol: str | None = Field(default=None, max_length=64)
    timeframe: str | None = Field(default=None, max_length=8)


class ReplyIn(_Body):
    text: str = Field(min_length=1, max_length=2_000)


class ResolveIn(_Body):
    resolved: bool = True


# -- authentication -------------------------------------------------------------------------------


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
    identity: Identity | None = None,
    collab: Collab | None = None,
    extensions: Sequence[Extension] = (),
) -> FastAPI:
    """The API over ``engine``. With ``manage_engine`` the app starts and stops the engine.
    ``vault`` and ``hyperliquid`` enable the delegated-key routes. ``cors_origins`` lists the
    browser origins (the web workstation's Strategy Tester and trading panels) allowed to call
    it; they still need the bearer token, or a loopback address without one (then every other
    origin is refused, see :class:`quantterminal_oms.auth.LocalOnly`). ``alerts``
    enables the screener alert routes and ``smart_alerts`` the smart alert routes; the app
    starts and stops their background loops. ``push`` enables the Web Push routes.

    ``identity`` adds users (their own tokens and accounts, see :mod:`quantterminal_oms.identity`)
    and ``collab`` the multiplayer chart rooms. ``extensions`` add routers and background
    services (the signal ledger, the marketplace, copy trading, the offline workspace)."""
    resolve = resolver(token, identity)

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        if manage_engine:
            await engine.start()
        if alerts is not None:
            await alerts.start()
        if smart_alerts is not None:
            await smart_alerts.start()
        for extension in extensions:
            await extension.start()
        try:
            yield
        finally:
            for extension in reversed(extensions):
                await extension.stop()
            if smart_alerts is not None:
                await smart_alerts.stop()
            if alerts is not None:
                await alerts.stop()
            if manage_engine:
                await engine.stop()

    app = FastAPI(title="QuantTerminal OMS", version=__version__, lifespan=lifespan)
    app.state.resolve = resolve
    app.add_middleware(BodyLimit)
    app.add_middleware(KnownCaller, resolve=resolve)
    if cors_origins:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=list(cors_origins),
            allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
            allow_headers=["Authorization", "Content-Type"],
            allow_credentials=False,
            max_age=600,
        )
    if token is None:
        app.add_middleware(LocalOnly, origins=cors_origins)

    moves = Rate(MAX_MOVES, 60_000)
    streams: Counter[str] = Counter()

    def may_move(who: Principal) -> None:
        """Some venues can only replace an order to move it, and each of them counts the orders
        this server sends."""
        if who.admin:
            return
        now = engine.clock()
        if moves.full(who.user_id, now):
            raise BusyError("too many moved orders in a minute; wait a moment")
        moves.add(who.user_id, now)

    def own_bracket(who: Principal, order_id: str) -> ManagedBracket:
        b = engine.get(order_id)
        own(who, b.order.account_id)
        return b

    router = APIRouter(dependencies=[Depends(caller)])

    @app.exception_handler(RequestValidationError)
    async def _malformed(_: Request, error: RequestValidationError) -> JSONResponse:
        # Without the input: JSON has no infinite numbers to answer with.
        errors = [{k: v for k, v in e.items() if k != "input"} for e in error.errors()]
        return JSONResponse({"detail": jsonable_encoder(errors)}, status_code=422)

    @app.exception_handler(InvalidRequestError)
    async def _invalid(_: Request, error: InvalidRequestError) -> JSONResponse:
        return JSONResponse({"detail": str(error)}, status_code=422)

    @app.exception_handler(StillClosingError)
    async def _still_closing(_: Request, error: StillClosingError) -> JSONResponse:
        return JSONResponse({"detail": str(error)}, status_code=409)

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

    @app.exception_handler(BusyError)
    async def _busy(_: Request, error: BusyError) -> JSONResponse:
        return JSONResponse({"detail": str(error)}, status_code=429)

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
            "unreadable_brackets": len(engine.store.unreadable),
            "journal_mode": engine.store.pragma("journal_mode"),
        }

    @router.get("/v1/me")
    async def me(who: Caller) -> dict[str, Any]:
        return {
            "user_id": who.user_id,
            "name": who.name,
            "admin": who.admin,
            "accounts": sorted(who.accounts),
        }

    @router.post("/v1/brackets", status_code=201)
    async def submit(body: BracketIn, who: Caller) -> BracketView:
        own(who, body.account_id)
        b = await engine.submit(
            body.to_order(engine.clock()), body.policy, strategy_hash=body.strategy_hash
        )
        return BracketView.of(engine.get(b.order_id))

    def lock() -> Any:
        if engine.graduation is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "graduation is not configured")
        return engine.graduation

    @router.post("/v1/strategies/graduations", status_code=201)
    async def graduate(body: GraduationIn, who: Caller) -> GraduationRecord:
        """Runs the six checks on the server and records the outcome (passing or not). It
        counts for the caller's own accounts, the administrator's for everyone's. Bars in a
        request can be made up, so only the administrator may send them."""
        graduation = lock()
        if (body.lake is None) == (body.bars is None):
            raise HTTPException(422, "give exactly one of `lake` and `bars`")
        about: dict[str, Any] = {
            "now": engine.clock(),
            "submitted_by": who.user_id,
            "owner": owner_of(who),
        }
        record: GraduationRecord
        if body.lake is not None:
            src = body.lake
            record = await graduation.graduate(
                body.spec,
                lambda: graduation.lake_bars(
                    src.symbol, src.venue, src.timeframe, src.start_ms, src.end_ms
                ),
                source="lake",
                symbol=src.symbol,
                venue=src.venue,
                timeframe=src.timeframe,
                **about,
            )
            return record
        if not who.admin:
            raise HTTPException(
                status.HTTP_403_FORBIDDEN,
                "only the administrator sends `bars`: name a series of the server's lake in `lake`",
            )
        if body.symbol is None:
            raise HTTPException(422, "name the market of `bars` in `symbol`: it is what opens")
        assert body.bars is not None
        columns = body.bars.model_dump()
        record = await graduation.graduate(
            body.spec,
            lambda: inline_bars(columns),
            source="inline",
            symbol=body.symbol,
            venue=body.venue,
            timeframe=body.timeframe,
            **about,
        )
        return record

    @router.get("/v1/strategies/graduations")
    async def graduations(who: Caller) -> list[dict[str, Any]]:
        """The deciding record of every strategy the caller submitted (every one for the
        administrator), without reports."""
        records: list[GraduationRecord] = lock().current(None if who.admin else who.user_id)
        return [r.seen_by(who).summary() for r in records]

    @router.get("/v1/strategies/graduations/{strategy_hash}")
    async def graduation_of(strategy_hash: str, who: Caller, history: bool = False) -> Any:
        """The record that decides for the caller's accounts, with its report, or every record
        that counts for them (newest first), of a strategy the caller submitted. The
        administrator reads the records of every user."""
        graduation = lock()
        unknown = HTTPException(
            status.HTTP_404_NOT_FOUND, f"strategy {strategy_hash} has no graduation"
        )
        if who.admin:
            records = graduation.history(strategy_hash)
        elif strategy_hash in graduation.submitted(who.user_id):
            records = graduation.history_for(strategy_hash, who.user_id)
        else:
            records = []
        if not records:
            raise unknown
        if history:
            return [r.seen_by(who).summary() for r in records]
        record = graduation.deciding(strategy_hash, None if who.admin else who.user_id)
        return (record or records[0]).seen_by(who)

    @router.delete("/v1/strategies/graduations/{strategy_hash}", dependencies=AdminOnly)
    async def revoke(strategy_hash: str) -> dict[str, Any]:
        """Closes the lock for a strategy, for every account, until the administrator (or the
        marketplace, for a module) validates it again."""
        try:
            record: GraduationRecord = lock().revoke(strategy_hash, engine.clock(), by=ADMIN_ID)
        except KeyError:
            raise HTTPException(
                status.HTTP_404_NOT_FOUND, f"strategy {strategy_hash} has no graduation"
            ) from None
        return record.summary()

    def find_brackets(
        account_id: str | None, state: str | None, active: bool, limit: int
    ) -> list[ManagedBracket]:
        if active:
            return [
                b
                for b in engine.active()
                if (account_id is None or b.order.account_id == account_id)
                and (state is None or b.state == state)
            ]
        stored = engine.store.brackets(account_id=account_id, state=state, limit=limit)
        return [engine.get(b.order_id) for b in stored]

    @router.get("/v1/brackets")
    async def brackets(
        who: Caller,
        account_id: str | None = None,
        state: str | None = None,
        active: bool = False,
        limit: Annotated[int, Query(ge=1, le=1000)] = 200,
    ) -> list[BracketView]:
        if account_id is not None:
            own(who, account_id)
            found = find_brackets(account_id, state, active, limit)
        elif who.admin:
            found = find_brackets(None, state, active, limit)
        else:
            # A user without an account filter sees its own accounts only.
            found = [
                b
                for account in sorted(who.accounts)
                for b in find_brackets(account, state, active, limit)
            ]
            found.sort(key=lambda b: b.updated_at, reverse=True)
            found = found[:limit]
        return [BracketView.of(b) for b in found]

    @router.get("/v1/brackets/{order_id}")
    async def bracket(order_id: str, who: Caller) -> BracketView:
        return BracketView.of(own_bracket(who, order_id))

    @router.get("/v1/brackets/{order_id}/journal")
    async def journal(order_id: str, who: Caller) -> list[dict[str, Any]]:
        own_bracket(who, order_id)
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
    async def cancel(order_id: str, who: Caller) -> BracketView:
        own_bracket(who, order_id)
        b = await engine.request(CancelRequested(ts=engine.clock(), order_id=order_id))
        return BracketView.of(b)

    @router.post("/v1/brackets/{order_id}/flatten")
    async def flatten(order_id: str, who: Caller) -> BracketView:
        own_bracket(who, order_id)
        b = await engine.request(FlattenRequested(ts=engine.clock(), order_id=order_id))
        return BracketView.of(b)

    @router.post("/v1/brackets/{order_id}/reverse")
    async def turn_around(order_id: str, who: Caller) -> ReversalView:
        """Closes the position at the market, then opens the same quantity the other way with
        the stop and the targets at the same distances. Answers 409 when the position does not
        close in time: nothing else is sent then."""
        own_bracket(who, order_id)
        done = await reverse(engine, order_id)
        return ReversalView(closed=BracketView.of(done.closed), opened=BracketView.of(done.opened))

    @router.patch("/v1/brackets/{order_id}/stop")
    async def move_stop(order_id: str, body: StopIn, who: Caller) -> BracketView:
        own_bracket(who, order_id)
        may_move(who)
        event = StopMoveRequested(ts=engine.clock(), order_id=order_id, stop_price=body.stop_price)
        return BracketView.of(await engine.request(event))

    @router.patch("/v1/brackets/{order_id}/targets/{leg_id}")
    async def move_target(order_id: str, leg_id: str, body: TargetIn, who: Caller) -> BracketView:
        own_bracket(who, order_id)
        may_move(who)
        event = TargetMoveRequested(
            ts=engine.clock(), order_id=order_id, leg_id=leg_id, target_price=body.target_price
        )
        return BracketView.of(await engine.request(event))

    @router.patch("/v1/brackets/{order_id}/entry")
    async def move_entry(order_id: str, body: EntryIn, who: Caller) -> BracketView:
        """Moves a resting entry nothing has filled yet, with its exits or without them."""
        own_bracket(who, order_id)
        may_move(who)
        event = EntryMoveRequested(
            ts=engine.clock(),
            order_id=order_id,
            entry_price=body.entry_price,
            shift_exits=body.shift_exits,
        )
        return BracketView.of(await engine.request(event))

    @router.post("/v1/accounts/{account_id}/cancel-all")
    async def cancel_all(account_id: str, who: Caller) -> list[BracketView]:
        own(who, account_id)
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
    async def positions(
        account_id: str, who: Caller, venue: str | None = None
    ) -> list[PortfolioPosition]:
        own(who, account_id)
        return await engine.positions(account_id, venue)

    @router.get("/v1/accounts/{account_id}/fills")
    async def fills(
        account_id: str,
        who: Caller,
        venue: str | None = None,
        symbol: str | None = None,
        since: Annotated[int | None, Query(ge=0, le=MAX_TS_MS)] = None,
        limit: Annotated[int, Query(ge=1, le=5000)] = 1000,
    ) -> list[Fill]:
        """What the account's orders were filled at, newest first."""
        own(who, account_id)
        return engine.store.fills(
            account_id=account_id, venue=venue, symbol=symbol, since=since, limit=limit
        )

    @router.get("/v1/accounts/{account_id}/export/{table}")
    async def export(
        account_id: str,
        table: AccountTable,
        who: Caller,
        format: Literal["parquet", "csv", "arrow"] = "parquet",
        venue: str | None = None,
    ) -> Response:
        """The account's brackets (every state, from the OMS store) or open positions (from the
        venues) as one canonical Parquet, CSV or Arrow file."""
        own(who, account_id)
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
    async def preview(body: PreviewIn, who: Caller) -> ExecutionPreview:
        own(who, body.account_id)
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

    @router.post("/v1/venues/{venue}/market/{symbol}/book", status_code=204, dependencies=AdminOnly)
    async def feed_book(venue: str, symbol: str, body: BookIn) -> None:
        """Market data for a paper venue: bar and tick replay drive paper trading with it."""
        book = OrderBook(
            bids=tuple(BookLevel(p, s) for p, s in body.bids),
            asks=tuple(BookLevel(p, s) for p, s in body.asks),
            ts=body.ts,
        )
        await paper(venue).on_book(symbol, book)

    @router.post(
        "/v1/venues/{venue}/market/{symbol}/trade", status_code=204, dependencies=AdminOnly
    )
    async def feed_trade(venue: str, symbol: str, body: TradeIn) -> None:
        await paper(venue).on_trade(symbol, body.price, body.size, body.aggressor, body.ts)

    def agents() -> HyperliquidAgents:
        if hyperliquid is None:
            raise HTTPException(404, "Hyperliquid is not configured")
        return hyperliquid

    @router.post("/v1/dex/hyperliquid/agents", status_code=201, dependencies=AdminOnly)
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

    @router.post("/v1/dex/hyperliquid/agents/{agent_address}/approve", dependencies=AdminOnly)
    async def approve_agent(agent_address: str, body: ApprovalIn) -> KeyView:
        key = await agents().approve(agent_address, body.signature.model_dump())
        return KeyView.of(key)

    @router.get("/v1/dex/keys", dependencies=AdminOnly)
    async def delegated_keys(venue: str | None = None) -> list[KeyView]:
        if vault is None:
            return []
        return [KeyView.of(k) for k in vault.keys(venue)]

    @router.post("/v1/dex/keys/{venue}/{account_id}/{address}/revoke", dependencies=AdminOnly)
    async def revoke_key(venue: str, account_id: str, address: str) -> KeyView:
        """Stops using a key here. Revoke it at the venue too (Hyperliquid: approve a new
        agent under the same name; dYdX: remove the authenticator)."""
        if vault is None:
            raise HTTPException(404, "no key vault is configured")
        vault.set_status(venue, account_id, address, "REVOKED")
        return KeyView.of(vault.get(venue, account_id, address))

    @router.post("/v1/screener/compile", dependencies=AdminOnly)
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

    @router.post("/v1/alerts", status_code=201, dependencies=AdminOnly)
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

    @router.get("/v1/alerts", dependencies=AdminOnly)
    async def list_alerts() -> list[AlertView]:
        return [view(a, detail=False) for a in screener_alerts().alerts()]

    @router.get("/v1/alerts/events", dependencies=AdminOnly)
    async def alert_events(
        after: Annotated[int | None, Query(ge=0)] = None,
        limit: Annotated[int, Query(ge=1, le=1_000)] = 100,
    ) -> list[AlertEvent]:
        """Events of every alert: after ``after`` oldest first, or the latest newest first."""
        return screener_alerts().events(after=after, limit=limit)

    @router.get("/v1/alerts/{alert_id}", dependencies=AdminOnly)
    async def get_alert(alert_id: str) -> AlertView:
        return view(screener_alerts().get(alert_id), detail=True)

    @router.patch("/v1/alerts/{alert_id}", dependencies=AdminOnly)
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

    @router.delete("/v1/alerts/{alert_id}", status_code=204, dependencies=AdminOnly)
    async def delete_alert(alert_id: str) -> None:
        screener_alerts().delete(alert_id)

    @router.post("/v1/alerts/{alert_id}/run", dependencies=AdminOnly)
    async def run_alert(alert_id: str) -> dict[str, Any]:
        """Scans the alert now; returns it with the event the scan raised, if any."""
        alert, event = await screener_alerts().run(alert_id)
        return {
            "alert": view(alert, detail=True).model_dump(mode="json"),
            "event": None if event is None else event.model_dump(mode="json"),
        }

    @router.get("/v1/alerts/{alert_id}/events", dependencies=AdminOnly)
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

    @router.post("/v1/smart-alerts/compile", dependencies=AdminOnly)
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

    @router.post("/v1/smart-alerts", status_code=201, dependencies=AdminOnly)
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

    @router.get("/v1/smart-alerts", dependencies=AdminOnly)
    async def list_smart_alerts() -> list[SmartAlertView]:
        return [smart_view(a, detail=False) for a in smart().alerts()]

    @router.get("/v1/smart-alerts/events", dependencies=AdminOnly)
    async def smart_alert_events(
        after: Annotated[int | None, Query(ge=0)] = None,
        limit: Annotated[int, Query(ge=1, le=1_000)] = 100,
    ) -> list[SmartAlertEvent]:
        """Events of every smart alert: after ``after`` oldest first, or the latest."""
        return smart().events(after=after, limit=limit)

    @router.get("/v1/smart-alerts/{alert_id}", dependencies=AdminOnly)
    async def get_smart_alert(alert_id: str) -> SmartAlertView:
        return smart_view(smart().get(alert_id), detail=True)

    @router.patch("/v1/smart-alerts/{alert_id}", dependencies=AdminOnly)
    async def patch_smart_alert(alert_id: str, body: SmartAlertPatch) -> SmartAlertView:
        given = body.model_fields_set
        changes: dict[str, Any] = {
            k: getattr(body, k) for k in given if k == "action" or getattr(body, k) is not None
        }
        return smart_view(smart().update(alert_id, changes), detail=True)

    @router.delete("/v1/smart-alerts/{alert_id}", status_code=204, dependencies=AdminOnly)
    async def delete_smart_alert(alert_id: str) -> None:
        smart().delete(alert_id)

    @router.post("/v1/smart-alerts/{alert_id}/arm", dependencies=AdminOnly)
    async def arm_smart_alert(alert_id: str, body: ArmIn) -> SmartAlertView:
        """One-click Alert -> Bracket: arms (or disarms) the alert's bracket action."""
        return smart_view(smart().arm(alert_id, body.armed), detail=True)

    @router.post("/v1/smart-alerts/{alert_id}/run", dependencies=AdminOnly)
    async def run_smart_alert(alert_id: str) -> dict[str, Any]:
        """Evaluates the alert now; returns it with the event this raised, if any."""
        alert, event = await smart().run(alert_id)
        return {
            "alert": smart_view(alert, detail=True).model_dump(mode="json"),
            "event": None if event is None else event.model_dump(mode="json"),
        }

    @router.get("/v1/smart-alerts/{alert_id}/events", dependencies=AdminOnly)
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

    @router.get("/v1/push/vapid", dependencies=AdminOnly)
    async def vapid() -> dict[str, str]:
        """The ``applicationServerKey`` browsers subscribe with."""
        return {"public_key": notifier().public_key}

    @router.get("/v1/push/subscriptions", dependencies=AdminOnly)
    async def push_subscriptions() -> list[PushSubscriptionView]:
        return [PushSubscriptionView.of(s) for s in notifier().subscriptions()]

    @router.post("/v1/push/subscriptions", status_code=201, dependencies=AdminOnly)
    async def subscribe(body: PushSubscriptionIn) -> PushSubscriptionView:
        try:
            added = notifier().subscribe(
                body.endpoint, body.keys.p256dh, body.keys.auth, body.label
            )
        except ValueError as error:
            raise HTTPException(422, str(error)) from None
        return PushSubscriptionView.of(added)

    @router.delete("/v1/push/subscriptions", status_code=204, dependencies=AdminOnly)
    async def unsubscribe(endpoint: Annotated[str, Query(min_length=1)]) -> None:
        if not notifier().unsubscribe(endpoint):
            raise HTTPException(404, "no such subscription")

    @router.post("/v1/push/test", dependencies=AdminOnly)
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

    # -- users (Phase 6) ---------------------------------------------------------------------------

    def users() -> Identity:
        if identity is None:
            raise HTTPException(404, "this server has no users (single-user mode)")
        return identity

    @app.exception_handler(IdentityError)
    async def _identity(_: Request, error: IdentityError) -> JSONResponse:
        return JSONResponse({"detail": str(error)}, status_code=422)

    @app.exception_handler(UnknownUserError)
    async def _unknown_user(_: Request, error: UnknownUserError) -> JSONResponse:
        return JSONResponse({"detail": f"unknown user {error.args[0]}"}, status_code=404)

    @router.post("/v1/users", status_code=201, dependencies=AdminOnly)
    async def create_user(body: UserIn) -> dict[str, Any]:
        """A new user; its token is in this response only."""
        user, user_token = users().create(body.name, body.accounts, engine.clock())
        return {"user": user.model_dump(), "token": user_token}

    @router.get("/v1/users", dependencies=AdminOnly)
    async def list_users() -> list[User]:
        return users().users()

    @router.get("/v1/users/directory")
    async def directory() -> list[dict[str, str]]:
        """Ids and names of active users (to invite them to a room)."""
        return users().directory()

    @router.put("/v1/users/{user_id}/accounts", dependencies=AdminOnly)
    async def set_accounts(user_id: str, body: AccountsIn) -> User:
        return users().set_accounts(user_id, body.accounts)

    @router.post("/v1/users/{user_id}/token", dependencies=AdminOnly)
    async def rotate_token(user_id: str) -> dict[str, str]:
        return {"token": users().rotate(user_id)}

    @router.post("/v1/users/{user_id}/disable", dependencies=AdminOnly)
    async def disable_user(user_id: str, body: DisableIn) -> User:
        return users().set_disabled(user_id, body.disabled)

    # -- rooms (Phase 6) ---------------------------------------------------------------------------

    def rooms() -> Collab:
        if collab is None:
            raise HTTPException(404, "multiplayer rooms need users on this server")
        return collab

    @app.exception_handler(CollabError)
    async def _collab(_: Request, error: CollabError) -> JSONResponse:
        return JSONResponse({"detail": str(error)}, status_code=422)

    @app.exception_handler(UnknownRoomError)
    async def _unknown_room(_: Request, error: UnknownRoomError) -> JSONResponse:
        return JSONResponse({"detail": f"unknown room {error.args[0]}"}, status_code=404)

    @app.exception_handler(ForbiddenError)
    async def _forbidden(_: Request, error: ForbiddenError) -> JSONResponse:
        return JSONResponse({"detail": str(error)}, status_code=403)

    @router.post("/v1/rooms", status_code=201)
    async def create_room(body: RoomIn, who: Caller) -> Any:
        return rooms().create_room(who, body.name)

    @router.get("/v1/rooms")
    async def list_rooms(who: Caller) -> Any:
        return rooms().rooms(who)

    @router.get("/v1/rooms/{room_id}")
    async def get_room(room_id: str, who: Caller) -> Any:
        return rooms().room(who, room_id)

    @router.put("/v1/rooms/{room_id}/members/{user_id}")
    async def set_member(room_id: str, user_id: str, body: MemberIn, who: Caller) -> Any:
        return rooms().set_member(who, room_id, user_id, body.role)

    @router.delete("/v1/rooms/{room_id}/members/{user_id}")
    async def remove_member(room_id: str, user_id: str, who: Caller) -> Any:
        return rooms().remove_member(who, room_id, user_id)

    @router.get("/v1/rooms/{room_id}/comments")
    async def comment_threads(room_id: str, who: Caller) -> list[dict[str, Any]]:
        return rooms().threads(who, room_id)

    @router.post("/v1/rooms/{room_id}/comments", status_code=201)
    async def new_thread(room_id: str, body: ThreadIn, who: Caller) -> dict[str, Any]:
        """A comment thread anchored at an exact price and bar time."""
        return rooms().add_thread(
            who,
            room_id,
            price=body.price,
            ts=body.ts,
            text=body.text,
            symbol=body.symbol,
            timeframe=body.timeframe,
        )

    @router.post("/v1/rooms/{room_id}/comments/{thread_id}/replies", status_code=201)
    async def reply(room_id: str, thread_id: str, body: ReplyIn, who: Caller) -> dict[str, Any]:
        try:
            return rooms().reply(who, room_id, thread_id, body.text)
        except KeyError:
            raise HTTPException(404, f"unknown thread {thread_id}") from None

    @router.post("/v1/rooms/{room_id}/comments/{thread_id}/resolve", status_code=204)
    async def resolve_thread(room_id: str, thread_id: str, body: ResolveIn, who: Caller) -> None:
        try:
            rooms().resolve_thread(who, room_id, thread_id, body.resolved)
        except KeyError:
            raise HTTPException(404, f"unknown thread {thread_id}") from None

    for extension in extensions:
        extension.routes(router)

    app.include_router(router)

    @app.websocket("/v1/collab/signal")
    async def signal(socket: WebSocket) -> None:
        """y-webrtc signaling and voice huddles (see :mod:`quantterminal_oms.collab`)."""
        if collab is None:
            await socket.close(code=4401 if socket_principal(socket) is None else 4404)
            return
        opened = await accept_with_first_message(socket)
        if opened is not None:
            who, first = opened
            await collab.signal(socket, who, first)

    @app.websocket("/v1/collab/{doc_name}")
    async def collaborate(socket: WebSocket, doc_name: str) -> None:
        """A y-websocket connection to a shared document."""
        who = socket_principal(socket)
        if who is None or collab is None:
            await socket.close(code=4401 if who is None else 4404)
            return
        if collab.access(who, doc_name) is None:
            await socket.close(code=4403)
            return
        who = await accept(socket)
        if who is not None:
            await collab.serve(socket, who, doc_name)

    @app.websocket("/v1/stream")
    async def stream(socket: WebSocket) -> None:
        who = await accept(socket)
        if who is None:
            return
        if not who.admin and streams[who.user_id] >= MAX_STREAMS:
            await socket.close(code=4429)
            return
        streams[who.user_id] += 1
        queue: asyncio.Queue[ManagedBracket | AlertEvent | SmartAlertEvent] = asyncio.Queue(
            maxsize=STREAM_QUEUE
        )
        ended = asyncio.Event()
        code = 4401

        def end(why: int) -> None:
            nonlocal code
            if not ended.is_set():
                code = why
                ended.set()
                sender.cancel()  # nothing that is queued goes out any more

        def put(item: ManagedBracket | AlertEvent | SmartAlertEvent) -> None:
            # A client that does not keep up starts again from the current brackets.
            if queue.full():
                end(4408)
            else:
                queue.put_nowait(item)

        def push(b: ManagedBracket) -> None:
            if who.owns(b.order.account_id):
                put(b)

        unsubscribe = engine.listen(push)
        unsubscribe_alerts = alerts.listen(put) if alerts is not None and who.admin else None
        unsubscribe_smart = (
            smart_alerts.listen(put) if smart_alerts is not None and who.admin else None
        )

        async def pump() -> None:
            for b in engine.active():
                if not who.owns(b.order.account_id):
                    continue
                await socket.send_json(_stream_message(b))
            while True:
                await socket.send_json(_stream_message(await queue.get()))

        async def read() -> None:
            # Reading is how a disconnect (or server shutdown) is noticed; clients send nothing.
            while (await socket.receive())["type"] != "websocket.disconnect":
                continue

        sender, reader = asyncio.create_task(pump()), asyncio.create_task(read())

        def changed(user_id: str) -> None:
            if user_id == who.user_id:
                end(4401)

        unsubscribe_identity = identity.listen(changed) if identity is not None else None
        ending = asyncio.create_task(ended.wait())
        try:
            await asyncio.wait({reader, ending}, return_when=asyncio.FIRST_COMPLETED)
        finally:
            streams[who.user_id] -= 1
            if not streams[who.user_id]:
                del streams[who.user_id]
            if unsubscribe_identity is not None:
                unsubscribe_identity()
            unsubscribe()
            if unsubscribe_alerts is not None:
                unsubscribe_alerts()
            if unsubscribe_smart is not None:
                unsubscribe_smart()
            for task in (sender, reader, ending):
                task.cancel()
            await asyncio.gather(sender, reader, ending, return_exceptions=True)
        if ended.is_set():
            with contextlib.suppress(Exception):  # the client may have left meanwhile
                await socket.close(code=code)

    return app


def _stream_message(item: ManagedBracket | AlertEvent | SmartAlertEvent) -> dict[str, Any]:
    if isinstance(item, ManagedBracket):
        return {"type": "bracket", "data": BracketView.of(item).model_dump(mode="json")}
    kind = "alert" if isinstance(item, AlertEvent) else "smart_alert"
    return {"type": kind, "data": item.model_dump(mode="json")}


def _span(message: str) -> tuple[int, int]:
    """The ``(at start..end)`` span the alert compiler appends to its errors."""
    match = re.search(r"\(at (\d+)\.\.(\d+)\)$", message)
    return (int(match.group(1)), int(match.group(2))) if match else (0, 0)
