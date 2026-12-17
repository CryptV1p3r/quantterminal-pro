"""Screener alerts: English screens the OMS re-runs on its own lake in the background.

A client sends only the English query and the compiler's timeframe options. The OMS compiles the
query itself, with the Rust screener compiler through PyO3, at creation and again at every scan:
stored alerts hold no SQL, and the only SQL that reaches DuckDB is what the compiler emits, with
every value from the query bound as a parameter. Each scan opens the lake read-only, so writers
(an ingest job, the ``quantterminal`` CLI) keep working; a lake that cannot be opened becomes an
``error`` event and the scan is retried at the next interval.

An alert with ``trigger = "enter"`` fires when symbols enter its result (its first scan reports
every match); ``"every"`` fires on every scan that matches anything. Events are stored (``GET
/v1/alerts/events``), pushed on the WebSocket stream as ``{"type": "alert", "data": ...}`` and,
for alerts with ``webhook = true``, posted to the configured webhook as JSON. The webhook URL is a
secret (Slack and Discord URLs carry their token), read from the environment or a mode 600 file
and never logged. With a signing secret, each delivery carries ``X-QuantTerminal-Timestamp`` and
``X-QuantTerminal-Signature: sha256=<hex>``, the HMAC-SHA256 of ``<timestamp>.<body>``.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import hashlib
import hmac
import json
import logging
import math
import sqlite3
import threading
import time
import uuid
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from decimal import Decimal
from pathlib import Path
from typing import Any, Literal

import httpx
from pydantic import BaseModel, ConfigDict

from quantterminal import DataLake, screener

from . import __version__
from .keys import Secret

log = logging.getLogger("quantterminal_oms.alerts")

Trigger = Literal["enter", "every"]
EventKind = Literal["triggered", "error", "recovered"]
COMPILE_OPTIONS = ("timeframe", "intraday_timeframe")
"""Compiler options an alert may set (venue lists come from the server's compiler defaults)."""
MAX_QUERY_CHARS = 1_000
MAX_INTERVAL_S = 7 * 86_400.0
MAX_EVENT_ROWS = 100
"""Rows of entered (or, with ``"every"``, matching) symbols carried by one event."""

_SCHEMA = """
CREATE TABLE IF NOT EXISTS screener_alerts (
    alert_id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    record TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS screener_alert_matches (
    alert_id TEXT NOT NULL,
    symbol TEXT NOT NULL,
    venue TEXT NOT NULL,
    PRIMARY KEY (alert_id, symbol, venue)
);
CREATE TABLE IF NOT EXISTS screener_alert_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    alert_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    kind TEXT NOT NULL,
    event TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS screener_alert_events_alert ON screener_alert_events (alert_id, seq);
"""


class AlertError(ValueError):
    """A request the alert store refuses: a bad interval, too many alerts, no webhook, ..."""


class UnknownAlertError(KeyError):
    """No alert has this id."""


def _now_ms() -> int:
    return time.time_ns() // 1_000_000


@dataclass(frozen=True)
class AlertSettings:
    """The ``[alerts]`` table of the server configuration."""

    lake: Path | None = None
    """The DuckDB lake scans run on. Without one the alert routes are off."""
    default_interval_s: float = 60.0
    min_interval_s: float = 5.0
    max_alerts: int = 200
    webhook_url: Secret | None = None
    webhook_secret: Secret | None = None
    """HMAC-SHA256 signing key for webhook deliveries (optional)."""
    webhook_timeout_s: float = 10.0
    retry_delays_s: tuple[float, ...] = (1.0, 4.0)
    """Pauses before the second, third, ... delivery attempt (network errors, 429 and 5xx)."""
    keep_events: int = 10_000


class Alert(BaseModel):
    """One stored alert."""

    model_config = ConfigDict(extra="forbid")

    alert_id: str
    name: str
    query: str
    options: dict[str, str]
    trigger: Trigger
    interval_s: float
    webhook: bool
    enabled: bool
    created_at: int
    updated_at: int
    last_run_at: int | None = None
    last_matches: int | None = None
    last_elapsed_ms: float | None = None
    last_error: str | None = None


class AlertEvent(BaseModel):
    """Something an alert reports: symbols entering its result, a failed scan, a recovery."""

    model_config = ConfigDict(extra="forbid")

    seq: int
    alert_id: str
    name: str
    query: str
    kind: EventKind
    ts: int
    matches: int
    """Size of the whole result at this scan."""
    entered: list[dict[str, Any]]
    """Result rows of the symbols that entered (with ``"every"``: of every match), at most
    :data:`MAX_EVENT_ROWS`."""
    entered_count: int
    left: list[dict[str, str]]
    left_count: int
    elapsed_ms: float | None
    error: str | None
    webhook: dict[str, Any] | None = None
    """Delivery outcome: ``{"status": 200, "attempts": 1}`` or ``{"error": ..., "attempts": n}``;
    ``{"pending": true}`` while it is under way."""


@dataclass(frozen=True)
class _Outcome:
    rows: list[dict[str, Any]] | None
    elapsed_ms: float | None
    error: str | None


def _plain(value: Any) -> Any:
    """A JSON value for one result cell (NaN and infinities become ``null``)."""
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, Decimal):
        return _plain(float(value))
    if isinstance(value, dt.datetime):
        aware = value if value.tzinfo else value.replace(tzinfo=dt.UTC)
        return int(aware.timestamp() * 1000)
    if isinstance(value, dt.date):
        return value.isoformat()
    return value


def compile_alert_query(query: str, options: Mapping[str, str]) -> dict[str, Any]:
    """The compiler's plan for an alert (raises :class:`quantterminal.screener.ScreenerError`
    with the span of the words it cannot read, or :class:`AlertError`)."""
    unknown = sorted(set(options) - set(COMPILE_OPTIONS))
    if unknown:
        raise AlertError(f"unknown screener options: {', '.join(unknown)}")
    try:
        return screener.compile(query, **dict(options))
    except screener.ScreenerError:
        raise
    except ValueError as error:
        raise AlertError(str(error)) from None


class ScreenerAlerts:
    """Alert definitions, their last matches and their events in the OMS database, and the
    background loop that scans the lake."""

    def __init__(
        self,
        path: str | Path,
        settings: AlertSettings | None = None,
        *,
        clock: Callable[[], int] = _now_ms,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.settings = settings or AlertSettings()
        self.clock = clock
        self._transport = transport
        self._lock = threading.Lock()
        self._con = sqlite3.connect(str(path), isolation_level=None, check_same_thread=False)
        self._con.execute("PRAGMA busy_timeout=5000")
        with self._transaction() as con:
            for statement in _SCHEMA.split(";"):
                if statement.strip():
                    con.execute(statement)
        self._listeners: list[Callable[[AlertEvent], None]] = []
        self._task: asyncio.Task[None] | None = None
        self._wake: asyncio.Event | None = None
        self._scanning = asyncio.Lock()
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

    def _write(self, con: sqlite3.Connection, alert: Alert) -> None:
        con.execute(
            "INSERT OR REPLACE INTO screener_alerts (alert_id, created_at, record)"
            " VALUES (?, ?, ?)",
            (alert.alert_id, alert.created_at, alert.model_dump_json()),
        )

    def alerts(self) -> list[Alert]:
        """Every alert, oldest first."""
        with self._lock:
            rows = self._con.execute(
                "SELECT record FROM screener_alerts ORDER BY created_at, alert_id"
            ).fetchall()
        return [Alert.model_validate_json(r[0]) for r in rows]

    def get(self, alert_id: str) -> Alert:
        with self._lock:
            row = self._con.execute(
                "SELECT record FROM screener_alerts WHERE alert_id = ?", (alert_id,)
            ).fetchone()
        if row is None:
            raise UnknownAlertError(alert_id)
        return Alert.model_validate_json(row[0])

    def matches(self, alert_id: str) -> list[tuple[str, str]]:
        """``(symbol, venue)`` of the alert's last result."""
        with self._lock:
            rows = self._con.execute(
                "SELECT symbol, venue FROM screener_alert_matches WHERE alert_id = ?"
                " ORDER BY symbol, venue",
                (alert_id,),
            ).fetchall()
        return [(str(r[0]), str(r[1])) for r in rows]

    def events(
        self, alert_id: str | None = None, *, after: int | None = None, limit: int = 100
    ) -> list[AlertEvent]:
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
                f"SELECT event FROM screener_alert_events{where} ORDER BY seq {order} LIMIT ?",
                (*params, max(1, min(limit, 1_000))),
            ).fetchall()
        return [AlertEvent.model_validate_json(r[0]) for r in rows]

    # -- definitions -------------------------------------------------------------------------------

    def _check_interval(self, interval_s: float) -> float:
        if not (math.isfinite(interval_s) and self.settings.min_interval_s <= interval_s):
            raise AlertError(f"interval_s must be at least {self.settings.min_interval_s:g} s")
        if interval_s > MAX_INTERVAL_S:
            raise AlertError("interval_s must be at most 7 days")
        return float(interval_s)

    def _check_webhook(self, webhook: bool) -> bool:
        if webhook and self.settings.webhook_url is None:
            raise AlertError("this server has no webhook: set [alerts] webhook_url_env or _file")
        return webhook

    @staticmethod
    def _check_query(query: str) -> str:
        text = query.strip()
        if not text:
            raise AlertError("the query is empty")
        if len(text) > MAX_QUERY_CHARS:
            raise AlertError(f"the query is longer than {MAX_QUERY_CHARS} characters")
        return text

    def create(
        self,
        query: str,
        *,
        name: str | None = None,
        options: Mapping[str, str] | None = None,
        trigger: Trigger = "enter",
        interval_s: float | None = None,
        webhook: bool = False,
        enabled: bool = True,
    ) -> Alert:
        """Compiles ``query`` (refusing it if the compiler cannot read it) and stores the alert.
        The background loop scans it right away."""
        text = self._check_query(query)
        opts = dict(options or {})
        compile_alert_query(text, opts)
        now = self.clock()
        alert = Alert(
            alert_id=uuid.uuid4().hex,
            name=(name or text).strip()[:200] or text[:200],
            query=text,
            options=opts,
            trigger=trigger,
            interval_s=self._check_interval(
                self.settings.default_interval_s if interval_s is None else interval_s
            ),
            webhook=self._check_webhook(webhook),
            enabled=enabled,
            created_at=now,
            updated_at=now,
        )
        with self._transaction() as con:
            (count,) = con.execute("SELECT COUNT(*) FROM screener_alerts").fetchone()
            if count >= self.settings.max_alerts:
                raise AlertError(f"this server keeps at most {self.settings.max_alerts} alerts")
            self._write(con, alert)
        self._poke()
        return alert

    def update(self, alert_id: str, changes: Mapping[str, Any]) -> Alert:
        """Changes ``name``, ``query``, ``options``, ``trigger``, ``interval_s``, ``webhook``
        or ``enabled``. A new query or options starts the result afresh."""
        allowed = {"name", "query", "options", "trigger", "interval_s", "webhook", "enabled"}
        unknown = sorted(set(changes) - allowed)
        if unknown:
            raise AlertError(f"cannot change {', '.join(unknown)}")
        alert = self.get(alert_id)
        fields = alert.model_dump()
        if "query" in changes:
            fields["query"] = self._check_query(str(changes["query"]))
        if "options" in changes:
            fields["options"] = dict(changes["options"])
        redefined = (fields["query"], fields["options"]) != (alert.query, alert.options)
        if redefined:
            compile_alert_query(fields["query"], fields["options"])
        if "name" in changes:
            fields["name"] = str(changes["name"]).strip()[:200] or fields["query"][:200]
        if "trigger" in changes:
            fields["trigger"] = changes["trigger"]
        if "interval_s" in changes:
            fields["interval_s"] = self._check_interval(float(changes["interval_s"]))
        if "webhook" in changes:
            fields["webhook"] = self._check_webhook(bool(changes["webhook"]))
        if "enabled" in changes:
            fields["enabled"] = bool(changes["enabled"])
        fields["updated_at"] = self.clock()
        if redefined:
            fields.update(
                last_run_at=None, last_matches=None, last_elapsed_ms=None, last_error=None
            )
        updated = Alert.model_validate(fields)
        with self._transaction() as con:
            if (
                con.execute(
                    "SELECT 1 FROM screener_alerts WHERE alert_id = ?", (alert_id,)
                ).fetchone()
                is None
            ):
                raise UnknownAlertError(alert_id)
            if redefined:
                con.execute("DELETE FROM screener_alert_matches WHERE alert_id = ?", (alert_id,))
            self._write(con, updated)
        self._poke()
        return updated

    def delete(self, alert_id: str) -> None:
        """Removes the alert with its matches and events."""
        with self._transaction() as con:
            gone = con.execute("DELETE FROM screener_alerts WHERE alert_id = ?", (alert_id,))
            if gone.rowcount == 0:
                raise UnknownAlertError(alert_id)
            con.execute("DELETE FROM screener_alert_matches WHERE alert_id = ?", (alert_id,))
            con.execute("DELETE FROM screener_alert_events WHERE alert_id = ?", (alert_id,))

    def plan(self, alert: Alert) -> dict[str, Any]:
        """What the compiler makes of the alert today: explanation, result columns and SQL."""
        plan = compile_alert_query(alert.query, alert.options)
        return {k: plan[k] for k in ("explain", "columns", "timeframe", "sql", "tables")}

    # -- listeners ---------------------------------------------------------------------------------

    def listen(self, listener: Callable[[AlertEvent], None]) -> Callable[[], None]:
        """Calls ``listener`` with every new event; returns the function that stops it."""
        self._listeners.append(listener)
        return lambda: self._listeners.remove(listener)

    def _emit(self, event: AlertEvent) -> None:
        for listener in list(self._listeners):
            try:
                listener(event)
            except Exception:
                log.exception("alert listener failed")

    # -- scanning ----------------------------------------------------------------------------------

    def _run_on_lake(self, alerts: Sequence[Alert]) -> list[_Outcome]:
        """Runs each alert's freshly compiled plan on one read-only connection (worker thread)."""
        lake_path = self.settings.lake
        if lake_path is None:
            return [_Outcome(None, None, "no [alerts] lake is configured")] * len(alerts)
        if not lake_path.exists():
            return [_Outcome(None, None, f"the lake {lake_path.name} does not exist")] * len(alerts)
        try:
            lake = DataLake(lake_path, read_only=True)
        except Exception as error:
            message = f"cannot open the lake: {error}"
            return [_Outcome(None, None, message)] * len(alerts)
        outcomes = []
        with lake:
            for alert in alerts:
                try:
                    plan = compile_alert_query(alert.query, alert.options)
                    result = screener.run(lake, plan, now_ms=self.clock())
                    rows = [
                        {k: _plain(v) for k, v in row.items()} for row in result.table.to_pylist()
                    ]
                    outcomes.append(_Outcome(rows, result.elapsed_ms, None))
                except Exception as error:
                    outcomes.append(_Outcome(None, None, str(error) or type(error).__name__))
        return outcomes

    def _record(self, alert: Alert, outcome: _Outcome) -> AlertEvent | None:
        """Stores the scan's result and returns the event it raises, if any."""
        now = self.clock()
        event: dict[str, Any] | None = None
        with self._transaction() as con:
            row = con.execute(
                "SELECT record FROM screener_alerts WHERE alert_id = ?", (alert.alert_id,)
            ).fetchone()
            if row is None:
                return None  # deleted while it was scanning
            current = Alert.model_validate_json(row[0])
            if (current.query, current.options) != (alert.query, alert.options):
                return None  # redefined while it was scanning: its next scan starts afresh
            base = {
                "alert_id": alert.alert_id,
                "name": current.name,
                "query": current.query,
                "ts": now,
                "entered": [],
                "entered_count": 0,
                "left": [],
                "left_count": 0,
                "elapsed_ms": outcome.elapsed_ms,
                "error": outcome.error,
            }
            if outcome.rows is None:
                if outcome.error != current.last_error:
                    event = {**base, "kind": "error", "matches": current.last_matches or 0}
                updated = current.model_copy(
                    update={"last_run_at": now, "last_error": outcome.error}
                )
            else:
                previous = {
                    (str(s), str(v))
                    for s, v in con.execute(
                        "SELECT symbol, venue FROM screener_alert_matches WHERE alert_id = ?",
                        (alert.alert_id,),
                    ).fetchall()
                }
                keyed = {(str(r.get("symbol")), str(r.get("venue"))): r for r in outcome.rows}
                entered = [r for key, r in keyed.items() if key not in previous]
                left = sorted(previous - keyed.keys())
                con.execute(
                    "DELETE FROM screener_alert_matches WHERE alert_id = ?", (alert.alert_id,)
                )
                con.executemany(
                    "INSERT INTO screener_alert_matches (alert_id, symbol, venue) VALUES (?, ?, ?)",
                    [(alert.alert_id, s, v) for s, v in keyed],
                )
                reported = entered if current.trigger == "enter" else list(keyed.values())
                fields = {
                    **base,
                    "matches": len(keyed),
                    "entered": reported[:MAX_EVENT_ROWS],
                    "entered_count": len(reported),
                    "left": [{"symbol": s, "venue": v} for s, v in left[:MAX_EVENT_ROWS]],
                    "left_count": len(left),
                }
                if reported:
                    event = {**fields, "kind": "triggered"}
                elif current.last_error is not None:
                    event = {**fields, "kind": "recovered"}
                updated = current.model_copy(
                    update={
                        "last_run_at": now,
                        "last_matches": len(keyed),
                        "last_elapsed_ms": outcome.elapsed_ms,
                        "last_error": None,
                    }
                )
            self._write(con, updated)
            if event is None:
                return None
            pending = current.webhook and event["kind"] == "triggered"
            event["webhook"] = {"pending": True} if pending else None
            cursor = con.execute(
                "INSERT INTO screener_alert_events (alert_id, ts, kind, event)"
                " VALUES (?, ?, ?, '')",
                (alert.alert_id, now, event["kind"]),
            )
            seq = cursor.lastrowid
            assert seq is not None
            stored = AlertEvent.model_validate({**event, "seq": seq})
            con.execute(
                "UPDATE screener_alert_events SET event = ? WHERE seq = ?",
                (stored.model_dump_json(), seq),
            )
            con.execute(
                "DELETE FROM screener_alert_events WHERE seq <= ?",
                (seq - self.settings.keep_events,),
            )
        return stored

    async def scan(self, alerts: Sequence[Alert]) -> list[AlertEvent]:
        """Scans ``alerts`` now (one lake connection for all) and returns their events."""
        if not alerts:
            return []
        async with self._scanning:
            outcomes = await asyncio.to_thread(self._run_on_lake, list(alerts))
            events = []
            for alert, outcome in zip(alerts, outcomes, strict=True):
                event = self._record(alert, outcome)
                if event is not None:
                    events.append(event)
        for event in events:
            self._emit(event)
            if event.webhook is not None:
                self._spawn_delivery(event)
        return events

    async def run(self, alert_id: str) -> tuple[Alert, AlertEvent | None]:
        """Scans one alert now, whether or not it is due or enabled."""
        events = await self.scan([self.get(alert_id)])
        return self.get(alert_id), events[0] if events else None

    def due(self, now: int) -> tuple[list[Alert], float]:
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

    # -- background loop ---------------------------------------------------------------------------

    def _poke(self) -> None:
        if self._wake is not None:
            self._wake.set()

    async def start(self) -> None:
        if self._task is None:
            self._wake = asyncio.Event()
            self._task = asyncio.create_task(self._loop(), name="screener-alerts")

    async def stop(self) -> None:
        task, self._task = self._task, None
        if task is not None:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        if self._deliveries:
            await asyncio.gather(*self._deliveries, return_exceptions=True)

    async def _loop(self) -> None:
        assert self._wake is not None
        while True:
            try:
                due, wait = self.due(self.clock())
                if due:
                    await self.scan(due)
                    continue
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("screener alert scan failed")
                wait = 1.0
            self._wake.clear()
            with suppress(TimeoutError):
                await asyncio.wait_for(self._wake.wait(), timeout=wait)

    async def idle(self) -> None:
        """Waits for webhook deliveries under way (tests)."""
        while self._deliveries:
            await asyncio.gather(*list(self._deliveries), return_exceptions=True)

    # -- webhook -----------------------------------------------------------------------------------

    def _spawn_delivery(self, event: AlertEvent) -> None:
        task = asyncio.create_task(self._deliver(event), name=f"alert-webhook-{event.seq}")
        self._deliveries.add(task)
        task.add_done_callback(self._deliveries.discard)

    def signature(self, timestamp: str, body: bytes) -> str | None:
        """``sha256=<hex>`` over ``<timestamp>.<body>``, or ``None`` without a signing key."""
        secret = self.settings.webhook_secret
        if secret is None:
            return None
        mac = hmac.new(secret.reveal().encode(), timestamp.encode() + b"." + body, hashlib.sha256)
        return "sha256=" + mac.hexdigest()

    async def _deliver(self, event: AlertEvent) -> None:
        url = self.settings.webhook_url
        if url is None:
            return
        payload = {"type": "alert", "data": event.model_dump(mode="json", exclude={"webhook"})}
        body = json.dumps(payload, separators=(",", ":"), allow_nan=False).encode()
        outcome: dict[str, Any]
        attempts = 0
        delays = (0.0, *self.settings.retry_delays_s)
        async with httpx.AsyncClient(
            transport=self._transport,
            timeout=self.settings.webhook_timeout_s,
            follow_redirects=False,
        ) as http:
            for delay in delays:
                if delay:
                    await asyncio.sleep(delay)
                attempts += 1
                timestamp = str(self.clock())
                headers = {
                    "Content-Type": "application/json",
                    "User-Agent": f"quantterminal-oms/{__version__}",
                    "X-QuantTerminal-Event": str(event.seq),
                    "X-QuantTerminal-Timestamp": timestamp,
                }
                signature = self.signature(timestamp, body)
                if signature is not None:
                    headers["X-QuantTerminal-Signature"] = signature
                try:
                    response = await http.post(url.reveal(), content=body, headers=headers)
                except httpx.HTTPError as error:
                    # The message of a transport error can quote the URL: keep only its type.
                    outcome = {"error": type(error).__name__, "attempts": attempts}
                    continue
                outcome = {"status": response.status_code, "attempts": attempts}
                if response.status_code < 300:
                    break
                if response.status_code != 429 and response.status_code < 500:
                    break
        if "error" in outcome or outcome["status"] >= 300:
            log.warning("webhook delivery of alert event %s failed: %s", event.seq, outcome)
        stored = event.model_copy(update={"webhook": outcome})
        with self._transaction() as con:
            con.execute(
                "UPDATE screener_alert_events SET event = ? WHERE seq = ?",
                (stored.model_dump_json(), event.seq),
            )
