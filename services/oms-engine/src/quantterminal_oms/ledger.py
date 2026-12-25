"""The accountability ledger: published trade calls (canonical ``VerifiedSignal`` rows) tied
to the OMS execution ticket behind them, resolved from what that ticket actually did.

**Publication.** A call is published from a bracket the author owns (``POST
/v1/social/signals`` with its ``order_id`` and a thesis). The numbers come from the bracket,
never from the author: the direction from its side, the entry from its limit (or the average
fill), the stop from where it stands (once the entry has filled, not nearer than where it
started) and the target from its take-profit legs weighted by quantity. A bracket can back one
call only, and only while it is live and before its entry has filled for more than
``max_fill_age_s``: an author cannot wait for a trade to work and then claim it. Once published,
the bracket's entry can no longer be moved, and its stop no farther away than its readers saw it.

**Screening.** Before publication the Rust core screens the call for spam and
pump-and-dump patterns (:func:`quantterminal.social.screen`, with the author's recent posts,
posting rate, other authors piling into the symbol and, when the server has a lake, recent
bars). ``block`` refuses the call (422 with the findings); ``flag`` publishes it with the
findings shown next to it.

**Resolution.** When the bracket finishes, the call resolves on its own: the realized R
multiple is the bracket's net P&L (``realized_pnl``, fees already deducted) over the risk it was
published with, ``realized_pnl / (entry_filled * |entry_avg - stop_price|)``, and a bracket
cancelled before any fill resolves at 0 R, on a live venue only once no late fill can come any
more. The author's reputation (mean R, Sortino and Calmar of the R series, shrunk for short
records and decayed toward neutral with inactivity; see :func:`quantterminal.social.reputation`)
and the call's Sharpe contribution are computed at that moment, from the calls on simulated
venues or from the live ones: one kind says nothing about the other.

**What readers see.** The prices, the venue, the bracket's id and the R of a call. Its account,
size, P&L and fees stay with the author, and so does the text of a venue's refusal.

**Anti-hindsight.** Every publication and resolution is an entry of an append-only,
hash-chained log, each entry signed with the OMS attestation key; SQLite triggers refuse any
UPDATE or DELETE of the log, and there is no route to edit, delete or hide a call.
``GET /v1/social/ledger/verify`` recomputes the chain and checks every signature.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import sqlite3
import threading
from collections import OrderedDict
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Annotated, Any, Literal

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from quantterminal import VerifiedSignal, social

from .attest import Attestor, canonical, verify
from .auth import Caller, own
from .domain import EntryMoveRequested, StopMoveRequested
from .engine import LATE_FILL_MS, Engine, UserRequest
from .identity import ADMIN_ID, Identity, Principal, UnknownUserError
from .machine import InvalidRequestError, ManagedBracket
from .numeric import to_step
from .workers import Workers, owner_of

GENESIS = "0" * 64
HOUR_MS = 3_600_000
DAY_MS = 86_400_000
MAX_VIEWS = 2_000
"""Calls kept ready for the feed."""
BOARD_AGE_MS = 10 * 60_000
"""How long the leaderboard shows a score that only time has changed."""
_EXECUTION = ("order_id", "venue", "simulated", "side", "entry_type", "state")
_CLOSE_REASONS = (
    "entry rejected",
    "cancelled before any fill",
    "flattened",
    "stopped out",
    "take-profits filled",
)

_SCHEMA = """
CREATE TABLE IF NOT EXISTS ledger (
    seq INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('publish', 'resolve')),
    signal_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    prev_hash TEXT NOT NULL,
    hash TEXT NOT NULL UNIQUE,
    signature TEXT NOT NULL,
    key_id TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ledger_signal_kind ON ledger (signal_id, kind);
CREATE TABLE IF NOT EXISTS ledger_keys (
    key_id TEXT PRIMARY KEY,
    public_key TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS signals (
    signal_id TEXT PRIMARY KEY,
    author_id TEXT NOT NULL,
    symbol TEXT NOT NULL,
    linked_execution_id TEXT NOT NULL UNIQUE,
    published_at INTEGER NOT NULL,
    text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS signals_author ON signals (author_id, published_at);
CREATE INDEX IF NOT EXISTS signals_symbol ON signals (symbol, published_at);
CREATE INDEX IF NOT EXISTS signals_time ON signals (published_at);
CREATE TRIGGER IF NOT EXISTS ledger_no_update BEFORE UPDATE ON ledger
BEGIN SELECT RAISE(ABORT, 'the signal ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ledger_no_delete BEFORE DELETE ON ledger
BEGIN SELECT RAISE(ABORT, 'the signal ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS signals_no_update BEFORE UPDATE ON signals
BEGIN SELECT RAISE(ABORT, 'published calls cannot be edited'); END;
CREATE TRIGGER IF NOT EXISTS signals_no_delete BEFORE DELETE ON signals
BEGIN SELECT RAISE(ABORT, 'published calls cannot be deleted'); END;
"""


class PublicationError(ValueError):
    """The call cannot be published (bracket state, ownership, hindsight)."""


class ScreenBlockedError(ValueError):
    """The pre-publication screen blocked the call."""

    def __init__(self, report: dict[str, Any]) -> None:
        super().__init__("the call was blocked by the spam and pump-and-dump screen")
        self.report = report


@dataclass(frozen=True)
class LedgerSettings:
    """The ``[social]`` table of the server configuration."""

    max_fill_age_s: float = 60.0
    """How long after its entry fills a bracket can still back a new call."""
    screen: Mapping[str, Any] | None = None
    """Thresholds of the screen (``flag_at``, ``block_at``, ``min_quote_volume``)."""
    reputation: Mapping[str, Any] | None = None
    """Weights, scales and time constants of the reputation score."""
    lake: Path | None = None
    """Lake with recent bars for the screen's market features (optional)."""
    market_timeframe: str = "1h"
    market_bars: int = 48


class PublishIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    order_id: str = Field(min_length=1, max_length=128)
    text: str = Field(min_length=1, max_length=2_000)


class LedgerEntry(BaseModel):
    seq: int
    ts: int
    kind: Literal["publish", "resolve"]
    signal_id: str
    payload: str
    prev_hash: str
    hash: str
    signature: str
    key_id: str


def entry_hash(prev_hash: str, seq: int, kind: str, payload: str) -> str:
    """``sha256(prev_hash \\n seq \\n kind \\n payload)``, hex: the chain link of an entry."""
    text = f"{prev_hash}\n{seq}\n{kind}\n{payload}"
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def direction_of(b: ManagedBracket) -> Literal["LONG", "SHORT"]:
    return "LONG" if b.order.side == "BUY" else "SHORT"


def weighted_target(b: ManagedBracket) -> float:
    legs = b.order.take_profit_legs
    total = sum(leg.qty_fraction for leg in legs)
    return sum(leg.target_price * leg.qty_fraction for leg in legs) / total


def call_stop(b: ManagedBracket) -> float:
    """The stop a call shows: the one in force, or where it started if it has moved nearer since
    the entry filled, because that is the risk the trade took."""
    stop = b.order.stop_loss_leg.stop_price
    if b.progress.entry_filled <= 0:
        return stop
    farther = min if b.order.side == "BUY" else max
    return farther(stop, b.progress.initial_stop)


def public_reason(reason: str | None) -> str | None:
    """Why a bracket closed, without what a venue wrote about it."""
    if reason is None:
        return None
    return next((known for known in _CLOSE_REASONS if reason.startswith(known)), "closed")


def realized_r(b: ManagedBracket, planned_entry: float, planned_stop: float) -> float:
    """The realized R multiple of a bracket published with ``planned_stop`` (0 when the entry
    never filled)."""
    p = b.progress
    if p.entry_filled <= 0:
        return 0.0
    entry = p.entry_avg if p.entry_avg is not None else planned_entry
    risk = abs(entry - planned_stop)
    if not risk > 0:
        risk = abs(planned_entry - planned_stop)
    return p.realized_pnl / (p.entry_filled * risk)


@dataclass(frozen=True)
class Draft:
    """A call that passed the screen, and what the screen saw of its bracket."""

    who: Principal
    body: PublishIn
    report: dict[str, Any]
    levels: tuple[float, float, float]


def levels(b: ManagedBracket) -> tuple[float, float, float]:
    """Entry, stop and target as the bracket has them."""
    return (b.order.entry_price, b.order.stop_loss_leg.stop_price, weighted_target(b))


@dataclass
class _Record:
    """The calls of one author on simulated venues, or on live ones."""

    published: int = 0
    last_activity: int = 0
    resolved: list[dict[str, Any]] = field(default_factory=list)
    shown: tuple[int, dict[str, Any]] | None = None
    """Its row on the leaderboard and when it was computed."""


MarketSource = Callable[[str, str], dict[str, list[float]] | None]


def lake_market(lake: Path, timeframe: str, bars: int) -> MarketSource:
    """Recent bars of ``(symbol, venue)`` from a DuckDB lake (opened read-only per call)."""

    def window(symbol: str, venue: str) -> dict[str, list[float]] | None:
        from .lakelock import reading

        with reading(lake) as opened:
            table = opened.bars(symbol, venue, timeframe, -62_135_596_800_000, 253_402_300_800_000)
        if table.num_rows < 2:
            return None
        table = table.slice(max(0, table.num_rows - bars))
        quote = table.column("quote_volume").to_pylist()
        return {
            "high": table.column("high").to_pylist(),
            "low": table.column("low").to_pylist(),
            "close": table.column("close").to_pylist(),
            "volume": table.column("volume").to_pylist(),
            "quote_volume": [float(q) if q is not None else 0.0 for q in quote],
        }

    return window


class SignalLedger:
    """Publication, screening, resolution and verification of calls."""

    def __init__(
        self,
        path: str | Path,
        engine: Engine,
        identity: Identity | None,
        attestor: Attestor,
        settings: LedgerSettings | None = None,
        *,
        market: MarketSource | None = None,
    ) -> None:
        self.path = path
        self.engine = engine
        self.identity = identity
        self.attestor = attestor
        self.settings = settings or LedgerSettings()
        self.workers = Workers()
        self.market = market
        if market is None and self.settings.lake is not None:
            self.market = lake_market(
                self.settings.lake, self.settings.market_timeframe, self.settings.market_bars
            )
        self._lock = threading.RLock()
        self._con = sqlite3.connect(str(path), isolation_level=None, check_same_thread=False)
        self._con.execute("PRAGMA busy_timeout=5000")
        with self._transaction() as con:
            for statement in _SCHEMA.split(";\n"):
                if statement.strip():
                    con.execute(statement)
            con.execute(
                "INSERT OR IGNORE INTO ledger_keys (key_id, public_key) VALUES (?, ?)",
                (attestor.key_id, attestor.public_key),
            )
        self._unlisten: Callable[[], None] | None = None
        self._listeners: list[Callable[[dict[str, Any]], None]] = []
        self._waiting: dict[str, asyncio.TimerHandle] = {}
        self._views: OrderedDict[str, dict[str, Any]] = OrderedDict()
        self._checking: asyncio.Task[dict[str, Any]] | None = None
        self._records = self._load_records()
        engine.guard(self._keep_published_call)

    def _keep_published_call(self, request: UserRequest) -> None:
        """The entry of a published call stays where its readers saw it, and the stop goes no
        farther away: the call is measured by that risk."""
        if not isinstance(request, EntryMoveRequested | StopMoveRequested):
            return
        rows = self._read(
            "SELECT signal_id FROM signals WHERE linked_execution_id = ?", (request.order_id,)
        )
        if not rows:
            return
        if isinstance(request, EntryMoveRequested):
            raise InvalidRequestError("this order backs a published call, so its entry cannot move")
        b = self.engine.get(request.order_id)
        published = float(self._publication(rows[0][0])["signal"]["stop_price"])
        farther = min if b.order.side == "BUY" else max
        limit = farther(published, b.order.stop_loss_leg.stop_price)
        price = to_step(request.stop_price, b.spec.tick_size)
        if price != limit and farther(price, limit) == price:
            raise InvalidRequestError(
                f"this order backs a published call, so its stop cannot go beyond {limit:g}"
            )

    def close(self) -> None:
        self.workers.close()
        with self._lock:
            self._con.close()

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

    def _read(self, sql: str, params: tuple[Any, ...] = ()) -> list[tuple[Any, ...]]:
        with self._lock:
            return self._con.execute(sql, params).fetchall()

    # -- lifecycle ---------------------------------------------------------------------------------

    async def start(self) -> None:
        self._unlisten = self.engine.listen(self._on_bracket)
        # Calls whose brackets finished while the server was down resolve now.
        for signal_id, order_id in self._read(
            "SELECT s.signal_id, s.linked_execution_id FROM signals s WHERE NOT EXISTS"
            " (SELECT 1 FROM ledger l WHERE l.signal_id = s.signal_id AND l.kind = 'resolve')"
        ):
            with contextlib.suppress(KeyError):
                self._on_end(signal_id, self.engine.get(order_id))

    async def stop(self) -> None:
        if self._unlisten is not None:
            self._unlisten()
            self._unlisten = None
        for timer in self._waiting.values():
            timer.cancel()
        self._waiting.clear()

    def listen(self, listener: Callable[[dict[str, Any]], None]) -> Callable[[], None]:
        """Calls ``listener`` with every new or resolved call (the feed view)."""
        self._listeners.append(listener)
        return lambda: self._listeners.remove(listener)

    def _emit(self, signal_id: str) -> None:
        self._views.pop(signal_id, None)
        view = self.signal(signal_id)
        for listener in list(self._listeners):
            with contextlib.suppress(Exception):
                listener(view)

    # -- the chain ---------------------------------------------------------------------------------

    def _append(
        self, con: sqlite3.Connection, kind: str, signal_id: str, payload: dict[str, Any], ts: int
    ) -> LedgerEntry:
        head = con.execute("SELECT seq, hash FROM ledger ORDER BY seq DESC LIMIT 1").fetchone()
        seq, prev = (1, GENESIS) if head is None else (head[0] + 1, head[1])
        text = canonical(payload)
        digest = entry_hash(prev, seq, kind, text)
        signature = self.attestor.sign(digest)
        con.execute(
            "INSERT INTO ledger (seq, ts, kind, signal_id, payload, prev_hash, hash, signature,"
            " key_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (seq, ts, kind, signal_id, text, prev, digest, signature, self.attestor.key_id),
        )
        return LedgerEntry(
            seq=seq,
            ts=ts,
            kind=kind,
            signal_id=signal_id,
            payload=text,
            prev_hash=prev,
            hash=digest,
            signature=signature,
            key_id=self.attestor.key_id,
        )

    def entries(self, after: int = 0, limit: int = 500) -> list[LedgerEntry]:
        rows = self._read(
            "SELECT seq, ts, kind, signal_id, payload, prev_hash, hash, signature, key_id"
            " FROM ledger WHERE seq > ? ORDER BY seq LIMIT ?",
            (after, limit),
        )
        return [
            LedgerEntry(
                seq=r[0],
                ts=r[1],
                kind=r[2],
                signal_id=r[3],
                payload=r[4],
                prev_hash=r[5],
                hash=r[6],
                signature=r[7],
                key_id=r[8],
            )
            for r in rows
        ]

    def verify(self) -> dict[str, Any]:
        """Recomputes the whole chain and checks every signature."""
        keys = dict(self._read("SELECT key_id, public_key FROM ledger_keys"))
        prev = GENESIS
        count = 0
        after = 0
        while True:
            batch = self.entries(after, 1_000)
            if not batch:
                break
            for e in batch:
                problem = None
                if e.seq != count + 1:
                    problem = "sequence gap"
                elif e.prev_hash != prev:
                    problem = "broken link"
                elif entry_hash(e.prev_hash, e.seq, e.kind, e.payload) != e.hash:
                    problem = "hash mismatch"
                elif e.key_id not in keys or not verify(keys[e.key_id], e.hash, e.signature):
                    problem = "bad signature"
                if problem is not None:
                    return {"ok": False, "entries": count, "failed_seq": e.seq, "problem": problem}
                prev = e.hash
                count += 1
            after = batch[-1].seq
        return {
            "ok": True,
            "entries": count,
            "head": prev,
            "keys": [{"key_id": k, "public_key": v} for k, v in sorted(keys.items())],
        }

    async def check(self) -> dict[str, Any]:
        """:meth:`verify` on a worker thread, once for everyone who asks while it runs."""
        if self._checking is None or self._checking.done():
            self._checking = asyncio.create_task(self.workers.run(None, lambda: self.verify()))
        return await asyncio.shield(self._checking)

    # -- publication -------------------------------------------------------------------------------

    def _author_name(self, author_id: str) -> str:
        if self.identity is None or author_id == ADMIN_ID:
            return "admin" if author_id == ADMIN_ID else author_id
        try:
            return self.identity.name_of(author_id)
        except UnknownUserError:
            return author_id

    def _bracket(self, who: Principal, order_id: str) -> ManagedBracket:
        try:
            b = self.engine.get(order_id)
        except KeyError:
            raise PublicationError(f"unknown bracket {order_id}") from None
        own(who, b.order.account_id)
        return b

    def _post(self, who: Principal, b: ManagedBracket, text: str, now: int) -> dict[str, Any]:
        recent = [
            r[0]
            for r in self._read(
                "SELECT text FROM signals WHERE author_id = ? ORDER BY published_at DESC LIMIT 20",
                (who.user_id,),
            )
        ]
        hour = self._read(
            "SELECT COUNT(*) FROM signals WHERE author_id = ? AND published_at >= ?",
            (who.user_id, now - HOUR_MS),
        )[0][0]
        day = self._read(
            "SELECT COUNT(*) FROM signals WHERE author_id = ? AND published_at >= ?",
            (who.user_id, now - DAY_MS),
        )[0][0]
        pile = self._read(
            "SELECT COUNT(DISTINCT author_id) FROM signals WHERE symbol = ? AND published_at >= ?"
            " AND author_id != ?",
            (b.order.symbol, now - HOUR_MS, who.user_id),
        )[0][0]
        entry = b.progress.entry_avg if b.progress.entry_filled > 0 else b.order.entry_price
        post: dict[str, Any] = {
            "text": text,
            "direction": direction_of(b),
            "entry_price": entry,
            "stop_price": call_stop(b),
            "target_price": weighted_target(b),
            "recent_texts": recent,
            "posts_last_hour": hour,
            "posts_last_day": day,
            "symbol_authors_last_hour": pile,
        }
        if self.market is not None:
            with contextlib.suppress(Exception):
                window = self.market(b.order.symbol, b.order.venue)
                if window is not None:
                    post["market"] = window
        return post

    def _check_publishable(self, b: ManagedBracket, now: int) -> None:
        if b.terminal or b.state in ("CLOSED", "REJECTED"):
            raise PublicationError(f"bracket {b.order_id} is closed: a call must be live")
        if b.progress.entry_filled > 0:
            filled = self.engine.store.first_fill(b.order_id, "ENTRY")
            limit_ms = self.settings.max_fill_age_s * 1000
            if filled is None or now - filled > limit_ms:
                raise PublicationError(
                    f"bracket {b.order_id} filled more than {self.settings.max_fill_age_s:g} s"
                    " ago: calls are published before or as they fill, never in hindsight"
                )
        if self._read("SELECT 1 FROM signals WHERE linked_execution_id = ?", (b.order_id,)):
            raise PublicationError(f"bracket {b.order_id} already backs a call")

    def screen(self, who: Principal, body: PublishIn) -> dict[str, Any]:
        """What the screen makes of a call (nothing is published)."""
        b = self._bracket(who, body.order_id)
        report: dict[str, Any] = social.screen(
            self._post(who, b, body.text, self.engine.clock()), self.settings.screen
        )
        return report

    def draft(self, who: Principal, body: PublishIn) -> Draft:
        """Checks and screens a call, which may read bars from the lake; raises
        :class:`PublicationError` or :class:`ScreenBlockedError`."""
        now = self.engine.clock()
        b = self._bracket(who, body.order_id)
        self._check_publishable(b, now)
        report: dict[str, Any] = social.screen(
            self._post(who, b, body.text, now), self.settings.screen
        )
        if report["verdict"] == "block":
            raise ScreenBlockedError(report)
        return Draft(who, body, report, levels(b))

    def record(self, draft: Draft) -> dict[str, Any]:
        """Publishes a draft backed by its bracket. Runs on the event loop, like the engine, so
        the bracket cannot change between the last look at it and the publication."""
        who, body, report = draft.who, draft.body, draft.report
        now = self.engine.clock()
        b = self._bracket(who, body.order_id)
        self._check_publishable(b, now)
        if levels(b) != draft.levels:
            raise PublicationError(
                f"bracket {b.order_id} changed while the call was checked: publish it again"
            )
        venue = self.engine.venues.get(b.order.venue)
        simulated = bool(venue is not None and venue.simulated)
        reputation = self.reputation(who.user_id, now, simulated=simulated)
        strategy_hash = (
            b.strategy_hash or hashlib.sha256(f"discretionary:{who.user_id}".encode()).hexdigest()
        )
        signal_id = hashlib.sha256(f"{b.order_id}\n{now}".encode()).hexdigest()[:24]
        entry = b.progress.entry_avg if b.progress.entry_filled > 0 else b.order.entry_price
        signal = VerifiedSignal.model_validate(
            {
                "signal_id": signal_id,
                "author_id": who.user_id,
                "strategy_hash": strategy_hash,
                "symbol": b.order.symbol,
                "direction": direction_of(b),
                "entry_ts": now,
                "entry_price": entry,
                "stop_price": call_stop(b),
                "target_price": weighted_target(b),
                "linked_execution_id": b.order_id,
                "reputation_score": reputation["score"],
            }
        )
        issues = signal.issues()
        if issues:
            raise PublicationError(
                "the bracket does not make a valid call: "
                + ", ".join(f"{i.code} {i.field}" for i in issues)
            )
        payload = {
            "signal": signal.model_dump(mode="json", exclude_none=True),
            "text": body.text,
            "author_name": self._author_name(who.user_id),
            "execution": {
                "order_id": b.order_id,
                "venue": b.order.venue,
                "simulated": simulated,
                "side": b.order.side,
                "entry_type": b.order.entry_type,
                "state": b.state,
            },
            "screen": {
                "score": report["score"],
                "verdict": report["verdict"],
                "findings": [
                    {"code": f["code"], "weight": f["weight"], "detail": f["detail"]}
                    for f in report["findings"]
                ],
            },
        }
        with self._transaction() as con:
            con.execute(
                "INSERT INTO signals (signal_id, author_id, symbol, linked_execution_id,"
                " published_at, text) VALUES (?, ?, ?, ?, ?, ?)",
                (signal_id, who.user_id, b.order.symbol, b.order_id, now, body.text),
            )
            self._append(con, "publish", signal_id, payload, now)
        self._note_published(self._records, who.user_id, simulated, now)
        self._emit(signal_id)
        return self.signal(signal_id)

    # -- resolution --------------------------------------------------------------------------------

    def _on_bracket(self, b: ManagedBracket) -> None:
        if not b.terminal:
            return
        rows = self._read(
            "SELECT signal_id FROM signals WHERE linked_execution_id = ?", (b.order_id,)
        )
        if rows:
            self._on_end(rows[0][0], b)

    def _on_end(self, signal_id: str, b: ManagedBracket) -> None:
        """Resolves a call whose bracket has ended. An entry cancelled on a live venue may still
        be reported as filled, which brings the bracket back, so that call waits for it."""
        waiting = self._waiting.pop(signal_id, None)
        if waiting is not None:
            waiting.cancel()
        if not b.terminal:
            return
        left = b.updated_at + LATE_FILL_MS - self.engine.clock()
        execution = self._publication(signal_id)["execution"]
        if b.progress.entry_filled > 0 or execution["simulated"] or left <= 0:
            self._resolve(signal_id, b)
            return

        def look_again() -> None:
            self._on_end(signal_id, self.engine.get(b.order_id))

        loop = asyncio.get_running_loop()
        self._waiting[signal_id] = loop.call_later(left / 1000, look_again)

    def _publication(self, signal_id: str) -> dict[str, Any]:
        rows = self._read(
            "SELECT payload FROM ledger WHERE signal_id = ? AND kind = 'publish'", (signal_id,)
        )
        if not rows:
            raise KeyError(signal_id)
        payload: dict[str, Any] = json.loads(rows[0][0])
        return payload

    def _resolve(self, signal_id: str, b: ManagedBracket) -> None:
        if self._read(
            "SELECT 1 FROM ledger WHERE signal_id = ? AND kind = 'resolve'", (signal_id,)
        ):
            return
        publication = self._publication(signal_id)
        published = publication["signal"]
        now = max(self.engine.clock(), int(published["entry_ts"]))
        r = realized_r(b, float(published["entry_price"]), float(published["stop_price"]))
        author, simulated = str(published["author_id"]), bool(publication["execution"]["simulated"])
        call = {
            "entry_ts": int(published["entry_ts"]),
            "resolution_ts": now,
            "r_multiple": r,
        }
        calls = [*self._record_of(author, simulated).resolved, call]
        contributions = social.sharpe_contributions([c["r_multiple"] for c in calls])
        reputation = social.reputation(
            calls, last_activity_ts=now, now_ts=now, config=self.settings.reputation
        )
        payload = {
            "signal_id": signal_id,
            "resolution_ts": now,
            "realized_r_multiple": r,
            "sharpe_contribution": contributions[-1] if contributions else None,
            "reputation_score": reputation["score"],
            "close_reason": public_reason(b.progress.close_reason),
            "entry_avg": b.progress.entry_avg,
            "stop_price": published["stop_price"],
        }
        try:
            with self._transaction() as con:
                self._append(con, "resolve", signal_id, payload, now)
        except sqlite3.IntegrityError:
            return  # resolved concurrently
        self._note_resolved(self._records, author, simulated, call)
        self._emit(signal_id)

    # -- reading -----------------------------------------------------------------------------------

    def _load_records(self) -> dict[tuple[str, bool], _Record]:
        """Every author's calls, from the ledger; publications and resolutions add to them."""
        records: dict[tuple[str, bool], _Record] = {}
        whose: dict[str, tuple[str, bool, int]] = {}
        with self._lock:
            for kind, signal_id, ts, payload in self._con.execute(
                "SELECT kind, signal_id, ts, payload FROM ledger ORDER BY seq"
            ):
                body = json.loads(payload)
                if kind == "publish":
                    signal = body["signal"]
                    author, simulated = signal["author_id"], bool(body["execution"]["simulated"])
                    whose[signal_id] = (author, simulated, int(signal["entry_ts"]))
                    self._note_published(records, author, simulated, ts)
                    continue
                author, simulated, entry_ts = whose[signal_id]
                call = {
                    "entry_ts": entry_ts,
                    "resolution_ts": int(body["resolution_ts"]),
                    "r_multiple": float(body["realized_r_multiple"]),
                }
                self._note_resolved(records, author, simulated, call)
        return records

    @staticmethod
    def _note_published(
        records: dict[tuple[str, bool], _Record], author_id: str, simulated: bool, ts: int
    ) -> None:
        record = records.setdefault((author_id, simulated), _Record())
        record.published += 1
        record.last_activity = max(record.last_activity, ts)
        record.shown = None

    @staticmethod
    def _note_resolved(
        records: dict[tuple[str, bool], _Record],
        author_id: str,
        simulated: bool,
        call: dict[str, Any],
    ) -> None:
        record = records.setdefault((author_id, simulated), _Record())
        record.resolved.append(call)
        record.last_activity = max(record.last_activity, call["resolution_ts"])
        record.shown = None

    def _record_of(self, author_id: str, simulated: bool) -> _Record:
        return self._records.get((author_id, simulated), _Record())

    def reputation(
        self, author_id: str, now: int | None = None, *, simulated: bool = False
    ) -> dict[str, Any]:
        """An author's score from the live calls, or from the ``simulated`` ones."""
        now = self.engine.clock() if now is None else now
        record = self._record_of(author_id, simulated)
        last = record.last_activity
        result: dict[str, Any] = social.reputation(
            record.resolved,
            last_activity_ts=min(last, now) if last else now,
            now_ts=now,
            config=self.settings.reputation,
        )
        result["author_id"] = author_id
        result["author_name"] = self._author_name(author_id)
        result["simulated"] = simulated
        result["published"] = record.published
        return result

    def leaderboard(self, limit: int = 50) -> list[dict[str, Any]]:
        """The live records by score, then the simulated ones."""
        now = self.engine.clock()
        board = []
        for (author_id, simulated), record in list(self._records.items()):
            if record.shown is None or now - record.shown[0] > BOARD_AGE_MS:
                record.shown = (now, self.reputation(author_id, now, simulated=simulated))
            board.append(record.shown[1])
        board.sort(key=lambda r: (r["simulated"], -r["score"], r["author_name"]))
        return board[:limit]

    def signal(self, signal_id: str) -> dict[str, Any]:
        """A call as the feed shows it: the canonical signal (resolved once its bracket
        finished), the thesis, the execution ticket, the screen and the ledger links."""
        view = self._views.get(signal_id)
        if view is None:
            view = self._read_signal(signal_id)
            self._views[signal_id] = view
            if len(self._views) > MAX_VIEWS:
                self._views.popitem(last=False)
        return view

    def _read_signal(self, signal_id: str) -> dict[str, Any]:
        rows = self._read(
            "SELECT seq, kind, payload, hash FROM ledger WHERE signal_id = ? ORDER BY seq",
            (signal_id,),
        )
        if not rows:
            raise KeyError(signal_id)
        view: dict[str, Any] = {}
        for seq, kind, payload, digest in rows:
            body = json.loads(payload)
            if kind == "publish":
                view = {
                    "signal": body["signal"],
                    "text": body["text"],
                    "author_name": body["author_name"],
                    # Older entries say more about the ticket than its readers need.
                    "execution": {k: body["execution"][k] for k in _EXECUTION},
                    "screen": body["screen"],
                    "flagged": body["screen"]["verdict"] == "flag",
                    "ledger": {"publish_seq": seq, "publish_hash": digest},
                    "resolution": None,
                }
            else:
                view["signal"] = {
                    **view["signal"],
                    "resolution_ts": body["resolution_ts"],
                    "realized_r_multiple": body["realized_r_multiple"],
                    **(
                        {"sharpe_contribution": body["sharpe_contribution"]}
                        if body["sharpe_contribution"] is not None
                        else {}
                    ),
                }
                view["resolution"] = {
                    "close_reason": public_reason(body["close_reason"]),
                    "reputation_score": body["reputation_score"],
                }
                view["ledger"]["resolve_seq"] = seq
                view["ledger"]["resolve_hash"] = digest
        # The canonical primitive holds the whole call.
        VerifiedSignal.model_validate(view["signal"])
        return view

    def feed(
        self,
        *,
        author_id: str | None = None,
        symbol: str | None = None,
        limit: int = 100,
        before: int | None = None,
    ) -> list[dict[str, Any]]:
        clauses = []
        params: list[Any] = []
        if author_id is not None:
            clauses.append("author_id = ?")
            params.append(author_id)
        if symbol is not None:
            clauses.append("symbol = ?")
            params.append(symbol)
        if before is not None:
            clauses.append("published_at < ?")
            params.append(before)
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        rows = self._read(
            f"SELECT signal_id FROM signals{where} ORDER BY published_at DESC, signal_id LIMIT ?",
            (*params, limit),
        )
        return [self.signal(r[0]) for r in rows]

    # -- routes ------------------------------------------------------------------------------------

    def routes(self, router: APIRouter) -> None:
        ledger = self

        @router.post("/v1/social/screen")
        async def screen_call(body: PublishIn, who: Caller) -> dict[str, Any]:
            """Screens a call without publishing it."""
            try:
                return await ledger.workers.run(owner_of(who), lambda: ledger.screen(who, body))
            except PublicationError as e:
                raise HTTPException(422, str(e)) from None

        @router.post("/v1/social/signals", status_code=201, response_model=None)
        async def publish(body: PublishIn, who: Caller) -> dict[str, Any] | JSONResponse:
            try:
                draft = await ledger.workers.run(owner_of(who), lambda: ledger.draft(who, body))
                return ledger.record(draft)
            except PublicationError as e:
                raise HTTPException(422, str(e)) from None
            except ScreenBlockedError as e:
                return JSONResponse({"detail": str(e), "screen": e.report}, status_code=422)

        @router.get("/v1/social/signals")
        async def feed(
            author_id: str | None = None,
            symbol: str | None = None,
            before: int | None = None,
            limit: Annotated[int, Query(ge=1, le=500)] = 100,
        ) -> list[dict[str, Any]]:
            return ledger.feed(author_id=author_id, symbol=symbol, before=before, limit=limit)

        @router.get("/v1/social/signals/{signal_id}")
        async def one(signal_id: str) -> dict[str, Any]:
            try:
                return ledger.signal(signal_id)
            except KeyError:
                raise HTTPException(404, f"unknown signal {signal_id}") from None

        @router.get("/v1/social/authors/{author_id}")
        async def author(author_id: str, simulated: bool = False) -> dict[str, Any]:
            """The record of an author's live calls, or of the ``simulated`` ones."""
            return ledger.reputation(author_id, simulated=simulated)

        @router.get("/v1/social/leaderboard")
        async def leaderboard(
            limit: Annotated[int, Query(ge=1, le=500)] = 50,
        ) -> list[dict[str, Any]]:
            return ledger.leaderboard(limit)

        @router.get("/v1/social/ledger")
        async def entries(
            after: Annotated[int, Query(ge=0)] = 0,
            limit: Annotated[int, Query(ge=1, le=1_000)] = 500,
        ) -> list[LedgerEntry]:
            return ledger.entries(after, limit)

        @router.get("/v1/social/ledger/verify")
        async def verify_chain() -> dict[str, Any]:
            return await ledger.check()

        @router.get("/v1/social/ledger/key")
        async def key() -> dict[str, str]:
            return {
                "key_id": ledger.attestor.key_id,
                "public_key": ledger.attestor.public_key,
                "algorithm": "Ed25519",
            }
