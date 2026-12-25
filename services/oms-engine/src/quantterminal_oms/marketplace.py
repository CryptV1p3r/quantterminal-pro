"""The creator marketplace: indicators and strategies sold as sandboxed WebAssembly modules.

**Listing.** Any user can list a module (``POST /v1/marketplace/listings`` with the module,
base64). The OMS inspects it in the Rust core's sandbox (no imports allowed, so a module can
reach no file, socket or clock), stores it, and audits it before the listing exists:

* a **strategy** runs the six graduation checks on the server's lake bars with the server's
  gates and costs (the same validation a specification gets, :mod:`quantterminal_oms.graduation`);
* an **indicator** is run twice and on growing prefixes of the bars: it must be deterministic
  and must not repaint, or the listing is refused.

The outcome becomes the listing's **audit badge**: a payload signed with the OMS attestation
key and stored immutably (SQLite triggers refuse updates), with the data fingerprint, each
check's verdict and the SHA-256 of the full report. Passing or failing, the badge is shown.

**IP protection.** The module bytes never leave the server: no route returns them. Buyers run
a module on the server (``POST /v1/marketplace/listings/{id}/run``) and get its outputs or
backtest, metered in sandbox fuel.

**Pricing** is accounting: the OMS records charges and entitlements, it collects no money.
``subscription`` charges ``price`` per ``period_days``, ``usage`` charges ``price_per_run`` per
run, and ``performance`` charges ``fee_rate`` of the follower's copy-trading profit above its
high-water mark when settled. Every charge can be **disputed**: the creator refunds or
rejects, the buyer may escalate a rejection, and the administrator resolves escalations.

**Graduation pipeline.** A strategy listing starts at ``paper``; a passing badge moves it to
``validated``; ``promote`` moves it to ``live`` once the creator's paper record of the strategy is
long and sound enough and a fresh six-check run on the server passes, which also opens the
graduation lock for live brackets carrying the module hash. Copy trading into live venues needs
``live``.

**Paper record.** It holds the brackets of the leader account on simulated venues that the module
itself signalled on the server's bars (:mod:`quantterminal_oms.signals`), so the lake has to keep
up with the listing's audit series (``[live]``). Other orders with its hash are counted as left
out. Every trade counts by its return on the amount traded, one after the other, and a position
that is still open at its last price: the equity that a creator declares, which sizes copies,
says nothing about the results.
"""

from __future__ import annotations

import base64
import binascii
import json
import logging
import secrets
import sqlite3
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Any, Literal

import pyarrow as pa
from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field, model_validator

from quantterminal import sandbox, social

from .attest import Attestor, canonical, sha256_hex
from .auth import Caller, own
from .engine import Engine
from .graduation import GraduationLock, fingerprint, periods_per_year
from .identity import ADMIN_ID, Identity, Principal, UnknownUserError
from .machine import ManagedBracket
from .signals import NO_SIGNALS, SKEW_MS, Signals, Verdict, judge, read_signals
from .workers import Workers, owner_of

log = logging.getLogger(__name__)

DAY_MS = 86_400_000
MIN_TS_MS = -62_135_596_800_000
MAX_TS_MS = 253_402_300_800_000
MAX_MODULE_BYTES = 4 << 20
MAX_MODULE_TEXT = (MAX_MODULE_BYTES + 2) // 3 * 4
"""The longest base64 of a module."""
REREAD_MS = 2_000
"""How soon the bars of a listing are read again while they do not reach an order yet; a module
that takes long waits ten times as long as it ran."""
MAX_HELD_SIGNALS = 64

Kind = Literal["indicator", "strategy"]
Stage = Literal["paper", "validated", "live", "suspended"]
DisputeStatus = Literal["open", "refunded", "rejected", "escalated", "denied"]

_SCHEMA = """
CREATE TABLE IF NOT EXISTS mk_modules (
    module_hash TEXT PRIMARY KEY,
    data BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS mk_listings (
    listing_id TEXT PRIMARY KEY,
    creator_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    module_hash TEXT NOT NULL REFERENCES mk_modules (module_hash),
    manifest TEXT NOT NULL,
    pricing TEXT NOT NULL,
    leader_account TEXT,
    leader_equity REAL,
    created_at INTEGER NOT NULL,
    status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mk_badges (
    listing_id TEXT PRIMARY KEY,
    envelope TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mk_stages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    listing_id TEXT NOT NULL,
    stage TEXT NOT NULL,
    ts INTEGER NOT NULL,
    reason TEXT NOT NULL,
    evidence TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mk_charges (
    charge_id TEXT PRIMARY KEY,
    listing_id TEXT NOT NULL,
    buyer_id TEXT NOT NULL,
    creator_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    amount REAL NOT NULL,
    currency TEXT NOT NULL,
    ts INTEGER NOT NULL,
    detail TEXT NOT NULL,
    refund_of TEXT
);
CREATE INDEX IF NOT EXISTS mk_charges_buyer ON mk_charges (buyer_id, ts);
CREATE INDEX IF NOT EXISTS mk_charges_listing ON mk_charges (listing_id, ts);
CREATE TABLE IF NOT EXISTS mk_entitlements (
    listing_id TEXT NOT NULL,
    buyer_id TEXT NOT NULL,
    model TEXT NOT NULL,
    active_until INTEGER,
    hwm REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (listing_id, buyer_id)
);
CREATE TABLE IF NOT EXISTS mk_disputes (
    dispute_id TEXT PRIMARY KEY,
    charge_id TEXT NOT NULL UNIQUE,
    listing_id TEXT NOT NULL,
    buyer_id TEXT NOT NULL,
    creator_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL,
    opened_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    history TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS mk_modules_frozen BEFORE UPDATE ON mk_modules
BEGIN SELECT RAISE(ABORT, 'listed modules are immutable'); END;
CREATE TRIGGER IF NOT EXISTS mk_badges_frozen BEFORE UPDATE ON mk_badges
BEGIN SELECT RAISE(ABORT, 'audit badges are immutable'); END;
CREATE TRIGGER IF NOT EXISTS mk_badges_kept BEFORE DELETE ON mk_badges
BEGIN SELECT RAISE(ABORT, 'audit badges are immutable'); END;
CREATE TRIGGER IF NOT EXISTS mk_stages_frozen BEFORE UPDATE ON mk_stages
BEGIN SELECT RAISE(ABORT, 'the stage history is append-only'); END;
CREATE TRIGGER IF NOT EXISTS mk_charges_frozen BEFORE UPDATE ON mk_charges
BEGIN SELECT RAISE(ABORT, 'charges are append-only; refunds are new charges'); END;
CREATE TRIGGER IF NOT EXISTS mk_charges_kept BEFORE DELETE ON mk_charges
BEGIN SELECT RAISE(ABORT, 'charges are append-only; refunds are new charges'); END;
"""


class MarketplaceError(ValueError):
    """A marketplace request the server refuses (422)."""


class ForbiddenError(PermissionError):
    """The caller may not do that (403)."""


class Pricing(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    model: Literal["free", "subscription", "usage", "performance"]
    price: float | None = Field(default=None, gt=0, le=1_000_000)
    period_days: int | None = Field(default=None, ge=1, le=366)
    price_per_run: float | None = Field(default=None, gt=0, le=10_000)
    fee_rate: float | None = Field(default=None, gt=0, le=0.5)
    currency: str = Field(default="USD", pattern=r"^[A-Z]{3,5}$")

    @model_validator(mode="after")
    def _fields(self) -> Pricing:
        needed = {
            "free": set(),
            "subscription": {"price", "period_days"},
            "usage": {"price_per_run"},
            "performance": {"fee_rate"},
        }[self.model]
        given = {
            k for k in ("price", "period_days", "price_per_run", "fee_rate") if getattr(self, k)
        }
        if given != needed:
            raise ValueError(f"{self.model} pricing takes exactly {sorted(needed) or 'no fields'}")
        return self


def _required[T](value: T | None) -> T:
    """A pricing field its model requires (``Pricing`` validates that it is present)."""
    if value is None:
        raise MarketplaceError("the listing's pricing is incomplete")
    return value


class AuditData(BaseModel):
    model_config = ConfigDict(extra="forbid")

    symbol: str = Field(min_length=1, max_length=64)
    venue: str = Field(min_length=1, max_length=64)
    timeframe: str = Field(min_length=1, max_length=8)
    start_ms: int = Field(default=MIN_TS_MS, ge=MIN_TS_MS, le=MAX_TS_MS)
    end_ms: int = Field(default=MAX_TS_MS, ge=MIN_TS_MS, le=MAX_TS_MS)


class ListingIn(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    title: str = Field(min_length=1, max_length=120)
    description: str = Field(default="", max_length=4_000)
    module: str = Field(
        min_length=8, max_length=MAX_MODULE_TEXT, description="the WebAssembly module, base64"
    )
    pricing: Pricing
    audit: AuditData | None = None
    """Bars the audit runs on (the server default when omitted)."""
    leader_account: str | None = Field(default=None, max_length=64)
    """Strategies: the creator's account whose brackets carrying the module hash are copied."""
    leader_equity: float | None = Field(default=None, gt=0)


class RunIn(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    symbol: str = Field(min_length=1, max_length=64)
    venue: str = Field(min_length=1, max_length=64)
    timeframe: str = Field(min_length=1, max_length=8)
    start_ms: int = Field(default=MIN_TS_MS, ge=MIN_TS_MS, le=MAX_TS_MS)
    end_ms: int = Field(default=MAX_TS_MS, ge=MIN_TS_MS, le=MAX_TS_MS)
    params: dict[str, float] | None = None


class DisputeIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    reason: str = Field(min_length=1, max_length=2_000)


class RespondIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: Literal["refund", "reject"]
    note: str = Field(default="", max_length=2_000)


class NoteIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    note: str = Field(default="", max_length=2_000)


class ResolveIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    outcome: Literal["refund", "deny"]
    note: str = Field(default="", max_length=2_000)


@dataclass(frozen=True)
class MarketplaceSettings:
    """The ``[marketplace]`` table of the server configuration."""

    lake: Path | None = None
    """Bars for audits, runs and promotions (defaults to the ``[graduation]`` lake)."""
    audit_symbol: str | None = None
    audit_venue: str | None = None
    audit_timeframe: str = "1d"
    min_audit_bars: int = 250
    min_paper_trades: int = 5
    min_paper_days: float = 14.0
    max_paper_drawdown: float = 0.25
    dispute_window_days: float = 30.0
    max_listings: int = 50
    """Listings of one creator, those taken down included: their modules stay."""
    max_run_bars: int = 100_000
    max_audit_bars: int = 100_000
    """Audits and promotions read the latest bars up to this many."""
    max_fuel: int = 200_000_000_000
    """WebAssembly fuel of one audit, run or promotion (the six checks of a small strategy on
    100,000 bars use about a tenth of the default). One check of a leader's order may take a
    hundredth of it."""


BarSource = Callable[[str, str, str, int, int], pa.Table]


def _latest(bars: pa.Table, limit: int) -> pa.Table:
    return bars.slice(max(0, bars.num_rows - limit))


class Marketplace:
    """Listings, audits, entitlements, charges, disputes and stages."""

    def __init__(
        self,
        path: str | Path,
        engine: Engine,
        identity: Identity | None,
        attestor: Attestor,
        settings: MarketplaceSettings | None = None,
        *,
        bars: BarSource | None = None,
    ) -> None:
        self.engine = engine
        self.identity = identity
        self.attestor = attestor
        self.settings = settings or MarketplaceSettings()
        self.workers = Workers() if engine.graduation is None else engine.graduation.workers
        self._checks = Workers(1)
        """Checks of leader orders, so that a copy does not wait behind an audit."""
        self._held: dict[str, tuple[int, Signals]] = {}
        self._bars = bars
        self._lock = threading.RLock()
        self._con = sqlite3.connect(str(path), isolation_level=None, check_same_thread=False)
        self._con.execute("PRAGMA busy_timeout=5000")
        with self._transaction() as con:
            for statement in _SCHEMA.split(";\n"):
                if statement.strip():
                    con.execute(statement)
        self.copy_pnl: Callable[[str, str], float] | None = None
        """Set by the copy router: a follower's net copy P&L on a listing (performance fees)."""

    def close(self) -> None:
        self.workers.close()
        self._checks.close()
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

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    # -- data --------------------------------------------------------------------------------------

    def bars(self, symbol: str, venue: str, timeframe: str, start: int, end: int) -> pa.Table:
        if self._bars is not None:
            return self._bars(symbol, venue, timeframe, start, end)
        lake = self.settings.lake
        if lake is None and self.engine.graduation is not None:
            lake = self.engine.graduation.settings.lake
        if lake is None:
            raise MarketplaceError("the server has no lake for marketplace audits and runs")
        from .lakelock import reading

        with reading(lake) as opened:
            return opened.bars(symbol, venue, timeframe, start, end)

    def _audit_bars(
        self, symbol: str, venue: str, timeframe: str, start: int, end: int
    ) -> pa.Table:
        return _latest(
            self.bars(symbol, venue, timeframe, start, end), self.settings.max_audit_bars
        )

    def _limits(self) -> dict[str, int]:
        """What the sandbox may spend on one audit, run or promotion."""
        return {"fuel_total": self.settings.max_fuel}

    def _graduation(self) -> GraduationLock:
        if self.engine.graduation is None:
            raise MarketplaceError("the server has no graduation lock configured")
        return self.engine.graduation

    def _name(self, user_id: str) -> str:
        if user_id == ADMIN_ID or self.identity is None:
            return user_id
        try:
            return self.identity.name_of(user_id)
        except UnknownUserError:
            return user_id

    # -- listings ----------------------------------------------------------------------------------

    @staticmethod
    def _decode(module: str) -> bytes:
        try:
            data = base64.b64decode(module, validate=True)
        except (binascii.Error, ValueError):
            raise MarketplaceError("`module` is not base64") from None
        if len(data) > MAX_MODULE_BYTES:
            raise MarketplaceError(f"modules are limited to {MAX_MODULE_BYTES} bytes")
        return data

    def _audit_source(self, audit: AuditData | None) -> AuditData:
        if audit is not None:
            return audit
        s = self.settings
        if s.audit_symbol is None or s.audit_venue is None:
            raise MarketplaceError("give `audit` bars (the server has no default audit series)")
        return AuditData(symbol=s.audit_symbol, venue=s.audit_venue, timeframe=s.audit_timeframe)

    def _audit(
        self, info: dict[str, Any], module: bytes, data: AuditData, now: int, listing_id: str
    ) -> dict[str, Any]:
        bars = self._audit_bars(data.symbol, data.venue, data.timeframe, data.start_ms, data.end_ms)
        if bars.num_rows < self.settings.min_audit_bars:
            raise MarketplaceError(
                f"{bars.num_rows} bars of {data.symbol}; an audit needs "
                f"{self.settings.min_audit_bars}"
            )
        ts = bars.column("ts_open").cast(pa.int64()).to_pylist()
        provenance = {
            "symbol": data.symbol,
            "venue": data.venue,
            "timeframe": data.timeframe,
            "bars": bars.num_rows,
            "first_ts": ts[0],
            "last_ts": ts[-1],
            "sha256": fingerprint(bars),
        }
        manifest = info["manifest"]
        payload: dict[str, Any] = {
            "type": "quantterminal.marketplace-badge",
            "listing_id": listing_id,
            "module_hash": info["module_hash"],
            "kind": manifest["kind"],
            "name": manifest["name"],
            "version": manifest["version"],
            "issued_at": now,
            "data": provenance,
        }
        if manifest["kind"] == "strategy":
            config = self._graduation().validation_config(periods_per_year(ts), data.venue)
            try:
                report = sandbox.validate(module, bars, config, self._limits())
            except ValueError as e:
                raise MarketplaceError(f"the six checks could not run: {e}") from None
            payload.update(
                {
                    "audit": "six-checks",
                    "passed": bool(report["passed"]),
                    "failed": list(report["failed"]),
                    "checks": {
                        name: bool(check.get("passed", False))
                        for name, check in report["checks"].items()
                    },
                    "metrics": {
                        k: report["backtest"].get(k)
                        for k in (
                            "sharpe",
                            "sortino",
                            "max_drawdown",
                            "total_return",
                            "trade_count",
                        )
                    },
                    "report_sha256": sha256_hex(canonical(report)),
                }
            )
        else:
            try:
                audit = sandbox.audit_indicator(module, bars, limits=self._limits())
            except ValueError as e:
                raise MarketplaceError(f"the indicator could not run: {e}") from None
            if not audit["passed"]:
                problem = "repaints" if audit["repaints"] else "is not deterministic"
                raise MarketplaceError(f"the indicator {problem}; it cannot be listed")
            payload.update(
                {
                    "audit": "indicator",
                    "passed": True,
                    "deterministic": audit["deterministic"],
                    "repaints": audit["repaints"],
                    "fuel_per_bar": audit["fuel_per_bar"],
                    "report_sha256": sha256_hex(canonical(audit)),
                }
            )
        return self.attestor.attest(payload)

    def create(self, who: Principal, body: ListingIn) -> dict[str, Any]:
        made = self._read("SELECT COUNT(*) FROM mk_listings WHERE creator_id = ?", (who.user_id,))
        if not who.admin and made[0][0] >= self.settings.max_listings:
            raise MarketplaceError(
                f"you have {made[0][0]} listings, and a creator can have"
                f" {self.settings.max_listings} (those taken down count)"
            )
        module = self._decode(body.module)
        try:
            info = sandbox.inspect(module)
        except ValueError as e:
            raise MarketplaceError(str(e)) from None
        kind: Kind = info["manifest"]["kind"]
        if kind == "strategy":
            if body.leader_account is None or body.leader_equity is None:
                raise MarketplaceError("a strategy listing needs leader_account and leader_equity")
            own(who, body.leader_account)
        elif body.leader_account is not None:
            raise MarketplaceError("only strategies have a leader account")
        if kind == "indicator" and body.pricing.model == "performance":
            raise MarketplaceError("performance fees apply to copy-traded strategies only")
        listing_id = "l_" + secrets.token_hex(8)
        now = self.engine.clock()
        envelope = self._audit(info, module, self._audit_source(body.audit), now, listing_id)
        badge = json.loads(envelope["payload"])
        with self._transaction() as con:
            con.execute(
                "INSERT OR IGNORE INTO mk_modules (module_hash, data) VALUES (?, ?)",
                (info["module_hash"], module),
            )
            con.execute(
                "INSERT INTO mk_listings (listing_id, creator_id, kind, title, description,"
                " module_hash, manifest, pricing, leader_account, leader_equity, created_at,"
                " status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'listed')",
                (
                    listing_id,
                    who.user_id,
                    kind,
                    body.title,
                    body.description,
                    info["module_hash"],
                    json.dumps(info["manifest"]),
                    body.pricing.model_dump_json(exclude_none=True),
                    body.leader_account,
                    body.leader_equity,
                    now,
                ),
            )
            con.execute(
                "INSERT INTO mk_badges (listing_id, envelope) VALUES (?, ?)",
                (listing_id, json.dumps(envelope)),
            )
            if kind == "strategy":
                self._stage(con, listing_id, "paper", now, "listed", {})
                if badge["passed"]:
                    self._stage(
                        con,
                        listing_id,
                        "validated",
                        now,
                        "the six checks passed on the server",
                        {"badge_sha256": envelope["sha256"]},
                    )
        return self.listing(listing_id)

    @staticmethod
    def _stage(
        con: sqlite3.Connection,
        listing_id: str,
        stage: Stage,
        ts: int,
        reason: str,
        evidence: dict[str, Any],
    ) -> None:
        con.execute(
            "INSERT INTO mk_stages (listing_id, stage, ts, reason, evidence)"
            " VALUES (?, ?, ?, ?, ?)",
            (listing_id, stage, ts, reason, json.dumps(evidence)),
        )

    def stage(self, listing_id: str) -> Stage | None:
        rows = self._read(
            "SELECT stage FROM mk_stages WHERE listing_id = ? ORDER BY seq DESC LIMIT 1",
            (listing_id,),
        )
        return rows[0][0] if rows else None

    def stages(self, listing_id: str) -> list[dict[str, Any]]:
        self.listing(listing_id)
        rows = self._read(
            "SELECT stage, ts, reason, evidence FROM mk_stages WHERE listing_id = ? ORDER BY seq",
            (listing_id,),
        )
        return [
            {"stage": r[0], "ts": r[1], "reason": r[2], "evidence": json.loads(r[3])} for r in rows
        ]

    def _row(self, listing_id: str) -> tuple[Any, ...]:
        rows = self._read(
            "SELECT listing_id, creator_id, kind, title, description, module_hash, manifest,"
            " pricing, leader_account, leader_equity, created_at, status FROM mk_listings"
            " WHERE listing_id = ?",
            (listing_id,),
        )
        if not rows:
            raise KeyError(listing_id)
        return rows[0]

    def listing(self, listing_id: str) -> dict[str, Any]:
        r = self._row(listing_id)
        badge = json.loads(
            self._read("SELECT envelope FROM mk_badges WHERE listing_id = ?", (listing_id,))[0][0]
        )
        subscribers = self._read(
            "SELECT COUNT(*) FROM mk_entitlements WHERE listing_id = ?"
            " AND (active_until IS NULL OR active_until > ?)",
            (listing_id, self.engine.clock()),
        )[0][0]
        return {
            "listing_id": r[0],
            "creator_id": r[1],
            "creator_name": self._name(r[1]),
            "kind": r[2],
            "title": r[3],
            "description": r[4],
            "module_hash": r[5],
            "manifest": json.loads(r[6]),
            "pricing": json.loads(r[7]),
            "leader_account": r[8],
            "leader_equity": r[9],
            "created_at": r[10],
            "status": r[11],
            "stage": self.stage(r[0]),
            "badge": badge,
            "subscribers": subscribers,
        }

    def listings(
        self, kind: Kind | None = None, limit: int = 200, offset: int = 0
    ) -> list[dict[str, Any]]:
        """The newest first."""
        sql = "SELECT listing_id FROM mk_listings WHERE status = 'listed'"
        params: tuple[Any, ...] = ()
        if kind is not None:
            sql += " AND kind = ?"
            params = (kind,)
        rows = self._read(
            sql + " ORDER BY created_at DESC, listing_id LIMIT ? OFFSET ?", (*params, limit, offset)
        )
        return [self.listing(r[0]) for r in rows]

    def led_by(self, account_id: str, module_hash: str) -> list[dict[str, Any]]:
        """The strategy listings whose leader trades ``module_hash`` on ``account_id``."""
        rows = self._read(
            "SELECT listing_id FROM mk_listings WHERE status = 'listed' AND kind = 'strategy'"
            " AND module_hash = ? AND leader_account = ? ORDER BY created_at DESC",
            (module_hash, account_id),
        )
        return [self.listing(r[0]) for r in rows]

    def _creator_or_admin(self, who: Principal, listing_id: str) -> tuple[Any, ...]:
        row = self._row(listing_id)
        if not (who.admin or row[1] == who.user_id):
            raise ForbiddenError("only the listing's creator (or the administrator) may do that")
        return row

    def delist(self, who: Principal, listing_id: str) -> dict[str, Any]:
        self._creator_or_admin(who, listing_id)
        with self._transaction() as con:
            con.execute(
                "UPDATE mk_listings SET status = 'delisted' WHERE listing_id = ?", (listing_id,)
            )
        return self.listing(listing_id)

    def module(self, listing_id: str) -> bytes:
        """The module bytes, for the server's own use only (never sent to a client)."""
        row = self._row(listing_id)
        data = self._read("SELECT data FROM mk_modules WHERE module_hash = ?", (row[5],))[0][0]
        return bytes(data)

    # -- entitlements and charges ------------------------------------------------------------------

    def _charge(
        self,
        con: sqlite3.Connection,
        row: tuple[Any, ...],
        buyer_id: str,
        kind: str,
        amount: float,
        detail: dict[str, Any],
        refund_of: str | None = None,
    ) -> str:
        charge_id = "c_" + secrets.token_hex(8)
        pricing = json.loads(row[7])
        con.execute(
            "INSERT INTO mk_charges (charge_id, listing_id, buyer_id, creator_id, kind, amount,"
            " currency, ts, detail, refund_of) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                charge_id,
                row[0],
                buyer_id,
                row[1],
                kind,
                amount,
                pricing.get("currency", "USD"),
                self.engine.clock(),
                json.dumps(detail),
                refund_of,
            ),
        )
        return charge_id

    def entitled(self, listing_id: str, user_id: str) -> bool:
        row = self._row(listing_id)
        if row[1] == user_id:
            return True
        rows = self._read(
            "SELECT active_until FROM mk_entitlements WHERE listing_id = ? AND buyer_id = ?",
            (listing_id, user_id),
        )
        return bool(rows) and (rows[0][0] is None or rows[0][0] > self.engine.clock())

    def entitlements(self, who: Principal) -> list[dict[str, Any]]:
        """The caller's subscriptions, current or lapsed (``active`` says which)."""
        now = self.engine.clock()
        rows = self._read(
            "SELECT listing_id, model, active_until, created_at FROM mk_entitlements"
            " WHERE buyer_id = ? ORDER BY created_at DESC",
            (who.user_id,),
        )
        return [
            {
                "listing_id": r[0],
                "model": r[1],
                "active_until": r[2],
                "created_at": r[3],
                "active": r[2] is None or r[2] > now,
            }
            for r in rows
        ]

    def subscribe(self, who: Principal, listing_id: str) -> dict[str, Any]:
        row = self._row(listing_id)
        if row[11] != "listed":
            raise MarketplaceError("the listing is delisted")
        if row[1] == who.user_id:
            raise MarketplaceError("creators use their own listings without subscribing")
        pricing = Pricing.model_validate_json(row[7])
        now = self.engine.clock()
        with self._transaction() as con:
            current = con.execute(
                "SELECT active_until FROM mk_entitlements WHERE listing_id = ? AND buyer_id = ?",
                (listing_id, who.user_id),
            ).fetchone()
            until: int | None = None
            charge_id = None
            if pricing.model == "subscription":
                price, days = _required(pricing.price), _required(pricing.period_days)
                start = max(now, current[0] or now) if current is not None else now
                until = start + days * DAY_MS
                charge_id = self._charge(
                    con,
                    row,
                    who.user_id,
                    "subscription",
                    price,
                    {"period_start": start, "period_end": until},
                )
            con.execute(
                "INSERT INTO mk_entitlements (listing_id, buyer_id, model, active_until, hwm,"
                " created_at) VALUES (?, ?, ?, ?, 0, ?) ON CONFLICT (listing_id, buyer_id)"
                " DO UPDATE SET active_until = excluded.active_until, model = excluded.model,"
                # Access without a gap has one start.
                " created_at = CASE WHEN active_until <= excluded.created_at"
                " THEN excluded.created_at ELSE created_at END",
                (listing_id, who.user_id, pricing.model, until, now),
            )
        return {"listing_id": listing_id, "active_until": until, "charge_id": charge_id}

    def unsubscribe(self, who: Principal, listing_id: str) -> None:
        self._row(listing_id)
        with self._transaction() as con:
            con.execute(
                "UPDATE mk_entitlements SET active_until = ? WHERE listing_id = ? AND buyer_id = ?",
                (self.engine.clock(), listing_id, who.user_id),
            )

    def charges(self, who: Principal) -> list[dict[str, Any]]:
        if who.admin:
            rows = self._read("SELECT * FROM mk_charges ORDER BY ts DESC LIMIT 1000")
        else:
            rows = self._read(
                "SELECT * FROM mk_charges WHERE buyer_id = ? OR creator_id = ? ORDER BY ts DESC"
                " LIMIT 1000",
                (who.user_id, who.user_id),
            )
        keys = (
            "charge_id",
            "listing_id",
            "buyer_id",
            "creator_id",
            "kind",
            "amount",
            "currency",
            "ts",
            "detail",
            "refund_of",
        )
        out = []
        for r in rows:
            item = dict(zip(keys, r, strict=True))
            item["detail"] = json.loads(item["detail"])
            out.append(item)
        return out

    # -- runs --------------------------------------------------------------------------------------

    def run(self, who: Principal, listing_id: str, body: RunIn) -> dict[str, Any]:
        row = self._row(listing_id)
        if not (who.admin or self.entitled(listing_id, who.user_id)):
            raise ForbiddenError("subscribe to the listing to run it")
        bars = self.bars(body.symbol, body.venue, body.timeframe, body.start_ms, body.end_ms)
        if bars.num_rows == 0:
            raise MarketplaceError(f"no {body.timeframe} bars of {body.symbol} on {body.venue}")
        bars = _latest(bars, self.settings.max_run_bars)
        module = self.module(listing_id)
        try:
            if row[2] == "indicator":
                result = sandbox.indicator(module, bars, body.params, limits=self._limits())
            else:
                result = sandbox.backtest(module, bars, params=body.params, limits=self._limits())
        except ValueError as e:
            raise MarketplaceError(str(e)) from None
        ts = bars.column("ts_open").cast(pa.int64()).to_pylist()
        result["ts_open"] = ts
        pricing = Pricing.model_validate_json(row[7])
        if pricing.model == "usage" and row[1] != who.user_id and not who.admin:
            with self._transaction() as con:
                result["charge_id"] = self._charge(
                    con,
                    row,
                    who.user_id,
                    "usage",
                    _required(pricing.price_per_run),
                    {"fuel": result["fuel"], "bars": bars.num_rows, "symbol": body.symbol},
                )
        return result

    # -- performance fees --------------------------------------------------------------------------

    def settle(self, who: Principal, listing_id: str) -> list[dict[str, Any]]:
        """Charges performance fees on copy profit above each follower's high-water mark."""
        row = self._creator_or_admin(who, listing_id)
        pricing = Pricing.model_validate_json(row[7])
        if pricing.model != "performance":
            raise MarketplaceError("the listing has no performance fee")
        if self.copy_pnl is None:
            raise MarketplaceError("copy trading is not running on this server")
        fee_rate = _required(pricing.fee_rate)
        out = []
        for buyer, hwm in self._read(
            "SELECT buyer_id, hwm FROM mk_entitlements WHERE listing_id = ?", (listing_id,)
        ):
            pnl = self.copy_pnl(listing_id, buyer)
            if pnl <= hwm:
                out.append({"buyer_id": buyer, "pnl": pnl, "hwm": hwm, "fee": 0.0})
                continue
            fee = fee_rate * (pnl - hwm)
            with self._transaction() as con:
                charge_id = self._charge(
                    con,
                    row,
                    buyer,
                    "performance",
                    fee,
                    {"pnl": pnl, "previous_hwm": hwm, "fee_rate": fee_rate},
                )
                con.execute(
                    "UPDATE mk_entitlements SET hwm = ? WHERE listing_id = ? AND buyer_id = ?",
                    (pnl, listing_id, buyer),
                )
            out.append(
                {"buyer_id": buyer, "pnl": pnl, "hwm": pnl, "fee": fee, "charge_id": charge_id}
            )
        return out

    # -- disputes ----------------------------------------------------------------------------------

    def _dispute(self, dispute_id: str) -> dict[str, Any]:
        rows = self._read(
            "SELECT dispute_id, charge_id, listing_id, buyer_id, creator_id, reason, status,"
            " opened_at, updated_at, history FROM mk_disputes WHERE dispute_id = ?",
            (dispute_id,),
        )
        if not rows:
            raise KeyError(dispute_id)
        r = rows[0]
        return {
            "dispute_id": r[0],
            "charge_id": r[1],
            "listing_id": r[2],
            "buyer_id": r[3],
            "creator_id": r[4],
            "reason": r[5],
            "status": r[6],
            "opened_at": r[7],
            "updated_at": r[8],
            "history": json.loads(r[9]),
        }

    def disputes(self, who: Principal) -> list[dict[str, Any]]:
        if who.admin:
            rows = self._read("SELECT dispute_id FROM mk_disputes ORDER BY opened_at DESC")
        else:
            rows = self._read(
                "SELECT dispute_id FROM mk_disputes WHERE buyer_id = ? OR creator_id = ?"
                " ORDER BY opened_at DESC",
                (who.user_id, who.user_id),
            )
        return [self._dispute(r[0]) for r in rows]

    def open_dispute(self, who: Principal, charge_id: str, body: DisputeIn) -> dict[str, Any]:
        rows = self._read(
            "SELECT listing_id, buyer_id, creator_id, kind, ts FROM mk_charges WHERE charge_id = ?",
            (charge_id,),
        )
        if not rows:
            raise KeyError(charge_id)
        listing_id, buyer, creator, kind, ts = rows[0]
        if buyer != who.user_id:
            raise ForbiddenError("only the buyer disputes a charge")
        if kind == "refund":
            raise MarketplaceError("refunds cannot be disputed")
        now = self.engine.clock()
        if now - ts > self.settings.dispute_window_days * DAY_MS:
            raise MarketplaceError(
                f"charges can be disputed within {self.settings.dispute_window_days:g} days"
            )
        dispute_id = "d_" + secrets.token_hex(8)
        history = [{"ts": now, "by": who.user_id, "action": "open", "note": body.reason}]
        try:
            with self._transaction() as con:
                con.execute(
                    "INSERT INTO mk_disputes (dispute_id, charge_id, listing_id, buyer_id,"
                    " creator_id, reason, status, opened_at, updated_at, history)"
                    " VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)",
                    (
                        dispute_id,
                        charge_id,
                        listing_id,
                        buyer,
                        creator,
                        body.reason,
                        now,
                        now,
                        json.dumps(history),
                    ),
                )
        except sqlite3.IntegrityError:
            raise MarketplaceError("this charge is already disputed") from None
        return self._dispute(dispute_id)

    def _transition(
        self,
        dispute: dict[str, Any],
        who: Principal,
        action: str,
        status: DisputeStatus,
        note: str,
        refund: bool,
    ) -> dict[str, Any]:
        now = self.engine.clock()
        history = [
            *dispute["history"],
            {"ts": now, "by": who.user_id, "action": action, "note": note},
        ]
        with self._transaction() as con:
            if refund:
                original = con.execute(
                    "SELECT amount, kind, ts, detail FROM mk_charges WHERE charge_id = ?",
                    (dispute["charge_id"],),
                ).fetchone()
                if original[1] == "subscription":
                    self._shorten(con, dispute, int(original[2]), json.loads(original[3]), now)
                self._charge(
                    con,
                    self._row(dispute["listing_id"]),
                    dispute["buyer_id"],
                    "refund",
                    -float(original[0]),
                    {"dispute_id": dispute["dispute_id"]},
                    refund_of=dispute["charge_id"],
                )
            con.execute(
                "UPDATE mk_disputes SET status = ?, updated_at = ?, history = ?"
                " WHERE dispute_id = ?",
                (status, now, json.dumps(history), dispute["dispute_id"]),
            )
        return self._dispute(dispute["dispute_id"])

    @staticmethod
    def _shorten(
        con: sqlite3.Connection,
        dispute: dict[str, Any],
        charged_at: int,
        period: dict[str, Any],
        now: int,
    ) -> None:
        """Takes what is left of a refunded period off the buyer's access. Later periods follow
        without a gap, so all of them end earlier by that much."""
        left = int(period["period_end"]) - max(int(period["period_start"]), now)
        con.execute(
            "UPDATE mk_entitlements SET active_until = active_until - ? WHERE listing_id = ?"
            " AND buyer_id = ? AND active_until > ? AND created_at <= ?",
            (max(left, 0), dispute["listing_id"], dispute["buyer_id"], now, charged_at),
        )

    def respond(self, who: Principal, dispute_id: str, body: RespondIn) -> dict[str, Any]:
        dispute = self._dispute(dispute_id)
        if dispute["creator_id"] != who.user_id:
            raise ForbiddenError("only the creator responds to a dispute")
        if dispute["status"] != "open":
            raise MarketplaceError(f"the dispute is {dispute['status']}")
        refund = body.action == "refund"
        return self._transition(
            dispute, who, body.action, "refunded" if refund else "rejected", body.note, refund
        )

    def escalate(self, who: Principal, dispute_id: str, body: NoteIn) -> dict[str, Any]:
        dispute = self._dispute(dispute_id)
        if dispute["buyer_id"] != who.user_id:
            raise ForbiddenError("only the buyer escalates a dispute")
        if dispute["status"] != "rejected":
            raise MarketplaceError("only a rejected dispute can be escalated")
        return self._transition(dispute, who, "escalate", "escalated", body.note, False)

    def resolve(self, who: Principal, dispute_id: str, body: ResolveIn) -> dict[str, Any]:
        dispute = self._dispute(dispute_id)
        if not who.admin:
            raise ForbiddenError("the administrator resolves escalated disputes")
        if dispute["status"] not in ("open", "escalated"):
            raise MarketplaceError(f"the dispute is {dispute['status']}")
        refund = body.outcome == "refund"
        return self._transition(
            dispute, who, "resolve", "refunded" if refund else "denied", body.note, refund
        )

    # -- the strategy's own orders -----------------------------------------------------------------

    def _audited(self, listing_id: str) -> dict[str, Any]:
        """The series that a listing was audited on."""
        rows = self._read("SELECT envelope FROM mk_badges WHERE listing_id = ?", (listing_id,))
        badge: dict[str, Any] = json.loads(json.loads(rows[0][0])["payload"])
        data: dict[str, Any] = badge["data"]
        return data

    async def _signals(self, listing_id: str, ts: int) -> Signals:
        """What a strategy did on the server's bars, read again when they end before ``ts``."""
        now = self.engine.clock()
        if listing_id in self._held:
            again_at, held = self._held[listing_id]
            if held.settled(ts) or now < again_at:
                return held
        data = self._audited(listing_id)
        limits = {"fuel_total": self.settings.max_fuel // 100}

        def read() -> Signals:
            series = (data["symbol"], data["venue"], data["timeframe"])
            bars = self._audit_bars(*series, MIN_TS_MS, MAX_TS_MS)
            return read_signals(self.module(listing_id), bars, data["timeframe"], now, limits)

        try:
            signals = await self._checks.run(None, read)
        except Exception:
            log.exception("the signals of listing %s could not be read", listing_id)
            signals = NO_SIGNALS
        self._held.pop(listing_id, None)
        if len(self._held) >= MAX_HELD_SIGNALS:
            del self._held[next(iter(self._held))]
        took = self.engine.clock() - now
        self._held[listing_id] = (now + took + max(REREAD_MS, 10 * took), signals)
        return signals

    async def signalled(self, listing_id: str, leader: ManagedBracket) -> Verdict:
        """Whether a leader's bracket is the listed strategy's own order."""
        order = leader.order
        signals = await self._signals(listing_id, order.created_at)
        bar = signals.opened(order.side, order.created_at)
        since = order.created_at if bar is None else min(bar - SKEW_MS, order.created_at)
        sent = self.engine.store.brackets(order.account_id, limit=None, created_from=since)
        same = [b for b in sent if b.strategy_hash == leader.strategy_hash]
        return judge(signals, self._audited(listing_id)["symbol"], same)[leader.order_id]

    # -- graduation pipeline -----------------------------------------------------------------------

    async def paper_record(self, listing_id: str) -> dict[str, Any]:
        """How a strategy did on simulated venues, from the brackets of the leader's account that
        it signalled itself."""
        row = self._row(listing_id)
        if row[2] != "strategy":
            raise MarketplaceError("only strategies have a paper record")
        sent = [
            self.engine.get(b.order_id) if self.engine.is_active(b.order_id) else b
            for b in self.engine.store.brackets(account_id=row[8], limit=None)
            if b.strategy_hash == row[5]
            and (v := self.engine.venues.get(b.order.venue)) is not None
            and v.simulated
        ]
        verdicts: dict[str, Verdict] = {}
        if sent:
            signals = await self._signals(listing_id, max(b.order.created_at for b in sent))
            verdicts = judge(signals, self._audited(listing_id)["symbol"], sent)
        filled = [b for b in sent if b.progress.entry_filled > 0]
        own = [b for b in filled if verdicts[b.order_id].reason is None]
        own.sort(key=lambda b: (not b.terminal, b.updated_at))
        start = int(row[10])
        points = [{"ts": start, "equity": 100.0, "pnl": 0.0}]
        net = drawdown = 0.0
        peak = equity = 100.0
        ended = start
        for b in own:
            pnl = b.progress.realized_pnl + b.unrealized_pnl  # net of fees
            traded = abs(b.progress.entry_notional)
            net += pnl
            equity *= 1.0 + max(-1.0, pnl / traded) if traded > 0 else 1.0
            peak = max(peak, equity)
            drawdown = max(drawdown, 1.0 - equity / peak)
            if b.terminal:
                ended = max(ended, b.updated_at)
            ts = max(b.updated_at, int(points[-1]["ts"]) + 1)
            points.append({"ts": ts, "equity": equity, "pnl": equity - 100.0})
        closed = sum(b.terminal for b in own)
        return {
            "trades": closed,
            "open": len(own) - closed,
            "left_out": len(filled) - len(own),
            "net_pnl": net,
            "total_return": equity / 100.0 - 1.0,
            "max_drawdown": drawdown,
            "days": (ended - start) / DAY_MS,
            "track_record": social.track_record(points) if len(own) > 1 and equity > 0 else None,
        }

    async def promote(self, who: Principal, listing_id: str) -> dict[str, Any]:
        """``validated`` → ``live``: the paper record must be long and sound enough, and a
        fresh six-check run on the server must pass (it also opens the graduation lock)."""
        row = self._creator_or_admin(who, listing_id)
        if row[2] != "strategy":
            raise MarketplaceError("only strategies trade live")
        paper = await self.paper_record(listing_id)
        # From here to the graduation nothing else runs, so a suspension comes before or during it.
        stage = self.stage(listing_id)
        if stage != "validated":
            raise MarketplaceError(f"the listing is {stage}; it must be validated first")
        if not who.admin and self._graduation().revoked_by_the_administrator(row[5]):
            raise MarketplaceError("the administrator suspended this strategy and may promote it")
        s = self.settings
        problems = []
        if paper["trades"] < s.min_paper_trades:
            problems.append(f"{paper['trades']} paper trades (needs {s.min_paper_trades})")
        if paper["days"] < s.min_paper_days:
            problems.append(f"{paper['days']:.1f} paper days (needs {s.min_paper_days:g})")
        if paper["max_drawdown"] > s.max_paper_drawdown:
            problems.append(
                f"paper drawdown {paper['max_drawdown']:.1%} (limit {s.max_paper_drawdown:.0%})"
            )
        if paper["net_pnl"] <= 0 or paper["total_return"] <= 0:
            problems.append("the paper record is not profitable")
        if problems:
            raise MarketplaceError("not ready for live trading: " + "; ".join(problems))
        data = self._audited(listing_id)
        series = (data["symbol"], data["venue"], data["timeframe"])
        record = await self._graduation().graduate_module(
            self.module(listing_id),
            lambda: self._audit_bars(*series, MIN_TS_MS, MAX_TS_MS),
            symbol=data["symbol"],
            venue=data["venue"],
            timeframe=data["timeframe"],
            now=self.engine.clock(),
            submitted_by=row[1],
            owner=owner_of(who),
            limits=self._limits(),
        )
        if record.status != "PASSED":
            raise MarketplaceError(
                f"the fresh six-check run failed {', '.join(record.failed)}; the listing stays"
                " validated"
            )
        with self._transaction() as con:
            self._stage(
                con,
                listing_id,
                "live",
                self.engine.clock(),
                "paper record and a fresh six-check run passed",
                {
                    "paper_trades": paper["trades"],
                    "paper_days": paper["days"],
                    "paper_net_pnl": paper["net_pnl"],
                    "graduation_created_at": record.created_at,
                },
            )
        return self.listing(listing_id)

    def suspend(self, who: Principal, listing_id: str, note: str) -> dict[str, Any]:
        """Takes a listing out of live trading and closes the graduation lock of its module; a
        creator leaves the lock open while another creator's listing of the module is live."""
        row = self._creator_or_admin(who, listing_id)
        now = self.engine.clock()
        with self._transaction() as con:
            self._stage(con, listing_id, "suspended", now, note or "suspended", {"by": who.user_id})
        graduation = self.engine.graduation
        if graduation is not None and (who.admin or not self._live_elsewhere(row)):
            graduation.revoke(row[5], now, by=who.user_id, name=json.loads(row[6])["name"])
        return self.listing(listing_id)

    def _live_elsewhere(self, row: tuple[Any, ...]) -> bool:
        """Whether another creator's listing of the same module trades live."""
        others = self._read(
            "SELECT listing_id FROM mk_listings WHERE module_hash = ? AND creator_id != ?"
            " AND status = 'listed'",
            (row[5], row[1]),
        )
        return any(self.stage(listing_id) == "live" for (listing_id,) in others)

    # -- routes ------------------------------------------------------------------------------------

    def routes(self, router: APIRouter) -> None:
        market = self

        @contextmanager
        def refusals() -> Iterator[None]:
            try:
                yield
            except MarketplaceError as e:
                raise HTTPException(422, str(e)) from None
            except ForbiddenError as e:
                raise HTTPException(403, str(e)) from None
            except KeyError as e:
                raise HTTPException(404, f"unknown {e.args[0]}") from None

        def guard(call: Callable[[], Any]) -> Any:
            with refusals():
                return call()

        @router.post("/v1/marketplace/listings", status_code=201)
        async def create(body: ListingIn, who: Caller) -> dict[str, Any]:
            """Lists a module after its audit (the module itself is never returned)."""
            made: dict[str, Any] = await market.workers.run(
                owner_of(who), lambda: guard(lambda: market.create(who, body))
            )
            return made

        @router.get("/v1/marketplace/listings")
        async def listings(
            kind: Kind | None = None,
            limit: Annotated[int, Query(ge=1, le=500)] = 200,
            offset: Annotated[int, Query(ge=0)] = 0,
        ) -> list[dict[str, Any]]:
            return market.listings(kind, limit, offset)

        @router.get("/v1/marketplace/listings/{listing_id}")
        async def listing(listing_id: str) -> dict[str, Any]:
            result: dict[str, Any] = guard(lambda: market.listing(listing_id))
            return result

        @router.post("/v1/marketplace/listings/{listing_id}/delist")
        async def delist(listing_id: str, who: Caller) -> dict[str, Any]:
            result: dict[str, Any] = guard(lambda: market.delist(who, listing_id))
            return result

        @router.post("/v1/marketplace/listings/{listing_id}/subscribe", status_code=201)
        async def subscribe(listing_id: str, who: Caller) -> dict[str, Any]:
            result: dict[str, Any] = guard(lambda: market.subscribe(who, listing_id))
            return result

        @router.post("/v1/marketplace/listings/{listing_id}/unsubscribe", status_code=204)
        async def unsubscribe(listing_id: str, who: Caller) -> None:
            guard(lambda: market.unsubscribe(who, listing_id))

        @router.post("/v1/marketplace/listings/{listing_id}/run")
        async def run(listing_id: str, body: RunIn, who: Caller) -> dict[str, Any]:
            """Runs the module on the server's bars: outputs or a backtest, never the code."""
            result: dict[str, Any] = await market.workers.run(
                owner_of(who), lambda: guard(lambda: market.run(who, listing_id, body))
            )
            return result

        @router.post("/v1/marketplace/listings/{listing_id}/settle")
        async def settle(listing_id: str, who: Caller) -> list[dict[str, Any]]:
            result: list[dict[str, Any]] = guard(lambda: market.settle(who, listing_id))
            return result

        @router.get("/v1/marketplace/listings/{listing_id}/stages")
        async def stages(listing_id: str) -> list[dict[str, Any]]:
            result: list[dict[str, Any]] = guard(lambda: market.stages(listing_id))
            return result

        @router.get("/v1/marketplace/listings/{listing_id}/paper")
        async def paper(listing_id: str) -> dict[str, Any]:
            with refusals():
                return await market.paper_record(listing_id)

        @router.post("/v1/marketplace/listings/{listing_id}/promote")
        async def promote(listing_id: str, who: Caller) -> dict[str, Any]:
            with refusals():
                return await market.promote(who, listing_id)

        @router.post("/v1/marketplace/listings/{listing_id}/suspend")
        async def suspend(listing_id: str, body: NoteIn, who: Caller) -> dict[str, Any]:
            result: dict[str, Any] = guard(lambda: market.suspend(who, listing_id, body.note))
            return result

        @router.get("/v1/marketplace/entitlements")
        async def entitlements(who: Caller) -> list[dict[str, Any]]:
            return market.entitlements(who)

        @router.get("/v1/marketplace/charges")
        async def charges(who: Caller) -> list[dict[str, Any]]:
            return market.charges(who)

        @router.post("/v1/marketplace/charges/{charge_id}/dispute", status_code=201)
        async def dispute(charge_id: str, body: DisputeIn, who: Caller) -> dict[str, Any]:
            result: dict[str, Any] = guard(lambda: market.open_dispute(who, charge_id, body))
            return result

        @router.get("/v1/marketplace/disputes")
        async def disputes(who: Caller) -> list[dict[str, Any]]:
            return market.disputes(who)

        @router.post("/v1/marketplace/disputes/{dispute_id}/respond")
        async def respond(dispute_id: str, body: RespondIn, who: Caller) -> dict[str, Any]:
            result: dict[str, Any] = guard(lambda: market.respond(who, dispute_id, body))
            return result

        @router.post("/v1/marketplace/disputes/{dispute_id}/escalate")
        async def escalate(dispute_id: str, body: NoteIn, who: Caller) -> dict[str, Any]:
            result: dict[str, Any] = guard(lambda: market.escalate(who, dispute_id, body))
            return result

        @router.post("/v1/marketplace/disputes/{dispute_id}/resolve")
        async def resolve(dispute_id: str, body: ResolveIn, who: Caller) -> dict[str, Any]:
            result: dict[str, Any] = guard(lambda: market.resolve(who, dispute_id, body))
            return result

        @router.get("/v1/marketplace/limits")
        async def limits() -> dict[str, Any]:
            """What a creator's module must fit in (ABI v1, ``crates/creator-modules/sdk``)."""
            return {
                "abi": 1,
                "imports": "none allowed",
                "max_module_bytes": MAX_MODULE_BYTES,
                "max_memory_bytes": 64 << 20,
                "fuel_per_bar": 2_000_000,
                "fuel_fixed": 50_000_000,
            }
