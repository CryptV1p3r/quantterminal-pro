"""The OMS MCP server through a real MCP client (in process) against the real API, engine,
paper venue and smart alerts: reads, paper brackets, the live-venue guard, smart alerts with
a disarmed-by-default bracket action, error messages and the token file rules."""

from __future__ import annotations

from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import httpx
import pytest
from mcp import Client
from test_api import SPEC, TOKEN, make_engine
from test_smart_alerts import RULE, T0, H, add_bars, below

from quantterminal_oms.alerts import AlertSettings
from quantterminal_oms.api import create_app
from quantterminal_oms.engine import Engine
from quantterminal_oms.mcp_server import build_server, read_token
from quantterminal_oms.smart_alerts import SmartAlerts
from quantterminal_oms.venues.paper import PaperConfig, PaperVenue

pytestmark = pytest.mark.anyio


class LiveLike(PaperVenue):
    simulated = False


@pytest.fixture
async def oms(tmp_path: Path) -> AsyncIterator[tuple[httpx.ASGITransport, Engine, Path]]:
    lake = tmp_path / "lake.duckdb"
    add_bars(lake, 0, below(150))
    engine, _ = make_engine(tmp_path)
    engine.venues["live"] = LiveLike(
        {"BTC-USDT": SPEC}, config=PaperConfig(latency_ms=0), clock=engine.clock
    )
    await engine.start()
    smart = SmartAlerts(
        tmp_path / "oms.sqlite",
        AlertSettings(lake=lake, live_actions=True),
        engine=engine,
    )
    app = create_app(engine, token=TOKEN, manage_engine=False, smart_alerts=smart)
    yield httpx.ASGITransport(app=app), engine, lake
    smart.close()
    await engine.stop()
    engine.store.close()


async def call(client: Client, tool: str, **arguments: Any) -> Any:
    result = await client.call_tool(tool, arguments)
    if result.is_error:
        text = " ".join(getattr(block, "text", "") for block in result.content)
        raise AssertionError(f"{tool} failed: {text}")
    content = result.structured_content
    assert content is not None
    return content.get("result", content) if set(content) == {"result"} else content


async def error_of(client: Client, tool: str, **arguments: Any) -> str:
    result = await client.call_tool(tool, arguments)
    assert result.is_error
    text = " ".join(getattr(block, "text", "") for block in result.content)
    prefix = f"Error executing tool {tool}: "
    assert text.startswith(prefix)
    return text.removeprefix(prefix)


BRACKET: dict[str, Any] = {
    "account_id": "acct",
    "venue": "paper",
    "symbol": "BTC-USDT",
    "side": "BUY",
    "entry_type": "LIMIT",
    "entry_price": 100.0,
    "qty": 1.0,
    "stop_price": 95.0,
    "targets": [{"target_price": 110.0, "qty_fraction": 1.0}],
}


async def test_tools_are_listed_with_their_risk(
    oms: tuple[httpx.ASGITransport, Engine, Path],
) -> None:
    transport, _, _ = oms
    server = build_server("http://oms", TOKEN, transport=transport)
    async with Client(server) as client:
        tools = {t.name: t for t in (await client.list_tools()).tools}
    assert {
        "oms_health",
        "list_brackets",
        "get_bracket",
        "positions",
        "preview_order",
        "place_bracket",
        "cancel_bracket",
        "flatten_bracket",
        "graduation_status",
        "compile_smart_alert",
        "create_smart_alert",
        "list_smart_alerts",
        "smart_alert_events",
        "run_smart_alert",
        "arm_smart_alert",
        "delete_smart_alert",
    } == set(tools)
    annotations = {name: t.annotations for name, t in tools.items()}
    assert annotations["list_brackets"] is not None
    assert annotations["list_brackets"].read_only_hint
    assert annotations["flatten_bracket"] is not None
    assert annotations["flatten_bracket"].destructive_hint


BY_ID = {
    "get_bracket": "order_id",
    "cancel_bracket": "order_id",
    "flatten_bracket": "order_id",
    "positions": "account_id",
    "graduation_status": "strategy_hash",
    "smart_alert_events": "alert_id",
    "run_smart_alert": "alert_id",
    "arm_smart_alert": "alert_id",
    "delete_smart_alert": "alert_id",
}


@pytest.mark.parametrize("tool", BY_ID)
async def test_an_id_stays_one_segment_of_the_address(tool: str) -> None:
    sent: list[str] = []

    def answer(request: httpx.Request) -> httpx.Response:
        sent.append(request.url.raw_path.decode())
        return httpx.Response(404, json={"detail": "unknown"})

    server = build_server("http://oms", TOKEN, transport=httpx.MockTransport(answer))
    async with Client(server) as client:
        for wrong in ("../health", "b1/orders?", "a/b", "..", "."):
            assert "is not an id" in await error_of(client, tool, **{BY_ID[tool]: wrong})
        assert sent == []
        await error_of(client, tool, **{BY_ID[tool]: "%2e%2e?a#b c"})
    assert len(sent) == 1
    assert "/%252e%252e%3Fa%23b%20c" in sent[0]


async def test_paper_brackets_and_the_live_guard(
    oms: tuple[httpx.ASGITransport, Engine, Path],
) -> None:
    transport, engine, _ = oms
    server = build_server("http://oms", TOKEN, transport=transport)
    async with Client(server) as client:
        health = await call(client, "oms_health")
        assert health["simulated_venues"] == ["paper"]
        assert health["live_orders_allowed_here"] is False
        placed = await call(client, "place_bracket", **BRACKET, order_id="mcp-1")
        assert placed["order"]["order_id"] == "mcp-1"
        assert engine.get("mcp-1").order.stop_loss_leg.stop_price == 95.0
        listed = await call(client, "list_brackets", account_id="acct")
        assert [b["order"]["order_id"] for b in listed] == ["mcp-1"]
        assert (await call(client, "get_bracket", order_id="mcp-1"))["state"] == placed["state"]
        refused = await error_of(client, "place_bracket", **{**BRACKET, "venue": "live"})
        assert "live is not a simulated venue" in refused
        assert "--allow-live" in refused
        cancelled = await call(client, "cancel_bracket", order_id="mcp-1")
        assert cancelled["order"]["order_id"] == "mcp-1"
        for _ in range(5):
            await engine.idle()
        assert engine.get("mcp-1").terminal
        missing = await error_of(client, "get_bracket", order_id="nope")
        assert missing == "OMS 404: unknown bracket nope"
        bad = await error_of(client, "place_bracket", **{**BRACKET, "stop_price": 105.0})
        assert bad.startswith("OMS 422")

    live = build_server("http://oms", TOKEN, allow_live=True, transport=transport)
    async with Client(live) as client:
        placed = await call(
            client, "place_bracket", **{**BRACKET, "venue": "live", "order_id": "mcp-live"}
        )
        assert placed["order"]["venue"] == "live"

    wrong = build_server("http://oms", "not-the-token", transport=transport)
    async with Client(wrong) as client:
        assert "refused the token" in await error_of(client, "oms_health")


async def test_only_a_server_with_live_allowed_ends_a_live_bracket(
    oms: tuple[httpx.ASGITransport, Engine, Path],
) -> None:
    transport, engine, _ = oms
    live = build_server("http://oms", TOKEN, allow_live=True, transport=transport)
    paper = build_server("http://oms", TOKEN, transport=transport)
    async with Client(live) as client:
        for order_id in ("live-1", "live-2"):
            await call(
                client, "place_bracket", **{**BRACKET, "venue": "live", "order_id": order_id}
            )
    await engine.idle()
    async with Client(paper) as client:
        for tool, doing in (
            ("cancel_bracket", "cancelling a bracket"),
            ("flatten_bracket", "closing a bracket"),
        ):
            refused = await error_of(client, tool, order_id="live-1")
            assert refused.startswith(f"live is not a simulated venue: {doing}")
            assert "--allow-live" in refused
        await engine.idle()
        assert not engine.get("live-1").terminal
        # Reading a live bracket stays open to it, and so does a paper one.
        assert (await call(client, "get_bracket", order_id="live-1"))["order"]["venue"] == "live"
        await call(client, "place_bracket", **BRACKET, order_id="paper-1")
        await call(client, "flatten_bracket", order_id="paper-1")
    async with Client(live) as client:
        await call(client, "cancel_bracket", order_id="live-1")
        await call(client, "flatten_bracket", order_id="live-2")
    for _ in range(5):
        await engine.idle()
    assert all(engine.get(i).terminal for i in ("live-1", "live-2", "paper-1"))


async def test_smart_alerts_through_mcp(oms: tuple[httpx.ASGITransport, Engine, Path]) -> None:
    transport, engine, lake = oms
    server = build_server("http://oms", TOKEN, transport=transport)
    async with Client(server) as client:
        rule = await call(client, "compile_smart_alert", text=RULE)
        assert rule["explain"] == "close crosses above 68000"
        unreadable = await error_of(client, "compile_smart_alert", text="BTC reclaims banana")
        assert unreadable.startswith("OMS 422")
        assert "(at " in unreadable
        bracket = {
            "account_id": "acct",
            "venue": "paper",
            "symbol": "BTC-USDT",
            "side": "BUY",
            "qty": 0.01,
            "stop": {"kind": "percent", "value": 1},
            "targets": [{"r": 2, "qty_fraction": 1}],
            "armed": True,  # ignored: MCP-created actions start disarmed
        }
        created = await call(client, "create_smart_alert", text=RULE, bracket=bracket)
        alert_id = created["alert_id"]
        assert created["action"]["armed"] is False
        await call(client, "run_smart_alert", alert_id=alert_id)
        add_bars(lake, 150, [68_500.0])
        ran = await call(client, "run_smart_alert", alert_id=alert_id)
        assert ran["event"]["kind"] == "fired"
        assert ran["event"]["action"] is None  # not armed: it only notified
        armed = await call(client, "arm_smart_alert", alert_id=alert_id)
        assert armed["action"]["armed"] is True
        add_bars(lake, 151, [67_900.0, 68_400.0])
        ran = await call(client, "run_smart_alert", alert_id=alert_id)
        assert ran["event"]["action"]["status"] == "submitted"
        order_id = ran["event"]["action"]["order_id"]
        assert order_id == f"alert-{alert_id[:16]}-{T0 + 152 * H}"
        assert engine.get(order_id).order.qty == 0.01
        events = await call(client, "smart_alert_events", alert_id=alert_id)
        assert [e["kind"] for e in events] == ["fired", "fired"]
        assert [a["alert_id"] for a in await call(client, "list_smart_alerts")] == [alert_id]

        live = await call(
            client, "create_smart_alert", text=RULE, bracket={**bracket, "venue": "live"}
        )
        refused = await error_of(client, "arm_smart_alert", alert_id=live["alert_id"])
        assert "arming a bracket on it needs" in refused
        assert await call(client, "delete_smart_alert", alert_id=alert_id) == {"deleted": alert_id}


def test_the_token_comes_from_the_environment_or_a_private_file(tmp_path: Path) -> None:
    assert read_token({}) is None
    assert read_token({"QT_OMS_TOKEN": " abc \n"}) == "abc"
    file = tmp_path / "oms.token"
    file.write_text("from-file\n")
    file.chmod(0o600)
    assert read_token({"QT_OMS_TOKEN_FILE": str(file)}) == "from-file"
    file.chmod(0o640)
    with pytest.raises(ValueError, match="chmod 600"):
        read_token({"QT_OMS_TOKEN_FILE": str(file)})
    with pytest.raises(ValueError, match="not both"):
        read_token({"QT_OMS_TOKEN": "a", "QT_OMS_TOKEN_FILE": str(file)})


def test_http_transport_never_allows_live_venues(capsys: pytest.CaptureFixture[str]) -> None:
    from quantterminal_oms.mcp_server import main

    with pytest.raises(SystemExit) as exit_info:
        main(["--http", "8799", "--allow-live"])
    assert exit_info.value.code == 2
    assert "--allow-live is only available over stdio" in capsys.readouterr().err


def test_http_needs_a_token_of_its_own(
    capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    from quantterminal_oms.mcp_server import main

    for name in ("QT_MCP_TOKEN", "QT_MCP_TOKEN_FILE", "QT_OMS_TOKEN_FILE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("QT_OMS_TOKEN", "test-oms-token")
    with pytest.raises(SystemExit) as exit_info:
        main(["--http", "8799"])
    assert exit_info.value.code == 2
    assert "QT_MCP_TOKEN_FILE" in capsys.readouterr().err
    # The OMS token opens the OMS itself, so MCP clients do not get to hold it.
    monkeypatch.setenv("QT_MCP_TOKEN", "test-oms-token")
    with pytest.raises(SystemExit) as exit_info:
        main(["--http", "8799"])
    assert exit_info.value.code == 2
    assert "the OMS token" in capsys.readouterr().err
