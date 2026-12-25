"""Web Push: message encryption against RFC 8291's worked example and an independent decoder
(Mozilla's ``http_ece``), VAPID tokens (RFC 8292) verified with the public key, subscriptions,
delivery outcomes and the ``[alerts.push]`` configuration."""

from __future__ import annotations

import base64
import json
import logging
import os
import stat
from collections.abc import Callable
from pathlib import Path
from typing import Any

import http_ece
import httpx
import pytest
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature

from quantterminal_oms.keys import Secret
from quantterminal_oms.notify import (
    RECORD_SIZE,
    PushNotifier,
    PushSettings,
    encrypt,
    generate_vapid_key,
    load_vapid_key,
    post_webhook,
    public_key_b64,
    vapid_authorization,
)
from quantterminal_oms.server import ConfigError, alerts_of, main

pytestmark = pytest.mark.anyio


def b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def private(scalar_b64: str) -> ec.EllipticCurvePrivateKey:
    return ec.derive_private_key(int.from_bytes(unb64(scalar_b64), "big"), ec.SECP256R1())


class Browser:
    """A browser's push subscription keys."""

    def __init__(self) -> None:
        self.key = ec.generate_private_key(ec.SECP256R1())
        self.auth = os.urandom(16)
        self.p256dh = public_key_b64(self.key)

    def decrypt(self, body: bytes) -> bytes:
        plain: bytes = http_ece.decrypt(
            body, private_key=self.key, auth_secret=self.auth, version="aes128gcm"
        )
        return plain


def test_encryption_reproduces_rfc_8291_appendix_a() -> None:
    # RFC 8291, Appendix A: every input and the exact message.
    body = encrypt(
        b"When I grow up, I want to be a watermelon",
        "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
        "BTBZMqHH6r4Tts7J_aSIgg",
        sender=private("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
        salt=unb64("DGv6ra1nlYgDCS1FRnbzlw"),
    )
    assert b64(body) == (
        "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWA"
        "mS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxs"
        "j_Qulcy4a-fN"
    )


def test_each_message_has_a_fresh_key_and_salt_and_decrypts() -> None:
    browser = Browser()
    payload = json.dumps({"title": "BTC 1h", "body": "close crosses above 68000"}).encode()
    first = encrypt(payload, browser.p256dh, b64(browser.auth))
    second = encrypt(payload, browser.p256dh, b64(browser.auth))
    assert browser.decrypt(first) == payload
    assert browser.decrypt(second) == payload
    # Header: salt (16), record size (4), key id length (1), the sender's ephemeral key (65).
    assert first[:16] != second[:16]
    assert int.from_bytes(first[16:20], "big") == RECORD_SIZE
    assert first[20] == 65
    assert first[21:86] != second[21:86]
    assert len(first) == 86 + len(payload) + 1 + 16
    # Another browser's keys cannot read it.
    with pytest.raises(Exception):  # noqa: B017, PT011 - http_ece raises its own errors
        Browser().decrypt(first)


def test_bad_subscription_keys_are_refused() -> None:
    browser = Browser()
    auth = b64(browser.auth)
    with pytest.raises(ValueError, match="uncompressed P-256 point"):
        encrypt(b"x", b64(b"\x04" + b"\x00" * 10), auth)
    with pytest.raises(ValueError, match="not a point on P-256"):
        encrypt(b"x", b64(b"\x04" + b"\x01" * 64), auth)
    with pytest.raises(ValueError, match="16 bytes"):
        encrypt(b"x", browser.p256dh, b64(b"short"))
    with pytest.raises(ValueError, match="one record"):
        encrypt(b"x" * RECORD_SIZE, browser.p256dh, auth)


def verify_jwt(token: str, public: ec.EllipticCurvePublicKey) -> dict[str, Any]:
    header_b64, claims_b64, signature_b64 = token.split(".")
    assert json.loads(unb64(header_b64)) == {"typ": "JWT", "alg": "ES256"}
    raw = unb64(signature_b64)
    assert len(raw) == 64
    der = encode_dss_signature(int.from_bytes(raw[:32], "big"), int.from_bytes(raw[32:], "big"))
    public.verify(der, f"{header_b64}.{claims_b64}".encode(), ec.ECDSA(hashes.SHA256()))
    claims: dict[str, Any] = json.loads(unb64(claims_b64))
    return claims


def test_vapid_tokens_are_es256_jwts_for_the_push_origin() -> None:
    key = ec.generate_private_key(ec.SECP256R1())
    endpoint = "https://fcm.googleapis.com/fcm/send/abc:def"
    header = vapid_authorization(key, endpoint, "mailto:ops@example.com", 1_800_000_000)
    assert header.startswith("vapid t=")
    token_part, key_part = header.removeprefix("vapid ").split(", ")
    token = token_part.removeprefix("t=")
    assert key_part == f"k={public_key_b64(key)}"
    public = ec.EllipticCurvePublicKey.from_encoded_point(
        ec.SECP256R1(), unb64(key_part.removeprefix("k="))
    )
    claims = verify_jwt(token, public)
    assert claims == {
        "aud": "https://fcm.googleapis.com",
        "exp": 1_800_000_000 + 12 * 3600,
        "sub": "mailto:ops@example.com",
    }
    with pytest.raises(InvalidSignature):
        verify_jwt(token, ec.generate_private_key(ec.SECP256R1()).public_key())


def test_vapid_keys_load_from_pem_or_raw_and_are_generated_private(tmp_path: Path) -> None:
    key = ec.generate_private_key(ec.SECP256R1())
    pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.TraditionalOpenSSL,
        serialization.NoEncryption(),
    ).decode()
    raw = b64(key.private_numbers().private_value.to_bytes(32, "big"))
    assert public_key_b64(load_vapid_key(Secret(pem))) == public_key_b64(key)
    assert public_key_b64(load_vapid_key(Secret(raw))) == public_key_b64(key)
    other = ec.generate_private_key(ec.SECP384R1()).private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    with pytest.raises(ValueError, match="P-256"):
        load_vapid_key(Secret(other.decode()))
    with pytest.raises(ValueError, match="32 bytes"):
        load_vapid_key(Secret(b64(b"short")))

    path = tmp_path / "keys" / "vapid.pem"
    public = generate_vapid_key(path)
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert public_key_b64(load_vapid_key(Secret(path.read_text()))) == public
    with pytest.raises(FileExistsError):
        generate_vapid_key(path)


def test_the_cli_writes_a_vapid_key(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    path = tmp_path / "vapid.pem"
    assert main(["--vapid-keygen", str(path)]) == 0
    printed = capsys.readouterr().out.strip()
    assert printed == public_key_b64(load_vapid_key(Secret(path.read_text())))
    assert main(["--vapid-keygen", str(path)]) == 2


ENDPOINT = "https://fcm.googleapis.com/fcm/send/device-1"


def notifier_for(
    tmp_path: Path, handle: Callable[[httpx.Request], httpx.Response], **settings: Any
) -> PushNotifier:
    key = ec.generate_private_key(ec.SECP256R1())
    pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode()
    return PushNotifier(
        tmp_path / "oms.sqlite",
        PushSettings(
            vapid_key=Secret(pem),
            subject="mailto:ops@example.com",
            retry_delays_s=(0.01,),
            **settings,
        ),
        clock=lambda: 1_800_000_000_000,
        transport=httpx.MockTransport(handle),
    )


async def test_notifications_reach_each_subscription_encrypted(tmp_path: Path) -> None:
    received: list[httpx.Request] = []
    statuses = {ENDPOINT: [201], "https://updates.push.services.mozilla.com/wpush/v2/x": [503, 201]}

    def handle(request: httpx.Request) -> httpx.Response:
        received.append(request)
        queue = statuses[str(request.url)]
        return httpx.Response(queue.pop(0) if len(queue) > 1 else queue[0])

    push = notifier_for(tmp_path, handle)
    chrome, firefox = Browser(), Browser()
    push.subscribe(ENDPOINT, chrome.p256dh, b64(chrome.auth), "desk")
    push.subscribe(
        "https://updates.push.services.mozilla.com/wpush/v2/x", firefox.p256dh, b64(firefox.auth)
    )
    notification = {"title": "BTC reclaims 68k", "body": "BTCUSDT 1h at 68100", "tag": "t"}
    assert await push.send(notification) == {"sent": 2, "failed": 0, "gone": 0}
    assert len(received) == 3  # Firefox's push service answered 503 once
    for request in received:
        assert request.headers["content-encoding"] == "aes128gcm"
        assert request.headers["ttl"] == "86400"
        assert request.headers["urgency"] == "high"
        token = request.headers["authorization"].removeprefix("vapid t=").split(", ")[0]
        claims = verify_jwt(token, push.key.public_key())
        assert claims["aud"] == f"https://{request.url.host}"
    by_host = {r.url.host: r for r in received}
    assert json.loads(chrome.decrypt(by_host["fcm.googleapis.com"].content)) == notification
    assert [s.last_status for s in push.subscriptions()] == [201, 201]
    push.close()


async def test_gone_subscriptions_are_deleted_and_failures_counted(tmp_path: Path) -> None:
    codes = {"device-1": 410, "device-2": 400}

    def handle(request: httpx.Request) -> httpx.Response:
        return httpx.Response(codes[request.url.path.rsplit("/", 1)[-1]])

    push = notifier_for(tmp_path, handle)
    for name in codes:
        browser = Browser()
        push.subscribe(
            f"https://fcm.googleapis.com/fcm/send/{name}", browser.p256dh, b64(browser.auth)
        )
    assert await push.send({"title": "x"}) == {"sent": 0, "failed": 1, "gone": 1}
    assert [(s.endpoint.rsplit("/", 1)[-1], s.last_status) for s in push.subscriptions()] == [
        ("device-2", 400)
    ]
    with pytest.raises(ValueError, match="at most"):
        await push.send({"title": "x" * 4_000})
    push.close()


def test_subscriptions_only_point_at_push_services(tmp_path: Path) -> None:
    push = notifier_for(tmp_path, lambda _: httpx.Response(201), max_subscriptions=1)
    browser = Browser()
    auth = b64(browser.auth)
    for endpoint in (
        "http://fcm.googleapis.com/fcm/send/x",
        "https://169.254.169.254/latest/meta-data",
        "https://evil.example.com/fcm.googleapis.com",
        "https://fcm.googleapis.com.evil.example.com/x",
    ):
        with pytest.raises(ValueError, match=r"https URL|not a known push service"):
            push.subscribe(endpoint, browser.p256dh, auth)
    push.subscribe(ENDPOINT, browser.p256dh, auth)
    push.subscribe(ENDPOINT, browser.p256dh, auth, "renamed")  # replacing is not adding
    with pytest.raises(ValueError, match="at most 1"):
        push.subscribe("https://wns2-db5p.notify.windows.com/w/?token=x", browser.p256dh, auth)
    assert [s.label for s in push.subscriptions()] == ["renamed"]
    assert push.unsubscribe(ENDPOINT)
    assert not push.unsubscribe(ENDPOINT)
    push.close()


def test_push_configuration(tmp_path: Path) -> None:
    lake = str(tmp_path / "lake.duckdb")
    key_file = tmp_path / "vapid.pem"
    public = generate_vapid_key(key_file)
    table = {"vapid_key_file": str(key_file), "subject": "mailto:ops@example.com"}
    settings = alerts_of({"alerts": {"lake": lake, "live_actions": True, "push": table}})
    assert settings is not None
    assert settings.live_actions
    assert settings.push is not None
    assert public_key_b64(load_vapid_key(settings.push.vapid_key)) == public
    assert settings.push.ttl_s == 86_400
    assert "BEGIN" not in repr(settings)
    key_file.chmod(0o644)
    with pytest.raises(ConfigError, match="600"):
        alerts_of({"alerts": {"lake": lake, "push": table}})
    key_file.chmod(0o600)
    bad: list[tuple[dict[str, Any], str]] = [
        ({"vapid_key": "abc", "subject": "mailto:x@y.z"}, "not kept in the configuration"),
        ({**table, "subject": "ops@example.com"}, "mailto: or https:"),
        ({**table, "ttl_s": -1}, "ttl_s"),
        ({**table, "urgency": "now"}, "urgency"),
        ({**table, "endpoint": "x"}, "unknown keys"),
        ({"vapid_key_env": "VAPID", "subject": "mailto:x@y.z"}, "raw VAPID key is 32 bytes"),
    ]
    for push_table, message in bad:
        with pytest.raises(ConfigError, match=message):
            alerts_of({"alerts": {"lake": lake, "push": push_table}}, {"VAPID": "not a key!"})
    with pytest.raises(ConfigError, match="true or false"):
        alerts_of({"alerts": {"lake": lake, "live_actions": "yes"}})


async def test_no_address_that_is_a_secret_reaches_the_log(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.INFO)

    def handle(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200)

    push = notifier_for(tmp_path, handle)
    browser = Browser()
    push.subscribe(ENDPOINT, browser.p256dh, b64(browser.auth), "desk")
    await push.send({"title": "t"})
    push.close()
    await post_webhook(
        Secret("https://hooks.example.com/services/T0/B0/test-token?key=test-key"),
        {"a": 1},
        event_id="e1",
        secret=None,
        timeout_s=1.0,
        retry_delays_s=(),
        clock=lambda: 1,
        transport=httpx.MockTransport(handle),
    )
    lines = [r.getMessage() for r in caplog.records if r.name == "httpx"]
    assert [line.split('"')[0].strip() for line in lines] == [
        "HTTP Request: POST https://fcm.googleapis.com",
        "HTTP Request: POST https://hooks.example.com",
    ]
    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as http:
        await http.get("https://api.example.com/v1/time")
    assert "https://api.example.com/v1/time" in caplog.records[-1].getMessage()
