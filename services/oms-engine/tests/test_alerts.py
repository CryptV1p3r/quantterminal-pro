"""Screener alerts: English screens compiled by the server and re-run on a lake file, with the
entered/left diff, error and recovery events, signed webhook deliveries, the HTTP routes, the
WebSocket stream and the ``[alerts]`` configuration."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import os
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Any

import duckdb
import httpx
import pytest
import uvicorn
import websockets
from test_api import AUTH, TOKEN, make_engine

from quantterminal import DataLake
from quantterminal.screener import ScreenerError
from quantterminal_oms.alerts import (
    AlertError,
    AlertEvent,
    AlertSettings,
    ScreenerAlerts,
    UnknownAlertError,
)
from quantterminal_oms.api import create_app
from quantterminal_oms.keys import Secret
from quantterminal_oms.server import ConfigError, alerts_of, build, describe

pytestmark = pytest.mark.anyio

DAY = 86_400_000
T0 = 1_796_601_600_000  # 2026-12-07 00:00 UTC


class Clock:
    def __init__(self) -> None:
        self.now = T0 + 3 * DAY

    def __call__(self) -> int:
        self.now += 1
        return self.now


def write_bars(lake_path: Path, rows: list[tuple[str, str, str, int, float]]) -> None:
    """Daily bars (symbol, venue, asset class, day, close) appended to the lake file."""
    with DataLake(lake_path) as lake:
        for symbol, venue, asset, day, close in rows:
            lake.con.execute(
                "INSERT INTO normalized_bars VALUES (?, ?, ?, '1d', make_timestamp(? * 1000),"
                " ?, ?, ?, ?, 1000, 0, 1, NULL, NULL)",
                [symbol, venue, asset, T0 + day * DAY, close, close, close, close],
            )


@pytest.fixture
def lake_path(tmp_path: Path) -> Path:
    path = tmp_path / "lake.duckdb"
    write_bars(
        path,
        [
            ("AAAUSDT", "binance", "CRYPTO", 0, 120.0),
            ("BBBUSDT", "binance", "CRYPTO", 0, 90.0),
            ("CCC", "nasdaq", "EQUITY", 0, 500.0),  # an equity never enters a coin screen
        ],
    )
    return path


def alerts_for(tmp_path: Path, lake: Path | None, **settings: Any) -> ScreenerAlerts:
    return ScreenerAlerts(
        tmp_path / "oms.sqlite", AlertSettings(lake=lake, **settings), clock=Clock()
    )


def symbols(rows: list[dict[str, Any]]) -> list[str]:
    return [str(r["symbol"]) for r in rows]


async def test_definitions_are_compiled_and_checked(tmp_path: Path, lake_path: Path) -> None:
    alerts = alerts_for(tmp_path, lake_path, max_alerts=2)
    with pytest.raises(ScreenerError) as caught:
        alerts.create("coins with rsi < banana")
    assert "coins with rsi < banana"[caught.value.start : caught.value.end] == "banana"
    with pytest.raises(AlertError, match="at least 5"):
        alerts.create("coins with price > 100", interval_s=1)
    with pytest.raises(AlertError, match="no webhook"):
        alerts.create("coins with price > 100", webhook=True)
    with pytest.raises(AlertError, match="unknown screener options"):
        alerts.create("coins with price > 100", options={"sql": "DROP TABLE x"})
    with pytest.raises(AlertError, match="empty"):
        alerts.create("   ")
    first = alerts.create("coins with price > 100", name="  Coins over 100 ")
    assert (first.name, first.interval_s, first.trigger) == ("Coins over 100", 60.0, "enter")
    alerts.create("stocks with price > 100", options={"timeframe": "1d"})
    with pytest.raises(AlertError, match="at most 2"):
        alerts.create("coins with price > 1")
    assert [a.query for a in alerts.alerts()] == [
        "coins with price > 100",
        "stocks with price > 100",
    ]
    plan = alerts.plan(first)
    assert plan["tables"] == ["normalized_bars"]
    assert "$1" in plan["sql"]
    # Stored alerts hold the English text, never SQL.
    with duckdb.connect() as con:
        con.execute(f"ATTACH '{tmp_path / 'oms.sqlite'}' AS oms (TYPE sqlite)")
        stored = con.sql("SELECT record FROM oms.screener_alerts").fetchall()
    assert all("SELECT" not in r[0] for r in stored)
    with pytest.raises(UnknownAlertError):
        alerts.get("nope")
    alerts.delete(first.alert_id)
    with pytest.raises(UnknownAlertError):
        alerts.delete(first.alert_id)
    alerts.close()


async def test_scans_report_symbols_entering_the_result(tmp_path: Path, lake_path: Path) -> None:
    alerts = alerts_for(tmp_path, lake_path)
    seen: list[AlertEvent] = []
    alerts.listen(seen.append)
    enter = alerts.create("coins with price > 100")
    every = alerts.create("coins with price > 100", trigger="every")

    events = await alerts.scan([enter, every])
    assert [(e.alert_id, e.kind, symbols(e.entered)) for e in events] == [
        (enter.alert_id, "triggered", ["AAAUSDT"]),
        (every.alert_id, "triggered", ["AAAUSDT"]),
    ]
    first = events[0]
    assert first.matches == 1
    assert first.entered_count == 1
    assert first.left == []
    assert first.entered[0]["close"] == 120.0
    assert first.elapsed_ms is not None
    assert seen == events

    # Nothing changed: "enter" stays quiet, "every" fires again.
    _, quiet = await alerts.run(enter.alert_id)
    assert quiet is None
    _, again = await alerts.run(every.alert_id)
    assert again is not None
    assert symbols(again.entered) == ["AAAUSDT"]

    # BBB rallies above 100 and AAA falls below: BBB enters, AAA leaves.
    write_bars(
        lake_path,
        [("AAAUSDT", "binance", "CRYPTO", 1, 95.0), ("BBBUSDT", "binance", "CRYPTO", 1, 130.0)],
    )
    alert, event = await alerts.run(enter.alert_id)
    assert event is not None
    assert event.kind == "triggered"
    assert symbols(event.entered) == ["BBBUSDT"]
    assert event.left == [{"symbol": "AAAUSDT", "venue": "binance"}]
    assert event.left_count == 1
    assert alert.last_matches == 1
    assert alert.last_error is None
    assert alerts.matches(enter.alert_id) == [("BBBUSDT", "binance")]

    # Events are stored: newest first, or after a cursor oldest first.
    stored = alerts.events(enter.alert_id)
    assert [e.seq for e in stored] == sorted((e.seq for e in stored), reverse=True)
    assert [e.seq for e in alerts.events(after=first.seq)] == [
        e.seq for e in sorted(alerts.events(), key=lambda e: e.seq) if e.seq > first.seq
    ]
    alerts.close()


async def test_a_locked_or_missing_lake_reports_once_then_recovers(
    tmp_path: Path, lake_path: Path
) -> None:
    alerts = alerts_for(tmp_path, lake_path)
    alert = alerts.create("coins with price > 100")
    writer = duckdb.connect(str(lake_path))  # an ingest job holding the lake read-write
    try:
        _, failed = await alerts.run(alert.alert_id)
        assert failed is not None
        assert failed.kind == "error"
        assert failed.error is not None
        assert "lake" in failed.error
        _, repeated = await alerts.run(alert.alert_id)
        assert repeated is None  # the same error is reported once
    finally:
        writer.close()
    _, back = await alerts.run(alert.alert_id)
    assert back is not None
    assert back.kind == "triggered"
    assert back.error is None
    assert alerts.get(alert.alert_id).last_error is None
    write_bars(lake_path, [("BBBUSDT", "binance", "CRYPTO", 1, 80.0)])
    (lake_path.parent / "elsewhere").mkdir()
    lake_path.rename(lake_path.parent / "elsewhere" / "lake.duckdb")
    _, missing = await alerts.run(alert.alert_id)
    assert missing is not None
    assert missing.error == "the lake lake.duckdb does not exist"
    (lake_path.parent / "elsewhere" / "lake.duckdb").rename(lake_path)
    _, recovered = await alerts.run(alert.alert_id)
    assert recovered is not None
    assert recovered.kind == "recovered"
    assert recovered.matches == 1
    alerts.close()


async def test_redefining_an_alert_starts_its_result_afresh(
    tmp_path: Path, lake_path: Path
) -> None:
    alerts = alerts_for(tmp_path, lake_path)
    alert = alerts.create("coins with price > 100")
    await alerts.run(alert.alert_id)
    renamed = alerts.update(alert.alert_id, {"name": "Breakouts", "interval_s": 30})
    assert (renamed.name, renamed.interval_s, renamed.last_matches) == ("Breakouts", 30.0, 1)
    changed = alerts.update(alert.alert_id, {"query": "coins with price > 50"})
    assert changed.last_run_at is None
    assert alerts.matches(alert.alert_id) == []
    _, event = await alerts.run(alert.alert_id)
    assert event is not None
    assert symbols(event.entered) == ["AAAUSDT", "BBBUSDT"]
    with pytest.raises(ScreenerError):
        alerts.update(alert.alert_id, {"query": "coins with frobnicate > 3"})
    with pytest.raises(AlertError, match="cannot change"):
        alerts.update(alert.alert_id, {"sql": "SELECT 1"})
    alerts.close()


async def test_the_background_loop_scans_due_alerts(tmp_path: Path, lake_path: Path) -> None:
    alerts = ScreenerAlerts(
        tmp_path / "oms.sqlite", AlertSettings(lake=lake_path, min_interval_s=0.05)
    )
    got: asyncio.Queue[AlertEvent] = asyncio.Queue()
    alerts.listen(got.put_nowait)
    await alerts.start()
    try:
        alert = alerts.create("coins with price > 100", interval_s=0.05, trigger="every")
        async with asyncio.timeout(10):
            first = await got.get()
            second = await got.get()
        assert first.alert_id == second.alert_id == alert.alert_id
        assert second.ts > first.ts
        alerts.update(alert.alert_id, {"enabled": False})
        while not got.empty():
            got.get_nowait()
        await asyncio.sleep(0.3)
        assert got.empty()
    finally:
        await alerts.stop()
        alerts.close()


def recorder(
    responses: list[int],
) -> tuple[list[httpx.Request], Callable[[httpx.Request], httpx.Response]]:
    requests: list[httpx.Request] = []

    def handle(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(responses[min(len(requests), len(responses)) - 1])

    return requests, handle


async def test_webhook_deliveries_are_signed_and_retried(tmp_path: Path, lake_path: Path) -> None:
    requests, handle = recorder([503, 200])
    url = "https://hooks.example.com/T000/B000/secret-token"
    alerts = ScreenerAlerts(
        tmp_path / "oms.sqlite",
        AlertSettings(
            lake=lake_path,
            webhook_url=Secret(url),
            webhook_secret=Secret("signing-key"),
            retry_delays_s=(0.01, 0.01),
        ),
        clock=Clock(),
        transport=httpx.MockTransport(handle),
    )
    alert = alerts.create("coins with price > 100", webhook=True)
    _, event = await alerts.run(alert.alert_id)
    assert event is not None
    assert event.webhook == {"pending": True}
    await alerts.idle()
    assert [str(r.url) for r in requests] == [url, url]
    last = requests[-1]
    body = last.content
    timestamp = last.headers["x-quantterminal-timestamp"]
    expected = hmac.new(b"signing-key", timestamp.encode() + b"." + body, hashlib.sha256)
    assert last.headers["x-quantterminal-signature"] == "sha256=" + expected.hexdigest()
    assert last.headers["x-quantterminal-event"] == str(event.seq)
    payload = json.loads(body)
    assert payload["type"] == "alert"
    assert payload["data"]["entered"][0]["symbol"] == "AAAUSDT"
    assert "webhook" not in payload["data"]
    stored = alerts.events(alert.alert_id)[0]
    assert stored.webhook == {"status": 200, "attempts": 2}

    # A client error is not retried; alerts without webhook = true never post.
    requests.clear()
    responses_4xx, handle_4xx = recorder([404])
    alerts._transport = httpx.MockTransport(handle_4xx)
    write_bars(lake_path, [("BBBUSDT", "binance", "CRYPTO", 1, 130.0)])
    _, event = await alerts.run(alert.alert_id)
    await alerts.idle()
    assert len(responses_4xx) == 1
    assert alerts.events(alert.alert_id)[0].webhook == {"status": 404, "attempts": 1}
    quiet = alerts.create("coins with price > 1")
    await alerts.run(quiet.alert_id)
    await alerts.idle()
    assert len(responses_4xx) == 1
    alerts.close()


@pytest.fixture
async def api(
    tmp_path: Path, lake_path: Path
) -> AsyncIterator[tuple[httpx.AsyncClient, ScreenerAlerts]]:
    engine, _ = make_engine(tmp_path)
    alerts = ScreenerAlerts(tmp_path / "oms.sqlite", AlertSettings(lake=lake_path), clock=Clock())
    app = create_app(engine, token=TOKEN, manage_engine=False, alerts=alerts)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://oms"
    ) as h:
        yield h, alerts
    alerts.close()
    engine.store.close()


async def test_alert_routes(api: tuple[httpx.AsyncClient, ScreenerAlerts]) -> None:
    http, _ = api
    assert (await http.get("/v1/alerts")).status_code == 401
    bad = await http.post("/v1/alerts", json={"query": "coins with rsi < banana"}, headers=AUTH)
    assert bad.status_code == 422
    assert bad.json()["detail"] == {
        "message": bad.json()["detail"]["message"],
        "start": 17,
        "end": 23,
    }
    sql = await http.post("/v1/alerts", json={"query": "x", "sql": "SELECT 1"}, headers=AUTH)
    assert sql.status_code == 422  # unknown fields are refused: there is no way to send SQL
    created = await http.post(
        "/v1/alerts",
        json={"query": "coins with price > 100", "name": "Over 100", "interval_s": 30},
        headers=AUTH,
    )
    assert created.status_code == 201
    alert = created.json()
    assert alert["plan"]["explain"]
    assert alert["matched"] == []
    alert_id = alert["alert_id"]

    ran = (await http.post(f"/v1/alerts/{alert_id}/run", headers=AUTH)).json()
    assert ran["event"]["kind"] == "triggered"
    assert ran["alert"]["matched"] == [["AAAUSDT", "binance"]]
    listed = (await http.get("/v1/alerts", headers=AUTH)).json()
    assert [a["name"] for a in listed] == ["Over 100"]
    assert listed[0]["plan"] is None
    events = (await http.get("/v1/alerts/events", headers=AUTH)).json()
    assert [e["seq"] for e in events] == [ran["event"]["seq"]]
    after = await http.get(f"/v1/alerts/events?after={ran['event']['seq']}", headers=AUTH)
    assert after.json() == []
    own = (await http.get(f"/v1/alerts/{alert_id}/events", headers=AUTH)).json()
    assert own == events

    patched = await http.patch(
        f"/v1/alerts/{alert_id}", json={"timeframe": "4h", "enabled": False}, headers=AUTH
    )
    assert patched.status_code == 200
    assert patched.json()["options"] == {"timeframe": "4h"}
    assert not patched.json()["enabled"]
    assert patched.json()["plan"]["timeframe"] == "4h"
    cleared = await http.patch(f"/v1/alerts/{alert_id}", json={"timeframe": None}, headers=AUTH)
    assert cleared.json()["options"] == {}
    wrong = await http.patch(f"/v1/alerts/{alert_id}", json={"interval_s": 1}, headers=AUTH)
    assert wrong.status_code == 422

    compiled = await http.post(
        "/v1/screener/compile", json={"query": "stocks with rsi < 30"}, headers=AUTH
    )
    assert compiled.status_code == 200
    assert "rsi_14" in [c["name"] for c in compiled.json()["columns"]]

    assert (await http.delete(f"/v1/alerts/{alert_id}", headers=AUTH)).status_code == 204
    assert (await http.get(f"/v1/alerts/{alert_id}", headers=AUTH)).status_code == 404
    assert (await http.post(f"/v1/alerts/{alert_id}/run", headers=AUTH)).status_code == 404


async def test_alert_routes_are_off_without_a_lake(tmp_path: Path) -> None:
    engine, _ = make_engine(tmp_path)
    app = create_app(engine, token=TOKEN, manage_engine=False)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://oms"
    ) as h:
        response = await h.post("/v1/alerts", json={"query": "coins"}, headers=AUTH)
        assert response.status_code == 404
        assert "[alerts]" in response.json()["detail"]
    engine.store.close()


async def test_stream_carries_alert_events(tmp_path: Path, lake_path: Path) -> None:
    engine, _ = make_engine(tmp_path)
    alerts = ScreenerAlerts(tmp_path / "oms.sqlite", AlertSettings(lake=lake_path))
    app = create_app(engine, token=TOKEN, alerts=alerts)
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=0, log_level="warning"))
    task = asyncio.create_task(server.serve())
    try:
        async with asyncio.timeout(20):
            while not server.started:
                if task.done():
                    task.result()
                await asyncio.sleep(0.01)
            port = server.servers[0].sockets[0].getsockname()[1]
            base = f"http://127.0.0.1:{port}"
            async with (
                websockets.connect(
                    f"ws://127.0.0.1:{port}/v1/stream?token={TOKEN}", proxy=None
                ) as ws,
                httpx.AsyncClient(base_url=base, trust_env=False) as http,
            ):
                created = await http.post(
                    "/v1/alerts", json={"query": "coins with price > 100"}, headers=AUTH
                )
                assert created.status_code == 201
                # The background loop scans the new alert right away.
                message = json.loads(await ws.recv())
                assert message["type"] == "alert"
                assert message["data"]["alert_id"] == created.json()["alert_id"]
                assert [r["symbol"] for r in message["data"]["entered"]] == ["AAAUSDT"]
    finally:
        server.should_exit = True
        await task
        alerts.close()


def test_alerts_configuration(tmp_path: Path) -> None:
    lake = str(tmp_path / "lake.duckdb")
    assert alerts_of({}) is None
    settings = alerts_of({"alerts": {"lake": lake}})
    assert settings is not None
    assert settings.webhook_url is None
    assert (settings.default_interval_s, settings.min_interval_s) == (60.0, 5.0)
    env = {"HOOK": "https://hooks.example.com/abc", "SIGN": "k"}
    signed = alerts_of(
        {"alerts": {"lake": lake, "webhook_url_env": "HOOK", "webhook_secret_env": "SIGN"}}, env
    )
    assert signed is not None
    assert signed.webhook_url is not None
    assert signed.webhook_secret
    assert "hooks.example.com" not in repr(signed)
    local = alerts_of(
        {"alerts": {"lake": lake, "webhook_url_env": "HOOK"}}, {"HOOK": "http://127.0.0.1:9/x"}
    )
    assert local is not None
    bad: list[tuple[dict[str, Any], dict[str, str], str]] = [
        ({}, {}, "alerts.lake"),
        ({"webhook_url": "https://hooks.example.com/abc"}, {}, "not kept in the configuration"),
        ({"webhook_url_env": "HOOK"}, {"HOOK": "http://hooks.example.com/abc"}, "https"),
        ({"webhook_secret_env": "SIGN"}, {"SIGN": "k"}, "no webhook_url"),
        ({"min_interval_s": 0.5}, {}, "at least 1"),
        ({"default_interval_s": 2}, {}, "at least min_interval_s"),
        ({"sql": "SELECT 1"}, {}, "unknown keys"),
    ]
    for table, environ, message in bad:
        raw = {"alerts": {"lake": lake, **table}} if "lake" not in message else {"alerts": table}
        with pytest.raises(ConfigError, match=message) as caught:
            alerts_of(raw, environ)
        assert "hooks.example.com" not in str(caught.value)


def test_build_wires_alerts_into_the_server(tmp_path: Path, lake_path: Path) -> None:
    raw = {
        "server": {"database": str(tmp_path / "oms.sqlite")},
        "venues": {
            "paper": {
                "kind": "paper",
                "instruments": {"BTC-USDT": {"tick_size": 0.1, "lot_size": 0.001}},
            }
        },
        "alerts": {"lake": str(lake_path), "webhook_url_env": "HOOK"},
    }
    built = build(raw, environ={**os.environ, "HOOK": "https://hooks.example.com/abc"})
    assert built.alerts is not None
    built.alerts.create("coins with price > 100")
    lines = describe(built)
    assert any(line.startswith("screener alerts: 1 on") and "unsigned" in line for line in lines)
    built.alerts.close()
    built.engine.store.close()
