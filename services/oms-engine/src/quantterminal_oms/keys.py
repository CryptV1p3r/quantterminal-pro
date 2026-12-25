"""Delegated signing keys, encrypted at rest. Master keys never enter this process.

DEX accounts are traded with **delegated** keys only: a Hyperliquid agent (API wallet) or a
dYdX permissioned trading key. The OMS generates the delegated key itself, the user's master
wallet authorizes it in the browser (an EIP-712 signature over WalletConnect), and only the
delegated key is kept here, sealed with AES-256-GCM. The vault refuses to store a key whose
address is the account's master address, no API accepts a private key, ``Secret`` never
prints its value, and :func:`install_redaction` masks anything key-shaped in log records.

The vault key (32 random bytes) comes from ``QT_OMS_VAULT_KEY`` (base64) or a key file that
only the owner can read; see :meth:`KeyVault.open`.
"""

from __future__ import annotations

import base64
import logging
import os
import re
import secrets
import sqlite3
import stat
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

KeyStatus = Literal["PENDING", "ACTIVE", "REVOKED"]
_KEY_PATTERN = re.compile(r"(0x)?[0-9a-fA-F]{64}(?![0-9a-fA-F])")
_TOKEN_PATTERN = re.compile(
    r"""([?&]token=|\bbearer\s+(?=[^\s"',]{8})|\bqt\.bearer\.)[^\s"'&,]+|\bqtu_[\w-]{8,}""",
    re.IGNORECASE,
)


class Secret:
    """A private key held in memory. It never prints, logs or serializes its value."""

    __slots__ = ("_value",)

    def __init__(self, value: str) -> None:
        self._value = value

    def reveal(self) -> str:
        return self._value

    def __repr__(self) -> str:
        return "Secret(********)"

    __str__ = __repr__

    def __reduce__(self) -> tuple[object, ...]:
        raise TypeError("secrets cannot be pickled")


@dataclass(frozen=True)
class DelegatedKey:
    venue: str
    account_id: str
    address: str
    """The delegated key's own address (agent wallet or dYdX trading key)."""
    master_address: str
    """The account it trades for. Its key is never seen by the OMS."""
    secret: Secret
    status: KeyStatus
    created_at: int
    valid_until: int | None = None
    label: str = ""
    extra: str = ""
    """Venue-specific public data, e.g. a dYdX authenticator id."""

    def usable(self, now: int) -> bool:
        return self.status == "ACTIVE" and (self.valid_until is None or now < self.valid_until)


class VaultError(Exception):
    """The vault refused an operation (a master key, a bad key file, a missing key)."""


class KeyVault:
    """Delegated keys in SQLite, each sealed with AES-256-GCM bound to its venue, account and
    address (so a sealed key cannot be swapped onto another account)."""

    def __init__(self, path: str | Path, key: bytes) -> None:
        if len(key) != 32:
            raise VaultError("the vault key must be 32 bytes")
        self._aead = AESGCM(key)
        self._lock = threading.Lock()
        self._con = sqlite3.connect(str(path), isolation_level=None, check_same_thread=False)
        self._con.execute("PRAGMA journal_mode=WAL")
        self._con.execute("PRAGMA synchronous=FULL")
        self._con.execute(
            "CREATE TABLE IF NOT EXISTS delegated_keys ("
            " venue TEXT NOT NULL, account_id TEXT NOT NULL, address TEXT NOT NULL,"
            " master_address TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL,"
            " valid_until INTEGER, label TEXT NOT NULL, extra TEXT NOT NULL,"
            " nonce BLOB NOT NULL, sealed BLOB NOT NULL,"
            " PRIMARY KEY (venue, account_id, address))"
        )

    @classmethod
    def open(cls, path: str | Path, key_file: str | Path | None = None) -> KeyVault:
        """Opens the vault with ``QT_OMS_VAULT_KEY`` or ``key_file`` (created with mode 0600 on
        first use). A key file readable by others is refused."""
        env = os.environ.get("QT_OMS_VAULT_KEY")
        if env:
            return cls(path, base64.b64decode(env))
        if key_file is None:
            raise VaultError("set QT_OMS_VAULT_KEY or give a vault key file")
        file = Path(key_file).expanduser()
        if not file.exists():
            file.parent.mkdir(parents=True, exist_ok=True)
            fd = os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as out:
                out.write(base64.b64encode(secrets.token_bytes(32)))
        mode = stat.S_IMODE(file.stat().st_mode)
        if mode & 0o077:
            raise VaultError(f"{file} is readable by other users (mode {mode:o}); chmod 600 it")
        return cls(path, base64.b64decode(file.read_bytes()))

    def close(self) -> None:
        with self._lock:
            self._con.close()

    def put(self, key: DelegatedKey) -> None:
        if key.address.lower() == key.master_address.lower():
            raise VaultError("refusing to store a master key: only delegated keys are kept")
        nonce = secrets.token_bytes(12)
        sealed = self._aead.encrypt(nonce, key.secret.reveal().encode(), _aad(key))
        with self._lock:
            self._con.execute(
                "INSERT INTO delegated_keys VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                " ON CONFLICT (venue, account_id, address) DO UPDATE SET"
                " master_address = excluded.master_address, status = excluded.status,"
                " valid_until = excluded.valid_until, label = excluded.label,"
                " extra = excluded.extra, nonce = excluded.nonce, sealed = excluded.sealed",
                (
                    key.venue,
                    key.account_id,
                    key.address,
                    key.master_address,
                    key.status,
                    key.created_at,
                    key.valid_until,
                    key.label,
                    key.extra,
                    nonce,
                    sealed,
                ),
            )

    def set_status(self, venue: str, account_id: str, address: str, status: KeyStatus) -> None:
        with self._lock:
            changed = self._con.execute(
                "UPDATE delegated_keys SET status = ? WHERE venue = ? AND account_id = ?"
                " AND address = ?",
                (status, venue, account_id, address),
            ).rowcount
        if changed != 1:
            raise VaultError(f"no {venue} key {address} for account {account_id}")

    def get(self, venue: str, account_id: str, address: str) -> DelegatedKey:
        found = self._select(
            "WHERE venue = ? AND account_id = ? AND address = ?", (venue, account_id, address)
        )
        if not found:
            raise VaultError(f"no {venue} key {address} for account {account_id}")
        return found[0]

    def find(self, venue: str, address: str) -> DelegatedKey:
        found = self._select("WHERE venue = ? AND address = ?", (venue, address))
        if not found:
            raise VaultError(f"no {venue} key {address}")
        return found[0]

    def active(self, venue: str, account_id: str, now: int) -> DelegatedKey | None:
        """The newest usable key of an account."""
        keys = self._select(
            "WHERE venue = ? AND account_id = ? ORDER BY created_at DESC", (venue, account_id)
        )
        return next((k for k in keys if k.usable(now)), None)

    def keys(self, venue: str | None = None) -> list[DelegatedKey]:
        if venue is None:
            return self._select("ORDER BY created_at", ())
        return self._select("WHERE venue = ? ORDER BY created_at", (venue,))

    def _select(self, where: str, params: tuple[object, ...]) -> list[DelegatedKey]:
        with self._lock:
            rows = self._con.execute(
                "SELECT venue, account_id, address, master_address, status, created_at,"
                f" valid_until, label, extra, nonce, sealed FROM delegated_keys {where}",
                params,
            ).fetchall()
        out = []
        for (
            venue,
            account,
            address,
            master,
            status,
            created,
            until,
            label,
            extra,
            nonce,
            sealed,
        ) in rows:
            shell = DelegatedKey(
                venue=venue,
                account_id=account,
                address=address,
                master_address=master,
                secret=Secret(""),
                status=status,
                created_at=created,
                valid_until=until,
                label=label,
                extra=extra,
            )
            try:
                plain = self._aead.decrypt(nonce, sealed, _aad(shell)).decode()
            except Exception as error:
                raise VaultError(
                    f"{venue} key {address} cannot be opened with this vault key"
                ) from error
            out.append(
                DelegatedKey(
                    venue=venue,
                    account_id=account,
                    address=address,
                    master_address=master,
                    secret=Secret(plain),
                    status=status,
                    created_at=created,
                    valid_until=until,
                    label=label,
                    extra=extra,
                )
            )
        return out


def _aad(key: DelegatedKey) -> bytes:
    return f"{key.venue}\x1f{key.account_id}\x1f{key.address.lower()}".encode()


class RedactKeys(logging.Filter):
    """Masks 32-byte hex strings (private keys, and harmlessly hashes) and bearer tokens (in an
    address, a header, a WebSocket subprotocol, or a user's token anywhere) in log records."""

    def filter(self, record: logging.LogRecord) -> bool:
        message = record.getMessage()
        masked = _KEY_PATTERN.sub("[redacted]", message)
        masked = _TOKEN_PATTERN.sub(lambda m: f"{m.group(1) or ''}[redacted]", masked)
        if masked != message:
            record.msg, record.args = masked, None
        return True


def install_redaction(logger: logging.Logger | None = None) -> RedactKeys:
    """Adds :class:`RedactKeys` to every handler of ``logger`` (the root logger by default)
    and to the logger itself."""
    target = logger or logging.getLogger()
    redact = RedactKeys()
    target.addFilter(redact)
    for handler in target.handlers:
        handler.addFilter(redact)
    return redact
