"""The OMS's attestation key: an Ed25519 key that signs what the server vouches for (signal
ledger entries, marketplace audit badges, verified track records).

The key lives in a PEM file readable only by its owner: ``[social] key_file`` in the server
configuration, or ``attestation-ed25519.pem`` next to the OMS database, created mode 600 on
first start. It is never logged, sent or written anywhere else; clients get the public key
(``GET /v1/social/ledger/key``) and verify signatures themselves.
"""

from __future__ import annotations

import base64
import hashlib
import json
from pathlib import Path
from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

from quantterminal.certificates import key_id, load_key_file, public_key_text, write_key_file


def canonical(value: Any) -> str:
    """The canonical JSON text of ``value`` (sorted keys, no whitespace, UTF-8): what gets
    hashed and signed."""
    return json.dumps(
        value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False
    )


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


class Attestor:
    """Signs texts with the OMS attestation key."""

    def __init__(self, key: Ed25519PrivateKey) -> None:
        self._key = key
        self.key_id = key_id(key)
        self.public_key = public_key_text(key)

    @classmethod
    def from_file(cls, path: Path, *, create: bool = True) -> Attestor:
        path = path.expanduser()
        if path.exists():
            return cls(load_key_file(path))
        if not create:
            raise FileNotFoundError(f"no attestation key at {path}")
        return cls(write_key_file(path))

    def sign(self, text: str) -> str:
        """The base64 Ed25519 signature of ``text`` (UTF-8)."""
        return base64.b64encode(self._key.sign(text.encode("utf-8"))).decode("ascii")

    def attest(self, payload: dict[str, Any]) -> dict[str, Any]:
        """A signed envelope: the canonical payload text, its signature and the key."""
        text = canonical(payload)
        return {
            "payload": text,
            "sha256": sha256_hex(text),
            "signature": self.sign(text),
            "key_id": self.key_id,
            "public_key": self.public_key,
            "algorithm": "Ed25519",
        }


def verify(public_key: str, text: str, signature: str) -> bool:
    """Whether ``signature`` (base64) signs ``text`` under ``public_key`` (base64 raw key)."""
    try:
        key = Ed25519PublicKey.from_public_bytes(base64.b64decode(public_key, validate=True))
        key.verify(base64.b64decode(signature, validate=True), text.encode("utf-8"))
    except (InvalidSignature, ValueError):
        return False
    return True


def verify_envelope(envelope: dict[str, Any], trusted_keys: set[str] | None = None) -> bool:
    """Whether a signed envelope from :meth:`Attestor.attest` is intact (and, with
    ``trusted_keys``, signed by one of them)."""
    text = envelope.get("payload")
    key = envelope.get("public_key")
    signature = envelope.get("signature")
    if not (isinstance(text, str) and isinstance(key, str) and isinstance(signature, str)):
        return False
    if trusted_keys is not None and key not in trusted_keys:
        return False
    return envelope.get("sha256") == sha256_hex(text) and verify(key, text, signature)
