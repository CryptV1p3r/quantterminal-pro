"""Smart alerts: English rules on one bar series, evaluated by the OMS as bars arrive, with
webhook and Web Push notifications and an optional Alert → Bracket hook.

A client sends the rule in English (``"BTC reclaims 68k with volume > 2x 20-bar average and
funding is positive"``). The OMS compiles it itself, with the Rust alert compiler through PyO3,
into a tree of ``and`` / ``or`` / ``not`` / ``sequence`` nodes over price, volume, funding, open
interest and indicator conditions (see :mod:`quantterminal.alerts`), and compiles it again at
every evaluation: stored alerts hold the text, never code. Each alert watches one series of the
``[alerts]`` lake (``symbol``, ``venue``, ``timeframe``), opened read-only.

**When an alert fires.** Every ``interval_s`` the OMS loads the latest bars the rule needs and
evaluates it in three-valued logic (a series still warming up, or a missing funding rate, is
*unknown*, and unknown never fires). Only bars newer than the last evaluated bar count: an alert
fires at most once per bar, never for history (its first evaluation looks at the latest bar
only), and ``cooldown_s`` spaces fires by bar time. ``trigger = "edge"`` fires when the rule turns
true, ``"every_bar"`` on every new bar where it holds.

**Alert → Bracket.** An alert may carry a :class:`BracketAction`: a bracket template (account,
execution venue and symbol, side, quantity, market or limit entry, stop as a percentage of the
entry or a multiple of ATR, targets as R multiples, optional trailing and policy). It does
nothing until it is *armed* (one click in the workstation). When an armed alert fires on the
latest bar, the OMS prices the bracket from that bar's close and submits it to its own engine:

* the bracket's ``order_id`` is ``alert-<alert>-<bar time>``, so a bar can never send twice;
* the fire is committed with the action ``pending`` before the bracket is submitted; after a
  crash, a pending action whose bracket the engine does not have is marked ``abandoned``, never
  re-sent late;
* live (non-simulated) venues need ``[alerts] live_actions = true``, and a bracket with a
  ``strategy_hash`` passes through the graduation lock like any other;
* the action disarms itself after ``max_fires`` brackets (1 by default).

Events (``fired``, ``error``, ``recovered``) are stored (``GET /v1/smart-alerts/events``), pushed
on the WebSocket stream as ``{"type": "smart_alert", "data": ...}``, posted to the webhook as
``{"type": "smart_alert", ...}`` for alerts with ``webhook = true`` and sent as Web Push
notifications for alerts with ``push = true`` (see :mod:`quantterminal_oms.notify`).
"""

from __future__ import annotations

import asyncio
import logging
import math
import sqlite3
import threading
import time
import uuid
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

import httpx
import pyarrow as pa
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from quantterminal import BracketOrder, DataLake, PrimitiveKind, agent, indicators
from quantterminal import alerts as rules
from quantterminal.lake import FIRST_MS, LAST_MS

from .alerts import MAX_INTERVAL_S, AlertError, AlertSettings, UnknownAlertError
from .domain import BracketPolicy, Side
from .engine import Engine
from .lakelock import reading
from .notify import PushNotifier, finite, notification_text, post_webhook
from .store import UnknownBracketError

log = logging.getLogger("quantterminal_oms.smart_alerts")

Trigger = Literal["edge", "every_bar"]
EventKind = Literal["fired", "error", "recovered"]
ActionStatus = Literal["pending", "submitted", "failed", "skipped", "abandoned"]
MAX_TEXT_CHARS = 500


def _now_ms() -> int:
    return time.time_ns() // 1_000_000


class _Body(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class StopRule(_Body):
    """Where the stop goes: ``value`` percent of the entry away, or ``value`` times ATR."""

    kind: Literal["percent", "atr"]
    value: float = Field(gt=0, le=1_000)
    atr_period: int = Field(default=14, ge=2, le=200)


class TargetRule(_Body):
    """A take-profit ``r`` stop distances beyond the entry, for ``qty_fraction`` of the size."""

    r: float = Field(gt=0, le=100)
    qty_fraction: float = Field(gt=0, le=1)


class TrailingRule(_Body):
    trail_type: Literal["PERCENT", "ABSOLUTE"]
    trail_value: float = Field(gt=0)


class BracketAction(_Body):
    """The bracket an armed alert sends when it fires on the latest bar."""

    account_id: str = Field(min_length=1, max_length=64)
    venue: str = Field(min_length=1, max_length=64)
    """Execution venue (an OMS venue name; the alert's data venue may differ)."""
    symbol: str = Field(min_length=1, max_length=64)
    """Instrument at the execution venue (``BTC-USDT`` while the lake says ``BTCUSDT``)."""
    side: Side
    qty: float = Field(gt=0)
    entry_type: Literal["MARKET", "LIMIT"] = "MARKET"
    limit_offset_bps: float = Field(default=0.0, ge=0, le=5_000)
    """A limit entry this far better than the signal close (below it for a buy)."""
    stop: StopRule
    targets: list[TargetRule] = Field(min_length=1, max_length=10)
    trailing: TrailingRule | None = None
    policy: BracketPolicy = Field(default_factory=BracketPolicy)
    strategy_hash: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    armed: bool = False
    max_fires: int = Field(default=1, ge=1, le=1_000)
    fired: int = Field(default=0, ge=0)
    """Brackets sent since it was last armed."""

    @model_validator(mode="after")
    def _fractions_add_up(self) -> BracketAction:
        total = math.fsum(t.qty_fraction for t in self.targets)
        if abs(total - 1.0) > 1e-9:
            raise ValueError(
                f"target qty_fraction values must add up to 1 (they add up to {total:g})"
            )
        return self


class SmartAlert(BaseModel):
    """One stored smart alert."""

    model_config = ConfigDict(extra="forbid")

    alert_id: str
    name: str
    text: str
    explain: str
    symbol: str
    venue: str
    timeframe: str
    trigger: Trigger
    interval_s: float
    cooldown_s: float
    webhook: bool
    push: bool
    enabled: bool
    action: BracketAction | None
    created_at: int
    updated_at: int
    last_run_at: int | None = None
    last_bar_ts: int | None = None
    """Open time of the latest bar evaluated."""
    last_value: int | None = None
    """The rule on that bar: 1 true, 0 false, -1 unknown."""
    last_fired_bar_ts: int | None = None
    fired_count: int = 0
    last_error: str | None = None


class BracketPlan(BaseModel):
    """The prices an action computed from the signal bar (before tick rounding)."""

    model_config = ConfigDict(extra="forbid")

    side: Side
    qty: float
    entry_type: str
    entry_price: float
    stop_price: float
    target_prices: list[float]
    risk_per_unit: float


class ActionOutcome(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: ActionStatus
    order_id: str | None = None
    account_id: str | None = None
    venue: str | None = None
    reason: str | None = None
    plan: BracketPlan | None = None


class SmartAlertEvent(BaseModel):
    """A fire, a failed evaluation or a recovery."""

    model_config = ConfigDict(extra="forbid")

    seq: int
    alert_id: str
    name: str
    text: str
    explain: str
    symbol: str
    venue: str
    timeframe: str
    kind: EventKind
    ts: int
    bar_ts: int | None
    """Open time of the bar the rule fired on."""
    close: float | None
    state: dict[str, Any] | None
    """The rule tree on that bar, node by node (``op``, ``label``, ``value``, ``children``)."""
    missing: list[str]
    error: str | None
    action: ActionOutcome | None = None
    webhook: dict[str, Any] | None = None
    push: dict[str, Any] | None = None
    """Notification outcomes; ``{"pending": true}`` while under way."""


class _SkipError(Exception):
    """An action that cannot be priced on this bar (its reason is the message)."""


@dataclass(frozen=True)
class _Reading:
    """One evaluation of an alert on the lake."""

    newest_ts: int | None = None
    close: float | None = None
    atr: float | None = None
    last_value: int | None = None
    fired_ts: tuple[int, ...] = ()
    state: dict[str, Any] | None = None
    missing: tuple[str, ...] = ()
    error: str | None = None


@dataclass
class _Order:
    seq: int
    alert_id: str
    order: BracketOrder
    policy: BracketPolicy
    strategy_hash: str | None


_SCHEMA = """
CREATE TABLE IF NOT EXISTS smart_alerts (
    alert_id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    record TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS smart_alert_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    alert_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    kind TEXT NOT NULL,
    action_status TEXT,
    event TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS smart_alert_events_alert ON smart_alert_events (alert_id, seq);
CREATE INDEX IF NOT EXISTS smart_alert_events_action ON smart_alert_events (action_status);
"""


def compile_rule(text: str, timeframe: str = "1h") -> dict[str, Any]:
    """The compiled rule (raises ``ValueError`` naming the span it cannot read)."""
    return rules.compile(text, timeframe)


def latest_bars(lake: DataLake, symbol: str, venue: str, timeframe: str, count: int) -> pa.Table:
    """The latest ``count`` bars of a series, oldest first."""
    table = PrimitiveKind.BAR.table_name
    row = lake.con.execute(
        f"SELECT epoch_ms(ts_open::TIMESTAMP) FROM {table}"
        " WHERE symbol = ? AND venue = ? AND timeframe = ?"
        " ORDER BY ts_open DESC LIMIT 1 OFFSET ?",
        [symbol, venue, timeframe, max(count - 1, 0)],
    ).fetchall()
    start = FIRST_MS if not row else int(row[0][0])
    return lake.bars(symbol, venue, timeframe, start, LAST_MS)


def plan_bracket(action: BracketAction, close: float, atr: float | None) -> BracketPlan:
    """Entry, stop and targets of an action on a bar that closed at ``close``."""
    if not math.isfinite(close):
        raise _SkipError("the signal bar has no finite close")
    if action.stop.kind == "percent":
        distance = abs(close) * action.stop.value / 100
    else:
        if atr is None or not math.isfinite(atr):
            raise _SkipError(f"ATR({action.stop.atr_period}) is still warming up")
        distance = action.stop.value * atr
    if not (math.isfinite(distance) and distance > 0):
        raise _SkipError("the stop distance is zero")
    sign = 1.0 if action.side == "BUY" else -1.0
    entry = close
    if action.entry_type == "LIMIT":
        entry = close - sign * abs(close) * action.limit_offset_bps / 10_000
    return BracketPlan(
        side=action.side,
        qty=action.qty,
        entry_type=action.entry_type,
        entry_price=entry,
        stop_price=entry - sign * distance,
        target_prices=[entry + sign * t.r * distance for t in action.targets],
        risk_per_unit=distance,
    )


def bracket_order(
    action: BracketAction, plan: BracketPlan, order_id: str, now: int
) -> BracketOrder:
    stop: dict[str, Any] = {"stop_price": plan.stop_price, "trigger_type": "MARKET"}
    if action.trailing is not None:
        stop["trailing_config"] = action.trailing.model_dump()
    return BracketOrder.model_validate(
        {
            "order_id": order_id,
            "oco_group_id": order_id,
            "account_id": action.account_id,
            "venue": action.venue,
            "symbol": action.symbol,
            "side": action.side,
            "entry_type": action.entry_type,
            "entry_price": plan.entry_price,
            "qty": action.qty,
            "take_profit_legs": [
                {
                    "leg_id": f"tp{i + 1}",
                    "target_price": price,
                    "qty_fraction": t.qty_fraction,
                    "status": "PENDING",
                }
                for i, (t, price) in enumerate(zip(action.targets, plan.target_prices, strict=True))
            ],
            "stop_loss_leg": {**stop, "status": "PENDING"},
            "state_machine_status": "IDLE",
            "created_at": now,
        }
    )


def _value_of(code: Any) -> int | None:
    return None if code is None else int(code)


class SmartAlerts:
    """Smart alert definitions and events in the OMS database, the background loop that
    evaluates them, and the Alert → Bracket hook into ``engine``."""

    def __init__(
        self,
        path: str | Path,
        settings: AlertSettings,
        *,
        engine: Engine | None = None,
        push: PushNotifier | None = None,
        clock: Callable[[], int] = _now_ms,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.settings = settings
        self.engine = engine
        self.push = push
        self.clock = clock
        self._transport = transport
        self._lock = threading.Lock()
        self._con = sqlite3.connect(str(path), isolation_level=None, check_same_thread=False)
        self._con.execute("PRAGMA busy_timeout=5000")
        with self._transaction() as con:
            for statement in _SCHEMA.split(";"):
                if statement.strip():
                    con.execute(statement)
        self._listeners: list[Callable[[SmartAlertEvent], None]] = []
        self._task: asyncio.Task[None] | None = None
        self._wake: asyncio.Event | None = None
        self._evaluating = asyncio.Lock()
        self._deliveries: set[asyncio.Task[None]] = set()

    # -- storage -----------------------------------------------------------------------------------

    @contextmanager
    def _transaction(self) -> Iterator[sqlite3.Connection]:
        with self._lock:
            self._con.execute("BEGIN IMMEDIATE")
            try:
                yield self._con
            except BaseException:
                self._con.execute("ROLLBACK")
                raise
            self._con.execute("COMMIT")

    def close(self) -> None:
        with self._lock:
            self._con.close()

    @staticmethod
    def _write(con: sqlite3.Connection, alert: SmartAlert) -> None:
        con.execute(
            "INSERT OR REPLACE INTO smart_alerts (alert_id, created_at, record) VALUES (?, ?, ?)",
            (alert.alert_id, alert.created_at, alert.model_dump_json()),
        )

    @staticmethod
    def _read(con: sqlite3.Connection, alert_id: str) -> SmartAlert | None:
        row = con.execute(
            "SELECT record FROM smart_alerts WHERE alert_id = ?", (alert_id,)
        ).fetchone()
        return None if row is None else SmartAlert.model_validate_json(row[0])

    def alerts(self) -> list[SmartAlert]:
        """Every smart alert, oldest first."""
        with self._lock:
            rows = self._con.execute(
                "SELECT record FROM smart_alerts ORDER BY created_at, alert_id"
            ).fetchall()
        return [SmartAlert.model_validate_json(r[0]) for r in rows]

    def get(self, alert_id: str) -> SmartAlert:
        with self._lock:
            alert = self._read(self._con, alert_id)
        if alert is None:
            raise UnknownAlertError(alert_id)
        return alert

    def events(
        self, alert_id: str | None = None, *, after: int | None = None, limit: int = 100
    ) -> list[SmartAlertEvent]:
        """Events after ``after`` (oldest first: for polling), or the latest ``limit`` (newest
        first), of one alert or of all."""
        clauses: list[str] = []
        params: list[str | int] = []
        if alert_id is not None:
            clauses.append("alert_id = ?")
            params.append(alert_id)
        if after is not None:
            clauses.append("seq > ?")
            params.append(after)
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        order = "ASC" if after is not None else "DESC"
        with self._lock:
            rows = self._con.execute(
                f"SELECT event FROM smart_alert_events{where} ORDER BY seq {order} LIMIT ?",
                (*params, max(1, min(limit, 1_000))),
            ).fetchall()
        return [SmartAlertEvent.model_validate_json(r[0]) for r in rows]

    def _store_event(self, event: SmartAlertEvent) -> None:
        with self._lock:
            self._con.execute(
                "UPDATE smart_alert_events SET event = ?, action_status = ? WHERE seq = ?",
                (
                    event.model_dump_json(),
                    None if event.action is None else event.action.status,
                    event.seq,
                ),
            )

    # -- definitions -------------------------------------------------------------------------------

    def _check_interval(self, interval_s: float) -> float:
        if not (math.isfinite(interval_s) and self.settings.min_interval_s <= interval_s):
            raise AlertError(f"interval_s must be at least {self.settings.min_interval_s:g} s")
        if interval_s > MAX_INTERVAL_S:
            raise AlertError("interval_s must be at most 7 days")
        return float(interval_s)

    @staticmethod
    def _check_cooldown(cooldown_s: float) -> float:
        if not (math.isfinite(cooldown_s) and 0 <= cooldown_s <= 30 * 86_400):
            raise AlertError("cooldown_s must be between 0 and 30 days")
        return float(cooldown_s)

    def _check_notifications(self, webhook: bool, push: bool) -> None:
        if webhook and self.settings.webhook_url is None:
            raise AlertError("this server has no webhook: set [alerts] webhook_url_env or _file")
        if push and self.push is None:
            raise AlertError(
                "this server has no Web Push: set [alerts.push] vapid_key_env or _file"
            )

    def check_action(self, action: BracketAction) -> BracketAction:
        """Refuses an action this server could never send."""
        if self.engine is None:
            raise AlertError("this server has no engine to send brackets")
        venue = self.engine.venues.get(action.venue)
        if venue is None:
            raise AlertError(f"unknown venue {action.venue}")
        if not venue.simulated and not self.settings.live_actions:
            raise AlertError(
                f"{action.venue} is a live venue: alerts send live brackets only with"
                " [alerts] live_actions = true"
            )
        return action

    @staticmethod
    def _check_text(text: str) -> str:
        cleaned = text.strip()
        if not cleaned:
            raise AlertError("the rule is empty")
        if len(cleaned) > MAX_TEXT_CHARS:
            raise AlertError(f"the rule is longer than {MAX_TEXT_CHARS} characters")
        return cleaned

    def _lake_instruments(self) -> list[agent.Instrument] | None:
        lake_path = self.settings.lake
        if lake_path is None or not lake_path.exists():
            return None
        try:
            with reading(lake_path) as lake:
                return agent.instruments(lake)
        except Exception as error:
            log.warning("cannot read the alert lake's instruments: %s", error)
            return None

    @staticmethod
    def _names(named: str, symbol: str) -> bool:
        """Whether a rule's symbol ("BTC") stands for a lake symbol (``BTCUSDT``)."""
        listed: agent.Instrument = {
            "symbol": symbol,
            "venue": "",
            "asset_class": "",
            "timeframes": [],
        }
        return agent.resolve({"symbol": named, "venue": "", "timeframe": ""}, [listed]) is not None

    def resolve(
        self,
        text: str,
        symbol: str | None,
        venue: str | None,
        timeframe: str | None,
    ) -> tuple[dict[str, Any], str, str, str]:
        """The compiled rule and the series it watches. The rule's own symbol ("BTC") and chart
        timeframe ("on the 4h chart") fill what the request leaves out, against the lake's
        series; a request that contradicts the rule is refused."""
        try:
            first = compile_rule(text, timeframe or "1h")
        except ValueError as error:
            raise AlertError(str(error)) from None
        named_tf = first.get("timeframe")
        if timeframe and named_tf and timeframe != named_tf:
            raise AlertError(
                f"the rule is on the {named_tf} chart but the alert watches {timeframe}"
            )
        named = first.get("symbol")
        if symbol and named and not self._names(str(named), symbol):
            raise AlertError(f"the rule is about {named} but the alert watches {symbol}")
        timeframe = timeframe or named_tf
        if symbol and venue and timeframe:
            series = (symbol, venue, timeframe)
        else:
            instruments = self._lake_instruments()
            if instruments is None:
                raise AlertError(
                    "give symbol, venue and timeframe (the alert lake is not readable)"
                )
            wanted = symbol or named
            if not wanted:
                raise AlertError("the rule names no symbol: give symbol and venue")
            found = agent.resolve(
                {"symbol": wanted, "venue": venue or "", "timeframe": timeframe or ""},
                instruments,
            )
            if found is None or (venue and found["venue"] != venue):
                raise AlertError(
                    f"the alert lake has no bars of {wanted}{' on ' + venue if venue else ''}"
                )
            if timeframe is None:
                stored = found["timeframes"]
                if len(stored) != 1:
                    raise AlertError(
                        f"name the timeframe: the lake has {', '.join(stored)} bars of"
                        f" {found['symbol']}"
                    )
                timeframe = stored[0]
            series = (found["symbol"], found["venue"], timeframe)
        try:
            rule = compile_rule(text, series[2])
        except ValueError as error:
            raise AlertError(str(error)) from None
        return rule, *series

    def create(
        self,
        text: str,
        *,
        name: str | None = None,
        symbol: str | None = None,
        venue: str | None = None,
        timeframe: str | None = None,
        trigger: Trigger = "edge",
        interval_s: float | None = None,
        cooldown_s: float = 0.0,
        webhook: bool = False,
        push: bool = False,
        enabled: bool = True,
        action: BracketAction | None = None,
    ) -> SmartAlert:
        """Compiles ``text`` and stores the alert; the background loop evaluates it at once.
        An action is stored disarmed unless ``action.armed`` says otherwise."""
        cleaned = self._check_text(text)
        rule, symbol, venue, timeframe = self.resolve(cleaned, symbol, venue, timeframe)
        self._check_notifications(webhook, push)
        if action is not None:
            self.check_action(action)
            action = action.model_copy(update={"fired": 0})
        now = self.clock()
        alert = SmartAlert(
            alert_id=uuid.uuid4().hex,
            name=(name or cleaned).strip()[:200] or cleaned[:200],
            text=cleaned,
            explain=str(rule["explain"]),
            symbol=symbol,
            venue=venue,
            timeframe=timeframe,
            trigger=trigger,
            interval_s=self._check_interval(
                self.settings.default_interval_s if interval_s is None else interval_s
            ),
            cooldown_s=self._check_cooldown(cooldown_s),
            webhook=webhook,
            push=push,
            enabled=enabled,
            action=action,
            created_at=now,
            updated_at=now,
        )
        with self._transaction() as con:
            (count,) = con.execute("SELECT COUNT(*) FROM smart_alerts").fetchone()
            if count >= self.settings.max_alerts:
                raise AlertError(
                    f"this server keeps at most {self.settings.max_alerts} smart alerts"
                )
            self._write(con, alert)
        self._poke()
        return alert

    def update(self, alert_id: str, changes: Mapping[str, Any]) -> SmartAlert:
        """Changes ``name``, ``text``, ``symbol``, ``venue``, ``timeframe``, ``trigger``,
        ``interval_s``, ``cooldown_s``, ``webhook``, ``push``, ``enabled`` or ``action``
        (``None`` removes it). A new rule, series or trigger starts afresh; a new action is
        stored disarmed unless it says otherwise."""
        allowed = {
            "name", "text", "symbol", "venue", "timeframe", "trigger", "interval_s",
            "cooldown_s", "webhook", "push", "enabled", "action",
        }  # fmt: skip
        unknown = sorted(set(changes) - allowed)
        if unknown:
            raise AlertError(f"cannot change {', '.join(unknown)}")
        alert = self.get(alert_id)
        fields = alert.model_dump()
        defining = ("text", "symbol", "venue", "timeframe", "trigger")
        if any(k in changes and changes[k] != fields[k] for k in defining):
            text = self._check_text(str(changes.get("text", alert.text)))
            symbol: str | None = changes.get("symbol", alert.symbol)
            venue: str | None = changes.get("venue", alert.venue)
            timeframe: str | None = changes.get("timeframe")
            if "text" in changes:
                try:
                    named = compile_rule(text)
                except ValueError as error:
                    raise AlertError(str(error)) from None
                if timeframe is None:
                    timeframe = named.get("timeframe")
                if (
                    "symbol" not in changes
                    and named.get("symbol")
                    and not self._names(str(named["symbol"]), alert.symbol)
                ):
                    symbol, venue = None, changes.get("venue")  # follow the rule's new symbol
            rule, symbol, venue, timeframe = self.resolve(
                text, symbol, venue, timeframe or alert.timeframe
            )
            fields.update(
                text=text,
                explain=str(rule["explain"]),
                symbol=symbol,
                venue=venue,
                timeframe=timeframe,
                trigger=changes.get("trigger", alert.trigger),
                last_run_at=None,
                last_bar_ts=None,
                last_value=None,
                last_error=None,
            )
        if "name" in changes:
            fields["name"] = str(changes["name"]).strip()[:200] or fields["text"][:200]
        if "interval_s" in changes:
            fields["interval_s"] = self._check_interval(float(changes["interval_s"]))
        if "cooldown_s" in changes:
            fields["cooldown_s"] = self._check_cooldown(float(changes["cooldown_s"]))
        for flag in ("webhook", "push", "enabled"):
            if flag in changes:
                fields[flag] = bool(changes[flag])
        self._check_notifications(fields["webhook"], fields["push"])
        if "action" in changes:
            given = changes["action"]
            if given is None:
                fields["action"] = None
            else:
                try:
                    action = BracketAction.model_validate(
                        given.model_dump() if isinstance(given, BaseModel) else given
                    )
                except ValidationError as error:
                    raise AlertError(str(error)) from None
                fields["action"] = self.check_action(action).model_copy(update={"fired": 0})
        fields["updated_at"] = self.clock()
        updated = SmartAlert.model_validate(fields)
        with self._transaction() as con:
            if self._read(con, alert_id) is None:
                raise UnknownAlertError(alert_id)
            self._write(con, updated)
        self._poke()
        return updated

    def arm(self, alert_id: str, armed: bool = True) -> SmartAlert:
        """Arms (one click) or disarms the alert's bracket action; arming starts its count of
        brackets sent afresh."""
        with self._transaction() as con:
            alert = self._read(con, alert_id)
            if alert is None:
                raise UnknownAlertError(alert_id)
            if alert.action is None:
                raise AlertError("this alert has no bracket action to arm")
            if armed:
                self.check_action(alert.action)
            action = alert.action.model_copy(
                update={"armed": armed, "fired": 0 if armed else alert.action.fired}
            )
            updated = alert.model_copy(update={"action": action, "updated_at": self.clock()})
            self._write(con, updated)
        return updated

    def delete(self, alert_id: str) -> None:
        """Removes the alert and its events (brackets it sent stay in the OMS)."""
        with self._transaction() as con:
            gone = con.execute("DELETE FROM smart_alerts WHERE alert_id = ?", (alert_id,))
            if gone.rowcount == 0:
                raise UnknownAlertError(alert_id)
            con.execute("DELETE FROM smart_alert_events WHERE alert_id = ?", (alert_id,))

    def rule(self, alert: SmartAlert) -> dict[str, Any]:
        """What the compiler makes of the alert's text today."""
        return compile_rule(alert.text, alert.timeframe)

    # -- listeners ---------------------------------------------------------------------------------

    def listen(self, listener: Callable[[SmartAlertEvent], None]) -> Callable[[], None]:
        """Calls ``listener`` with every new or updated event; returns the function that stops
        it."""
        self._listeners.append(listener)
        return lambda: self._listeners.remove(listener)

    def _emit(self, event: SmartAlertEvent) -> None:
        for listener in list(self._listeners):
            try:
                listener(event)
            except Exception:
                log.exception("smart alert listener failed")

    # -- evaluation --------------------------------------------------------------------------------

    def _read_lake(self, alerts: Sequence[SmartAlert]) -> list[_Reading]:
        """Evaluates each alert's freshly compiled rule on one read-only connection (worker
        thread)."""
        lake_path = self.settings.lake
        if lake_path is None:
            return [_Reading(error="no [alerts] lake is configured")] * len(alerts)
        if not lake_path.exists():
            return [_Reading(error=f"the lake {lake_path.name} does not exist")] * len(alerts)
        try:
            with reading(lake_path) as lake:
                return [self._read_safely(lake, alert) for alert in alerts]
        except Exception as error:
            return [_Reading(error=f"cannot open the lake: {error}")] * len(alerts)

    @classmethod
    def _read_safely(cls, lake: DataLake, alert: SmartAlert) -> _Reading:
        try:
            return cls._read_one(lake, alert)
        except Exception as error:
            return _Reading(error=str(error) or type(error).__name__)

    @staticmethod
    def _read_one(lake: DataLake, alert: SmartAlert) -> _Reading:
        rule = compile_rule(alert.text, alert.timeframe)
        count = rules.history_bars(rule) + 1
        stop = alert.action.stop if alert.action is not None else None
        if stop is not None and stop.kind == "atr":
            count = max(count, 10 * stop.atr_period)  # Wilder's average has converged by then
        bars = latest_bars(lake, alert.symbol, alert.venue, alert.timeframe, count)
        if bars.num_rows == 0:
            return _Reading(
                error=f"no {alert.timeframe} bars of {alert.symbol} on {alert.venue} in the lake"
            )
        result = rules.evaluate(rule, bars, alert.trigger)
        ts = bars.column("ts_open").cast(pa.int64()).to_pylist()
        close = float(bars.column("close")[-1].as_py())
        atr: float | None = None
        if stop is not None and stop.kind == "atr":
            series = indicators.compute("atr", bars, period=stop.atr_period)[0]
            atr = finite(float(series.values[-1].as_py()))
        values = result.get("values") or []
        return _Reading(
            newest_ts=int(ts[-1]),
            close=close,
            atr=atr,
            last_value=_value_of(values[-1]) if values else None,
            fired_ts=tuple(int(t) for t in result["fired_ts"]),
            state=result.get("last"),
            missing=tuple(str(m) for m in result.get("missing", [])),
        )

    def _record(
        self, alert: SmartAlert, reading: _Reading
    ) -> tuple[SmartAlertEvent | None, _Order | None]:
        """Stores the evaluation and returns the event it raises and the bracket to send. The
        fire and its pending action commit together, before anything is sent."""
        now = self.clock()
        kind: EventKind | None = None
        bar_ts: int | None = None
        outcome: ActionOutcome | None = None
        order: _Order | None = None
        with self._transaction() as con:
            current = self._read(con, alert.alert_id)
            if current is None:
                return None, None  # deleted while it was evaluated
            definition = ("text", "symbol", "venue", "timeframe", "trigger")
            if any(getattr(current, k) != getattr(alert, k) for k in definition):
                return None, None  # redefined meanwhile: the next evaluation starts afresh
            update: dict[str, Any] = {"last_run_at": now}
            if reading.error is not None:
                if reading.error != current.last_error:
                    kind = "error"
                update["last_error"] = reading.error
            else:
                assert reading.newest_ts is not None
                newest = reading.newest_ts
                update["last_error"] = None
                if current.last_bar_ts is None or newest > current.last_bar_ts:
                    since = newest - 1 if current.last_bar_ts is None else current.last_bar_ts
                    fresh = [t for t in reading.fired_ts if t > since]
                    fire = fresh[-1] if fresh else None
                    last_fire = current.last_fired_bar_ts
                    if (
                        fire is not None
                        and last_fire is not None
                        and fire - last_fire < current.cooldown_s * 1000
                    ):
                        fire = None
                    update.update(last_bar_ts=newest, last_value=reading.last_value)
                    if fire is not None:
                        kind, bar_ts = "fired", fire
                        update.update(last_fired_bar_ts=fire, fired_count=current.fired_count + 1)
                        outcome, order_parts = self._decide(current, reading, fire, now)
                        if order_parts is not None:
                            action = current.action
                            assert action is not None
                            fired = action.fired + 1
                            update["action"] = action.model_copy(
                                update={"fired": fired, "armed": fired < action.max_fires}
                            )
                            order = order_parts
                if kind is None and current.last_error is not None:
                    kind = "recovered"
            updated = current.model_copy(update=update)
            self._write(con, updated)
            if kind is None:
                return None, None
            fired_now = kind == "fired"
            event_fields: dict[str, Any] = {
                "alert_id": current.alert_id,
                "name": current.name,
                "text": current.text,
                "explain": current.explain,
                "symbol": current.symbol,
                "venue": current.venue,
                "timeframe": current.timeframe,
                "kind": kind,
                "ts": now,
                "bar_ts": bar_ts,
                "close": reading.close if fired_now else None,
                "state": reading.state if fired_now else None,
                "missing": list(reading.missing),
                "error": reading.error,
                "action": outcome,
                "webhook": {"pending": True} if fired_now and current.webhook else None,
                "push": {"pending": True} if fired_now and current.push else None,
            }
            cursor = con.execute(
                "INSERT INTO smart_alert_events (alert_id, ts, kind, action_status, event)"
                " VALUES (?, ?, ?, ?, '')",
                (current.alert_id, now, kind, None if outcome is None else outcome.status),
            )
            seq = cursor.lastrowid
            assert seq is not None
            event = SmartAlertEvent.model_validate({**event_fields, "seq": seq})
            con.execute(
                "UPDATE smart_alert_events SET event = ? WHERE seq = ?",
                (event.model_dump_json(), seq),
            )
            con.execute(
                "DELETE FROM smart_alert_events WHERE seq <= ?", (seq - self.settings.keep_events,)
            )
        if order is not None:
            order.seq = event.seq
        return event, order

    def _decide(
        self, alert: SmartAlert, reading: _Reading, fire: int, now: int
    ) -> tuple[ActionOutcome | None, _Order | None]:
        """What the alert's action does about a fire on bar ``fire``."""
        action = alert.action
        if action is None or not action.armed:
            return None, None
        base = {"account_id": action.account_id, "venue": action.venue}
        if fire != reading.newest_ts:
            reason = "the signal bar is not the latest bar"
            return ActionOutcome(status="skipped", reason=reason, **base), None
        assert reading.close is not None
        try:
            plan = plan_bracket(action, reading.close, reading.atr)
        except _SkipError as skip:
            return ActionOutcome(status="skipped", reason=str(skip), **base), None
        order_id = f"alert-{alert.alert_id[:16]}-{fire}"
        try:
            order = bracket_order(action, plan, order_id, now)
        except ValidationError as error:
            reason = "; ".join(str(e["msg"]) for e in error.errors())
            return ActionOutcome(status="skipped", reason=reason, plan=plan, **base), None
        pending = ActionOutcome(status="pending", order_id=order_id, plan=plan, **base)
        return pending, _Order(0, alert.alert_id, order, action.policy, action.strategy_hash)

    async def _send(self, order: _Order) -> ActionOutcome:
        """Submits the bracket of a committed fire (or finds it already submitted)."""
        engine = self.engine
        plan_source = order.order
        base = {
            "order_id": plan_source.order_id,
            "account_id": plan_source.account_id,
            "venue": plan_source.venue,
        }
        if engine is None:
            return ActionOutcome(status="failed", reason="no engine", **base)
        try:
            engine.get(plan_source.order_id)
            return ActionOutcome(status="submitted", reason="already submitted", **base)
        except UnknownBracketError:
            pass
        try:
            venue = engine.venues.get(plan_source.venue)
            if venue is not None and not venue.simulated and not self.settings.live_actions:
                raise AlertError(f"{plan_source.venue} is a live venue and live_actions is off")
            await engine.submit(plan_source, order.policy, strategy_hash=order.strategy_hash)
        except Exception as error:
            if not isinstance(error, ValueError | KeyError | PermissionError | LookupError):
                log.exception("alert bracket %s failed", plan_source.order_id)
            return ActionOutcome(status="failed", reason=str(error) or type(error).__name__, **base)
        return ActionOutcome(status="submitted", **base)

    async def evaluate(self, alerts: Sequence[SmartAlert]) -> list[SmartAlertEvent]:
        """Evaluates ``alerts`` now, sends the brackets of armed fires and returns the events."""
        if not alerts:
            return []
        async with self._evaluating:
            readings = await asyncio.to_thread(self._read_lake, list(alerts))
            events: list[SmartAlertEvent] = []
            for alert, reading in zip(alerts, readings, strict=True):
                event, order = self._record(alert, reading)
                if event is None:
                    continue
                if order is not None and event.action is not None:
                    sent = await self._send(order)
                    event = event.model_copy(
                        update={"action": sent.model_copy(update={"plan": event.action.plan})}
                    )
                    self._store_event(event)
                events.append(event)
        for event in events:
            self._emit(event)
            if event.webhook is not None or event.push is not None:
                self._spawn_delivery(event)
        return events

    async def run(self, alert_id: str) -> tuple[SmartAlert, SmartAlertEvent | None]:
        """Evaluates one alert now, whether or not it is due or enabled."""
        events = await self.evaluate([self.get(alert_id)])
        return self.get(alert_id), events[0] if events else None

    def due(self, now: int) -> tuple[list[SmartAlert], float]:
        """Enabled alerts due at ``now``, and seconds until the next one falls due."""
        due, wait = [], 60.0
        for alert in self.alerts():
            if not alert.enabled:
                continue
            next_at = (alert.last_run_at or -math.inf) + alert.interval_s * 1000
            if next_at <= now:
                due.append(alert)
            else:
                wait = min(wait, (next_at - now) / 1000)
        return due, max(wait, 0.01)

    def recover(self) -> int:
        """Settles actions left ``pending`` by a crash between the commit and the send: the
        bracket exists (``submitted``) or the signal is gone (``abandoned``). Returns how many."""
        with self._lock:
            rows = self._con.execute(
                "SELECT event FROM smart_alert_events WHERE action_status = 'pending'"
            ).fetchall()
        settled = 0
        for (raw,) in rows:
            event = SmartAlertEvent.model_validate_json(raw)
            action = event.action
            assert action is not None
            assert action.order_id is not None
            status: ActionStatus = "abandoned"
            reason = "the OMS stopped before the bracket was sent; a late signal is never re-sent"
            if self.engine is not None:
                try:
                    self.engine.get(action.order_id)
                    status, reason = "submitted", "found after a restart"
                except UnknownBracketError:
                    pass
            self._store_event(
                event.model_copy(
                    update={
                        "action": action.model_copy(update={"status": status, "reason": reason})
                    }
                )
            )
            settled += 1
        return settled

    # -- background loop ---------------------------------------------------------------------------

    def _poke(self) -> None:
        if self._wake is not None:
            self._wake.set()

    async def start(self) -> None:
        if self._task is None:
            self.recover()
            self._wake = asyncio.Event()
            self._task = asyncio.create_task(self._loop(), name="smart-alerts")

    async def stop(self) -> None:
        task, self._task = self._task, None
        if task is not None:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        await self.idle()

    async def _loop(self) -> None:
        assert self._wake is not None
        while True:
            try:
                due, wait = self.due(self.clock())
                if due:
                    await self.evaluate(due)
                    continue
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("smart alert evaluation failed")
                wait = 1.0
            self._wake.clear()
            with suppress(TimeoutError):
                await asyncio.wait_for(self._wake.wait(), timeout=wait)

    async def idle(self) -> None:
        """Waits for notifications under way."""
        while self._deliveries:
            await asyncio.gather(*list(self._deliveries), return_exceptions=True)

    # -- notifications -----------------------------------------------------------------------------

    def _spawn_delivery(self, event: SmartAlertEvent) -> None:
        task = asyncio.create_task(self._deliver(event), name=f"smart-alert-notify-{event.seq}")
        self._deliveries.add(task)
        task.add_done_callback(self._deliveries.discard)

    @staticmethod
    def notification(event: SmartAlertEvent) -> dict[str, Any]:
        """The Web Push payload the service worker shows."""
        price = "" if event.close is None else f" at {event.close:g}"
        body = f"{event.symbol} {event.timeframe}{price}: {event.explain}"
        action = event.action
        if action is not None:
            plan = action.plan
            what = f"{plan.side} {plan.qty:g}" if plan is not None else "bracket"
            body += f" · bracket {what} {action.status}"
            if action.reason and action.status != "submitted":
                body += f" ({action.reason})"
        title, text = notification_text(event.name, body)
        return {
            "title": title,
            "body": text,
            "tag": f"smart-alert-{event.alert_id}",
            "ts": event.ts,
            "data": {
                "type": "smart_alert",
                "seq": event.seq,
                "alert_id": event.alert_id,
                "symbol": event.symbol,
                "venue": event.venue,
                "timeframe": event.timeframe,
                "bar_ts": event.bar_ts,
                "order_id": None if action is None else action.order_id,
            },
        }

    async def _deliver(self, event: SmartAlertEvent) -> None:
        update: dict[str, Any] = {}
        if event.webhook is not None:
            url = self.settings.webhook_url
            if url is None:
                update["webhook"] = {"error": "no webhook is configured", "attempts": 0}
            else:
                update["webhook"] = await post_webhook(
                    url,
                    {
                        "type": "smart_alert",
                        "data": event.model_dump(mode="json", exclude={"webhook", "push"}),
                    },
                    event_id=f"smart-{event.seq}",
                    secret=self.settings.webhook_secret,
                    timeout_s=self.settings.webhook_timeout_s,
                    retry_delays_s=self.settings.retry_delays_s,
                    clock=self.clock,
                    transport=self._transport,
                )
        if event.push is not None:
            if self.push is None:
                update["push"] = {"error": "no Web Push is configured"}
            else:
                try:
                    update["push"] = dict(await self.push.send(self.notification(event)))
                except Exception as error:
                    log.warning("push of smart alert event %s failed: %s", event.seq, error)
                    update["push"] = {"error": type(error).__name__}
        latest = next(iter(self.events(event.alert_id, after=event.seq - 1, limit=1)), None)
        if latest is None or latest.seq != event.seq:
            return  # pruned or deleted meanwhile
        stored = latest.model_copy(update=update)
        self._store_event(stored)
        self._emit(stored)
