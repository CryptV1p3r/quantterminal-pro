"""Certificate keys: where they come from, file permissions, signing and verification."""

from __future__ import annotations

import base64
import json
import os
import stat
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from quantterminal import DataLake, agent, certificates, quant

from conftest import REPO_ROOT

PAYLOAD = json.dumps(
    {"type": certificates.PAYLOAD_TYPE, "version": 1, "passed": False},
    separators=(",", ":"),
)


def _seed(key: Ed25519PrivateKey) -> bytes:
    from cryptography.hazmat.primitives import serialization

    return key.private_bytes(
        serialization.Encoding.Raw,
        serialization.PrivateFormat.Raw,
        serialization.NoEncryption(),
    )


def test_default_key_is_created_once_with_private_permissions(signing_env: Path) -> None:
    first = certificates.load_signing_key()
    path = certificates.default_key_path()
    assert path.parent.parent == signing_env
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert stat.S_IMODE(path.parent.stat().st_mode) == 0o700
    again = certificates.load_signing_key()
    assert certificates.key_id(again) == certificates.key_id(first)
    with pytest.raises(FileExistsError):
        certificates.write_key_file(path)


def test_no_key_without_create(signing_env: Path) -> None:
    with pytest.raises(certificates.CertificateError, match="no signing key"):
        certificates.load_signing_key(create=False)


def test_key_from_environment(signing_env: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    key = Ed25519PrivateKey.generate()
    seed = _seed(key)
    for text in (seed.hex(), base64.b64encode(seed).decode()):
        monkeypatch.setenv(certificates.KEY_ENV, text)
        assert certificates.key_id(certificates.load_signing_key()) == certificates.key_id(key)
    monkeypatch.setenv(certificates.KEY_ENV, "not a key")
    with pytest.raises(certificates.CertificateError, match="32-byte"):
        certificates.load_signing_key()
    assert not signing_env.exists()


def test_key_file_must_be_private(
    signing_env: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    key = Ed25519PrivateKey.generate()
    path = tmp_path / "seed.txt"
    path.write_text(_seed(key).hex())
    os.chmod(path, 0o644)
    monkeypatch.setenv(certificates.KEY_FILE_ENV, str(path))
    with pytest.raises(PermissionError, match="chmod 600"):
        certificates.load_signing_key()
    os.chmod(path, 0o600)
    assert certificates.key_id(certificates.load_signing_key()) == certificates.key_id(key)
    pem = tmp_path / "key.pem"
    certificates.write_key_file(pem, key)
    monkeypatch.setenv(certificates.KEY_FILE_ENV, str(pem))
    assert certificates.key_id(certificates.load_signing_key()) == certificates.key_id(key)


def test_sign_and_verify() -> None:
    key = Ed25519PrivateKey.generate()
    signed = certificates.sign(PAYLOAD, key)
    assert signed["payload"] == PAYLOAD
    assert len(base64.b64decode(signed["signature"])) == 64
    assert certificates.verify(signed)["passed"] is False
    assert certificates.verify(signed, trusted_keys=[certificates.public_key_text(key)])
    with pytest.raises(certificates.CertificateError, match="not a trusted key"):
        certificates.verify(signed, trusted_keys=[])
    forged = {**signed, "payload": PAYLOAD.replace("false", "true")}
    with pytest.raises(certificates.CertificateError, match="signature does not match"):
        certificates.verify(forged)
    swapped = {**signed, "public_key": certificates.public_key_text(Ed25519PrivateKey.generate())}
    with pytest.raises(certificates.CertificateError, match="key_id"):
        certificates.verify(swapped)
    with pytest.raises(certificates.CertificateError, match="unexpected"):
        certificates.verify({**signed, "extra": "1"})
    with pytest.raises(certificates.CertificateError, match="payload"):
        certificates.sign('{"type": "something else"}', key)


RECORDED = REPO_ROOT / "fixtures" / "agent" / "signed-certificate.json"


def test_recorded_certificate_verifies_and_matches_a_fresh_run(candle_lake_file: Path) -> None:
    """The certificate every SDK verifies: its signature holds, and a fresh pipeline run on the
    same candles writes the byte-identical payload (the TypeScript tests require the same)."""
    record = json.loads(RECORDED.read_text())
    certificate = record["certificate"]
    payload = certificates.verify(certificate, trusted_keys={certificate["public_key"]})
    assert payload["issued_at"] == record["issued_at_ms"]

    plan = agent.plan(record["request"])
    with DataLake(candle_lake_file, read_only=True) as lake:
        instrument = agent.resolve(plan, agent.instruments(lake))
        assert instrument is not None
        bars = agent.load_bars(lake, plan, instrument)
    source = agent.data_source(instrument, plan["timeframe"], payload["data"]["snapshot_sha256"])
    result = agent.run(
        plan,
        bars,
        source,
        {"validation": quant.validation_config(None), "issued_at_ms": record["issued_at_ms"]},
    )
    assert result["artifacts"]["certificate_payload"] == certificate["payload"]


@pytest.mark.parametrize(
    ("field", "change"),
    [
        ("payload", lambda p: p.replace('"passed":false', '"passed":true')),
        ("signature", lambda s: base64.b64encode(bytes(64)).decode()),
        ("public_key", lambda k: certificates.public_key_text(Ed25519PrivateKey.generate())),
        ("key_id", lambda k: "0" * 16),
    ],
)
def test_recorded_certificate_refuses_tampering(field: str, change: object) -> None:
    certificate = dict(json.loads(RECORDED.read_text())["certificate"])
    assert callable(change)
    certificate[field] = change(certificate[field])
    with pytest.raises(certificates.CertificateError):
        certificates.verify(certificate)
