"""Who is calling: the server's administrator or one of its users.

A single-user workstation needs none of this: the server token (or, without one, any loopback
client) is the **administrator**, who may do everything, as before Phase 6. Collaboration adds
**users**: each one gets a random bearer token that the server shows once and stores only as
its SHA-256, a display name, and the trading accounts it owns. A user acts on its own accounts
only (brackets, positions, previews, exports, signals, copy subscriptions) and joins the chart
rooms it is a member of; the routes that configure the server itself (delegated keys, alerts,
push, market feeds, revocations) stay with the administrator.

Tokens are 256-bit random strings, so a plain SHA-256 is enough to make a stolen database
useless for logging in; tokens are compared by their digests, never logged, and rotating one
invalidates the old one immediately. Connections that a user opened before a change of its token,
accounts or ``disabled`` flag end with it: whoever keeps one open listens
(:meth:`Identity.listen`).
"""

from __future__ import annotations

import hashlib
import re
import secrets
import sqlite3
import threading
from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager, suppress
from dataclasses import dataclass, field
from pathlib import Path

from pydantic import BaseModel, ConfigDict

ADMIN_ID = "admin"
TOKEN_PREFIX = "qtu_"

_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 ._-]{0,47}$")
_ACCOUNT = re.compile(r"^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$")

_SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    user_id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    token_sha256 TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    disabled INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS user_accounts (
    account_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users (user_id)
);
CREATE INDEX IF NOT EXISTS user_accounts_user ON user_accounts (user_id);
"""


class IdentityError(ValueError):
    """A user request the server refuses (bad name, account owned by someone else, ...)."""


class UnknownUserError(KeyError):
    """No user with that id."""


@dataclass(frozen=True)
class Principal:
    """The caller of a request."""

    user_id: str
    name: str
    admin: bool
    accounts: frozenset[str] = field(default_factory=frozenset)

    def owns(self, account_id: str) -> bool:
        """Whether the caller may act on ``account_id`` (the administrator owns every one)."""
        return self.admin or account_id in self.accounts


ADMIN = Principal(user_id=ADMIN_ID, name="admin", admin=True)


class User(BaseModel):
    """A user as the API shows it (never with its token)."""

    model_config = ConfigDict(extra="forbid")

    user_id: str
    name: str
    created_at: int
    disabled: bool
    accounts: list[str]


def token_digest(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _check_name(name: str) -> str:
    name = name.strip()
    if not _NAME.match(name) or name.lower() == ADMIN_ID:
        raise IdentityError(
            "a name has 1 to 48 letters, digits, spaces, '.', '_' or '-' and is not 'admin'"
        )
    return name


def _check_accounts(accounts: Iterable[str]) -> list[str]:
    checked = sorted(set(accounts))
    for account in checked:
        if not _ACCOUNT.match(account):
            raise IdentityError(f"invalid account id {account!r}")
    return checked


class Identity:
    """Users and their accounts, in the OMS database."""

    def __init__(self, path: str | Path) -> None:
        self._lock = threading.Lock()
        self._con = sqlite3.connect(str(path), isolation_level=None, check_same_thread=False)
        self._con.execute("PRAGMA busy_timeout=5000")
        self._con.execute("PRAGMA foreign_keys=ON")
        self._listeners: list[Callable[[str], None]] = []
        with self._transaction() as con:
            for statement in _SCHEMA.split(";"):
                if statement.strip():
                    con.execute(statement)

    def close(self) -> None:
        with self._lock:
            self._con.close()

    def listen(self, listener: Callable[[str], None]) -> Callable[[], None]:
        """Calls ``listener(user_id)`` as soon as a user's token, accounts or ``disabled`` flag
        has changed, so open connections do not outlive the access they were opened with. It
        runs where the change is made, which in the server is the event loop."""
        self._listeners.append(listener)

        def remove() -> None:
            with suppress(ValueError):
                self._listeners.remove(listener)

        return remove

    def _changed(self, user_id: str) -> None:
        for listener in list(self._listeners):
            listener(user_id)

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

    def _accounts(self, con: sqlite3.Connection, user_id: str) -> list[str]:
        rows = con.execute(
            "SELECT account_id FROM user_accounts WHERE user_id = ? ORDER BY account_id",
            (user_id,),
        ).fetchall()
        return [r[0] for r in rows]

    def _user(self, con: sqlite3.Connection, row: tuple[str, str, int, int]) -> User:
        return User(
            user_id=row[0],
            name=row[1],
            created_at=row[2],
            disabled=bool(row[3]),
            accounts=self._accounts(con, row[0]),
        )

    def _set_accounts(self, con: sqlite3.Connection, user_id: str, accounts: list[str]) -> None:
        for account in accounts:
            owner = con.execute(
                "SELECT user_id FROM user_accounts WHERE account_id = ?", (account,)
            ).fetchone()
            if owner is not None and owner[0] != user_id:
                raise IdentityError(f"account {account} belongs to another user")
        con.execute("DELETE FROM user_accounts WHERE user_id = ?", (user_id,))
        con.executemany(
            "INSERT INTO user_accounts (account_id, user_id) VALUES (?, ?)",
            [(a, user_id) for a in accounts],
        )

    def create(self, name: str, accounts: Iterable[str], now: int) -> tuple[User, str]:
        """A new user and its token (shown once: only its digest is stored)."""
        name = _check_name(name)
        checked = _check_accounts(accounts)
        token = TOKEN_PREFIX + secrets.token_urlsafe(32)
        user_id = "u_" + secrets.token_hex(8)
        try:
            with self._transaction() as con:
                con.execute(
                    "INSERT INTO users (user_id, name, token_sha256, created_at)"
                    " VALUES (?, ?, ?, ?)",
                    (user_id, name, token_digest(token), now),
                )
                self._set_accounts(con, user_id, checked)
        except sqlite3.IntegrityError:
            raise IdentityError(f"the name {name!r} is taken") from None
        return self.get(user_id), token

    def get(self, user_id: str) -> User:
        with self._lock:
            row = self._con.execute(
                "SELECT user_id, name, created_at, disabled FROM users WHERE user_id = ?",
                (user_id,),
            ).fetchone()
            if row is None:
                raise UnknownUserError(user_id)
            return self._user(self._con, row)

    def users(self) -> list[User]:
        with self._lock:
            rows = self._con.execute(
                "SELECT user_id, name, created_at, disabled FROM users ORDER BY created_at, name"
            ).fetchall()
            return [self._user(self._con, r) for r in rows]

    def directory(self) -> list[dict[str, str]]:
        """Ids and names of the active users: what a user needs to invite another."""
        with self._lock:
            rows = self._con.execute(
                "SELECT user_id, name FROM users WHERE disabled = 0 ORDER BY name"
            ).fetchall()
        return [{"user_id": r[0], "name": r[1]} for r in rows]

    def name_of(self, user_id: str) -> str:
        if user_id == ADMIN_ID:
            return ADMIN.name
        return self.get(user_id).name

    def set_accounts(self, user_id: str, accounts: Iterable[str]) -> User:
        checked = _check_accounts(accounts)
        with self._transaction() as con:
            if con.execute("SELECT 1 FROM users WHERE user_id = ?", (user_id,)).fetchone() is None:
                raise UnknownUserError(user_id)
            self._set_accounts(con, user_id, checked)
        self._changed(user_id)
        return self.get(user_id)

    def rotate(self, user_id: str) -> str:
        """A new token for ``user_id``; the old one stops working at once."""
        token = TOKEN_PREFIX + secrets.token_urlsafe(32)
        with self._transaction() as con:
            done = con.execute(
                "UPDATE users SET token_sha256 = ? WHERE user_id = ?",
                (token_digest(token), user_id),
            ).rowcount
        if not done:
            raise UnknownUserError(user_id)
        self._changed(user_id)
        return token

    def set_disabled(self, user_id: str, disabled: bool) -> User:
        with self._transaction() as con:
            done = con.execute(
                "UPDATE users SET disabled = ? WHERE user_id = ?", (int(disabled), user_id)
            ).rowcount
        if not done:
            raise UnknownUserError(user_id)
        self._changed(user_id)
        return self.get(user_id)

    def resolve(self, token: str) -> Principal | None:
        """The active user holding ``token``, if any."""
        if not token.startswith(TOKEN_PREFIX):
            return None
        with self._lock:
            row = self._con.execute(
                "SELECT user_id, name FROM users WHERE token_sha256 = ? AND disabled = 0",
                (token_digest(token),),
            ).fetchone()
            if row is None:
                return None
            accounts = self._accounts(self._con, row[0])
        return Principal(user_id=row[0], name=row[1], admin=False, accounts=frozenset(accounts))

    def owner_of(self, account_id: str) -> str | None:
        with self._lock:
            row = self._con.execute(
                "SELECT user_id FROM user_accounts WHERE account_id = ?", (account_id,)
            ).fetchone()
        return None if row is None else str(row[0])
