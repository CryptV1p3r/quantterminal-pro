"""Verified live track records: an account's history read from its venue with read-only
access and signed by the OMS attestation key, with its performance where the venue tells it.

Three sources, each read-only by construction:

* **Hyperliquid**: the public ``portfolio`` info request (account value and cumulative P&L
  history). Ownership is proven by an EIP-191 ``personal_sign`` signature of a one-time server
  challenge made in the user's own wallet: no key, agent or master, reaches the server.
* **Binance**: an HMAC API key whose restrictions (``/sapi/v1/account/apiRestrictions``) show
  reading only. A key that can trade, withdraw, transfer or borrow is refused before any
  account data is read. The history is the daily account snapshot of the last 30 days
  (``SPOT`` in BTC, ``FUTURES`` as the USD stablecoin margin balance).
* **Interactive Brokers**: a Flex Web Service token and an Activity Flex query with the
  "Net Asset Value (NAV) in Base" section; Flex tokens can only fetch statements.

Hyperliquid reports cumulative P&L, so its returns ignore deposits and withdrawals
(``flows_adjusted``). The other two report balances only, where a deposit looks like a profit and a
withdrawal like a loss: their records state the balances and the period, and no return, P&L or
other measure of performance (``metrics`` and ``net_pnl`` are ``null``).

**Credentials are used for one verification and dropped**: they are never stored, logged or
returned (the Flex token travels in a query string by IBKR's design, so a filter on the
``httpx`` logger redacts it, and upstream errors are reported without URLs). A record keeps
the series it read, the SHA-256 of that series and the signed envelope; it is
immutable (SQLite triggers refuse updates and deletes). It names the account and its balances, so
only its owner and the administrator read it, until the owner attaches it to a marketplace listing
as the listing's verified live track record.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import secrets
import sqlite3
import threading
import time
import urllib.parse
import xml.etree.ElementTree as ET
from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

import httpx
from eth_account import Account
from eth_account.messages import encode_defunct
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field, SecretStr

from quantterminal import social

from .attest import Attestor, canonical, sha256_hex
from .auth import Caller
from .identity import ADMIN_ID, Identity, Principal, UnknownUserError
from .limits import Rate
from .marketplace import Marketplace
from .workers import BusyError, Workers

Provider = Literal["hyperliquid", "binance", "ibkr"]
HyperliquidWindow = Literal[
    "day", "week", "month", "allTime", "perpDay", "perpWeek", "perpMonth", "perpAllTime"
]

_SECRET_PARAMS = frozenset({"t", "signature"})
_ADDRESS = r"^0x[0-9a-fA-F]{40}$"
_BINANCE_FORBIDDEN = (
    "enableWithdrawals",
    "enableInternalTransfer",
    "permitsUniversalTransfer",
    "enableMargin",
    "enableFutures",
    "enableVanillaOptions",
    "enableSpotAndMarginTrading",
    "enablePortfolioMarginTrading",
    "enableFixApiTrade",
)
_USD_STABLES = frozenset({"USDT", "USDC", "FDUSD", "BUSD", "USD"})
_FLEX_RETRY = frozenset(
    {"1001", "1004", "1005", "1006", "1007", "1008", "1009", "1018", "1019", "1021"}
)

HOUR_MS = 3_600_000
MAX_PER_HOUR = 6
"""Verifications of one user in an hour, failed ones included: each asks the venue."""
MAX_PROVIDER_PER_HOUR = 60
"""Verifications of all users with one venue in an hour: the venue counts by this server's
address, which its live orders use too."""
MAX_RECORDS = 200
"""Records of one user: they are kept for ever."""
MAX_CHALLENGES = 5
"""Open challenges of one user."""

_SCHEMA = """
CREATE TABLE IF NOT EXISTS tr_challenges (
    challenge_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    address TEXT NOT NULL,
    message TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS tr_records (
    record_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    account TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    envelope TEXT NOT NULL,
    series TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tr_records_user ON tr_records (user_id, created_at);
CREATE TABLE IF NOT EXISTS tr_links (
    listing_id TEXT NOT NULL,
    record_id TEXT NOT NULL REFERENCES tr_records (record_id),
    ts INTEGER NOT NULL,
    PRIMARY KEY (listing_id, record_id)
);
CREATE TRIGGER IF NOT EXISTS tr_records_frozen BEFORE UPDATE ON tr_records
BEGIN SELECT RAISE(ABORT, 'verified track records are immutable'); END;
CREATE TRIGGER IF NOT EXISTS tr_records_kept BEFORE DELETE ON tr_records
BEGIN SELECT RAISE(ABORT, 'verified track records are immutable'); END;
"""


class TrackRecordError(ValueError):
    """A verification the server could not complete (422)."""


class _RedactSecrets(logging.Filter):
    """Masks secret query parameters (the Flex token, request signatures) in httpx's request
    log lines."""

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.args, tuple) and any(isinstance(a, httpx.URL) for a in record.args):
            record.args = tuple(redact(a) if isinstance(a, httpx.URL) else a for a in record.args)
        return True


def redact(url: httpx.URL) -> httpx.URL:
    """``url`` with its secret query parameters replaced by ``***``."""
    items = url.params.multi_items()
    if not any(k in _SECRET_PARAMS for k, _ in items):
        return url
    return url.copy_with(params=[(k, "***" if k in _SECRET_PARAMS else v) for k, v in items])


logging.getLogger("httpx").addFilter(_RedactSecrets())


@dataclass(frozen=True)
class TrackRecordSettings:
    """The ``[track_records]`` table of the server configuration."""

    hyperliquid_url: str = "https://api.hyperliquid.xyz"
    binance_url: str = "https://api.binance.com"
    ibkr_url: str = "https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService"
    timeout_s: float = 20.0
    challenge_ttl_s: int = 600
    flex_attempts: int = 10
    flex_wait_s: float = 3.0
    user_agent: str = "QuantTerminal-OMS/0.1"


class ChallengeIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    address: str = Field(pattern=_ADDRESS)


class HyperliquidIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    challenge_id: str = Field(min_length=1, max_length=64)
    signature: str = Field(pattern=r"^(0x)?[0-9a-fA-F]{130}$")
    window: HyperliquidWindow = "allTime"


class BinanceIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    api_key: SecretStr = Field(min_length=8, max_length=256)
    api_secret: SecretStr = Field(min_length=8, max_length=256)
    snapshot: Literal["SPOT", "FUTURES"] = "SPOT"


class IbkrIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    token: SecretStr = Field(min_length=8, max_length=256)
    query_id: str = Field(pattern=r"^[0-9]{1,20}$")


class LinkIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    record_id: str = Field(min_length=1, max_length=64)


def challenge_message(address: str, user_id: str, server: str, nonce: str, expires_at: int) -> str:
    """The text a wallet signs to prove it controls ``address``.

    ``server`` is the id of this OMS's attestation key. The web app signs only this exact text,
    and only with the key id of the OMS it is signed in to (``marketplace/challenge.ts``), so a
    signature for one OMS cannot be asked for by another.
    """
    expires = datetime.fromtimestamp(expires_at / 1000, tz=UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    return (
        "QuantTerminal track record verification\n"
        f"Account: {address.lower()}\n"
        f"User: {user_id}\n"
        f"Server: {server}\n"
        f"Nonce: {nonce}\n"
        f"Expires: {expires}\n"
        "Signing proves control of the account. It does not authorize any transaction."
    )


def recover_signer(message: str, signature: str) -> str:
    """The address whose key made an EIP-191 ``personal_sign`` signature of ``message``."""
    sig = signature if signature.startswith("0x") else "0x" + signature
    try:
        return str(Account.recover_message(encode_defunct(text=message), signature=sig)).lower()
    except (ValueError, TypeError) as e:
        raise TrackRecordError(f"the signature is not valid: {e}") from None


def hyperliquid_points(portfolio: Any, window: str) -> list[dict[str, Any]]:
    """The ``window`` history of a ``portfolio`` response as track points (P&L rebased to the
    first funded point; points before the account held value are dropped)."""
    if not isinstance(portfolio, list):
        raise TrackRecordError("Hyperliquid returned an unexpected portfolio")
    periods = {
        item[0]: item[1]
        for item in portfolio
        if isinstance(item, list) and len(item) == 2 and isinstance(item[1], dict)
    }
    data = periods.get(window)
    if data is None:
        raise TrackRecordError(f"Hyperliquid returned no {window} history")
    values = {int(ts): float(v) for ts, v in data.get("accountValueHistory", [])}
    pnls = {int(ts): float(v) for ts, v in data.get("pnlHistory", [])}
    points: list[dict[str, Any]] = []
    for ts in sorted(values):
        equity = values[ts]
        if equity <= 0 or ts not in pnls:
            if points:
                raise TrackRecordError(
                    "the account value reached zero inside the window; choose a later window"
                )
            continue
        points.append({"ts": ts, "equity": equity, "pnl": pnls[ts]})
    if points:
        base = points[0]["pnl"]
        for p in points:
            p["pnl"] -= base
    return points


def binance_points(response: Any, snapshot: str) -> tuple[list[dict[str, Any]], str]:
    """Daily snapshots as track points and their currency."""
    if not isinstance(response, dict) or response.get("code") not in (200, None):
        raise TrackRecordError("Binance returned an unexpected snapshot")
    points: list[dict[str, Any]] = []
    for vo in sorted(response.get("snapshotVos") or [], key=lambda v: int(v["updateTime"])):
        data = vo.get("data") or {}
        if snapshot == "SPOT":
            equity = float(data.get("totalAssetOfBtc", 0.0))
        else:
            equity = sum(
                float(a.get("marginBalance", 0.0))
                for a in data.get("assets") or []
                if a.get("asset") in _USD_STABLES
            )
        if equity > 0:
            points.append({"ts": int(vo["updateTime"]), "equity": equity})
    return points, "BTC" if snapshot == "SPOT" else "USD"


def _flex_date(text: str) -> int:
    for fmt in ("%Y%m%d", "%Y-%m-%d", "%Y/%m/%d"):
        try:
            day = datetime.strptime(text, fmt).replace(tzinfo=UTC)
        except ValueError:
            continue
        return int(day.timestamp() * 1000)
    raise TrackRecordError(
        f"unsupported Flex date {text!r}: set the query's date format to yyyyMMdd"
    )


def _parse_xml(text: str) -> ET.Element:
    if "<!DOCTYPE" in text or "<!ENTITY" in text:
        raise TrackRecordError("the Flex response declares a document type; refused")
    try:
        return ET.fromstring(text)
    except ET.ParseError:
        raise TrackRecordError("IBKR returned a response that is not XML") from None


def flex_points(statement: ET.Element) -> tuple[list[dict[str, Any]], str, str]:
    """NAV-in-base history of an Activity Flex statement: points, account id, currency."""
    statements = statement.findall(".//FlexStatement")
    if len(statements) != 1:
        raise TrackRecordError(
            f"the Flex query returned {len(statements)} statements; use one account"
        )
    account = statements[0].get("accountId") or ""
    rows = statements[0].findall(".//EquitySummaryByReportDateInBase")
    if not rows:
        raise TrackRecordError(
            "the Flex statement has no NAV history: add the 'Net Asset Value (NAV) in Base'"
            " section to the query"
        )
    by_day: dict[int, float] = {}
    currency = "BASE"
    for row in rows:
        date, total = row.get("reportDate"), row.get("total")
        if not date or total is None:
            continue
        by_day[_flex_date(date)] = float(total)
        currency = row.get("currency") or currency
    points = [{"ts": ts, "equity": v} for ts, v in sorted(by_day.items()) if v > 0]
    return points, account, currency


def mask(account: str) -> str:
    """An account id with all but its last four characters hidden."""
    return "*" * max(len(account) - 4, 0) + account[-4:]


def now_ms() -> int:
    return time.time_ns() // 1_000_000


class TrackRecords:
    """Verifies, signs and keeps track records; links them to marketplace listings."""

    def __init__(
        self,
        path: str | Path,
        identity: Identity | None,
        attestor: Attestor,
        settings: TrackRecordSettings | None = None,
        *,
        marketplace: Marketplace | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
        clock: Callable[[], int] = now_ms,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ) -> None:
        self.identity = identity
        self.attestor = attestor
        self.settings = settings or TrackRecordSettings()
        self.marketplace = marketplace
        self._transport = transport
        self.clock = clock
        self._sleep = sleep
        self._lock = threading.RLock()
        self._workers = Workers()
        self._verifying: set[str] = set()
        self._by_user = Rate(MAX_PER_HOUR, HOUR_MS)
        self._by_provider = Rate(MAX_PROVIDER_PER_HOUR, HOUR_MS)
        self._con = sqlite3.connect(str(path), isolation_level=None, check_same_thread=False)
        self._con.execute("PRAGMA busy_timeout=5000")
        with self._transaction() as con:
            for statement in _SCHEMA.split(";\n"):
                if statement.strip():
                    con.execute(statement)

    def close(self) -> None:
        with self._lock:
            self._con.close()

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        self._workers.close()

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

    def _client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            transport=self._transport,
            timeout=self.settings.timeout_s,
            headers={"User-Agent": self.settings.user_agent},
            follow_redirects=False,
        )

    @contextmanager
    def _turn(self, who: Principal, provider: Provider) -> Iterator[None]:
        """The user's place for one verification: one at a time, a few an hour (counted when
        it starts, whatever its outcome). The administrator is not counted."""
        if who.admin:
            yield
            return
        user = who.user_id
        if user in self._verifying:
            raise BusyError("one verification at a time: yours is running")
        [(kept,)] = self._read("SELECT count(*) FROM tr_records WHERE user_id = ?", (user,))
        if kept >= MAX_RECORDS:
            raise TrackRecordError(f"a user keeps at most {MAX_RECORDS} track records")
        now = self.clock()
        if self._by_user.full(user, now) or self._by_provider.full(provider, now):
            raise BusyError("too many verifications in the last hour; try again later")
        self._by_user.add(user, now)
        self._by_provider.add(provider, now)
        self._verifying.add(user)
        try:
            yield
        finally:
            self._verifying.discard(user)

    @staticmethod
    async def _call(provider: str, request: Awaitable[httpx.Response]) -> httpx.Response:
        """One upstream call; failures are reported without the URL (it may carry a token)."""
        try:
            return await request
        except httpx.TimeoutException:
            raise TrackRecordError(f"{provider} did not answer in time") from None
        except httpx.HTTPError as e:
            raise TrackRecordError(
                f"{provider} could not be reached ({type(e).__name__})"
            ) from None

    def _name(self, user_id: str) -> str:
        if user_id == ADMIN_ID or self.identity is None:
            return user_id
        try:
            return self.identity.name_of(user_id)
        except UnknownUserError:
            return user_id

    # -- recording ---------------------------------------------------------------------------------

    def _record(
        self,
        who: Principal,
        provider: Provider,
        account: str,
        ownership: str,
        points: list[dict[str, Any]],
        *,
        currency: str,
        window: str,
        source: str,
    ) -> dict[str, Any]:
        if len(points) < 3:
            raise TrackRecordError(
                f"{len(points)} usable points in the history; a track record needs at least three"
            )
        try:
            metrics = social.track_record(points)
        except ValueError as e:
            raise TrackRecordError(str(e)) from None
        now = self.clock()
        record_id = "tr_" + secrets.token_hex(8)
        first, last = points[0], points[-1]
        # Without the P&L of each point, a deposit cannot be told from a profit.
        flows_adjusted = all(p.get("pnl") is not None for p in points)
        payload = {
            "type": "quantterminal.track-record",
            "record_id": record_id,
            "user_id": who.user_id,
            "user_name": self._name(who.user_id),
            "provider": provider,
            "account": account,
            "ownership": ownership,
            "source": source,
            "window": window,
            "currency": currency,
            "flows_adjusted": flows_adjusted,
            "points": len(points),
            "first_ts": first["ts"],
            "last_ts": last["ts"],
            "first_equity": first["equity"],
            "last_equity": last["equity"],
            "net_pnl": last["pnl"] if flows_adjusted else None,
            "series_sha256": sha256_hex(canonical(points)),
            "metrics": metrics if flows_adjusted else None,
            "verified_at": now,
        }
        envelope = self.attestor.attest(payload)
        with self._transaction() as con:
            con.execute(
                "INSERT INTO tr_records (record_id, user_id, provider, account, created_at,"
                " envelope, series) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (
                    record_id,
                    who.user_id,
                    provider,
                    account,
                    now,
                    json.dumps(envelope),
                    canonical(points),
                ),
            )
        return self.record(record_id)

    async def _recorded(self, *args: Any, **kwargs: Any) -> dict[str, Any]:
        return await self._workers.run(None, lambda: self._record(*args, **kwargs))

    def record(self, record_id: str, *, series: bool = True) -> dict[str, Any]:
        rows = self._read(
            "SELECT record_id, user_id, provider, account, created_at, envelope, series"
            " FROM tr_records WHERE record_id = ?",
            (record_id,),
        )
        if not rows:
            raise KeyError(record_id)
        r = rows[0]
        envelope = json.loads(r[5])
        view: dict[str, Any] = {
            "record_id": r[0],
            "user_id": r[1],
            "user_name": self._name(r[1]),
            "provider": r[2],
            "account": r[3],
            "created_at": r[4],
            "record": json.loads(envelope["payload"]),
            "envelope": envelope,
        }
        if series:
            view["series"] = json.loads(r[6])
        return view

    def records(self, user_id: str | None) -> list[dict[str, Any]]:
        if user_id is None:
            rows = self._read("SELECT record_id FROM tr_records ORDER BY created_at DESC LIMIT 500")
        else:
            rows = self._read(
                "SELECT record_id FROM tr_records WHERE user_id = ? ORDER BY created_at DESC",
                (user_id,),
            )
        return [self.record(r[0], series=False) for r in rows]

    def readable(self, who: Principal, record_id: str) -> dict[str, Any]:
        """A record names the account and what is in it: only its owner, the administrator and,
        once its owner links it to a listing, everyone reads it. Raises ``KeyError``."""
        view = self.record(record_id)
        if not (who.admin or view["user_id"] == who.user_id) and not self._read(
            "SELECT 1 FROM tr_links WHERE record_id = ? LIMIT 1", (record_id,)
        ):
            raise KeyError(record_id)
        return view

    # -- Hyperliquid -------------------------------------------------------------------------------

    def challenge(self, who: Principal, body: ChallengeIn) -> dict[str, Any]:
        challenge_id = "ch_" + secrets.token_hex(8)
        expires_at = self.clock() + self.settings.challenge_ttl_s * 1000
        address = body.address.lower()
        message = challenge_message(
            address, who.user_id, self.attestor.key_id, secrets.token_hex(16), expires_at
        )
        with self._transaction() as con:
            con.execute(
                "DELETE FROM tr_challenges WHERE used = 1 OR expires_at <= ?", (self.clock(),)
            )
            (pending,) = con.execute(
                "SELECT count(*) FROM tr_challenges WHERE user_id = ?", (who.user_id,)
            ).fetchone()
            if pending >= MAX_CHALLENGES:
                raise TrackRecordError(
                    f"{pending} challenges are open: sign one of them or wait until they expire"
                )
            con.execute(
                "INSERT INTO tr_challenges (challenge_id, user_id, address, message, expires_at)"
                " VALUES (?, ?, ?, ?, ?)",
                (challenge_id, who.user_id, address, message, expires_at),
            )
        return {"challenge_id": challenge_id, "message": message, "expires_at": expires_at}

    async def hyperliquid(self, who: Principal, body: HyperliquidIn) -> dict[str, Any]:
        now = self.clock()
        with self._transaction() as con:
            row = con.execute(
                "SELECT user_id, address, message, expires_at, used FROM tr_challenges"
                " WHERE challenge_id = ?",
                (body.challenge_id,),
            ).fetchone()
            if row is None or row[0] != who.user_id:
                raise TrackRecordError("unknown challenge; request a new one")
            if row[4]:
                raise TrackRecordError("the challenge was already used; request a new one")
            if now >= row[3]:
                raise TrackRecordError("the challenge expired; request a new one")
            # One attempt per challenge, whatever its outcome.
            con.execute(
                "UPDATE tr_challenges SET used = 1 WHERE challenge_id = ?", (body.challenge_id,)
            )
        address, message = str(row[1]), str(row[2])
        if recover_signer(message, body.signature) != address:
            raise TrackRecordError("the signature was not made by the account's wallet")
        url = self.settings.hyperliquid_url.rstrip("/") + "/info"
        async with self._client() as client:
            r = await self._call(
                "Hyperliquid", client.post(url, json={"type": "portfolio", "user": address})
            )
        if r.status_code != 200:
            raise TrackRecordError(f"Hyperliquid answered HTTP {r.status_code}")
        points = hyperliquid_points(r.json(), body.window)
        return await self._recorded(
            who,
            "hyperliquid",
            address,
            "eip191-signature",
            points,
            currency="USD",
            window=body.window,
            source=httpx.URL(url).host,
        )

    # -- Binance -----------------------------------------------------------------------------------

    async def _binance_get(
        self, client: httpx.AsyncClient, body: BinanceIn, path: str, params: dict[str, Any]
    ) -> Any:
        query = urllib.parse.urlencode(
            {**params, "recvWindow": 10_000, "timestamp": int(time.time() * 1000)}
        )
        signature = hmac.new(
            body.api_secret.get_secret_value().encode(), query.encode(), hashlib.sha256
        ).hexdigest()
        url = f"{self.settings.binance_url.rstrip('/')}{path}?{query}&signature={signature}"
        r = await self._call(
            "Binance",
            client.get(url, headers={"X-MBX-APIKEY": body.api_key.get_secret_value()}),
        )
        try:
            data = r.json()
        except ValueError:
            data = None
        if r.status_code != 200:
            msg = data.get("msg") if isinstance(data, dict) else None
            raise TrackRecordError(
                f"Binance refused {path} (HTTP {r.status_code}{': ' + str(msg) if msg else ''})"
            )
        return data

    async def binance(self, who: Principal, body: BinanceIn) -> dict[str, Any]:
        async with self._client() as client:
            restrictions = await self._binance_get(
                client, body, "/sapi/v1/account/apiRestrictions", {}
            )
            if not isinstance(restrictions, dict):
                raise TrackRecordError("Binance returned unexpected key restrictions")
            allowed = [k for k in _BINANCE_FORBIDDEN if restrictions.get(k)]
            if allowed:
                raise TrackRecordError(
                    "the API key is not read-only (it allows "
                    + ", ".join(allowed)
                    + "); create a key with reading enabled only"
                )
            if not restrictions.get("enableReading"):
                raise TrackRecordError("the API key cannot read the account")
            snapshot = await self._binance_get(
                client, body, "/sapi/v1/accountSnapshot", {"type": body.snapshot, "limit": 30}
            )
        points, currency = binance_points(snapshot, body.snapshot)
        fingerprint = hashlib.sha256(body.api_key.get_secret_value().encode()).hexdigest()[:16]
        return await self._recorded(
            who,
            "binance",
            f"key:{fingerprint}",
            "read-only-api-key",
            points,
            currency=currency,
            window=f"{body.snapshot.lower()}-30d",
            source=httpx.URL(self.settings.binance_url).host,
        )

    # -- Interactive Brokers -----------------------------------------------------------------------

    async def _flex(self, client: httpx.AsyncClient, endpoint: str, token: str, q: str) -> str:
        url = f"{self.settings.ibkr_url.rstrip('/')}/{endpoint}"
        r = await self._call("IBKR", client.get(url, params={"t": token, "q": q, "v": "3"}))
        if r.status_code != 200:
            raise TrackRecordError(f"IBKR answered HTTP {r.status_code}")
        return r.text

    @staticmethod
    def _flex_error(root: ET.Element) -> tuple[str, str]:
        code = (root.findtext("ErrorCode") or "").strip()
        message = (root.findtext("ErrorMessage") or "the request failed").strip()
        return code, message

    async def ibkr(self, who: Principal, body: IbkrIn) -> dict[str, Any]:
        token = body.token.get_secret_value()
        async with self._client() as client:
            root = _parse_xml(await self._flex(client, "SendRequest", token, body.query_id))
            if (root.findtext("Status") or "").strip() != "Success":
                code, message = self._flex_error(root)
                raise TrackRecordError(f"IBKR refused the Flex request ({code}: {message})")
            reference = (root.findtext("ReferenceCode") or "").strip()
            if not reference:
                raise TrackRecordError("IBKR returned no reference code")
            statement: ET.Element | None = None
            for attempt in range(self.settings.flex_attempts):
                root = _parse_xml(await self._flex(client, "GetStatement", token, reference))
                if root.tag == "FlexQueryResponse":
                    statement = root
                    break
                code, message = self._flex_error(root)
                if code not in _FLEX_RETRY:
                    raise TrackRecordError(f"IBKR refused the statement ({code}: {message})")
                if attempt + 1 < self.settings.flex_attempts:
                    await self._sleep(self.settings.flex_wait_s)
            if statement is None:
                raise TrackRecordError("IBKR did not finish the statement in time; try again")
        points, account, currency = flex_points(statement)
        return await self._recorded(
            who,
            "ibkr",
            mask(account),
            "flex-token",
            points,
            currency=currency,
            window="flex-query",
            source=httpx.URL(self.settings.ibkr_url).host,
        )

    # -- listings ----------------------------------------------------------------------------------

    def link(self, who: Principal, listing_id: str, record_id: str) -> list[dict[str, Any]]:
        if self.marketplace is None:
            raise TrackRecordError("the marketplace is not running on this server")
        listing = self.marketplace.listing(listing_id)
        record = self.record(record_id, series=False)
        if not (who.admin or listing["creator_id"] == who.user_id):
            raise PermissionError("only the listing's creator attaches track records")
        if record["user_id"] != listing["creator_id"]:
            raise PermissionError("a listing shows its creator's own track records only")
        with self._transaction() as con:
            con.execute(
                "INSERT OR IGNORE INTO tr_links (listing_id, record_id, ts) VALUES (?, ?, ?)",
                (listing_id, record_id, self.clock()),
            )
        return self.linked(listing_id)

    def linked(self, listing_id: str) -> list[dict[str, Any]]:
        rows = self._read(
            "SELECT record_id FROM tr_links WHERE listing_id = ? ORDER BY ts", (listing_id,)
        )
        return [self.record(r[0]) for r in rows]

    # -- routes ------------------------------------------------------------------------------------

    def routes(self, router: APIRouter) -> None:
        records = self

        async def verify[T](
            who: Principal,
            provider: Provider,
            call: Callable[[Principal, T], Awaitable[dict[str, Any]]],
            body: T,
        ) -> dict[str, Any]:
            try:
                with records._turn(who, provider):
                    return await call(who, body)
            except TrackRecordError as e:
                raise HTTPException(422, str(e)) from None

        @router.post("/v1/track-records/hyperliquid/challenge", status_code=201)
        async def challenge(body: ChallengeIn, who: Caller) -> dict[str, Any]:
            """A one-time message for the account's wallet to sign (``personal_sign``)."""
            try:
                return records.challenge(who, body)
            except TrackRecordError as e:
                raise HTTPException(422, str(e)) from None

        @router.post("/v1/track-records/hyperliquid", status_code=201)
        async def hyperliquid(body: HyperliquidIn, who: Caller) -> dict[str, Any]:
            return await verify(who, "hyperliquid", records.hyperliquid, body)

        @router.post("/v1/track-records/binance", status_code=201)
        async def binance(body: BinanceIn, who: Caller) -> dict[str, Any]:
            """Verifies with a read-only key; the key is used once and never stored."""
            return await verify(who, "binance", records.binance, body)

        @router.post("/v1/track-records/ibkr", status_code=201)
        async def ibkr(body: IbkrIn, who: Caller) -> dict[str, Any]:
            """Verifies with a Flex token; the token is used once and never stored."""
            return await verify(who, "ibkr", records.ibkr, body)

        @router.get("/v1/track-records")
        async def listing(who: Caller, user_id: str | None = None) -> list[dict[str, Any]]:
            """The caller's own records; the administrator's list has everyone's."""
            if who.admin:
                return records.records(user_id)
            if user_id not in (None, who.user_id):
                raise HTTPException(403, "a user's track records are theirs to show on a listing")
            return records.records(who.user_id)

        @router.get("/v1/track-records/{record_id}")
        async def one(record_id: str, who: Caller) -> dict[str, Any]:
            try:
                return records.readable(who, record_id)
            except KeyError:
                raise HTTPException(404, f"unknown track record {record_id}") from None

        @router.post("/v1/marketplace/listings/{listing_id}/track-records", status_code=201)
        async def link(listing_id: str, body: LinkIn, who: Caller) -> list[dict[str, Any]]:
            try:
                return records.link(who, listing_id, body.record_id)
            except TrackRecordError as e:
                raise HTTPException(422, str(e)) from None
            except PermissionError as e:
                raise HTTPException(403, str(e)) from None
            except KeyError as e:
                raise HTTPException(404, f"unknown {e.args[0]}") from None

        @router.get("/v1/marketplace/listings/{listing_id}/track-records")
        async def linked(listing_id: str) -> list[dict[str, Any]]:
            return records.linked(listing_id)
