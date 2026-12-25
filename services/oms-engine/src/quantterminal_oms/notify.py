"""Notifications of alert events: signed webhooks and Web Push.

**Webhooks.** One JSON POST per event, ``{"type": ..., "data": ...}``, retried on network errors,
429 and 5xx. The URL is a secret (Slack and Discord URLs carry their token): it is never logged,
and a transport error is reported by its type only, since its message can quote the URL. With a
signing key, each delivery carries ``X-QuantTerminal-Timestamp`` and
``X-QuantTerminal-Signature: sha256=<hex>``, the HMAC-SHA256 of ``<timestamp>.<body>``.

**Web Push.** Browsers subscribe with the server's VAPID public key (``GET /v1/push/vapid``) and
register the subscription their push service gives them. Each notification is encrypted for that
browser alone (RFC 8291: ECDH on P-256 with a fresh key per message, HKDF with the browser's auth
secret, one ``aes128gcm`` record of RFC 8188) and authorized with a VAPID JWT (RFC 8292: ES256,
audience the push service's origin, at most 24 hours). Push services see only ciphertext. A
subscription the push service reports gone (404 or 410) is deleted. Endpoints must be ``https``
on a known push service (``push_hosts``), so a client cannot make the server post elsewhere.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import math
import os
import sqlite3
import threading
import time
import urllib.parse
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF, HKDFExpand
from pydantic import BaseModel, ConfigDict

from . import __version__
from .keys import Secret

log = logging.getLogger("quantterminal_oms.notify")

RECORD_SIZE = 4096
"""``rs`` of the single ``aes128gcm`` record (RFC 8291 requires at least 4096 to be accepted)."""
MAX_PUSH_PAYLOAD = 3_000
"""Bytes of JSON a notification may carry (push services accept 4,096 bytes of ciphertext)."""
VAPID_LIFETIME_S = 12 * 3_600
"""Lifetime of a VAPID token (RFC 8292 allows at most 24 hours)."""
DEFAULT_PUSH_HOSTS = (
    "fcm.googleapis.com",  # Chrome, Edge on Android, Opera
    "push.services.mozilla.com",  # Firefox
    "notify.windows.com",  # Edge (WNS)
    "push.apple.com",  # Safari
)
"""Host suffixes of the browser push services subscriptions may point at."""


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _unb64url(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


# -- webhooks -------------------------------------------------------------------------------------


def webhook_signature(secret: Secret | None, timestamp: str, body: bytes) -> str | None:
    """``sha256=<hex>`` over ``<timestamp>.<body>``, or ``None`` without a signing key."""
    if secret is None:
        return None
    mac = hmac.new(secret.reveal().encode(), timestamp.encode() + b"." + body, hashlib.sha256)
    return "sha256=" + mac.hexdigest()


_HIDDEN: ContextVar[bool] = ContextVar("hidden_address", default=False)


class _HideAddress(logging.Filter):
    """httpx logs the address of every request. A webhook's address and a browser's push endpoint
    let whoever knows them send there, so of those only the host is logged."""

    def filter(self, record: logging.LogRecord) -> bool:
        if _HIDDEN.get() and isinstance(record.args, tuple):
            record.args = tuple(
                _origin(str(a)) if isinstance(a, httpx.URL) else a for a in record.args
            )
        return True


logging.getLogger("httpx").addFilter(_HideAddress())


@contextmanager
def _hidden_address() -> Iterator[None]:
    token = _HIDDEN.set(True)
    try:
        yield
    finally:
        _HIDDEN.reset(token)


async def post_webhook(
    url: Secret,
    payload: dict[str, Any],
    *,
    event_id: str,
    secret: Secret | None,
    timeout_s: float,
    retry_delays_s: Sequence[float],
    clock: Callable[[], int],
    transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, Any]:
    """Posts ``payload`` as JSON and returns the outcome: ``{"status": 200, "attempts": 1}`` or
    ``{"error": "ConnectError", "attempts": 3}``."""
    body = json.dumps(payload, separators=(",", ":"), allow_nan=False).encode()
    outcome: dict[str, Any] = {"error": "not sent", "attempts": 0}
    attempts = 0
    async with httpx.AsyncClient(
        transport=transport, timeout=timeout_s, follow_redirects=False
    ) as http:
        for delay in (0.0, *retry_delays_s):
            if delay:
                await asyncio.sleep(delay)
            attempts += 1
            timestamp = str(clock())
            headers = {
                "Content-Type": "application/json",
                "User-Agent": f"quantterminal-oms/{__version__}",
                "X-QuantTerminal-Event": event_id,
                "X-QuantTerminal-Timestamp": timestamp,
            }
            signature = webhook_signature(secret, timestamp, body)
            if signature is not None:
                headers["X-QuantTerminal-Signature"] = signature
            try:
                with _hidden_address():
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
        log.warning("webhook delivery of event %s failed: %s", event_id, outcome)
    return outcome


# -- VAPID (RFC 8292) ------------------------------------------------------------------------------


def load_vapid_key(secret: Secret) -> ec.EllipticCurvePrivateKey:
    """The VAPID signing key: a PEM (PKCS#8 or SEC1) P-256 private key, or the raw 32-byte
    private scalar in base64url (the form web-push libraries print)."""
    text = secret.reveal().strip()
    key: Any
    if text.startswith("-----BEGIN"):
        try:
            key = serialization.load_pem_private_key(text.encode(), password=None)
        except ValueError:
            raise ValueError("the VAPID key is not a readable PEM private key") from None
    else:
        try:
            raw = _unb64url(text)
        except ValueError:
            raise ValueError("the VAPID key is neither PEM nor base64url") from None
        if len(raw) != 32:
            raise ValueError("a raw VAPID key is 32 bytes (base64url)")
        try:
            key = ec.derive_private_key(int.from_bytes(raw, "big"), ec.SECP256R1())
        except ValueError:
            raise ValueError("the VAPID key is not a P-256 private key") from None
    if not isinstance(key, ec.EllipticCurvePrivateKey) or key.curve.name != "secp256r1":
        raise ValueError("the VAPID key must be a P-256 (prime256v1) EC private key")
    return key


def public_key_b64(key: ec.EllipticCurvePrivateKey | ec.EllipticCurvePublicKey) -> str:
    """The uncompressed public point in base64url: the browser's ``applicationServerKey``."""
    public = key.public_key() if isinstance(key, ec.EllipticCurvePrivateKey) else key
    return _b64url(
        public.public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
        )
    )


def generate_vapid_key(path: str | Path) -> str:
    """Writes a new VAPID key as PEM to ``path`` (mode 600, never over an existing file) and
    returns its public key."""
    file = Path(path).expanduser()
    file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    key = ec.generate_private_key(ec.SECP256R1())
    pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    fd = os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as handle:
        handle.write(pem)
    return public_key_b64(key)


def vapid_token(key: ec.EllipticCurvePrivateKey, endpoint: str, subject: str, now_s: int) -> str:
    """The ES256 JWT that authorizes one push to ``endpoint``'s origin."""
    parts = urllib.parse.urlsplit(endpoint)
    claims = {
        "aud": f"{parts.scheme}://{parts.netloc}",
        "exp": now_s + VAPID_LIFETIME_S,
        "sub": subject,
    }
    header = {"typ": "JWT", "alg": "ES256"}
    signing_input = (
        _b64url(json.dumps(header, separators=(",", ":")).encode())
        + "."
        + _b64url(json.dumps(claims, separators=(",", ":")).encode())
    )
    der = key.sign(signing_input.encode(), ec.ECDSA(hashes.SHA256()))
    r, s = decode_dss_signature(der)
    return signing_input + "." + _b64url(r.to_bytes(32, "big") + s.to_bytes(32, "big"))


def vapid_authorization(
    key: ec.EllipticCurvePrivateKey, endpoint: str, subject: str, now_s: int
) -> str:
    """The ``Authorization`` header value of RFC 8292: ``vapid t=<jwt>, k=<public key>``."""
    return f"vapid t={vapid_token(key, endpoint, subject, now_s)}, k={public_key_b64(key)}"


# -- message encryption (RFC 8291 over RFC 8188) ---------------------------------------------------


def _hkdf(salt: bytes, ikm: bytes, info: bytes, length: int) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=length, salt=salt, info=info).derive(ikm)


def receiver_key(p256dh: str) -> ec.EllipticCurvePublicKey:
    """The browser's public key from its subscription (65-byte uncompressed point, base64url)."""
    try:
        raw = _unb64url(p256dh)
    except ValueError:
        raise ValueError("keys.p256dh is not base64url") from None
    if len(raw) != 65 or raw[0] != 4:
        raise ValueError("keys.p256dh must be an uncompressed P-256 point (65 bytes)")
    try:
        return ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), raw)
    except ValueError:
        raise ValueError("keys.p256dh is not a point on P-256") from None


def auth_secret(auth: str) -> bytes:
    """The browser's 16-byte authentication secret from its subscription."""
    try:
        raw = _unb64url(auth)
    except ValueError:
        raise ValueError("keys.auth is not base64url") from None
    if len(raw) != 16:
        raise ValueError("keys.auth must be 16 bytes")
    return raw


def encrypt(
    plaintext: bytes,
    p256dh: str,
    auth: str,
    *,
    sender: ec.EllipticCurvePrivateKey | None = None,
    salt: bytes | None = None,
) -> bytes:
    """One push message body: the ``aes128gcm`` header (salt, record size, the sender's
    ephemeral public key) and a single encrypted record. ``sender`` and ``salt`` are fresh
    unless given (tests reproduce published vectors with them)."""
    ua_public = receiver_key(p256dh)
    secret = auth_secret(auth)
    if len(plaintext) + 1 + 16 > RECORD_SIZE:
        raise ValueError("the push payload does not fit in one record")
    ephemeral = sender or ec.generate_private_key(ec.SECP256R1())
    salt = salt if salt is not None else os.urandom(16)
    if len(salt) != 16:
        raise ValueError("the salt must be 16 bytes")
    as_public = ephemeral.public_key().public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
    )
    ua_bytes = ua_public.public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
    )
    shared = ephemeral.exchange(ec.ECDH(), ua_public)
    ikm = _hkdf(secret, shared, b"WebPush: info\x00" + ua_bytes + as_public, 32)
    prk = hmac.new(salt, ikm, hashlib.sha256).digest()  # HKDF-Extract (RFC 5869)
    cek = HKDFExpand(hashes.SHA256(), 16, b"Content-Encoding: aes128gcm\x00").derive(prk)
    nonce = HKDFExpand(hashes.SHA256(), 12, b"Content-Encoding: nonce\x00").derive(prk)
    record = AESGCM(cek).encrypt(nonce, plaintext + b"\x02", None)  # 0x02: the last record
    header = salt + RECORD_SIZE.to_bytes(4, "big") + bytes([len(as_public)]) + as_public
    return header + record


# -- subscriptions ---------------------------------------------------------------------------------


@dataclass(frozen=True)
class PushSettings:
    """The ``[alerts.push]`` table."""

    vapid_key: Secret
    subject: str
    """``mailto:`` or ``https:`` contact the push services can reach (RFC 8292)."""
    ttl_s: int = 86_400
    """How long a push service keeps a notification for a browser that is offline."""
    urgency: str = "high"
    timeout_s: float = 10.0
    retry_delays_s: tuple[float, ...] = (1.0, 4.0)
    push_hosts: tuple[str, ...] = DEFAULT_PUSH_HOSTS
    max_subscriptions: int = 50


class PushSubscription(BaseModel):
    """A browser's push subscription (``PushSubscription.toJSON()``) and when it was added."""

    model_config = ConfigDict(extra="forbid")

    endpoint: str
    p256dh: str
    auth: str
    label: str
    created_at: int
    last_status: int | None = None


_SCHEMA = """
CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    record TEXT NOT NULL
);
"""


def _now_ms() -> int:
    return time.time_ns() // 1_000_000


class PushNotifier:
    """Subscriptions in the OMS database and encrypted, VAPID-signed delivery to each."""

    def __init__(
        self,
        path: str | Path,
        settings: PushSettings,
        *,
        clock: Callable[[], int] = _now_ms,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.settings = settings
        self.key = load_vapid_key(settings.vapid_key)
        self.public_key = public_key_b64(self.key)
        self.clock = clock
        self._transport = transport
        self._lock = threading.Lock()
        self._con = sqlite3.connect(str(path), isolation_level=None, check_same_thread=False)
        self._con.execute("PRAGMA busy_timeout=5000")
        with self._lock:
            self._con.execute(_SCHEMA)

    def close(self) -> None:
        with self._lock:
            self._con.close()

    def check_endpoint(self, endpoint: str) -> str:
        parts = urllib.parse.urlsplit(endpoint)
        host = (parts.hostname or "").lower()
        if parts.scheme != "https" or not host or len(endpoint) > 2_048:
            raise ValueError("a push endpoint is an https URL")
        if not any(host == h or host.endswith("." + h) for h in self.settings.push_hosts):
            raise ValueError(
                f"{host} is not a known push service"
                f" (allowed: {', '.join(self.settings.push_hosts)})"
            )
        return endpoint

    def subscribe(self, endpoint: str, p256dh: str, auth: str, label: str = "") -> PushSubscription:
        """Stores (or replaces) a subscription after checking its endpoint and keys."""
        self.check_endpoint(endpoint)
        receiver_key(p256dh)
        auth_secret(auth)
        subscription = PushSubscription(
            endpoint=endpoint,
            p256dh=p256dh,
            auth=auth,
            label=label.strip()[:100],
            created_at=self.clock(),
        )
        with self._lock:
            self._con.execute("BEGIN IMMEDIATE")
            try:
                (count,) = self._con.execute(
                    "SELECT COUNT(*) FROM push_subscriptions WHERE endpoint != ?", (endpoint,)
                ).fetchone()
                if count >= self.settings.max_subscriptions:
                    raise ValueError(
                        f"this server keeps at most {self.settings.max_subscriptions} subscriptions"
                    )
                self._con.execute(
                    "INSERT OR REPLACE INTO push_subscriptions (endpoint, created_at, record)"
                    " VALUES (?, ?, ?)",
                    (endpoint, subscription.created_at, subscription.model_dump_json()),
                )
            except BaseException:
                self._con.execute("ROLLBACK")
                raise
            self._con.execute("COMMIT")
        return subscription

    def unsubscribe(self, endpoint: str) -> bool:
        with self._lock:
            gone = self._con.execute(
                "DELETE FROM push_subscriptions WHERE endpoint = ?", (endpoint,)
            )
        return gone.rowcount > 0

    def subscriptions(self) -> list[PushSubscription]:
        with self._lock:
            rows = self._con.execute(
                "SELECT record FROM push_subscriptions ORDER BY created_at, endpoint"
            ).fetchall()
        return [PushSubscription.model_validate_json(r[0]) for r in rows]

    def _set_status(self, subscription: PushSubscription, status: int) -> None:
        updated = subscription.model_copy(update={"last_status": status})
        with self._lock:
            self._con.execute(
                "UPDATE push_subscriptions SET record = ? WHERE endpoint = ?",
                (updated.model_dump_json(), subscription.endpoint),
            )

    async def _send_one(
        self, http: httpx.AsyncClient, subscription: PushSubscription, plaintext: bytes
    ) -> str:
        """``"sent"``, ``"gone"`` (deleted) or ``"failed"``."""
        status: int | None = None
        for delay in (0.0, *self.settings.retry_delays_s):
            if delay:
                await asyncio.sleep(delay)
            body = encrypt(plaintext, subscription.p256dh, subscription.auth)
            headers = {
                "Authorization": vapid_authorization(
                    self.key, subscription.endpoint, self.settings.subject, self.clock() // 1000
                ),
                "Content-Encoding": "aes128gcm",
                "Content-Type": "application/octet-stream",
                "TTL": str(self.settings.ttl_s),
                "Urgency": self.settings.urgency,
            }
            try:
                with _hidden_address():
                    response = await http.post(subscription.endpoint, content=body, headers=headers)
            except httpx.HTTPError as error:
                log.warning(
                    "push to %s failed: %s", _origin(subscription.endpoint), type(error).__name__
                )
                continue
            status = response.status_code
            if status < 300:
                self._set_status(subscription, status)
                return "sent"
            if status in (404, 410):
                self.unsubscribe(subscription.endpoint)
                return "gone"
            if status != 429 and status < 500:
                break
        if status is not None:
            self._set_status(subscription, status)
        log.warning("push to %s failed with %s", _origin(subscription.endpoint), status)
        return "failed"

    async def send(self, notification: dict[str, Any]) -> dict[str, int]:
        """Sends ``notification`` (JSON) to every subscription; returns how many were sent,
        failed, or found gone."""
        plaintext = json.dumps(notification, separators=(",", ":"), allow_nan=False).encode()
        if len(plaintext) > MAX_PUSH_PAYLOAD:
            raise ValueError(f"a notification is at most {MAX_PUSH_PAYLOAD} bytes of JSON")
        counts = {"sent": 0, "failed": 0, "gone": 0}
        subscriptions = self.subscriptions()
        if not subscriptions:
            return counts
        async with httpx.AsyncClient(
            transport=self._transport, timeout=self.settings.timeout_s, follow_redirects=False
        ) as http:
            outcomes = await asyncio.gather(
                *(self._send_one(http, s, plaintext) for s in subscriptions)
            )
        for outcome in outcomes:
            counts[outcome] += 1
        return counts


def _origin(endpoint: str) -> str:
    """Scheme and host of an endpoint, for logs (its path identifies the browser)."""
    parts = urllib.parse.urlsplit(endpoint)
    return f"{parts.scheme}://{parts.hostname}"


def notification_text(title: str, body: str, *, limit: int = 240) -> tuple[str, str]:
    """Title and body trimmed for a notification."""

    def trim(text: str, n: int) -> str:
        return text if len(text) <= n else text[: max(n - 1, 0)] + "…"

    return trim(title, 80), trim(body, limit)


def finite(value: float | None) -> float | None:
    """``value`` when it is a finite number (JSON has no NaN)."""
    return value if value is not None and math.isfinite(value) else None
