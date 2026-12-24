"""The graduation lock: a strategy may route live orders only after passing the six checks.

A bracket that carries a ``strategy_hash`` (the SHA-256 of a canonical strategy specification,
see :func:`quantterminal.quant.strategy_hash`) is refused on every non-simulated venue unless the
latest graduation of that hash passed and has not expired. The OMS never takes a report on
trust: :meth:`GraduationLock.graduate` recomputes the whole validation itself, in the Rust core
through PyO3, with gate thresholds and costs from the server configuration and an annualization
derived from the bars (so neither can be loosened by the caller). Every graduation, passing or
failing, is stored with its full report and a fingerprint of the bars it ran on; the latest one
decides, so a failing re-validation (or a revocation) closes the lock again.

A specification is its author's work: the administrator reads every record, a user only those of
strategies it submitted, and of someone else's run of the same strategy only the outcome
(:meth:`GraduationRecord.seen_by`).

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
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

import pyarrow as pa
from pydantic import BaseModel, ConfigDict

from quantterminal import quant, sandbox

from .identity import Principal
from .workers import Workers

YEAR_MS = 365.25 * 86_400_000
DAY_MS = 86_400_000

_SCHEMA = """
CREATE TABLE IF NOT EXISTS graduations (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    strategy_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    status TEXT NOT NULL,
    record TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS graduations_hash ON graduations (strategy_hash, seq);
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
    max_age_days: float | None = 90.0
    allow_inline_bars: bool = True
    """Accept bars in the request (a local single-user workstation). Set ``false`` to validate
    only on the server's own lake."""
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

    def __init__(self, path: str | Path, settings: GraduationSettings | None = None) -> None:
        self.settings = settings or GraduationSettings()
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

    def _save(self, record: GraduationRecord) -> GraduationRecord:
        with self._transaction() as con:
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
        return record

    def latest(self, strategy_hash: str) -> GraduationRecord | None:
        """The record that decides the lock for ``strategy_hash``."""
        with self._lock:
            row = self._con.execute(
                "SELECT record FROM graduations WHERE strategy_hash = ? ORDER BY seq DESC LIMIT 1",
                (strategy_hash,),
            ).fetchone()
        return None if row is None else GraduationRecord.model_validate_json(row[0])

    def history(self, strategy_hash: str) -> list[GraduationRecord]:
        """Every record of ``strategy_hash``, newest first."""
        with self._lock:
            rows = self._con.execute(
                "SELECT record FROM graduations WHERE strategy_hash = ? ORDER BY seq DESC",
                (strategy_hash,),
            ).fetchall()
        return [GraduationRecord.model_validate_json(r[0]) for r in rows]

    def current(self) -> list[GraduationRecord]:
        """The latest record of every strategy, newest first."""
        with self._lock:
            rows = self._con.execute(
                "SELECT record FROM graduations WHERE seq IN"
                " (SELECT MAX(seq) FROM graduations GROUP BY strategy_hash) ORDER BY seq DESC"
            ).fetchall()
        return [GraduationRecord.model_validate_json(r[0]) for r in rows]

    def submitted(self, user_id: str) -> set[str]:
        """The strategies ``user_id`` submitted at least once."""
        with self._lock:
            rows = self._con.execute(
                "SELECT DISTINCT strategy_hash FROM graduations"
                " WHERE json_extract(record, '$.submitted_by') = ?",
                (user_id,),
            ).fetchall()
        return {str(r[0]) for r in rows}

    def revoke(self, strategy_hash: str, now: int) -> GraduationRecord:
        """Closes the lock for ``strategy_hash`` until it graduates again."""
        last = self.latest(strategy_hash)
        if last is None:
            raise KeyError(strategy_hash)
        return self._save(
            GraduationRecord(
                strategy_hash=strategy_hash,
                strategy_name=last.strategy_name,
                status="REVOKED",
                failed=[],
                created_at=now,
                expires_at=None,
                data=None,
                spec=None,
                report=None,
            )
        )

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
        """Bars of one series from the server's lake."""
        if self.settings.lake is None:
            raise GraduationInputError("the server has no [graduation] lake configured")
        from .lakelock import reading

        with reading(self.settings.lake) as lake:
            return lake.bars(symbol, venue, timeframe, start_ms, end_ms)

    async def graduate(
        self,
        spec: Mapping[str, Any],
        bars: pa.Table,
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
        try:
            info = quant.strategy_info(spec)
        except ValueError as e:
            raise GraduationInputError(str(e)) from e
        if bars.num_rows < self.settings.min_bars:
            raise GraduationInputError(
                f"{bars.num_rows} bars; graduation needs at least {self.settings.min_bars}"
            )
        ts = _epoch_ms(bars)
        ppy = periods_per_year(ts)
        config = self.validation_config(ppy, venue)
        try:
            report = await self.workers.run(owner, lambda: quant.validate(spec, bars, config))
        except ValueError as e:
            raise GraduationInputError(str(e)) from e
        if report["strategy_hash"] != info["strategy_hash"]:
            raise RuntimeError("the validation report names another strategy")
        max_age = self.settings.max_age_days
        record = GraduationRecord(
            strategy_hash=info["strategy_hash"],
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
            spec=json.loads(info["canonical"]),
            report=report,
            submitted_by=submitted_by,
        )
        return self._save(record)

    async def graduate_module(
        self,
        module: bytes,
        bars: pa.Table,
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
        try:
            info = sandbox.inspect(module)
        except ValueError as e:
            raise GraduationInputError(str(e)) from e
        if info["manifest"]["kind"] != "strategy":
            raise GraduationInputError("only strategy modules graduate")
        if bars.num_rows < self.settings.min_bars:
            raise GraduationInputError(
                f"{bars.num_rows} bars; graduation needs at least {self.settings.min_bars}"
            )
        ts = _epoch_ms(bars)
        ppy = periods_per_year(ts)
        config = self.validation_config(ppy, venue)
        try:
            report = await self.workers.run(
                owner, lambda: sandbox.validate(module, bars, config, limits)
            )
        except ValueError as e:
            raise GraduationInputError(str(e)) from e
        if report["strategy_hash"] != info["module_hash"]:
            raise RuntimeError("the validation report names another module")
        max_age = self.settings.max_age_days
        record = GraduationRecord(
            strategy_hash=info["module_hash"],
            strategy_name=str(report["strategy_name"]),
            status="PASSED" if report["passed"] else "FAILED",
            failed=list(report["failed"]),
            created_at=now,
            expires_at=None if max_age is None else now + int(max_age * DAY_MS),
            data=DataProvenance(
                source="lake",
                symbol=symbol,
                venue=venue,
                timeframe=timeframe,
                bars=bars.num_rows,
                first_ts=ts[0],
                last_ts=ts[-1],
                periods_per_year=ppy,
                sha256=fingerprint(bars),
            ),
            spec=None,
            report=report,
            module_hash=info["module_hash"],
            submitted_by=submitted_by,
        )
        return self._save(record)

    # -- the lock ---------------------------------------------------------------------------------

    def require(
        self, strategy_hash: str | None, account_id: str, *, simulated: bool, now: int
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
        record = self.latest(strategy_hash)
        if record is None:
            raise StrategyNotGraduatedError(
                f"strategy {strategy_hash[:12]} has not been validated; run the six checks"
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
