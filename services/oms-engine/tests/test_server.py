"""The ``quantterminal-oms`` entry point: configuration, secret handling and a served API."""

from __future__ import annotations

import asyncio
import os
import socket
import sys
from pathlib import Path
from typing import Any

import httpx
import pytest
import uvicorn
import websockets

from quantterminal_oms.api import create_app
from quantterminal_oms.server import (
    BUILDERS,
    ConfigError,
    build,
    describe,
    load,
    main,
    read_secret,
)
from quantterminal_oms.venues.ccxt_venue import CcxtVenue
from quantterminal_oms.venues.hyperliquid import HyperliquidVenue
from quantterminal_oms.venues.ibkr import IbkrVenue
from quantterminal_oms.venues.paper import PaperVenue
from quantterminal_oms.venues.remote import DYDX_CAPABILITIES, RemoteVenue
from quantterminal_oms.venues.tradovate import TradovateVenue

PAPER = {
    "kind": "paper",
    "taker_fee": 0.0004,
    "instruments": {"BTC-USDT": {"tick_size": 0.1, "lot_size": 0.001, "min_qty": 0.001}},
}


def server(tmp_path: Path, **changes: Any) -> dict[str, Any]:
    return {
        "database": str(tmp_path / "oms.sqlite"),
        "vault": str(tmp_path / "vault.sqlite"),
        "vault_key_file": str(tmp_path / "vault.key"),
        **changes,
    }


def secret_file(tmp_path: Path, name: str, value: str, mode: int = 0o600) -> str:
    path = tmp_path / name
    path.write_text(value + "\n")
    path.chmod(mode)
    return str(path)


def test_builds_every_kind_of_venue_without_connecting(tmp_path: Path) -> None:
    environ = {
        "BINANCE_KEY": "k",
        "BINANCE_SECRET": "s",
        "TV_NAME": "trader",
        "TV_PASSWORD": "pw",
        "TV_CID": "8",
        "TV_SEC": "sec",
    }
    raw = {
        "server": server(tmp_path),
        "venues": {
            "paper": PAPER,
            "hyperliquid": {"kind": "hyperliquid", "network": "testnet"},
            "binance": {
                "kind": "ccxt",
                "exchange": "binanceusdm",
                "market_type": "swap",
                "account_id": "main",
                "api_key_env": "BINANCE_KEY",
                "secret_env": "BINANCE_SECRET",
                "sandbox": True,
            },
            "ibkr": {
                "kind": "ibkr",
                "client_id": 17,
                "account_id": "DU1234567",
                "contracts": {
                    "ES": {
                        "secType": "FUT",
                        "symbol": "ES",
                        "lastTradeDateOrContractMonth": "202703",
                        "exchange": "CME",
                        "currency": "USD",
                    }
                },
            },
            "tradovate": {
                "kind": "tradovate",
                "account": "DEMO123",
                "name_env": "TV_NAME",
                "password_env": "TV_PASSWORD",
                "app_id": "QuantTerminal",
                "app_version": "0.1.0",
                "cid_env": "TV_CID",
                "sec_env": "TV_SEC",
                "device_id": "desk-1",
            },
            "dydx": {
                "kind": "remote",
                "url": "ws://127.0.0.1:8765",
                "token_file": secret_file(tmp_path, "daemon.token", "t" * 32),
            },
        },
    }
    built = build(raw, environ=environ)
    kinds = {name: type(venue) for name, venue in built.venues.items()}
    assert kinds == {
        "paper": PaperVenue,
        "hyperliquid": HyperliquidVenue,
        "binance": CcxtVenue,
        "ibkr": IbkrVenue,
        "tradovate": TradovateVenue,
        "dydx": RemoteVenue,
    }
    dydx = built.venues["dydx"]
    assert isinstance(dydx, RemoteVenue)
    assert dydx.capabilities == DYDX_CAPABILITIES
    assert built.vault is not None
    assert built.hyperliquid is not None
    assert (tmp_path / "vault.key").stat().st_mode & 0o077 == 0
    lines = describe(built)
    assert any(line.startswith("venue dydx: RemoteVenue (native stops)") for line in lines)
    assert "t" * 32 not in "\n".join(lines)
    built.engine.store.close()
    built.vault.close()


def test_secrets_are_never_read_from_the_file_itself(tmp_path: Path) -> None:
    venue = {"kind": "remote", "url": "ws://127.0.0.1:8765", "token": "inline-secret"}
    with pytest.raises(ConfigError, match="not kept in the configuration file"):
        build({"server": server(tmp_path), "venues": {"dydx": venue}}, environ={})


def test_secret_files_must_be_private(tmp_path: Path) -> None:
    shared = secret_file(tmp_path, "shared.token", "value", mode=0o644)
    with pytest.raises(ConfigError, match="readable by other users"):
        read_secret({"token_file": shared}, "token", "venues.dydx")
    private = secret_file(tmp_path, "private.token", "value")
    secret = read_secret({"token_file": private}, "token", "venues.dydx")
    assert secret is not None
    assert secret.reveal() == "value"
    with pytest.raises(ConfigError, match="is not set"):
        read_secret({"token_env": "QT_NOT_SET"}, "token", "venues.dydx", environ={})


def test_a_public_address_needs_a_token(tmp_path: Path) -> None:
    raw = {"server": server(tmp_path, host="0.0.0.0"), "venues": {"paper": PAPER}}
    with pytest.raises(ConfigError, match="bearer token"):
        build(raw, environ={})
    raw["server"]["token_env"] = "OMS_TOKEN"
    built = build(raw, environ={"OMS_TOKEN": "x" * 32})
    assert built.settings.token is not None
    built.engine.store.close()


def test_cors_origins_are_explicit(tmp_path: Path) -> None:
    web = "http://localhost:5173"
    desktop = ("tauri://localhost", "http://tauri.localhost")
    raw = {"server": server(tmp_path, cors_origins=[web, *desktop]), "venues": {"paper": PAPER}}
    built = build(raw, environ={})
    assert built.settings.cors_origins == (web, *desktop)
    built.engine.store.close()
    bad_origins = [
        ("*", "any web page"),
        ("http://x.test/path", "not an origin"),
        ("ftp://x", "not an origin"),
        ("tauri://evil.test", "not an origin"),
    ]
    for bad, message in bad_origins:
        raw = {"server": server(tmp_path, cors_origins=[bad]), "venues": {"paper": PAPER}}
        with pytest.raises(ConfigError, match=message):
            build(raw, environ={})


@pytest.mark.parametrize(
    ("venues", "message"),
    [
        ({}, "at least one venue"),
        ({"x": {"kind": "nope"}}, "kind must be one of"),
        ({"x": {"kind": "paper", "instruments": {}}}, "at least one symbol"),
        ({"x": {"kind": "ccxt", "exchange": "nowhere"}}, "no exchange"),
        ({"hl": {"kind": "hyperliquid"}}, "must be named 'hyperliquid'"),
        ({"d": {"kind": "remote", "url": "http://x", "token_env": "T"}}, "ws://"),
        (
            {"d": {"kind": "remote", "url": "ws://10.0.0.5:8765", "token_env": "T"}},
            "only to loopback",
        ),
    ],
)
def test_rejects_bad_configurations(tmp_path: Path, venues: dict[str, Any], message: str) -> None:
    with pytest.raises(ConfigError, match=message):
        build({"server": server(tmp_path), "venues": venues}, environ={"T": "t"})


def test_check_validates_a_file(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    config = tmp_path / "oms.toml"
    config.write_text(
        f"""
[server]
database = "{tmp_path / "oms.sqlite"}"

[venues.paper]
kind = "paper"
instruments = {{ "BTC-USDT" = {{ tick_size = 0.1, lot_size = 0.001 }} }}
"""
    )
    assert load(config)["venues"]["paper"]["kind"] == "paper"
    assert main(["--config", str(config), "--check"]) == 0
    assert "venue paper: PaperVenue" in capsys.readouterr().err
    assert main(["--config", str(tmp_path / "missing.toml"), "--check"]) == 2


def test_a_paper_venue_keeps_its_state_beside_the_database(tmp_path: Path) -> None:
    def state_of(venue: dict[str, Any]) -> Path | None:
        built = build({"server": server(tmp_path), "venues": {"paper": venue}})
        try:
            paper = built.engine.venues["paper"]
            assert isinstance(paper, PaperVenue)
            return paper._state_path
        finally:
            built.close()

    assert state_of(PAPER) == tmp_path / "paper.state.json"
    assert state_of({**PAPER, "state": str(tmp_path / "own.json")}) == tmp_path / "own.json"


@pytest.mark.anyio
async def test_serves_the_api_for_a_configured_venue(tmp_path: Path) -> None:
    raw = {
        "server": server(tmp_path, token_env="OMS_TOKEN"),
        "venues": {"paper": PAPER},
    }
    token = "k" * 32
    built = build(raw, environ={**os.environ, "OMS_TOKEN": token})
    assert built.settings.token is not None
    app = create_app(built.engine, token=built.settings.token.reveal(), vault=built.vault)
    config = uvicorn.Config(app, host="127.0.0.1", port=0, log_level="warning")
    uv = uvicorn.Server(config)
    task = asyncio.create_task(uv.serve())
    async with asyncio.timeout(10):
        while not uv.started:
            if task.done():
                task.result()
            await asyncio.sleep(0.01)
    port = uv.servers[0].sockets[0].getsockname()[1]
    try:
        async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}", trust_env=False) as http:
            health = await http.get("/health", headers={"Authorization": f"Bearer {token}"})
            assert health.status_code == 200
            refused = await http.get("/health", headers={"Authorization": "Bearer wrong"})
            assert refused.status_code == 401
    finally:
        uv.should_exit = True
        await task


@pytest.mark.anyio
async def test_a_token_in_an_address_does_not_reach_the_log(tmp_path: Path) -> None:
    token = "example-0123456789-token"
    config = tmp_path / "oms.toml"
    config.write_text(
        f"""
[server]
database = "{tmp_path / "oms.sqlite"}"
token_env = "QT_TEST_TOKEN"

[venues.paper]
kind = "paper"
instruments = {{ "BTC-USDT" = {{ tick_size = 0.1, lot_size = 0.001 }} }}
"""
    )
    with socket.socket() as free:
        free.bind(("127.0.0.1", 0))
        port = free.getsockname()[1]
    log = tmp_path / "oms.log"
    with log.open("wb") as out:
        server = await asyncio.create_subprocess_exec(
            *(sys.executable, "-m", "quantterminal_oms.server"),
            *("--config", str(config), "--port", str(port)),
            env={**os.environ, "QT_TEST_TOKEN": token},
            stdout=out,
            stderr=out,
        )
        try:
            url = f"ws://127.0.0.1:{port}/v1/stream?token={token}"
            async with asyncio.timeout(30):
                while True:
                    try:
                        async with websockets.connect(url, proxy=None) as stream:
                            await stream.ping()
                        break
                    except OSError:
                        await asyncio.sleep(0.1)
        finally:
            server.terminate()
            await server.wait()
    text = log.read_text()
    assert "/v1/stream?token=[redacted]" in text
    assert token not in text


def test_the_example_configuration_matches_the_documented_one() -> None:
    import quantterminal_oms.server as module

    example = Path(__file__).resolve().parents[1] / "oms.example.toml"
    raw = load(example)
    assert {table["kind"] for table in raw["venues"].values()} == set(BUILDERS)
    documented = module.__doc__ or ""
    for name, table in raw["venues"].items():
        assert f"[venues.{name}]" in documented
        assert f'kind = "{table["kind"]}"' in documented
    # A copy of the example asks for a token, on a loopback address too.
    assert raw["server"]["token_file"] == "~/.quantterminal/oms.token"
    assert '    token_file = "~/.quantterminal/oms.token"' in documented
