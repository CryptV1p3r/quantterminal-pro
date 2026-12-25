"""The graduation lock: a strategy may route live orders only after passing the six checks.

A bracket that carries a ``strategy_hash`` (the SHA-256 of a canonical strategy specification,
see :func:`quantterminal.quant.strategy_hash`) is refused on every non-simulated venue unless the
latest graduation of that hash on the bracket's market passed and has not expired. The OMS never
takes a report on trust: :meth:`GraduationLock.graduate` recomputes the whole validation itself,
in the Rust core through PyO3, with gate thresholds and costs from the server configuration and an
annualization derived from the bars (so neither can be loosened by the caller). Every graduation,
passing or failing, is stored with its full report and a fingerprint of the bars it ran on; the
latest one that counts for the account decides, so a failing re-validation (or a revocation)
closes the lock again.

**Which market.** A validation says something about the market whose bars it ran on, so it counts
for that market only, however the venue writes its name (:mod:`quantterminal_oms.markets`). A
strategy that trades several is validated on each. Bars without a symbol open no market, and a
revocation closes all of them.

**Whose validation counts.** A user's own counts for that user's accounts only, so nobody opens
or closes the lock for someone else. The administrator's counts for every account, and so does
that of a marketplace module, which the server runs on its own bars and followers trade. A
revocation closes the lock for everyone, and only a validation of the administrator, or of the
marketplace for a module, opens it again.

A specification is its author's work: the administrator reads every record, a user only those
that count for its accounts, and of the administrator's run only the outcome
(:meth:`GraduationRecord.seen_by`). Of each user the newest ``MAX_USER_RECORDS`` are kept.

Brackets without a ``strategy_hash`` are discretionary orders and pass, except on accounts the
configuration lists in ``require_strategy_accounts``, where every live bracket must come from a
graduated strategy.
"""

from __future__ import annotations

import hashlib
import json
import sqlite3
import struct
import threading
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

import pyarrow as pa
from pydantic import BaseModel, ConfigDict

from quantterminal import quant, sandbox

from .identity import ADMIN_ID, Principal
from .markets import same_market
from .workers import Workers

YEAR_MS = 365.25 * 86_400_000
DAY_MS = 86_400_000
MAX_USER_RECORDS = 100
"""A record holds a report of up to about a megabyte."""

type Bars = pa.Table | Callable[[], pa.Table]
"""Bars, or how to get them: called on the worker thread that validates."""

_AUTHOR = "json_extract(record, '$.submitted_by')"
_MODULE = "json_extract(record, '$.module_hash')"
_SYMBOL = "json_extract(record, '$.data.symbol')"
_FOR_EVERYONE = f"(status = 'REVOKED' OR {_MODULE} IS NOT NULL OR {_AUTHOR} = '{ADMIN_ID}')"
_COUNTS = f"({_FOR_EVERYONE} OR {_AUTHOR} IS ?)"
"""Whether a record counts for the accounts of a user (NULL: the accounts of no user, which are
the administrator's; a record from before its author was kept counts for them only)."""
_IN_FORCE = f"""strategy_hash = ? AND status = 'REVOKED' AND seq > (
    SELECT COALESCE(MAX(seq), 0) FROM graduations
    WHERE strategy_hash = ? AND status = 'PASSED' AND {_FOR_EVERYONE})"""
"""The revocations that no passing validation for everyone came after."""
_SCHEMA = f"""
CREATE TABLE IF NOT EXISTS graduations (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    strategy_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    status TEXT NOT NULL,
    record TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS graduations_hash ON graduations (strategy_hash, seq);
DROP INDEX IF EXISTS graduations_who;
CREATE INDEX IF NOT EXISTS graduations_deciding
    ON graduations (strategy_hash, seq, status, {_AUTHOR}, {_MODULE}, {_SYMBOL});
CREATE INDEX IF NOT EXISTS graduations_author ON graduations ({_AUTHOR}, seq);
"""


class StrategyNotGraduatedError(Exception):
    """A live bracket names a strategy without a current passing graduation."""


class GraduationInputError(ValueError):
    """The graduation request cannot be validated (bad specification, too few bars, ...)."""


class DataProvenance(BaseModel):
    """What the validation ran on."""

    model_config = ConfigDict(extra="forbid")

    source: Literal["lake", "inline"]
    symbol: str | None
    venue: str | None
    timeframe: str | None
    bars: int
    first_ts: int
    last_ts: int
    periods_per_year: float
    sha256: str
    """SHA-256 over the bar columns (ts_open, open, high, low, close, volume) as little-endian
    int64 / float64 bytes: two graduations on the same bars carry the same fingerprint."""


class GraduationRecord(BaseModel):
    """One graduation attempt (or a revocation)."""

    model_config = ConfigDict(extra="forbid")

    strategy_hash: str
    strategy_name: str
    status: Literal["PASSED", "FAILED", "REVOKED"]
    failed: list[str]
    created_at: int
    expires_at: int | None
    data: DataProvenance | None
    spec: dict[str, Any] | None
    report: dict[str, Any] | None
    module_hash: str | None = None
    """Set for a marketplace strategy module (its SHA-256 is the strategy hash)."""
    submitted_by: str | None = None
    """Whose strategy it is: the user who submitted the specification, or the creator of the
    module. ``None`` for revocations and for records from before this field."""
    revoked_by: str | None = None
    """Who revoked the strategy (``None`` on revocations from before this field)."""

    def summary(self) -> dict[str, Any]:
        """The record without the specification and report."""
        return self.model_dump(exclude={"spec", "report"})

    def seen_by(self, who: Principal) -> GraduationRecord:
        """The record as ``who`` may read it: whole for its author and the administrator,
        otherwise without what it says about the author's strategy and data."""
        if who.admin or self.submitted_by == who.user_id:
            return self
        return self.model_copy(
            update={"data": None, "spec": None, "report": None, "submitted_by": None}
        )


@dataclass(frozen=True)
class GraduationSettings:
    """The ``[graduation]`` table of the server configuration."""

    validation: Mapping[str, Any] = field(default_factory=dict)
    """Validation settings (``crates/quant-core`` defaults where omitted): gates, trial count,
    Monte Carlo paths. ``backtest.periods_per_year`` is always derived from the bars."""
    costs: Mapping[str, Mapping[str, Any]] = field(default_factory=dict)
    """Fill costs by data venue (``"*"`` for every other venue)."""
    min_bars: int = 250
    max_bars: int = 100_000
    max_age_days: float | None = 90.0
    allow_inline_bars: bool = True
    """Accept bars in the administrator's requests (a local workstation). Set ``false`` to
    validate only on the server's own lake, as users always do."""
    lake: Path | None = None
    require_strategy_accounts: frozenset[str] = frozenset()

    def costs_for(self, venue: str | None) -> Mapping[str, Any] | None:
        if venue is not None and venue in self.costs:
            return self.costs[venue]
        return self.costs.get("*")


def fingerprint(bars: pa.Table) -> str:
    """SHA-256 of the bar columns (see :attr:`DataProvenance.sha256`)."""
    digest = hashlib.sha256()
    ts = _epoch_ms(bars)
    digest.update(struct.pack(f"<{len(ts)}q", *ts))
    for name in ("open", "high", "low", "close", "volume"):
        values = bars.column(name).to_pylist()
        digest.update(struct.pack(f"<{len(values)}d", *values))
    return digest.hexdigest()


def _epoch_ms(bars: pa.Table) -> list[int]:
    ts = bars.column("ts_open")
    if pa.types.is_timestamp(ts.type):
        ts = ts.cast(pa.timestamp("ms", tz=ts.type.tz)).cast(pa.int64())
    values: list[int] = ts.to_pylist()
    return values


def periods_per_year(ts: list[int]) -> float:
    """Bars per year observed in the data: the market's own calendar (365 daily bars a year for
    crypto, about 252 for equities, sessions for futures) without trusting the caller."""
    if len(ts) < 2 or ts[-1] <= ts[0]:
        raise GraduationInputError("bars must span a positive time range")
    return (len(ts) - 1) / ((ts[-1] - ts[0]) / YEAR_MS)


def inline_bars(columns: Mapping[str, list[float] | list[int]]) -> pa.Table:
    """Bars given in a request: ``ts_open`` (epoch ms) and float ``open`` … ``volume``."""
    missing = [n for n in ("ts_open", "open", "high", "low", "close", "volume") if n not in columns]
    if missing:
        raise GraduationInputError(f"inline bars miss {', '.join(missing)}")
    try:
        return pa.table(
            {
                "ts_open": pa.array(columns["ts_open"], type=pa.int64()),
                **{
                    name: pa.array(columns[name], type=pa.float64())
                    for name in ("open", "high", "low", "close", "volume")
                },
            }
        )
    except (pa.ArrowInvalid, pa.ArrowTypeError) as e:
        raise GraduationInputError(f"inline bars: {e}") from e


class GraduationLock:
    """Graduation records in the OMS database, and the check the engine runs on submission."""

    def __init__(
        self,
        path: str | Path,
        settings: GraduationSettings | None = None,
        *,
        owner_of: Callable[[str], str | None] = lambda _: None,
    ) -> None:
        self.settings = settings or GraduationSettings()
        self.owner_of = owner_of
        """The user an account belongs to (:meth:`~quantterminal_oms.identity.Identity.owner_of`),
        ``None`` for the administrator's."""
        self.workers = Workers()
        """Where validations run (and the marketplace's audits and runs)."""
        self._lock = threading.Lock()
        self._con = sqlite3.connect(str(path), isolation_level=None, check_same_thread=False)
        self._con.execute("PRAGMA busy_timeout=5000")
        with self._transaction() as con:
            for statement in _SCHEMA.split(";"):
                if statement.strip():
                    con.execute(statement)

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

    # -- records ----------------------------------------------------------------------------------

    def _save(self, record: GraduationRecord, since: int | None = None) -> GraduationRecord:
        """Stores ``record``; the outcome of a validation only if nobody revoked the strategy
        after record ``since``, the last one when the validation started."""
        with self._transaction() as con:
            if since is not None and (
                con.execute(
                    "SELECT 1 FROM graduations"
                    " WHERE strategy_hash = ? AND status = 'REVOKED' AND seq > ?",
                    (record.strategy_hash, since),
                ).fetchone()
            ):
                raise GraduationInputError(
                    f"strategy {record.strategy_hash[:12]} was revoked while the checks ran"
                )
            con.execute(
                "INSERT INTO graduations (strategy_hash, created_at, status, record)"
                " VALUES (?, ?, ?, ?)",
                (
                    record.strategy_hash,
                    record.created_at,
                    record.status,
                    record.model_dump_json(),
                ),
            )
            if record.submitted_by not in (None, ADMIN_ID) and record.module_hash is None:
                con.execute(
                    "DELETE FROM graduations WHERE seq IN (SELECT seq FROM graduations"
                    f" WHERE {_AUTHOR} = ? AND {_MODULE} IS NULL ORDER BY seq DESC"
                    " LIMIT -1 OFFSET ?)",
                    (record.submitted_by, MAX_USER_RECORDS),
                )
        return record

    async def _validated(
        self, owner: str | None, job: Callable[[], GraduationRecord]
    ) -> GraduationRecord:
        """Runs a validation on a worker thread and records its outcome."""
        with self._lock:
            since = self._con.execute("SELECT COALESCE(MAX(seq), 0) FROM graduations").fetchone()[0]
        return self._save(await self.workers.run(owner, job), since)

    def _records(self, where: str, *params: Any) -> list[GraduationRecord]:
        """Records, newest first."""
        with self._lock:
            rows = self._con.execute(
                f"SELECT record FROM graduations WHERE {where} ORDER BY seq DESC", params
            ).fetchall()
        return [GraduationRecord.model_validate_json(r[0]) for r in rows]

    def history(self, strategy_hash: str) -> list[GraduationRecord]:
        """Every record of ``strategy_hash``, newest first."""
        return self._records("strategy_hash = ?", strategy_hash)

    def history_for(self, strategy_hash: str, user_id: str) -> list[GraduationRecord]:
        """The records of ``strategy_hash`` that count for the accounts of ``user_id``."""
        return self._records(f"strategy_hash = ? AND {_COUNTS}", strategy_hash, user_id)

    def deciding(
        self, strategy_hash: str, user_id: str | None, symbol: str | None = None
    ) -> GraduationRecord | None:
        """The record that decides the lock for the accounts of ``user_id`` (``None``: the
        administrator's) on the market of ``symbol`` (``None``: any): the newest that counts for
        them, or the revocation in force."""
        newest = f"SELECT seq, status, {_SYMBOL} FROM graduations WHERE {{}} ORDER BY seq DESC"
        with self._lock:
            row = self._con.execute(
                newest.format(_IN_FORCE), (strategy_hash, strategy_hash)
            ).fetchone()
            if row is None:
                counts = newest.format(f"strategy_hash = ? AND {_COUNTS}")
                for found in self._con.execute(counts, (strategy_hash, user_id)):
                    # A pass on bars that name no market opens none; a failure closes each.
                    unnamed = found[2] is None and found[1] != "PASSED"
                    if symbol is None or unnamed or same_market(found[2] or "", symbol):
                        row = found
                        break
        return None if row is None else self._records("seq = ?", row[0])[0]

    def current(self, user_id: str | None = None) -> list[GraduationRecord]:
        """The deciding record of every strategy that ``user_id`` submitted, newest first. For
        the administrator (``None``) every strategy, with the newest record where none counts for
        the administrator's own accounts."""
        with self._lock:
            hashes = self._con.execute(
                "SELECT strategy_hash FROM graduations"
                f" WHERE ? IS NULL OR {_AUTHOR} = ? GROUP BY strategy_hash ORDER BY MAX(seq) DESC",
                (user_id, user_id),
            ).fetchall()
        return [self.deciding(h, user_id) or self.history(h)[0] for (h,) in hashes]

    def submitted(self, user_id: str) -> set[str]:
        """The strategies of which ``user_id`` has a record."""
        with self._lock:
            rows = self._con.execute(
                "SELECT DISTINCT strategy_hash FROM graduations"
                " WHERE json_extract(record, '$.submitted_by') = ?",
                (user_id,),
            ).fetchall()
        return {str(r[0]) for r in rows}

    def revoke(
        self, strategy_hash: str, now: int, *, by: str, name: str | None = None
    ) -> GraduationRecord:
        """Closes the lock for ``strategy_hash``, for everyone, until it passes a validation of
        the administrator (or, for a module, of the marketplace). A strategy without a record
        needs its ``name``."""
        history = self.history(strategy_hash)
        if history:
            name = history[0].strategy_name
        elif name is None:
            raise KeyError(strategy_hash)
        return self._save(
            GraduationRecord(
                strategy_hash=strategy_hash,
                strategy_name=name,
                status="REVOKED",
                failed=[],
                created_at=now,
                expires_at=None,
                data=None,
                spec=None,
                report=None,
                revoked_by=by,
            )
        )

    def revoked_by_the_administrator(self, strategy_hash: str) -> bool:
        """Whether a revocation of the administrator (or one from before its author was kept)
        is in force."""
        revocations = self._records(_IN_FORCE, strategy_hash, strategy_hash)
        return any(r.revoked_by in (None, ADMIN_ID) for r in revocations)

    # -- validation -------------------------------------------------------------------------------

    def validation_config(self, ppy: float, venue: str | None) -> dict[str, Any]:
        """The server's validation settings for bars of ``venue`` with ``ppy`` bars a year."""
        config: dict[str, Any] = json.loads(json.dumps(dict(self.settings.validation)))
        backtest = dict(config.get("backtest", {}))
        backtest["periods_per_year"] = ppy
        costs = self.settings.costs_for(venue)
        if costs is not None:
            backtest["costs"] = dict(costs)
        config["backtest"] = backtest
        return config

    def lake_bars(
        self, symbol: str, venue: str, timeframe: str, start_ms: int, end_ms: int
    ) -> pa.Table:
        """Bars of one series from the server's lake, at most ``max_bars``."""
        if self.settings.lake is None:
            raise GraduationInputError("the server has no [graduation] lake configured")
        from .lakelock import reading

        with reading(self.settings.lake) as lake:
            found = lake.count(
                "NormalizedBar",
                symbols=[symbol],
                venues=[venue],
                start_ms=start_ms,
                end_ms=end_ms,
                where="timeframe = ?",
                params=[timeframe],
            )
            if found == 0:
                raise GraduationInputError(
                    f"the server's lake has no {timeframe} bars of {symbol} on {venue} in that"
                    " range"
                )
            if found > self.settings.max_bars:
                raise GraduationInputError(
                    f"{self._too_many(found)}: give a shorter range (`start_ms`, `end_ms`)"
                )
            return lake.bars(symbol, venue, timeframe, start_ms, end_ms)

    def _too_many(self, bars: int) -> str:
        return f"{bars} bars; graduation takes at most {self.settings.max_bars}"

    def _record(
        self,
        strategy_hash: str,
        validate: Callable[[pa.Table, dict[str, Any]], dict[str, Any]],
        source_bars: Bars,
        source: Literal["lake", "inline"],
        series: tuple[str | None, str | None, str | None],
        now: int,
        **about: Any,
    ) -> GraduationRecord:
        """Runs a validation on this thread, which the caller takes from the workers: reading,
        hashing and checking many bars would hold up every order."""
        symbol, venue, timeframe = series
        bars = source_bars() if callable(source_bars) else source_bars
        if bars.num_rows < self.settings.min_bars:
            raise GraduationInputError(
                f"{bars.num_rows} bars; graduation needs at least {self.settings.min_bars}"
            )
        if bars.num_rows > self.settings.max_bars:
            raise GraduationInputError(self._too_many(bars.num_rows))
        ts = _epoch_ms(bars)
        ppy = periods_per_year(ts)
        try:
            report = validate(bars, self.validation_config(ppy, venue))
        except ValueError as e:
            raise GraduationInputError(str(e)) from e
        if report["strategy_hash"] != strategy_hash:
            raise RuntimeError("the validation report names another strategy")
        max_age = self.settings.max_age_days
        return GraduationRecord(
            strategy_hash=strategy_hash,
            strategy_name=str(report["strategy_name"]),
            status="PASSED" if report["passed"] else "FAILED",
            failed=list(report["failed"]),
            created_at=now,
            expires_at=None if max_age is None else now + int(max_age * DAY_MS),
            data=DataProvenance(
                source=source,
                symbol=symbol,
                venue=venue,
                timeframe=timeframe,
                bars=bars.num_rows,
                first_ts=ts[0],
                last_ts=ts[-1],
                periods_per_year=ppy,
                sha256=fingerprint(bars),
            ),
            report=report,
            **about,
        )

    async def graduate(
        self,
        spec: Mapping[str, Any],
        bars: Bars,
        *,
        source: Literal["lake", "inline"],
        symbol: str | None,
        venue: str | None,
        timeframe: str | None,
        now: int,
        submitted_by: str | None = None,
        owner: str | None = None,
    ) -> GraduationRecord:
        """Validates ``spec`` on ``bars`` and records the outcome. ``owner`` is the user who has
        one job at a time (:class:`~quantterminal_oms.workers.Workers`)."""
        if source == "inline" and not self.settings.allow_inline_bars:
            raise GraduationInputError(
                "this server validates only on its own lake (allow_inline_bars = false)"
            )

        def job() -> GraduationRecord:
            try:
                info = quant.strategy_info(spec)
            except ValueError as e:
                raise GraduationInputError(str(e)) from e
            return self._record(
                info["strategy_hash"],
                lambda table, config: quant.validate(spec, table, config),
                bars,
                source,
                (symbol, venue, timeframe),
                now,
                spec=json.loads(info["canonical"]),
                submitted_by=submitted_by,
            )

        return await self._validated(owner, job)

    async def graduate_module(
        self,
        module: bytes,
        bars: Bars,
        *,
        symbol: str | None,
        venue: str | None,
        timeframe: str | None,
        now: int,
        submitted_by: str | None = None,
        owner: str | None = None,
        limits: Mapping[str, Any] | None = None,
    ) -> GraduationRecord:
        """Validates a marketplace strategy module in the WebAssembly sandbox (the same six
        checks, gates and costs as a specification, within the sandbox ``limits``) and records
        the outcome."""

        def job() -> GraduationRecord:
            try:
                info = sandbox.inspect(module)
            except ValueError as e:
                raise GraduationInputError(str(e)) from e
            if info["manifest"]["kind"] != "strategy":
                raise GraduationInputError("only strategy modules graduate")
            return self._record(
                info["module_hash"],
                lambda table, config: sandbox.validate(module, table, config, limits),
                bars,
                "lake",
                (symbol, venue, timeframe),
                now,
                spec=None,
                module_hash=info["module_hash"],
                submitted_by=submitted_by,
            )

        return await self._validated(owner, job)

    # -- the lock ---------------------------------------------------------------------------------

    def require(
        self, strategy_hash: str | None, account_id: str, symbol: str, *, simulated: bool, now: int
    ) -> None:
        """Raises :class:`StrategyNotGraduatedError` unless the bracket may go out."""
        if simulated:
            return
        if strategy_hash is None:
            if account_id in self.settings.require_strategy_accounts:
                raise StrategyNotGraduatedError(
                    f"account {account_id} trades only graduated strategies: give a strategy_hash"
                )
            return
        record = self.deciding(strategy_hash, self.owner_of(account_id), symbol)
        if record is None:
            raise StrategyNotGraduatedError(
                f"strategy {strategy_hash[:12]} has not been validated on {symbol} for this"
                " account; run the six checks on bars of that market"
                " (POST /v1/strategies/graduations) before trading it live"
            )
        if record.status == "REVOKED":
            raise StrategyNotGraduatedError(f"strategy {strategy_hash[:12]} was revoked")
        if record.status == "FAILED":
            raise StrategyNotGraduatedError(
                f"strategy {strategy_hash[:12]} failed {', '.join(record.failed)}"
            )
        if record.expires_at is not None and now >= record.expires_at:
            raise StrategyNotGraduatedError(
                f"the graduation of strategy {strategy_hash[:12]} expired; validate it again"
            )
