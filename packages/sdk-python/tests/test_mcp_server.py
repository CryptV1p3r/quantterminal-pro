"""The research MCP server through a real MCP client (in process), step by step and at once."""

from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import httpx
import httpx2
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from mcp import Client
from mcp.client.streamable_http import streamable_http_client

from quantterminal import certificates, quant
from quantterminal.mcp_http import token_from
from quantterminal.mcp_server import build_server, main

pytestmark = pytest.mark.anyio

REQUEST = (
    "fetch BTC 1h data -> find bullish engulfing -> build a strategy with $1,000 capital "
    "-> backtest"
)
STEPS = [
    "extract_chart_context",
    "detect_pattern",
    "compile_strategy",
    "run_backtest",
    "run_6_quant_checks",
    "emit_artifacts",
]


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


@pytest.fixture
def key() -> Ed25519PrivateKey:
    return Ed25519PrivateKey.generate()


async def call(client: Client, tool: str, **arguments: Any) -> dict[str, Any]:
    result = await client.call_tool(tool, arguments)
    if result.is_error:
        text = " ".join(getattr(block, "text", "") for block in result.content)
        raise AssertionError(f"{tool} failed: {text}")
    content: dict[str, Any] | None = result.structured_content
    assert content is not None
    return content


async def test_lists_the_pipeline_tools(candle_lake_file: Path, tmp_path: Path) -> None:
    server = build_server(candle_lake_file, tmp_path / "runs")
    async with Client(server) as client:
        tools = {t.name: t for t in (await client.list_tools()).tools}
    assert set(STEPS) <= set(tools)
    assert {
        "chart_to_backtest",
        "verify_certificate",
        "lake_instruments",
        "backtest_strategy",
        "compile_alert",
        "evaluate_alert",
        "portfolio_risk",
        "stress_scenarios",
    } <= set(tools)
    annotations = tools["lake_instruments"].annotations
    assert annotations is not None
    assert annotations.read_only_hint is True


async def test_runs_the_steps_one_by_one(
    candle_lake_file: Path, tmp_path: Path, key: Ed25519PrivateKey
) -> None:
    server = build_server(candle_lake_file, tmp_path / "runs", signing_key=key)
    async with Client(server) as client:
        listed = await call(client, "lake_instruments")
        assert listed["instruments"][0]["bars"] == 3000

        started = await call(client, "extract_chart_context", request=REQUEST)
        run_id = started["run_id"]
        assert started["data"]["symbol"] == "BTCUSDT"
        assert started["data"]["bars"] == 3000
        assert started["plan"]["capital"] == 1000

        detected = await call(client, "detect_pattern", run_id=run_id, occurrences_shown=5)
        assert detected["pattern"] == "cdl_engulfing"
        assert len(detected["occurrences"]) == 5 < detected["occurrence_count"]

        compiled = await call(client, "compile_strategy", run_id=run_id, fee_rate=0.0004)
        assert len(compiled["strategy_hash"]) == 64
        assert compiled["config"]["costs"]["fee_rate"] == 0.0004

        tested = await call(client, "run_backtest", run_id=run_id)
        assert tested["strategy_hash"] == compiled["strategy_hash"]
        assert tested["trade_count"] == tested["metrics"]["trade_count"]

        checked = await call(client, "run_6_quant_checks", run_id=run_id, monte_carlo_paths=2000)
        assert [v["check"] for v in checked["verdicts"]] == list(quant.CHECK_NAMES)
        assert checked["checks"]["monte_carlo"]["paths"] == 2000

        emitted = await call(client, "emit_artifacts", run_id=run_id)
        assert emitted["certificate_key_id"] == certificates.key_id(key)
        assert set(emitted["files"]) >= {"certificate.json", "strategy.py", "sensitivity.svg"}
        assert emitted["passed"] is checked["passed"]

        verified = await call(client, "verify_certificate", run_id=run_id)
        assert verified["valid"] is True
        assert "reproduced" in verified["checks_held"]
        assert verified["payload"]["strategy"]["costs"]["fee_rate"] == 0.0004

        directory = Path(emitted["directory"])
        (directory / "validation.json").write_text("{}")
        broken = await call(client, "verify_certificate", run_id=run_id, reproduce=False)
        assert broken == {"valid": False, "reason": "validation.json is not the certified report"}


async def test_chart_to_backtest_in_one_call(
    candle_lake_file: Path, tmp_path: Path, key: Ed25519PrivateKey
) -> None:
    server = build_server(candle_lake_file, tmp_path / "runs", signing_key=key)
    async with Client(server) as client:
        done = await call(client, "chart_to_backtest", request=REQUEST, monte_carlo_paths=2000)
    assert [s["name"] for s in done["steps"]] == STEPS
    assert len(done["verdicts"]) == 6
    certificate = json.loads(Path(done["files"]["certificate.json"]).read_text())
    assert certificates.verify(certificate)["data"]["symbol"] == "BTCUSDT"


async def test_research_tools(candle_lake_file: Path, tmp_path: Path) -> None:
    server = build_server(candle_lake_file, tmp_path / "runs")
    async with Client(server) as client:
        patterns = await call(client, "list_patterns")
        assert {"id": "cdl_hammer", "name": "Hammer"} in patterns["patterns"]

        spec = quant.sample("ema_cross")
        tested = await call(
            client,
            "backtest_strategy",
            spec=spec,
            symbol="BTCUSDT",
            venue="binance",
            timeframe="1h",
            start="2025-01-01",
            validate=True,
        )
        assert tested["strategy_hash"] == quant.strategy_hash(spec)
        assert tested["bars"] < 3000
        assert len(tested["verdicts"]) == 6

        rule = await call(client, "compile_alert", text="alert me if BTC drops 5% in 4 hours")
        assert rule["symbol"] == "BTC"
        assert rule["expr"]["op"] in ("compare", "sequence")
        evaluated = await call(
            client,
            "evaluate_alert",
            text="close crosses above the 20 ema",
            symbol="BTCUSDT",
            venue="binance",
            timeframe="1h",
        )
        assert evaluated["fired_ts"]
        assert isinstance(evaluated["fires_now"], bool)

        scenarios = await call(client, "stress_scenarios")
        assert len(scenarios["scenarios"]) == 4

        report = await call(
            client,
            "portfolio_risk",
            holdings=[{"symbol": "BTCUSDT", "venue": "binance", "quantity": 0.5}],
            timeframe="1h",
            monte_carlo_paths=1000,
        )
        assert [v["confidence"] for v in report["var"]] == [0.95, 0.99]
        assert report["stress"][3]["id"] == "crypto_winter_60"


async def test_errors_are_reported_not_raised(candle_lake_file: Path, tmp_path: Path) -> None:
    server = build_server(candle_lake_file, tmp_path / "runs")
    async with Client(server) as client:
        result = await client.call_tool("detect_pattern", {"run_id": "../../etc"})
        assert result.is_error
        result = await client.call_tool("extract_chart_context", {"request": "fetch DOGE 1h"})
        assert result.is_error
        text = " ".join(getattr(b, "text", "") for b in result.content)
        assert "no instrument in the lake matches 'DOGE'" in text
    missing = build_server(tmp_path / "nowhere.duckdb", tmp_path / "runs")
    async with Client(missing) as client:
        result = await client.call_tool("lake_instruments", {})
        assert result.is_error


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port: int = sock.getsockname()[1]
        return port


async def test_serves_streamable_http_on_loopback(candle_lake_file: Path, tmp_path: Path) -> None:
    """``--http PORT``: the same tools over streamable HTTP, bound to 127.0.0.1 only and for
    callers with the token only."""
    port = _free_port()
    token_file = tmp_path / "mcp.token"
    token_file.write_text("test-mcp-token\n")
    token_file.chmod(0o600)
    process = subprocess.Popen(
        [
            sys.executable,
            "-c",
            "from quantterminal.mcp_server import main; main()",
            "--lake",
            str(candle_lake_file),
            "--runs",
            str(tmp_path / "runs"),
            "--http",
            str(port),
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        env={**os.environ, "QT_MCP_TOKEN_FILE": str(token_file)},
    )
    bearer = {"Authorization": "Bearer test-mcp-token"}
    try:
        deadline = time.monotonic() + 60
        while True:
            try:
                socket.create_connection(("127.0.0.1", port), timeout=0.5).close()
                break
            except OSError:
                if process.poll() is not None or time.monotonic() > deadline:
                    stderr = process.stderr.read().decode() if process.stderr else ""
                    raise AssertionError(f"the HTTP server did not start: {stderr}") from None
                time.sleep(0.2)
        async with (
            httpx2.AsyncClient(headers=bearer) as signed,
            Client(
                streamable_http_client(f"http://127.0.0.1:{port}/mcp", http_client=signed)
            ) as client,
        ):
            tools = {t.name for t in (await client.list_tools()).tools}
            assert set(STEPS) <= tools
            instruments = await call(client, "lake_instruments")
        assert instruments
        # A web page must not drive the tools through DNS rebinding or a cross-origin request:
        # foreign Host and Origin headers are refused before any tool runs.
        initialize = {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": {"name": "page", "version": "1"},
            },
        }
        accept = {"Accept": "application/json, text/event-stream"}
        headers = {**accept, **bearer}
        async with httpx.AsyncClient(timeout=10) as http:
            url = f"http://127.0.0.1:{port}/mcp"
            # Every program of the computer reaches the port; only those with the token get in.
            for sent in ({}, {"Authorization": "Bearer test-other"}, {"Authorization": "Bearer"}):
                refused = await http.post(url, json=initialize, headers={**accept, **sent})
                assert refused.status_code == 401
                assert refused.headers["www-authenticate"] == "Bearer"
            assert (await http.post(url, json=initialize, headers=headers)).status_code == 200
            evil_origin = await http.post(
                url, json=initialize, headers={**headers, "Origin": "http://evil.example"}
            )
            assert evil_origin.status_code == 403
            evil_host = await http.post(
                url, json=initialize, headers={**headers, "Host": f"evil.example:{port}"}
            )
            assert evil_host.status_code in (400, 403, 421)
        # Loopback only: the port is not bound on the other interfaces.
        addresses = {
            info[4][0] for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)
        } - {"127.0.0.1"}
        for address in addresses:
            with socket.socket() as other:
                other.settimeout(0.5)
                assert other.connect_ex((address, port)) != 0
    finally:
        process.terminate()
        process.wait(timeout=30)


def test_http_needs_a_token(
    candle_lake_file: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("QT_MCP_TOKEN", raising=False)
    monkeypatch.delenv("QT_MCP_TOKEN_FILE", raising=False)
    with pytest.raises(SystemExit) as exit_info:
        main(["--lake", str(candle_lake_file), "--http", "8799"])
    assert exit_info.value.code == 2
    assert "QT_MCP_TOKEN_FILE" in capsys.readouterr().err


def test_a_token_comes_from_the_environment_or_a_private_file(tmp_path: Path) -> None:
    assert token_from({}, "QT_MCP_TOKEN") is None
    assert token_from({"QT_MCP_TOKEN": " test \n"}, "QT_MCP_TOKEN") == "test"
    file = tmp_path / "mcp.token"
    file.write_text("test-from-file\n")
    file.chmod(0o600)
    named = {"QT_MCP_TOKEN_FILE": str(file)}
    assert token_from(named, "QT_MCP_TOKEN") == "test-from-file"
    with pytest.raises(ValueError, match="not both"):
        token_from({**named, "QT_MCP_TOKEN": "test"}, "QT_MCP_TOKEN")
    file.write_text("\n")
    with pytest.raises(ValueError, match="is empty"):
        token_from(named, "QT_MCP_TOKEN")
    file.chmod(0o644)
    with pytest.raises(ValueError, match="chmod 600"):
        token_from(named, "QT_MCP_TOKEN")
