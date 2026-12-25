"""Durable bracket state in SQLite (WAL mode, ``synchronous=FULL``).

Every state-machine step is one transaction: the new bracket document, the index of its venue
orders, the fill (keyed by venue trade id, so a replayed fill is refused), and a journal row with
the event and the commands it produced. The engine commits **before** it sends any command, so
after a crash the journal says exactly which orders were intended and recovery can find or
re-send them under the same client ids.
"""

from __future__ import annotations

import json
import logging
import sqlite3
import threading
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from pydantic import TypeAdapter, ValidationError

from .domain import Command, Event, OrderFilled, OrderRole, Side
from .machine import ManagedBracket

log = logging.getLogger(__name__)

SCHEMA_VERSION = 1
MARKET_MARK = "\x1f"
"""Between a trade id and its symbol in the key of a fill, see ``_stored_as``."""

_SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS brackets (
    order_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    venue TEXT NOT NULL,
    symbol TEXT NOT NULL,
    state TEXT NOT NULL,
    terminal INTEGER NOT NULL,
    doc TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS brackets_active ON brackets (terminal, venue, symbol);
CREATE INDEX IF NOT EXISTS brackets_account ON brackets (account_id, updated_at);
CREATE TABLE IF NOT EXISTS venue_orders (
    client_id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL REFERENCES brackets (order_id),
    venue TEXT NOT NULL,
    status TEXT NOT NULL,
    venue_order_id TEXT
);
CREATE INDEX IF NOT EXISTS venue_orders_bracket ON venue_orders (order_id);
CREATE TABLE IF NOT EXISTS fills (
    venue TEXT NOT NULL,
    trade_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    order_id TEXT NOT NULL REFERENCES brackets (order_id),
    qty REAL NOT NULL,
    price REAL NOT NULL,
    fee REAL NOT NULL,
    ts INTEGER NOT NULL,
    PRIMARY KEY (venue, trade_id)
);
CREATE INDEX IF NOT EXISTS fills_bracket ON fills (order_id, ts);
CREATE TABLE IF NOT EXISTS journal (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id TEXT NOT NULL REFERENCES brackets (order_id),
    ts INTEGER NOT NULL,
    event TEXT NOT NULL,
    commands TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS journal_bracket ON journal (order_id, seq);
"""

_EVENT: TypeAdapter[Event] = TypeAdapter(Event)
_COMMANDS: TypeAdapter[list[Command]] = TypeAdapter(list[Command])


def _like_prefix(prefix: str) -> str:
    """A LIKE pattern matching strings that start with ``prefix`` (escape character ``\\``)."""
    escaped = prefix.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return escaped + "%"


class DuplicateFillError(Exception):
    """The venue reported a trade the store already holds (replayed or duplicated feed)."""


class UnknownBracketError(KeyError):
    """No bracket with that order id is stored."""


@dataclass(frozen=True)
class JournalEntry:
    seq: int
    ts: int
    event: Event | None
    """``None`` for the creation entry."""
    commands: list[Command]


@dataclass(frozen=True)
class Fill:
    """One execution of a bracket's order. ``side`` is what was traded: an exit of a long sells."""

    order_id: str
    trade_id: str
    role: OrderRole
    venue: str
    symbol: str
    side: Side
    qty: float
    price: float
    fee: float
    ts: int


def _stored_as(con: sqlite3.Connection, venue: str, symbol: str, trade_id: str) -> str | None:
    """The key a new trade is stored under, ``None`` if it is stored already. Some venues number
    the trades of each market from one: a number that another market has taken gets the symbol."""
    marked = f"{trade_id}{MARKET_MARK}{symbol}"
    rows = con.execute(
        "SELECT f.trade_id, b.symbol FROM fills f JOIN brackets b ON b.order_id = f.order_id"
        " WHERE f.venue = ? AND f.trade_id IN (?, ?)",
        (venue, trade_id, marked),
    ).fetchall()
    if any(key == marked or taken_by == symbol for key, taken_by in rows):
        return None
    return marked if rows else trade_id


_ROLES: dict[str, OrderRole] = {"ENTRY": "ENTRY", "STOP": "STOP", "FLATTEN": "FLATTEN"}


def _fill(row: tuple[Any, ...]) -> Fill:
    order_id, trade_id, client_id, venue, symbol, side, qty, price, fee, ts = row
    # `<order id>.<slot>.<version>`, see VenueOrder.client_id; target slots are `TP:<leg>`.
    slot = str(client_id)[len(order_id) + 1 :].rpartition(".")[0]
    role = _ROLES.get(slot, "TAKE_PROFIT")
    entry: Side = "BUY" if side == "BUY" else "SELL"
    exit_side: Side = "SELL" if entry == "BUY" else "BUY"
    return Fill(
        order_id=str(order_id),
        trade_id=str(trade_id).removesuffix(f"{MARKET_MARK}{symbol}"),
        role=role,
        venue=str(venue),
        symbol=str(symbol),
        side=entry if role == "ENTRY" else exit_side,
        qty=float(qty),
        price=float(price),
        fee=float(fee),
        ts=int(ts),
    )


class Store:
    """One SQLite database file. Thread-safe; calls are short and serialized."""

    def __init__(self, path: str | Path) -> None:
        self.path = str(path)
        self.unreadable: list[str] = []
        """Order ids whose document could not be read: they are logged and left out of lists, so
        that one of them does not keep the OMS from managing the others."""
        self._lock = threading.Lock()
        self._con = sqlite3.connect(self.path, isolation_level=None, check_same_thread=False)
        mode = self._con.execute("PRAGMA journal_mode=WAL").fetchone()[0]
        if mode != "wal":
            raise RuntimeError(f"{self.path}: SQLite refused WAL mode ({mode})")
        self._con.execute("PRAGMA synchronous=FULL")
        self._con.execute("PRAGMA foreign_keys=ON")
        self._con.execute("PRAGMA busy_timeout=5000")
        with self._transaction() as con:
            for statement in _SCHEMA.split(";"):
                if statement.strip():
                    con.execute(statement)
            row = con.execute("SELECT value FROM meta WHERE key = 'schema_version'").fetchone()
            if row is None:
                con.execute(
                    "INSERT INTO meta (key, value) VALUES ('schema_version', ?)",
                    (str(SCHEMA_VERSION),),
                )
            elif int(row[0]) != SCHEMA_VERSION:
                raise RuntimeError(
                    f"{self.path}: schema version {row[0]}, expected {SCHEMA_VERSION}"
                )

    def close(self) -> None:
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

    # -- writes ----------------------------------------------------------------------------------

    def create(self, b: ManagedBracket, commands: Sequence[Command]) -> None:
        """Stores a new bracket and the commands that start it."""
        with self._transaction() as con:
            exists = con.execute(
                "SELECT 1 FROM brackets WHERE order_id = ?", (b.order_id,)
            ).fetchone()
            if exists:
                raise ValueError(f"bracket {b.order_id} already exists")
            con.execute(
                "INSERT INTO brackets (order_id, account_id, venue, symbol, state, terminal, doc,"
                " created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    b.order_id,
                    b.order.account_id,
                    b.order.venue,
                    b.order.symbol,
                    b.state,
                    int(b.terminal),
                    b.model_dump_json(),
                    b.order.created_at,
                    b.updated_at,
                ),
            )
            self._index_orders(con, b)
            self._journal(con, b, None, commands)

    def commit(self, b: ManagedBracket, event: Event, commands: Sequence[Command]) -> None:
        """Persists one step. Raises :class:`DuplicateFillError` (and stores nothing) if ``event``
        is a fill the store already has."""
        with self._transaction() as con:
            updated = con.execute(
                "UPDATE brackets SET state = ?, terminal = ?, doc = ?, updated_at = ?"
                " WHERE order_id = ?",
                (b.state, int(b.terminal), b.model_dump_json(), b.updated_at, b.order_id),
            )
            if updated.rowcount != 1:
                raise UnknownBracketError(b.order_id)
            if isinstance(event, OrderFilled):
                key = _stored_as(con, b.order.venue, b.order.symbol, event.trade_id)
                if key is None:
                    raise DuplicateFillError(f"{b.order.venue} trade {event.trade_id}")
                con.execute(
                    "INSERT INTO fills (venue, trade_id, client_id, order_id, qty, price, fee, ts)"
                    " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        b.order.venue,
                        key,
                        event.client_id,
                        b.order_id,
                        event.qty,
                        event.price,
                        event.fee,
                        event.ts,
                    ),
                )
            self._index_orders(con, b)
            self._journal(con, b, event, commands)

    def save_quietly(self, b: ManagedBracket) -> None:
        """Updates the document without a journal row (bookkeeping such as the last price)."""
        with self._transaction() as con:
            con.execute(
                "UPDATE brackets SET doc = ?, updated_at = ? WHERE order_id = ?",
                (b.model_dump_json(), b.updated_at, b.order_id),
            )

    @staticmethod
    def _index_orders(con: sqlite3.Connection, b: ManagedBracket) -> None:
        con.executemany(
            "INSERT INTO venue_orders (client_id, order_id, venue, status, venue_order_id)"
            " VALUES (?, ?, ?, ?, ?) ON CONFLICT (client_id) DO UPDATE SET"
            " status = excluded.status, venue_order_id = excluded.venue_order_id",
            [
                (o.client_id, b.order_id, o.venue, o.status, o.venue_order_id)
                for o in b.orders.values()
            ],
        )

    @staticmethod
    def _journal(
        con: sqlite3.Connection,
        b: ManagedBracket,
        event: Event | None,
        commands: Sequence[Command],
    ) -> None:
        con.execute(
            "INSERT INTO journal (order_id, ts, event, commands) VALUES (?, ?, ?, ?)",
            (
                b.order_id,
                b.updated_at,
                "null" if event is None else _EVENT.dump_json(event).decode(),
                _COMMANDS.dump_json(list(commands)).decode(),
            ),
        )

    # -- reads -----------------------------------------------------------------------------------

    def _read(self, sql: str, params: Sequence[Any] = ()) -> list[tuple[Any, ...]]:
        with self._lock:
            return self._con.execute(sql, params).fetchall()

    def load(self, order_id: str) -> ManagedBracket:
        rows = self._read("SELECT doc FROM brackets WHERE order_id = ?", (order_id,))
        if not rows:
            raise UnknownBracketError(order_id)
        return ManagedBracket.model_validate_json(rows[0][0])

    def active(self) -> list[ManagedBracket]:
        """Brackets that still have work: not closed, or closed with orders still working."""
        return self._decoded(
            self._read("SELECT order_id, doc FROM brackets WHERE terminal = 0 ORDER BY created_at")
        )

    def _decoded(self, rows: list[tuple[Any, ...]]) -> list[ManagedBracket]:
        out: list[ManagedBracket] = []
        for order_id, doc in rows:
            try:
                out.append(ManagedBracket.model_validate_json(doc))
            except ValidationError as error:
                if order_id not in self.unreadable:
                    self.unreadable.append(order_id)
                    log.error("bracket %s is not managed, it cannot be read: %s", order_id, error)
        return out

    def brackets(
        self,
        account_id: str | None = None,
        state: str | None = None,
        limit: int | None = 200,
        created_from: int | None = None,
    ) -> list[ManagedBracket]:
        """Brackets, most recently updated first; ``limit=None`` returns all of them."""
        clauses: list[str] = []
        params: list[str | int] = []
        if account_id is not None:
            clauses.append("account_id = ?")
            params.append(account_id)
        if state is not None:
            clauses.append("state = ?")
            params.append(state)
        if created_from is not None:
            clauses.append("created_at >= ?")
            params.append(created_from)
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        sql = f"SELECT order_id, doc FROM brackets{where} ORDER BY updated_at DESC"
        if limit is not None:
            sql += " LIMIT ?"
            params.append(limit)
        return self._decoded(self._read(sql, params))

    def bracket_of(self, client_id: str) -> str | None:
        rows = self._read("SELECT order_id FROM venue_orders WHERE client_id = ?", (client_id,))
        return str(rows[0][0]) if rows else None

    def has_fill(self, order_id: str, trade_id: str) -> bool:
        """Whether a trade on the market of bracket ``order_id`` is stored already."""
        with self._lock:
            market = self._con.execute(
                "SELECT venue, symbol FROM brackets WHERE order_id = ?", (order_id,)
            ).fetchone()
            if market is None:
                return False
            venue, symbol = market
            return _stored_as(self._con, venue, symbol, trade_id) is None

    def fills(
        self,
        *,
        account_id: str | None = None,
        order_id: str | None = None,
        venue: str | None = None,
        symbol: str | None = None,
        since: int | None = None,
        limit: int | None = 1000,
    ) -> list[Fill]:
        """Executions, newest first; ``since`` (epoch ms) is inclusive."""
        clauses: list[str] = []
        params: list[str | int] = []
        wanted: tuple[tuple[str, str | int | None], ...] = (
            ("b.account_id = ?", account_id),
            ("f.order_id = ?", order_id),
            ("f.venue = ?", venue),
            ("b.symbol = ?", symbol),
            ("f.ts >= ?", since),
        )
        for clause, value in wanted:
            if value is not None:
                clauses.append(clause)
                params.append(value)
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        sql = (
            "SELECT f.order_id, f.trade_id, f.client_id, f.venue, b.symbol,"
            " json_extract(b.doc, '$.order.side'), f.qty, f.price, f.fee, f.ts"
            f" FROM fills f JOIN brackets b ON b.order_id = f.order_id{where}"
            " ORDER BY f.ts DESC, f.rowid DESC"
        )
        if limit is not None:
            sql += " LIMIT ?"
            params.append(limit)
        return [_fill(row) for row in self._read(sql, params)]

    def first_fill(self, order_id: str, slot: str) -> int | None:
        """Venue time (epoch ms) of the first fill of a bracket slot, ``None`` before one."""
        rows = self._read(
            "SELECT MIN(ts) FROM fills WHERE order_id = ? AND client_id LIKE ? ESCAPE '\\'",
            (order_id, _like_prefix(f"{order_id}.{slot}.")),
        )
        return None if not rows or rows[0][0] is None else int(rows[0][0])

    def journal(self, order_id: str) -> list[JournalEntry]:
        rows = self._read(
            "SELECT seq, ts, event, commands FROM journal WHERE order_id = ? ORDER BY seq",
            (order_id,),
        )
        return [
            JournalEntry(
                seq=int(seq),
                ts=int(ts),
                event=None if event == "null" else _EVENT.validate_json(event),
                commands=_COMMANDS.validate_json(commands),
            )
            for seq, ts, event, commands in rows
        ]

    def pragma(self, name: str) -> Any:
        rows = self._read(f"PRAGMA {name}")
        return rows[0][0] if rows else None


def dumps(value: Any) -> str:
    return json.dumps(value, separators=(",", ":"))
