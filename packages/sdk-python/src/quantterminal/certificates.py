"""Signed validation certificates (Ed25519).

A chart-to-backtest run that passes through the six checks leaves a *certificate payload*: a
canonical JSON text written by the Rust core (``crates/quant-core/src/agent/artifacts.rs``)
that pins the data snapshot (SHA-256 of ``snapshot.parquet``), the strategy (its canonical
hash, parameters, capital and costs), the headline backtest figures, each check's verdict and
the SHA-256 of the full report (``validation.json``). This module signs that exact text and
verifies it again::

    {
      "type": "quantterminal.signed-certificate",
      "algorithm": "Ed25519",
      "key_id": "3f1c9a0b5e7d2c41",
      "public_key": "<base64, 32 bytes>",
      "payload": "<the payload text, verbatim>",
      "signature": "<base64, 64 bytes, over the UTF-8 payload>"
    }

The payload travels as a string so that verification never depends on how a JSON library
re-serializes numbers. :func:`verify` checks the signature (and, given ``trusted_keys``, the
signer); :func:`verify_run` also checks the files of a run directory against the payload and
can re-run the six checks to reproduce ``report_sha256`` bit for bit.

The signing key is never written into a run directory, logged or sent anywhere. It comes from,
in order: ``QT_CERTIFICATE_KEY`` (the 32-byte seed, base64 or hex), ``QT_CERTIFICATE_KEY_FILE``
(a PEM or raw-seed file that must be mode 600), or the default file
``$XDG_CONFIG_HOME/quantterminal/certificate-ed25519.pem``, created mode 600 on first use.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import os
import stat
from collections.abc import Collection, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Final

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

__all__ = [
    "CERTIFICATE_TYPE",
    "KEY_ENV",
    "KEY_FILE_ENV",
    "PAYLOAD_TYPE",
    "CertificateError",
    "RunVerification",
    "default_key_path",
    "key_id",
    "load_key_file",
    "load_signing_key",
    "public_key_text",
    "sign",
    "verify",
    "verify_run",
    "write_key_file",
]

#: ``type`` of a signed certificate.
CERTIFICATE_TYPE: Final = "quantterminal.signed-certificate"
#: ``type`` of the payload inside it (written by the Rust core).
PAYLOAD_TYPE: Final = "quantterminal.validation-certificate"
#: Environment variable holding the 32-byte signing seed (base64 or hex).
KEY_ENV: Final = "QT_CERTIFICATE_KEY"
#: Environment variable naming a mode-600 key file.
KEY_FILE_ENV: Final = "QT_CERTIFICATE_KEY_FILE"

_ALGORITHM: Final = "Ed25519"
_FIELDS: Final = {"type", "algorithm", "key_id", "public_key", "payload", "signature"}


class CertificateError(ValueError):
    """A certificate that is malformed, mis-signed, or does not match its run."""


def _seed(text: str, origin: str) -> bytes:
    text = text.strip()
    for decode in (bytes.fromhex, lambda t: base64.b64decode(t, validate=True)):
        try:
            raw = decode(text)
        except (ValueError, binascii.Error):
            continue
        if len(raw) == 32:
            return raw
    raise CertificateError(f"{origin} is not a 32-byte Ed25519 seed (base64 or hex) or PEM key")


def _check_private_file(path: Path) -> None:
    mode = path.stat().st_mode
    if mode & (stat.S_IRWXG | stat.S_IRWXO):
        raise PermissionError(
            f"{path} is readable by other users (mode {stat.S_IMODE(mode):o}); "
            "run `chmod 600` on it"
        )


def _key_from_file(path: Path) -> Ed25519PrivateKey:
    _check_private_file(path)
    data = path.read_bytes()
    if data.lstrip().startswith(b"-----BEGIN"):
        key = serialization.load_pem_private_key(data, password=None)
        if not isinstance(key, Ed25519PrivateKey):
            raise CertificateError(f"{path} does not hold an Ed25519 key")
        return key
    return Ed25519PrivateKey.from_private_bytes(_seed(data.decode("ascii"), str(path)))


def load_key_file(path: Path) -> Ed25519PrivateKey:
    """An Ed25519 key from a PEM or raw-seed file that only its owner can read (mode 600)."""
    return _key_from_file(path)


def default_key_path() -> Path:
    """``$XDG_CONFIG_HOME/quantterminal/certificate-ed25519.pem`` (``~/.config`` by default)."""
    base = os.environ.get("XDG_CONFIG_HOME") or str(Path.home() / ".config")
    return Path(base) / "quantterminal" / "certificate-ed25519.pem"


def write_key_file(path: Path, key: Ed25519PrivateKey | None = None) -> Ed25519PrivateKey:
    """Writes ``key`` (a new one by default) to ``path`` as PKCS#8 PEM, mode 600, refusing to
    replace an existing file."""
    key = key or Ed25519PrivateKey.generate()
    pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    # O_EXCL: never overwrite a key; 0o600 from the first byte, so it is never world-readable.
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as handle:
        handle.write(pem)
    return key


def load_signing_key(*, create: bool = True) -> Ed25519PrivateKey:
    """The certificate signing key (see the module docs for where it comes from).

    With ``create=True`` a missing default key file is generated; with ``create=False`` it is
    an error.
    """
    seed = os.environ.get(KEY_ENV)
    if seed:
        return Ed25519PrivateKey.from_private_bytes(_seed(seed, KEY_ENV))
    named = os.environ.get(KEY_FILE_ENV)
    if named:
        return _key_from_file(Path(named).expanduser())
    path = default_key_path()
    if path.exists():
        return _key_from_file(path)
    if not create:
        raise CertificateError(f"no signing key: set {KEY_ENV} or {KEY_FILE_ENV}, or create {path}")
    return write_key_file(path)


def _raw_public(key: Ed25519PublicKey) -> bytes:
    return key.public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)


def public_key_text(key: Ed25519PrivateKey | Ed25519PublicKey) -> str:
    """The raw public key, base64: what ``trusted_keys`` lists."""
    public = key.public_key() if isinstance(key, Ed25519PrivateKey) else key
    return base64.b64encode(_raw_public(public)).decode("ascii")


def key_id(key: Ed25519PrivateKey | Ed25519PublicKey) -> str:
    """First 16 hex digits of the SHA-256 of the raw public key."""
    public = key.public_key() if isinstance(key, Ed25519PrivateKey) else key
    return hashlib.sha256(_raw_public(public)).hexdigest()[:16]


def sign(payload: str, key: Ed25519PrivateKey) -> dict[str, str]:
    """Signs a certificate payload text (as the Rust core wrote it) and returns the signed
    certificate."""
    parsed = json.loads(payload)
    if not isinstance(parsed, dict) or parsed.get("type") != PAYLOAD_TYPE:
        raise CertificateError(f"not a {PAYLOAD_TYPE} payload")
    signature = key.sign(payload.encode("utf-8"))
    return {
        "type": CERTIFICATE_TYPE,
        "algorithm": _ALGORITHM,
        "key_id": key_id(key),
        "public_key": public_key_text(key),
        "payload": payload,
        "signature": base64.b64encode(signature).decode("ascii"),
    }


def _b64(value: Any, name: str, size: int) -> bytes:
    if not isinstance(value, str):
        raise CertificateError(f"`{name}` must be a base64 string")
    try:
        raw = base64.b64decode(value, validate=True)
    except binascii.Error as exc:
        raise CertificateError(f"`{name}` is not valid base64") from exc
    if len(raw) != size:
        raise CertificateError(f"`{name}` must be {size} bytes, not {len(raw)}")
    return raw


def verify(
    certificate: Mapping[str, Any], *, trusted_keys: Collection[str] | None = None
) -> dict[str, Any]:
    """Checks a signed certificate and returns its parsed payload.

    Raises :class:`CertificateError` when a field is missing or unknown, the signature does not
    match the payload, or ``trusted_keys`` (base64 public keys) is given and does not list the
    signer. Without ``trusted_keys`` a valid signature proves only that the payload was not
    changed after signing, not who signed it.
    """
    keys = set(certificate)
    if keys != _FIELDS:
        missing, extra = sorted(_FIELDS - keys), sorted(keys - _FIELDS)
        raise CertificateError(f"certificate fields: missing {missing}, unexpected {extra}")
    if certificate["type"] != CERTIFICATE_TYPE or certificate["algorithm"] != _ALGORITHM:
        raise CertificateError(f"not an {_ALGORITHM} {CERTIFICATE_TYPE}")
    raw_key = _b64(certificate["public_key"], "public_key", 32)
    signature = _b64(certificate["signature"], "signature", 64)
    payload = certificate["payload"]
    if not isinstance(payload, str):
        raise CertificateError("`payload` must be the payload text")
    public = Ed25519PublicKey.from_public_bytes(raw_key)
    if certificate["key_id"] != key_id(public):
        raise CertificateError("`key_id` does not belong to `public_key`")
    if trusted_keys is not None and certificate["public_key"] not in trusted_keys:
        raise CertificateError(f"signer {certificate['key_id']} is not a trusted key")
    try:
        public.verify(signature, payload.encode("utf-8"))
    except InvalidSignature as exc:
        raise CertificateError("the signature does not match the payload") from exc
    parsed = json.loads(payload)
    if not isinstance(parsed, dict) or parsed.get("type") != PAYLOAD_TYPE:
        raise CertificateError(f"the signed payload is not a {PAYLOAD_TYPE}")
    return parsed


@dataclass(frozen=True)
class RunVerification:
    """What :func:`verify_run` established about a run directory."""

    payload: dict[str, Any]
    key_id: str
    #: Names of the checks that held, in order.
    checks: list[str] = field(default_factory=list)
    #: ``True`` when the six checks were re-run and reproduced ``report_sha256``.
    reproduced: bool = False

    @property
    def passed(self) -> bool:
        """The certified verdict: did every quant check pass?"""
        return bool(self.payload["passed"])


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def verify_run(
    directory: str | Path,
    *,
    trusted_keys: Collection[str] | None = None,
    reproduce: bool = False,
) -> RunVerification:
    """Verifies a chart-to-backtest run directory against its certificate.

    Checks the signature, that ``snapshot.parquet`` and ``validation.json`` hash to the
    payload's ``snapshot_sha256`` and ``report_sha256``, and that ``strategy.json`` hashes to
    its ``strategy_hash``. With ``reproduce=True`` it re-runs the six checks on the snapshot with
    the recorded settings and requires the identical report (same SHA-256). Raises
    :class:`CertificateError` on the first mismatch.
    """
    from . import quant  # the Rust core; imported here so signing alone stays light

    root = Path(directory)
    certificate = json.loads((root / "certificate.json").read_text(encoding="utf-8"))
    payload = verify(certificate, trusted_keys=trusted_keys)
    held = ["signature"]

    data = payload["data"]
    snapshot = root / data["snapshot_file"]
    if _sha256_file(snapshot) != data["snapshot_sha256"]:
        raise CertificateError(f"{snapshot.name} is not the certified data snapshot")
    held.append("snapshot_sha256")

    report_text = (root / "validation.json").read_text(encoding="utf-8")
    if hashlib.sha256(report_text.encode("utf-8")).hexdigest() != payload["report_sha256"]:
        raise CertificateError("validation.json is not the certified report")
    held.append("report_sha256")

    spec_text = (root / "strategy.json").read_text(encoding="utf-8")
    if quant.strategy_hash(spec_text) != payload["strategy"]["strategy_hash"]:
        raise CertificateError("strategy.json does not hash to the certified strategy_hash")
    held.append("strategy_hash")

    reproduced = False
    if reproduce:
        import pyarrow.parquet as pq
        import quantterminal_core as _core

        pipeline = json.loads((root / "pipeline.json").read_text(encoding="utf-8"))
        bars = pq.read_table(snapshot)
        open_, high, low, close, volume, ts_open = quant._bars(bars)
        again = _core.validate_strategy(
            spec_text,
            open_,
            high,
            low,
            close,
            volume,
            ts_open,
            json.dumps(pipeline["validation_config"]),
        )
        if hashlib.sha256(again.encode("utf-8")).hexdigest() != payload["report_sha256"]:
            raise CertificateError("re-running the six checks gave a different report")
        held.append("reproduced")
        reproduced = True
    return RunVerification(payload, certificate["key_id"], held, reproduced)
