"""Smart alerts: English rules compiled by the server and evaluated on new bars of a lake
file, fires (edge, every bar, cooldown, never for history), the Alert -> Bracket hook into a
real engine and paper venue (pricing, idempotency, arming, live-venue guard, crash recovery),
webhook and Web Push notifications, the HTTP routes, the stream and the configuration."""

from __future__ import annotations

import asyncio
import json
import math
import os
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Any

import httpx
import pytest
import uvicorn
import websockets
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from pydantic import ValidationError
from test_api import AUTH, SPEC, TOKEN, make_engine
from test_push import Browser, b64

from quantterminal import DataLake, alerts, indicators
from quantterminal_oms.alerts import AlertError, AlertSettings, UnknownAlertError
from quantterminal_oms.api import create_app
from quantterminal_oms.engine import Engine
from quantterminal_oms.keys import Secret
from quantterminal_oms.notify import PushNotifier, PushSettings
from quantterminal_oms.server import build, describe
from quantterminal_oms.smart_alerts import (
    BracketAction,
    SmartAlertEvent,
    SmartAlerts,
    latest_bars,
)
from quantterminal_oms.venues.paper import PaperConfig, PaperVenue

pytestmark = pytest.mark.anyio

H = 3_600_000
T0 = 1_796_601_600_000  # 2026-12-07 00:00 UTC
RULE = "alert me if BTC reclaims 68k"


class Clock:
    def __init__(self) -> None:
        self.now = T0 + 1_000 * H

    def __call__(self) -> int:
        self.now += 1
        return self.now


def add_bars(
    lake_path: Path,
    start: int,
    closes: list[float],
    *,
    symbol: str = "BTCUSDT",
    volume: float | list[float] = 100.0,
    funding: float | None = 0.0001,
) -> None:
    """Hourly bars of ``symbol`` on binance, the first at hour ``start``."""
    volumes = volume if isinstance(volume, list) else [volume] * len(closes)
    with DataLake(lake_path) as lake:
        for i, (close, vol) in enumerate(zip(closes, volumes, strict=True)):
            lake.con.execute(
                "INSERT INTO normalized_bars VALUES (?, 'binance', 'CRYPTO', '1h',"
                " make_timestamp(? * 1000), ?, ?, ?, ?, ?, 0, 1, ?, NULL)",
                [symbol, T0 + (start + i) * H, close, close + 50, close - 50, close, vol, funding],
            )


def below(n: int) -> list[float]:
    return [67_000.0 + 10 * (i % 7) for i in range(n)]


@pytest.fixture
def lake_path(tmp_path: Path) -> Path:
    path = tmp_path / "lake.duckdb"
    add_bars(path, 0, below(150))
    add_bars(path, 0, [3_500.0] * 150, symbol="ETHUSDT")
    return path


@pytest.fixture
async def engine(tmp_path: Path) -> AsyncIterator[tuple[Engine, PaperVenue]]:
    built, paper = make_engine(tmp_path)
    await built.start()
    yield built, paper
    await built.stop()
    built.store.close()


def smart_for(
    tmp_path: Path, lake: Path, engine: Engine | None = None, **settings: Any
) -> SmartAlerts:
    return SmartAlerts(
        tmp_path / "oms.sqlite",
        AlertSettings(lake=lake, **settings),
        engine=engine,
        clock=Clock(),
    )


def action(**changes: Any) -> BracketAction:
    fields: dict[str, Any] = {
        "account_id": "acct",
        "venue": "paper",
        "symbol": "BTC-USDT",
        "side": "BUY",
        "qty": 0.01,
        "stop": {"kind": "percent", "value": 1.0},
        "targets": [{"r": 1, "qty_fraction": 0.5}, {"r": 2, "qty_fraction": 0.5}],
        "armed": True,
        **changes,
    }
    return BracketAction.model_validate(fields)


async def test_definitions_resolve_the_rule_against_the_lake(
    tmp_path: Path, lake_path: Path
) -> None:
    smart = smart_for(tmp_path, lake_path, max_alerts=3)
    alert = smart.create(RULE)
    assert (alert.symbol, alert.venue, alert.timeframe) == ("BTCUSDT", "binance", "1h")
    assert alert.explain == "close crosses above 68000"
    assert (alert.trigger, alert.interval_s, alert.action) == ("edge", 60.0, None)
    # The request may name the series; it must not contradict the rule.
    explicit = smart.create(RULE, symbol="BTCUSDT", venue="binance", timeframe="1h")
    assert explicit.symbol == "BTCUSDT"
    with pytest.raises(AlertError, match="about BTC but the alert watches ETHUSDT"):
        smart.create(RULE, symbol="ETHUSDT", venue="binance")
    with pytest.raises(AlertError, match="on the 4h chart but the alert watches 1h"):
        smart.create(f"{RULE} on the 4h chart", timeframe="1h")
    with pytest.raises(AlertError, match="no symbol"):
        smart.create("alert me if close crosses above 100")
    with pytest.raises(AlertError, match="no bars of SOL"):
        smart.create("alert me if SOL reclaims 200")
    with pytest.raises(AlertError, match=r"\(at \d+\.\.\d+\)"):
        smart.create("alert me if BTC reclaims banana")
    with pytest.raises(AlertError, match="no webhook"):
        smart.create(RULE, webhook=True)
    with pytest.raises(AlertError, match="no Web Push"):
        smart.create(RULE, push=True)
    with pytest.raises(AlertError, match="no engine"):
        smart.create(RULE, action=action())
    with pytest.raises(AlertError, match="at least 5"):
        smart.create(RULE, interval_s=1)
    smart.create("alert me if ETH loses 3000")
    with pytest.raises(AlertError, match="at most 3"):
        smart.create(RULE)
    with pytest.raises(ValidationError, match="add up to 1"):
        action(targets=[{"r": 1, "qty_fraction": 0.5}])
    # Stored alerts hold the English text and the series, never code.
    stored = smart.get(alert.alert_id)
    assert stored.text == RULE
    assert smart.rule(stored)["expr"]["op"] == "cross"
    smart.delete(alert.alert_id)
    with pytest.raises(UnknownAlertError):
        smart.get(alert.alert_id)
    smart.close()


async def test_fires_once_when_the_rule_turns_true_on_a_new_bar(
    tmp_path: Path, lake_path: Path
) -> None:
    # The history has an old cross above 68k; a first evaluation never reports history.
    add_bars(lake_path, 150, [68_200.0, 67_500.0])
    smart = smart_for(tmp_path, lake_path)
    seen: list[SmartAlertEvent] = []
    smart.listen(seen.append)
    edge = smart.create(RULE)
    every = smart.create("alert me if BTC is above 68k", trigger="every_bar")
    assert await smart.evaluate([edge, every]) == []
    assert smart.get(edge.alert_id).last_bar_ts == T0 + 151 * H
    assert smart.get(edge.alert_id).last_value == 0

    add_bars(lake_path, 152, [68_500.0])
    events = await smart.evaluate(smart.alerts())
    assert [(e.alert_id, e.kind, e.bar_ts, e.close) for e in events] == [
        (edge.alert_id, "fired", T0 + 152 * H, 68_500.0),
        (every.alert_id, "fired", T0 + 152 * H, 68_500.0),
    ]
    fired = events[0]
    assert fired.explain == "close crosses above 68000"
    assert fired.state == {"op": "cross", "label": "close crosses above 68000", "value": True}
    assert fired.action is None
    assert seen == events
    # No new bar: nothing. A new bar still above: the edge alert stays quiet.
    assert await smart.evaluate(smart.alerts()) == []
    add_bars(lake_path, 153, [68_600.0])
    assert [e.alert_id for e in await smart.evaluate(smart.alerts())] == [every.alert_id]
    # Back below, then above again: a new edge.
    add_bars(lake_path, 154, [67_900.0, 68_100.0])
    assert [(e.alert_id, e.bar_ts) for e in await smart.evaluate(smart.alerts())] == [
        (edge.alert_id, T0 + 155 * H),
        (every.alert_id, T0 + 155 * H),
    ]
    assert smart.get(edge.alert_id).fired_count == 2
    assert [e.bar_ts for e in smart.events(edge.alert_id)] == [T0 + 155 * H, T0 + 152 * H]
    smart.close()


async def test_the_full_example_needs_volume_and_funding(tmp_path: Path, lake_path: Path) -> None:
    text = "alert me if BTC reclaims 68k with volume > 2x 20-bar average and funding is positive"
    smart = smart_for(tmp_path, lake_path)
    alert = smart.create(text)
    assert alert.explain == (
        "close crosses above 68000 AND volume > 2 \u00d7 mean volume of the 20 prior bars"
        " AND funding rate > 0"
    )
    await smart.run(alert.alert_id)
    add_bars(lake_path, 150, [68_500.0], volume=150.0)  # reclaim without a volume spike
    assert (await smart.run(alert.alert_id))[1] is None
    add_bars(lake_path, 151, [67_800.0, 68_400.0], volume=[100.0, 500.0], funding=-0.0001)
    assert (await smart.run(alert.alert_id))[1] is None  # spike, but funding is negative
    add_bars(lake_path, 153, [67_800.0, 68_400.0], volume=[100.0, 500.0])
    _, event = await smart.run(alert.alert_id)
    assert event is not None
    assert event.bar_ts == T0 + 154 * H
    assert event.state is not None
    assert [c["value"] for c in event.state["children"]] == [True, True, True]
    smart.close()


async def test_cooldown_and_errors(tmp_path: Path, lake_path: Path) -> None:
    smart = smart_for(tmp_path, lake_path)
    alert = smart.create(RULE, cooldown_s=3 * 3600)
    await smart.run(alert.alert_id)
    add_bars(lake_path, 150, [68_100.0, 67_900.0, 68_100.0])
    assert (await smart.run(alert.alert_id))[1] is not None  # fires on the latest bar
    add_bars(lake_path, 153, [67_900.0, 68_100.0])  # 2 h after the last fire: held back
    assert (await smart.run(alert.alert_id))[1] is None
    add_bars(lake_path, 155, [67_900.0, 68_100.0])  # 4 h after
    assert (await smart.run(alert.alert_id))[1] is not None

    moved = lake_path.with_name("moved.duckdb")
    lake_path.rename(moved)
    _, event = await smart.run(alert.alert_id)
    assert event is not None
    assert (event.kind, event.error) == ("error", "the lake lake.duckdb does not exist")
    assert (await smart.run(alert.alert_id))[1] is None  # the same error is reported once
    moved.rename(lake_path)
    _, event = await smart.run(alert.alert_id)
    assert event is not None
    assert (event.kind, event.error) == ("recovered", None)
    smart.close()


async def test_armed_alerts_send_brackets_priced_from_the_signal_bar(
    tmp_path: Path, lake_path: Path, engine: tuple[Engine, PaperVenue]
) -> None:
    oms, _ = engine
    smart = smart_for(tmp_path, lake_path, oms)
    alert = smart.create(RULE, action=action())
    assert alert.action is not None
    assert (alert.action.armed, alert.action.fired) == (True, 0)
    await smart.run(alert.alert_id)
    add_bars(lake_path, 150, [68_500.0])
    _, event = await smart.run(alert.alert_id)
    assert event is not None
    assert event.action is not None
    order_id = f"alert-{alert.alert_id[:16]}-{T0 + 150 * H}"
    assert (event.action.status, event.action.order_id) == ("submitted", order_id)
    plan = event.action.plan
    assert plan is not None
    assert (plan.entry_price, plan.stop_price) == (68_500.0, 67_815.0)
    assert plan.target_prices == [69_185.0, 69_870.0]
    bracket = oms.get(order_id).order
    assert (bracket.side, bracket.qty, bracket.entry_type) == ("BUY", 0.01, "MARKET")
    assert bracket.stop_loss_leg.stop_price == 67_815.0
    assert [leg.target_price for leg in bracket.take_profit_legs] == [69_185.0, 69_870.0]
    assert [leg.qty_fraction for leg in bracket.take_profit_legs] == [0.5, 0.5]
    # max_fires = 1: the action disarmed itself; the next fire only notifies.
    after = smart.get(alert.alert_id)
    assert after.action is not None
    assert (after.action.armed, after.action.fired) == (False, 1)
    add_bars(lake_path, 151, [67_900.0, 68_300.0])
    _, quiet = await smart.run(alert.alert_id)
    assert quiet is not None
    assert quiet.action is None
    # One click arms it again.
    rearmed = smart.arm(alert.alert_id)
    assert rearmed.action is not None
    assert (rearmed.action.armed, rearmed.action.fired) == (True, 0)
    add_bars(lake_path, 153, [67_900.0, 68_250.0])
    _, again = await smart.run(alert.alert_id)
    assert again is not None
    assert again.action is not None
    assert again.action.status == "submitted"
    assert again.action.order_id == f"alert-{alert.alert_id[:16]}-{T0 + 154 * H}"
    # The same bar never sends twice.
    assert await smart._send(_order_of(smart, again)) == again.action.model_copy(
        update={"reason": "already submitted", "plan": None}
    )
    smart.close()


def _order_of(smart: SmartAlerts, event: SmartAlertEvent) -> Any:
    from quantterminal_oms.smart_alerts import _Order, bracket_order

    assert event.action is not None
    assert event.action.plan is not None
    alert = smart.get(event.alert_id)
    assert alert.action is not None
    assert event.action.order_id is not None
    order = bracket_order(alert.action, event.action.plan, event.action.order_id, 0)
    return _Order(event.seq, event.alert_id, order, alert.action.policy, None)


async def test_atr_stops_limit_entries_and_stale_signals(
    tmp_path: Path, lake_path: Path, engine: tuple[Engine, PaperVenue]
) -> None:
    oms, _ = engine
    smart = smart_for(tmp_path, lake_path, oms)
    alert = smart.create(
        RULE,
        action=action(
            side="BUY",
            entry_type="LIMIT",
            limit_offset_bps=10,
            stop={"kind": "atr", "value": 2, "atr_period": 14},
            targets=[{"r": 3, "qty_fraction": 1}],
            max_fires=5,
        ),
    )
    await smart.run(alert.alert_id)
    add_bars(lake_path, 150, [68_400.0])
    _, event = await smart.run(alert.alert_id)
    assert event is not None
    assert event.action is not None
    assert event.action.status == "submitted"
    with DataLake(lake_path, read_only=True) as lake:
        rule = alerts.compile(RULE, "1h")
        bars = latest_bars(lake, "BTCUSDT", "binance", "1h", max(rule["history_bars"] + 1, 140))
    atr = indicators.compute("atr", bars, period=14)[0].values[-1].as_py()
    entry = 68_400.0 * (1 - 0.001)
    plan = event.action.plan
    assert plan is not None
    assert plan.entry_price == pytest.approx(entry, rel=1e-15)
    assert plan.risk_per_unit == pytest.approx(2 * atr, rel=1e-15)
    assert plan.stop_price == pytest.approx(entry - 2 * atr, rel=1e-15)
    assert plan.target_prices == [pytest.approx(entry + 6 * atr, rel=1e-15)]
    bracket = oms.get(str(event.action.order_id)).order
    assert bracket.entry_type == "LIMIT"
    assert bracket.entry_price == math.floor(entry / 0.5 + 0.5) * 0.5  # rounded to the tick

    # Two bars arrive at once: the cross is on the older one, so it is reported but not traded.
    add_bars(lake_path, 151, [67_000.0, 68_300.0, 68_350.0])
    _, stale = await smart.run(alert.alert_id)
    assert stale is not None
    assert stale.bar_ts == T0 + 152 * H
    assert stale.action is not None
    assert (stale.action.status, stale.action.reason) == (
        "skipped",
        "the signal bar is not the latest bar",
    )
    smart.close()


class LiveLike(PaperVenue):
    simulated = False


async def test_live_venues_need_live_actions_and_graduation(
    tmp_path: Path, lake_path: Path, engine: tuple[Engine, PaperVenue]
) -> None:
    oms, _ = engine
    oms.venues["live"] = LiveLike(
        {"BTC-USDT": SPEC}, config=PaperConfig(latency_ms=0), clock=oms.clock
    )
    smart = smart_for(tmp_path, lake_path, oms)
    with pytest.raises(AlertError, match="live venue"):
        smart.create(RULE, action=action(venue="live"))
    with pytest.raises(AlertError, match="unknown venue"):
        smart.create(RULE, action=action(venue="nowhere"))
    smart.close()
    live = smart_for(tmp_path, lake_path, oms, live_actions=True)
    alert = live.create(RULE, action=action(venue="live", strategy_hash="ab" * 32))
    await live.run(alert.alert_id)
    add_bars(lake_path, 150, [68_500.0])
    _, event = await live.run(alert.alert_id)
    assert event is not None
    assert event.action is not None
    assert event.action.status == "failed"
    assert event.action.reason is not None
    assert "simulated venues" in event.action.reason
    live.close()


async def test_pending_actions_are_settled_after_a_crash(
    tmp_path: Path, lake_path: Path, engine: tuple[Engine, PaperVenue]
) -> None:
    oms, _ = engine
    smart = smart_for(tmp_path, lake_path, oms)
    alert = smart.create(RULE, action=action(max_fires=3))
    await smart.run(alert.alert_id)
    add_bars(lake_path, 150, [68_500.0])
    # The fire commits with its action pending; the process dies before the send.
    readings = smart._read_lake([smart.get(alert.alert_id)])
    event, order = smart._record(smart.get(alert.alert_id), readings[0])
    assert event is not None
    assert order is not None
    assert event.action is not None
    assert event.action.status == "pending"
    smart.close()

    restarted = smart_for(tmp_path, lake_path, oms)
    assert restarted.recover() == 1
    settled = restarted.events(alert.alert_id)[0]
    assert settled.action is not None
    assert settled.action.status == "abandoned"
    assert restarted.recover() == 0
    # The bar is spent: evaluating again neither fires nor sends.
    assert (await restarted.run(alert.alert_id))[1] is None
    assert not any(b.order.order_id == order.order.order_id for b in oms.active())

    # A bracket that did reach the engine is found instead.
    add_bars(lake_path, 151, [67_900.0, 68_300.0])
    readings = restarted._read_lake([restarted.get(alert.alert_id)])
    event, order = restarted._record(restarted.get(alert.alert_id), readings[0])
    assert order is not None
    await oms.submit(order.order, order.policy)
    assert restarted.recover() == 1
    found = restarted.events(alert.alert_id)[0].action
    assert found is not None
    assert (found.status, found.reason) == ("submitted", "found after a restart")
    restarted.close()


def push_notifier(
    tmp_path: Path, handle: Callable[[httpx.Request], httpx.Response]
) -> PushNotifier:
    key = ec.generate_private_key(ec.SECP256R1()).private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    return PushNotifier(
        tmp_path / "oms.sqlite",
        PushSettings(vapid_key=Secret(key.decode()), subject="mailto:ops@example.com"),
        transport=httpx.MockTransport(handle),
    )


async def test_fires_are_posted_to_the_webhook_and_pushed(
    tmp_path: Path, lake_path: Path, engine: tuple[Engine, PaperVenue]
) -> None:
    oms, _ = engine
    hooks: list[httpx.Request] = []
    pushes: list[httpx.Request] = []

    def webhook(request: httpx.Request) -> httpx.Response:
        hooks.append(request)
        return httpx.Response(204)

    def push_service(request: httpx.Request) -> httpx.Response:
        pushes.append(request)
        return httpx.Response(201)

    push = push_notifier(tmp_path, push_service)
    browser = Browser()
    push.subscribe("https://fcm.googleapis.com/fcm/send/desk", browser.p256dh, b64(browser.auth))
    smart = SmartAlerts(
        tmp_path / "oms.sqlite",
        AlertSettings(
            lake=lake_path,
            webhook_url=Secret("https://hooks.example.com/secret-token"),
            webhook_secret=Secret("signing-key"),
        ),
        engine=oms,
        push=push,
        clock=Clock(),
        transport=httpx.MockTransport(webhook),
    )
    updates: list[SmartAlertEvent] = []
    smart.listen(updates.append)
    alert = smart.create(RULE, name="BTC reclaims 68k", webhook=True, push=True, action=action())
    await smart.run(alert.alert_id)
    add_bars(lake_path, 150, [68_500.0])
    _, event = await smart.run(alert.alert_id)
    assert event is not None
    assert (event.webhook, event.push) == ({"pending": True}, {"pending": True})
    await smart.idle()
    stored = smart.events(alert.alert_id)[0]
    assert stored.webhook == {"status": 204, "attempts": 1}
    assert stored.push == {"sent": 1, "failed": 0, "gone": 0}
    assert updates[-1] == stored  # the stream hears the outcome too

    payload = json.loads(hooks[0].content)
    assert payload["type"] == "smart_alert"
    assert payload["data"]["action"]["status"] == "submitted"
    assert "webhook" not in payload["data"]
    assert hooks[0].headers["x-quantterminal-event"] == f"smart-{event.seq}"
    assert hooks[0].headers["x-quantterminal-signature"].startswith("sha256=")

    shown = json.loads(browser.decrypt(pushes[0].content))
    assert shown["title"] == "BTC reclaims 68k"
    assert shown["body"] == (
        "BTCUSDT 1h at 68500: close crosses above 68000 · bracket BUY 0.01 submitted"
    )
    assert shown["tag"] == f"smart-alert-{alert.alert_id}"
    assert shown["data"]["order_id"] == event.action.order_id if event.action else False
    smart.close()
    push.close()


@pytest.fixture
async def api(
    tmp_path: Path, lake_path: Path
) -> AsyncIterator[tuple[httpx.AsyncClient, SmartAlerts, Engine]]:
    oms, _ = make_engine(tmp_path)
    await oms.start()
    push = push_notifier(tmp_path, lambda _: httpx.Response(201))
    smart = SmartAlerts(
        tmp_path / "oms.sqlite", AlertSettings(lake=lake_path), engine=oms, push=push
    )
    app = create_app(oms, token=TOKEN, manage_engine=False, smart_alerts=smart, push=push)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://oms"
    ) as h:
        yield h, smart, oms
    smart.close()
    push.close()
    await oms.stop()
    oms.store.close()


async def test_smart_alert_routes(api: tuple[httpx.AsyncClient, SmartAlerts, Engine]) -> None:
    http, smart, oms = api
    assert (await http.get("/v1/smart-alerts")).status_code == 401
    compiled = await http.post(
        "/v1/smart-alerts/compile",
        json={"text": "alert me if BTC reclaims 68k then loses 67k within 3 bars"},
        headers=AUTH,
    )
    assert compiled.status_code == 200
    assert compiled.json()["expr"]["op"] == "sequence"
    bad = await http.post(
        "/v1/smart-alerts/compile", json={"text": "alert me if BTC reclaims banana"}, headers=AUTH
    )
    assert bad.status_code == 422
    detail = bad.json()["detail"]
    assert "alert me if BTC reclaims banana"[detail["start"] : detail["end"]] == "banana"

    created = await http.post(
        "/v1/smart-alerts",
        json={"text": RULE, "action": {**action(armed=False).model_dump(mode="json")}},
        headers=AUTH,
    )
    assert created.status_code == 201, created.text
    body = created.json()
    alert_id = body["alert_id"]
    assert body["rule"]["explain"] == "close crosses above 68000"
    assert body["action"]["armed"] is False
    assert [a["alert_id"] for a in (await http.get("/v1/smart-alerts", headers=AUTH)).json()] == [
        alert_id
    ]
    refused = await http.post(
        "/v1/smart-alerts", json={"text": RULE, "action": {"venue": "paper"}}, headers=AUTH
    )
    assert refused.status_code == 422

    armed = await http.post(f"/v1/smart-alerts/{alert_id}/arm", json={}, headers=AUTH)
    assert armed.json()["action"]["armed"] is True
    await http.post(f"/v1/smart-alerts/{alert_id}/run", headers=AUTH)
    add_bars(Path(str(smart.settings.lake)), 150, [68_500.0])
    ran = (await http.post(f"/v1/smart-alerts/{alert_id}/run", headers=AUTH)).json()
    assert ran["event"]["kind"] == "fired"
    assert ran["event"]["action"]["status"] == "submitted"
    assert ran["alert"]["action"]["armed"] is False
    order_id = ran["event"]["action"]["order_id"]
    assert oms.get(order_id).order.symbol == "BTC-USDT"
    events = (await http.get("/v1/smart-alerts/events?after=0", headers=AUTH)).json()
    assert [e["seq"] for e in events] == [ran["event"]["seq"]]
    own = (await http.get(f"/v1/smart-alerts/{alert_id}/events", headers=AUTH)).json()
    assert own == events

    patched = await http.patch(
        f"/v1/smart-alerts/{alert_id}",
        json={"text": "alert me if ETH loses 3000", "action": None, "name": "ETH"},
        headers=AUTH,
    )
    assert patched.status_code == 200, patched.text
    changed = patched.json()
    assert (changed["symbol"], changed["name"], changed["action"]) == ("ETHUSDT", "ETH", None)
    assert changed["last_bar_ts"] is None
    no_action = await http.post(f"/v1/smart-alerts/{alert_id}/arm", json={}, headers=AUTH)
    assert no_action.status_code == 422
    assert (await http.get("/v1/smart-alerts/nope", headers=AUTH)).status_code == 404
    assert (await http.delete(f"/v1/smart-alerts/{alert_id}", headers=AUTH)).status_code == 204
    assert (await http.get(f"/v1/smart-alerts/{alert_id}", headers=AUTH)).status_code == 404


async def test_push_routes(api: tuple[httpx.AsyncClient, SmartAlerts, Engine]) -> None:
    http, smart, _ = api
    assert smart.push is not None
    vapid = (await http.get("/v1/push/vapid", headers=AUTH)).json()
    assert vapid == {"public_key": smart.push.public_key}
    browser = Browser()
    endpoint = "https://fcm.googleapis.com/fcm/send/desk"
    subscription: dict[str, Any] = {
        "endpoint": endpoint,
        "expirationTime": None,
        "keys": {"p256dh": browser.p256dh, "auth": b64(browser.auth)},
        "label": "desk",
    }
    added = await http.post("/v1/push/subscriptions", json=subscription, headers=AUTH)
    assert added.status_code == 201
    assert "keys" not in added.json()
    elsewhere = {**subscription, "endpoint": "https://internal.example.com/hook"}
    refused = await http.post("/v1/push/subscriptions", json=elsewhere, headers=AUTH)
    assert refused.status_code == 422
    listed = (await http.get("/v1/push/subscriptions", headers=AUTH)).json()
    assert [(s["endpoint"], s["label"]) for s in listed] == [(subscription["endpoint"], "desk")]
    assert (await http.post("/v1/push/test", headers=AUTH)).json() == {
        "sent": 1,
        "failed": 0,
        "gone": 0,
    }
    gone = await http.delete("/v1/push/subscriptions", params={"endpoint": endpoint}, headers=AUTH)
    assert gone.status_code == 204
    again = await http.delete("/v1/push/subscriptions", params={"endpoint": endpoint}, headers=AUTH)
    assert again.status_code == 404


async def test_routes_are_off_without_alerts(tmp_path: Path) -> None:
    oms, _ = make_engine(tmp_path)
    app = create_app(oms, token=TOKEN, manage_engine=False)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://oms"
    ) as http:
        assert (await http.get("/v1/smart-alerts", headers=AUTH)).status_code == 404
        assert (await http.get("/v1/push/vapid", headers=AUTH)).status_code == 404
        compiled = await http.post("/v1/smart-alerts/compile", json={"text": RULE}, headers=AUTH)
        assert compiled.status_code == 200  # compiling needs no lake
    oms.store.close()


async def test_stream_carries_smart_alert_events(tmp_path: Path, lake_path: Path) -> None:
    oms, _ = make_engine(tmp_path)
    add_bars(lake_path, 150, [68_500.0])
    smart = SmartAlerts(tmp_path / "oms.sqlite", AlertSettings(lake=lake_path), engine=oms)
    app = create_app(oms, token=TOKEN, smart_alerts=smart)
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=0, log_level="warning"))
    task = asyncio.create_task(server.serve())
    try:
        async with asyncio.timeout(20):
            while not server.started:
                if task.done():
                    task.result()
                await asyncio.sleep(0.01)
            port = server.servers[0].sockets[0].getsockname()[1]
            async with (
                websockets.connect(
                    f"ws://127.0.0.1:{port}/v1/stream?token={TOKEN}", proxy=None
                ) as ws,
                httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}", trust_env=False) as http,
            ):
                # The latest bar crosses 68k: the first evaluation reports it.
                created = await http.post("/v1/smart-alerts", json={"text": RULE}, headers=AUTH)
                assert created.status_code == 201
                message = json.loads(await ws.recv())
                assert message["type"] == "smart_alert"
                assert message["data"]["alert_id"] == created.json()["alert_id"]
                assert message["data"]["bar_ts"] == T0 + 150 * H
    finally:
        server.should_exit = True
        await task
        smart.close()


def test_build_wires_smart_alerts_and_push(tmp_path: Path, lake_path: Path) -> None:
    key = ec.generate_private_key(ec.SECP256R1()).private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    raw = {
        "server": {"database": str(tmp_path / "oms.sqlite")},
        "venues": {
            "paper": {
                "kind": "paper",
                "instruments": {"BTC-USDT": {"tick_size": 0.1, "lot_size": 0.001}},
            }
        },
        "alerts": {
            "lake": str(lake_path),
            "push": {"vapid_key_env": "VAPID", "subject": "mailto:ops@example.com"},
        },
    }
    built = build(raw, environ={**os.environ, "VAPID": key.decode()})
    assert built.smart_alerts is not None
    assert built.push is not None
    assert built.smart_alerts.engine is built.engine
    built.smart_alerts.create(RULE, action=action())
    lines = describe(built)
    assert any(
        line == "smart alerts: 1 (1 armed), brackets to simulated venues only, Web Push on"
        for line in lines
    )
    built.smart_alerts.close()
    built.push.close()
    assert built.alerts is not None
    built.alerts.close()
    built.engine.store.close()


async def test_alert_bodies_take_finite_numbers_only(
    api: tuple[httpx.AsyncClient, SmartAlerts, Engine],
) -> None:
    http, _, _ = api
    headers = {**AUTH, "Content-Type": "application/json"}
    qty = action(armed=False).model_dump(mode="json") | {"qty": float("inf")}
    for change in ({"cooldown_s": float("inf")}, {"action": qty}):
        body = json.dumps({"text": RULE, **change})
        assert (
            await http.post("/v1/smart-alerts", content=body, headers=headers)
        ).status_code == 422
    assert (await http.get("/v1/smart-alerts", headers=AUTH)).json() == []
