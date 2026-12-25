"""The HTTP and WebSocket API over a real engine, store and paper venue."""

from __future__ import annotations

import asyncio
import json
import sqlite3
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
import pytest
import uvicorn
import websockets
from fastapi import FastAPI
from websockets.typing import Origin

from quantterminal import BracketOrder, DataLake, PrimitiveKind
from quantterminal_oms import api
from quantterminal_oms.api import create_app
from quantterminal_oms.domain import InstrumentSpec
from quantterminal_oms.engine import Engine, RetryPolicy
from quantterminal_oms.limits import Rate
from quantterminal_oms.store import Store
from quantterminal_oms.venues.paper import PaperConfig, PaperVenue

pytestmark = pytest.mark.anyio

SPEC = InstrumentSpec(symbol="BTC-USDT", tick_size=0.5, lot_size=0.001, min_qty=0.001)
TOKEN = "s3cret-token"
AUTH = {"Authorization": f"Bearer {TOKEN}"}
BOOK = {"bids": [[99.5, 5.0], [99.0, 20.0]], "asks": [[100.5, 5.0], [101.0, 20.0]]}
BRACKET: dict[str, Any] = {
    "order_id": "b1",
    "account_id": "acct",
    "venue": "paper",
    "symbol": "BTC-USDT",
    "side": "BUY",
    "entry_type": "LIMIT",
    "entry_price": 100.0,
    "qty": 1.0,
    "take_profit_legs": [
        {"target_price": 110.0, "qty_fraction": 0.5},
        {"target_price": 120.0, "qty_fraction": 0.5},
    ],
    "stop_loss_leg": {"stop_price": 95.0},
    "policy": {"breakeven": {"after_take_profits": 1}},
}


class Clock:
    def __init__(self) -> None:
        self.now = 1_765_000_000_000

    def __call__(self) -> int:
        self.now += 1
        return self.now


def make_engine(tmp_path: Path) -> tuple[Engine, PaperVenue]:
    clock = Clock()
    paper = PaperVenue({"BTC-USDT": SPEC}, config=PaperConfig(latency_ms=0), clock=clock)
    engine = Engine(
        Store(tmp_path / "oms.sqlite"),
        {"paper": paper},
        clock=clock,
        retry=RetryPolicy(base_s=0.001, max_s=0.01),
    )
    return engine, paper


@pytest.fixture
async def client(tmp_path: Path) -> AsyncIterator[tuple[httpx.AsyncClient, Engine, PaperVenue]]:
    engine, paper = make_engine(tmp_path)
    await engine.start()
    app = create_app(engine, token=TOKEN, manage_engine=False)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://oms") as http:
        yield http, engine, paper
    await engine.stop()


async def settle(engine: Engine, paper: PaperVenue) -> None:
    for _ in range(3):
        await paper.idle()
        await engine.idle()


async def test_requires_the_bearer_token(
    client: tuple[httpx.AsyncClient, Engine, PaperVenue],
) -> None:
    http, _, _ = client
    assert (await http.get("/health")).status_code == 401
    assert (await http.get("/health", headers={"Authorization": "Bearer nope"})).status_code == 401
    health = await http.get("/health", headers=AUTH)
    assert health.status_code == 200
    assert health.json()["journal_mode"] == "wal"
    assert health.json()["venues"] == ["paper"]


async def test_without_a_token_only_loopback_clients_are_served(tmp_path: Path) -> None:
    engine, _ = make_engine(tmp_path)
    app = create_app(engine, token=None, manage_engine=False)
    remote = httpx.ASGITransport(app=app, client=("203.0.113.9", 5000))
    local = httpx.ASGITransport(app=app, client=("127.0.0.1", 5000))
    async with httpx.AsyncClient(transport=remote, base_url="http://127.0.0.1") as http:
        assert (await http.get("/health")).status_code == 401
    async with httpx.AsyncClient(transport=local, base_url="http://127.0.0.1") as http:
        assert (await http.get("/health")).status_code == 200
    engine.store.close()


@pytest.mark.parametrize(
    ("headers", "status"),
    [
        ({}, 200),  # curl, Python, the MCP server: no Origin
        ({"Origin": "http://localhost:5173"}, 200),  # listed in cors_origins
        ({"Origin": "http://127.0.0.1:8710"}, 200),  # the server's own pages
        ({"Host": "localhost:8710"}, 200),
        ({"Host": "[::1]:8710"}, 200),
        ({"Origin": "https://site.example"}, 403),
        ({"Origin": "http://localhost:3000"}, 403),
        ({"Origin": "null"}, 403),
        ({"Host": "site.example:8710"}, 403),
        ({"Host": "site.example:8710", "Origin": "http://site.example:8710"}, 403),
        ({"Host": "127.0.0.1.site.example"}, 403),
        ({"Host": ""}, 403),
    ],
)
async def test_without_a_token_requests_from_other_sites_are_refused(
    tmp_path: Path, headers: dict[str, str], status: int
) -> None:
    engine, _ = make_engine(tmp_path)
    app = create_app(
        engine, token=None, manage_engine=False, cors_origins=["http://localhost:5173"]
    )
    local = httpx.ASGITransport(app=app, client=("127.0.0.1", 5000))
    async with httpx.AsyncClient(transport=local, base_url="http://127.0.0.1:8710") as http:
        assert (await http.get("/health", headers=headers)).status_code == status
        submitted = await http.post("/v1/brackets", json=BRACKET, headers=headers)
        assert submitted.status_code == (201 if status == 200 else status)
    engine.store.close()


async def test_with_a_token_the_host_and_origin_are_free(tmp_path: Path) -> None:
    engine, _ = make_engine(tmp_path)
    app = create_app(engine, token=TOKEN, manage_engine=False)
    transport = httpx.ASGITransport(app=app, client=("203.0.113.9", 5000))
    async with httpx.AsyncClient(transport=transport, base_url="https://oms.example") as http:
        browser = {**AUTH, "Origin": "https://desk.example"}
        assert (await http.get("/health", headers=browser)).status_code == 200
    engine.store.close()


async def test_browser_origins_must_be_listed(tmp_path: Path) -> None:
    engine, _ = make_engine(tmp_path)
    web = "http://localhost:5173"
    app = create_app(engine, token=TOKEN, manage_engine=False, cors_origins=[web])
    transport = httpx.ASGITransport(app=app)
    preflight = {
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type",
    }
    async with httpx.AsyncClient(transport=transport, base_url="http://oms") as http:
        allowed = await http.options("/v1/brackets", headers={"Origin": web, **preflight})
        assert allowed.status_code == 200
        assert allowed.headers["access-control-allow-origin"] == web
        evil = {"Origin": "https://evil.example", **preflight}
        denied = await http.options("/v1/brackets", headers=evil)
        assert denied.status_code == 400
        assert "access-control-allow-origin" not in denied.headers
        # CORS does not replace the token.
        assert (await http.get("/health", headers={"Origin": web})).status_code == 401
    plain = httpx.ASGITransport(app=create_app(engine, token=TOKEN, manage_engine=False))
    async with httpx.AsyncClient(transport=plain, base_url="http://oms") as http:
        response = await http.options("/v1/brackets", headers={"Origin": web, **preflight})
        assert "access-control-allow-origin" not in response.headers
    engine.store.close()


async def test_bracket_lifecycle_over_http(
    client: tuple[httpx.AsyncClient, Engine, PaperVenue],
) -> None:
    http, engine, paper = client
    feed = "/v1/venues/paper/market/BTC-USDT"
    assert (await http.post(f"{feed}/book", json=BOOK, headers=AUTH)).status_code == 204
    created = await http.post("/v1/brackets", json=BRACKET, headers=AUTH)
    assert created.status_code == 201, created.text
    view = created.json()
    assert view["state"] == "ENTRY_SUBMITTED"
    assert [leg["leg_id"] for leg in view["order"]["take_profit_legs"]] == ["tp1", "tp2"]
    assert view["order"]["oco_group_id"] == "b1"
    await settle(engine, paper)

    trade = {"price": 100.0, "size": 50.0, "aggressor": "SELL", "ts": 1_765_000_000_100}
    assert (await http.post(f"{feed}/trade", json=trade, headers=AUTH)).status_code == 204
    await settle(engine, paper)
    view = (await http.get("/v1/brackets/b1", headers=AUTH)).json()
    assert view["state"] == "BRACKETS_ACTIVE"
    assert view["position"] == pytest.approx(1.0)
    working = sorted(o["slot"] for o in view["orders"] if o["status"] == "OPEN")
    assert working == ["STOP", "TP:tp1", "TP:tp2"]

    moved = await http.patch("/v1/brackets/b1/stop", json={"stop_price": 97.0}, headers=AUTH)
    assert moved.status_code == 200
    assert moved.json()["order"]["stop_loss_leg"]["stop_price"] == 97.0
    refused = await http.patch("/v1/brackets/b1/stop", json={"stop_price": 101.0}, headers=AUTH)
    assert refused.status_code == 422
    target = await http.patch(
        "/v1/brackets/b1/targets/tp2", json={"target_price": 125.0}, headers=AUTH
    )
    assert target.json()["order"]["take_profit_legs"][1]["target_price"] == 125.0

    positions = (await http.get("/v1/accounts/acct/positions", headers=AUTH)).json()
    assert positions[0]["net_qty"] == pytest.approx(1.0)

    flattened = await http.post("/v1/brackets/b1/flatten", headers=AUTH)
    assert flattened.status_code == 200
    await settle(engine, paper)
    view = (await http.get("/v1/brackets/b1", headers=AUTH)).json()
    assert view["state"] == "CLOSED"
    assert view["close_reason"] == "flattened"
    assert view["terminal"] is True
    closed = (await http.get("/v1/brackets?state=CLOSED", headers=AUTH)).json()
    assert [b["order"]["order_id"] for b in closed] == ["b1"]
    assert (await http.get("/v1/brackets?active=true", headers=AUTH)).json() == []
    journal = (await http.get("/v1/brackets/b1/journal", headers=AUTH)).json()
    assert journal[0]["event"] is None
    assert journal[0]["commands"][0]["kind"] == "place"
    assert any(j["event"] and j["event"]["kind"] == "flatten" for j in journal)


async def test_a_resting_entry_moves(client: tuple[httpx.AsyncClient, Engine, PaperVenue]) -> None:
    http, engine, paper = client
    await http.post("/v1/brackets", json={**BRACKET, "entry_price": 98.0}, headers=AUTH)
    await settle(engine, paper)
    moved = await http.patch("/v1/brackets/b1/entry", json={"entry_price": 97.0}, headers=AUTH)
    assert moved.status_code == 200, moved.text
    assert moved.json()["order"]["entry_price"] == 97.0
    assert moved.json()["order"]["stop_loss_leg"]["stop_price"] == 95.0
    shifted = await http.patch(
        "/v1/brackets/b1/entry", json={"entry_price": 96.0, "shift_exits": True}, headers=AUTH
    )
    order = shifted.json()["order"]
    assert order["stop_loss_leg"]["stop_price"] == 94.0
    assert [leg["target_price"] for leg in order["take_profit_legs"]] == [109.0, 119.0]
    refused = await http.patch("/v1/brackets/b1/entry", json={"entry_price": 93.0}, headers=AUTH)
    assert refused.status_code == 422
    assert "stop 94.0" in refused.json()["detail"]
    await settle(engine, paper)
    resting = await paper.lookup(engine.get("b1").orders["b1.ENTRY.1"])
    assert resting is not None
    assert (resting.status, resting.price) == ("OPEN", 96.0)


async def test_errors_map_to_status_codes(
    client: tuple[httpx.AsyncClient, Engine, PaperVenue],
) -> None:
    http, _, _ = client
    assert (await http.get("/v1/brackets/missing", headers=AUTH)).status_code == 404
    assert (await http.post("/v1/brackets/missing/cancel", headers=AUTH)).status_code == 404
    wrong_venue = {**BRACKET, "venue": "nowhere"}
    assert (await http.post("/v1/brackets", json=wrong_venue, headers=AUTH)).status_code == 404
    wrong_symbol = {**BRACKET, "symbol": "ETH-USDT"}
    assert (await http.post("/v1/brackets", json=wrong_symbol, headers=AUTH)).status_code == 400
    bad_stop = {**BRACKET, "stop_loss_leg": {"stop_price": 105.0}}
    response = await http.post("/v1/brackets", json=bad_stop, headers=AUTH)
    assert response.status_code == 422
    assert "invalid bracket" in response.json()["detail"]
    unknown_field = {**BRACKET, "colour": "red"}
    assert (await http.post("/v1/brackets", json=unknown_field, headers=AUTH)).status_code == 422
    assert (await http.post("/v1/brackets", json=BRACKET, headers=AUTH)).status_code == 201
    assert (await http.post("/v1/brackets", json=BRACKET, headers=AUTH)).status_code == 422


async def test_preview_and_cancel_all(
    client: tuple[httpx.AsyncClient, Engine, PaperVenue],
) -> None:
    http, engine, paper = client
    await http.post("/v1/venues/paper/market/BTC-USDT/book", json=BOOK, headers=AUTH)
    preview = await http.post(
        "/v1/preview",
        json={
            "venue": "paper",
            "account_id": "acct",
            "symbol": "BTC-USDT",
            "side": "BUY",
            "qty": 6,
        },
        headers=AUTH,
    )
    assert preview.status_code == 200
    body = preview.json()
    assert body["expected_avg_price"] == pytest.approx((5 * 100.5 + 101.0) / 6)
    assert body["gas_fee"] == 0.0
    await http.post("/v1/brackets", json=BRACKET, headers=AUTH)
    await http.post("/v1/brackets", json={**BRACKET, "order_id": "b2"}, headers=AUTH)
    await settle(engine, paper)
    cancelled = (await http.post("/v1/accounts/acct/cancel-all", headers=AUTH)).json()
    assert sorted(b["order"]["order_id"] for b in cancelled) == ["b1", "b2"]
    await settle(engine, paper)
    assert engine.active() == []


@asynccontextmanager
async def served(app: FastAPI) -> AsyncIterator[int]:
    """``app`` on a real uvicorn server; gives its port."""
    config = uvicorn.Config(
        app, host="127.0.0.1", port=0, log_level="warning", timeout_graceful_shutdown=5
    )
    server = uvicorn.Server(config)
    task = asyncio.create_task(server.serve())
    async with asyncio.timeout(10):
        while not server.started:
            if task.done():
                task.result()  # surfaces a failed startup
            await asyncio.sleep(0.01)
    try:
        async with asyncio.timeout(20):
            yield server.servers[0].sockets[0].getsockname()[1]
    finally:
        server.should_exit = True
        await task


async def test_stream_pushes_bracket_updates_over_a_real_server(tmp_path: Path) -> None:
    engine, _ = make_engine(tmp_path)
    async with served(create_app(engine, token=TOKEN)) as port:
        await _exercise_stream(port, f"http://127.0.0.1:{port}")


async def _exercise_stream(port: int, base: str) -> None:
    if True:
        with pytest.raises(websockets.InvalidStatus):
            async with websockets.connect(f"ws://127.0.0.1:{port}/v1/stream", proxy=None):
                pass
        async with (
            websockets.connect(
                f"ws://127.0.0.1:{port}/v1/stream?token={TOKEN}", proxy=None
            ) as socket,
            httpx.AsyncClient(base_url=base, headers=AUTH, trust_env=False) as http,
        ):
            await http.post("/v1/venues/paper/market/BTC-USDT/book", json=BOOK)
            assert (await http.post("/v1/brackets", json=BRACKET)).status_code == 201
            first = json.loads(await asyncio.wait_for(socket.recv(), 5))
            assert first["type"] == "bracket"
            assert first["data"]["order"]["order_id"] == "b1"
            assert first["data"]["state"] == "ENTRY_SUBMITTED"
            while True:
                update = json.loads(await asyncio.wait_for(socket.recv(), 5))
                if [o["status"] for o in update["data"]["orders"]] == ["OPEN"]:
                    break


async def test_without_a_token_the_stream_refuses_other_sites(tmp_path: Path) -> None:
    engine, _ = make_engine(tmp_path)
    web = Origin("http://localhost:5173")
    async with served(create_app(engine, token=None, cors_origins=[web])) as port:
        local, other = f"ws://127.0.0.1:{port}/v1/stream", f"ws://site.example:{port}/v1/stream"
        for origin in (None, web):
            async with websockets.connect(local, proxy=None, origin=origin) as socket:
                await socket.ping()
        for url, origin in ((local, Origin("https://site.example")), (other, web), (other, None)):
            with pytest.raises(websockets.InvalidStatus) as refused:
                async with websockets.connect(
                    url, proxy=None, origin=origin, host="127.0.0.1", port=port
                ):
                    pass
            assert refused.value.response.status_code == 403


async def test_exports_the_account_as_canonical_files(
    client: tuple[httpx.AsyncClient, Engine, PaperVenue], tmp_path: Path
) -> None:
    http, engine, paper = client
    feed = "/v1/venues/paper/market/BTC-USDT"
    await http.post(f"{feed}/book", json=BOOK, headers=AUTH)
    await http.post("/v1/brackets", json=BRACKET, headers=AUTH)
    await settle(engine, paper)
    trade = {"price": 100.0, "size": 50.0, "aggressor": "SELL", "ts": 1_765_000_000_100}
    await http.post(f"{feed}/trade", json=trade, headers=AUTH)
    await settle(engine, paper)
    await http.post("/v1/brackets", json={**BRACKET, "order_id": "b2"}, headers=AUTH)
    await settle(engine, paper)

    positions = await http.get("/v1/accounts/acct/export/positions?format=csv", headers=AUTH)
    assert positions.status_code == 200, positions.text
    assert positions.headers["content-type"].startswith("text/csv")
    assert positions.headers["x-row-count"] == "1"
    assert 'filename="acct-positions.csv"' in positions.headers["content-disposition"]
    header, row = positions.text.strip().splitlines()
    assert header.split(",")[:3] == ["position_id", "account_id", "venue"]
    assert ",acct,paper," in f",{row},"

    await http.post("/v1/brackets/b1/flatten", headers=AUTH)
    await settle(engine, paper)
    for fmt in ("parquet", "arrow"):
        response = await http.get(f"/v1/accounts/acct/export/brackets?format={fmt}", headers=AUTH)
        assert response.status_code == 200, response.text
        path = tmp_path / f"brackets.{fmt}"
        path.write_bytes(response.content)
        with DataLake() as lake:
            rows = lake.read_file(PrimitiveKind.BRACKET_ORDER, path)
        brackets = [row for row in rows if isinstance(row, BracketOrder)]
        assert len(brackets) == len(rows)
        states = {row.order_id: row.state_machine_status for row in brackets}
        assert states == {"b1": "CLOSED", "b2": "ENTRY_SUBMITTED"}

    other = await http.get("/v1/accounts/nobody/export/brackets", headers=AUTH)
    assert other.headers["x-row-count"] == "0"
    assert (await http.get("/v1/accounts/acct/export/fills", headers=AUTH)).status_code == 422
    bad = await http.get("/v1/accounts/acct/export/brackets?format=xlsx", headers=AUTH)
    assert bad.status_code == 422


NOT_NUMBERS = ["1e999", "-1e999", "Infinity", "NaN"]


async def post_with(
    http: httpx.AsyncClient, path: str, body: dict[str, Any], number: str
) -> httpx.Response:
    """Posts ``body`` with ``number`` written out in the place of ``"NUMBER"``."""
    content = json.dumps(body).replace('"NUMBER"', number)
    return await http.post(
        path, content=content, headers=AUTH | {"Content-Type": "application/json"}
    )


@pytest.mark.parametrize("number", NOT_NUMBERS)
@pytest.mark.parametrize(
    "policy",
    [
        {"breakeven": {"after_take_profits": 1, "offset": "NUMBER"}},
        {"breakeven": {"at_r_multiple": "NUMBER"}},
        {"atr_trail": {"timeframe": "1h", "multiplier": "NUMBER"}},
        {"entry_limit_price": "NUMBER"},
    ],
)
async def test_a_policy_takes_finite_numbers_only(
    client: tuple[httpx.AsyncClient, Engine, PaperVenue], policy: dict[str, Any], number: str
) -> None:
    http, engine, _ = client
    refused = await post_with(http, "/v1/brackets", {**BRACKET, "policy": policy}, number)
    assert refused.status_code == 422
    assert refused.json()["detail"][0]["loc"][:2] == ["body", "policy"]
    assert engine.store.brackets() == []


@pytest.mark.parametrize("number", NOT_NUMBERS)
async def test_request_bodies_take_finite_numbers_only(
    client: tuple[httpx.AsyncClient, Engine, PaperVenue], number: str
) -> None:
    http, _, _ = client
    market = "/v1/venues/paper/market/BTC-USDT"
    trade = {"price": 1.0, "size": "NUMBER", "aggressor": "BUY", "ts": 1}
    assert (await post_with(http, f"{market}/trade", trade, number)).status_code == 422
    book = {"bids": [["NUMBER", 1.0]], "asks": []}
    assert (await post_with(http, f"{market}/book", book, number)).status_code == 422


async def test_health_counts_the_brackets_that_could_not_be_read(tmp_path: Path) -> None:
    engine, _ = make_engine(tmp_path)
    await engine.start()
    app = create_app(engine, token=TOKEN, manage_engine=False)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://oms") as http:
        for order_id in ("b1", "b2"):
            sent = await http.post(
                "/v1/brackets", json={**BRACKET, "order_id": order_id}, headers=AUTH
            )
            assert sent.status_code == 201
        assert (await http.get("/health", headers=AUTH)).json()["unreadable_brackets"] == 0
    await engine.stop()
    engine.store.close()
    with sqlite3.connect(tmp_path / "oms.sqlite") as con:
        con.execute(
            "UPDATE brackets SET doc = json_set(doc, '$.policy.breakeven.offset', NULL)"
            " WHERE order_id = 'b1'"
        )

    engine, _ = make_engine(tmp_path)
    await engine.start()
    assert [b.order_id for b in engine.active()] == ["b2"]
    app = create_app(engine, token=TOKEN, manage_engine=False)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://oms") as http:
        assert (await http.get("/health", headers=AUTH)).json()["unreadable_brackets"] == 1
        listed = await http.get("/v1/brackets", headers=AUTH)
        assert [b["order"]["order_id"] for b in listed.json()] == ["b2"]
    await engine.stop()


async def test_a_body_is_read_only_for_a_known_caller(tmp_path: Path) -> None:
    engine, _ = make_engine(tmp_path)
    app = create_app(engine, token=TOKEN, manage_engine=False)
    read = 0

    async def body() -> AsyncIterator[bytes]:
        nonlocal read
        for _ in range(4):
            read += 1
            yield b"[" * 1000

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://oms") as http:
        for headers in ({}, {"Authorization": "Bearer nope"}):
            r = await http.post("/v1/brackets", content=body(), headers=headers)
            assert r.status_code == 401
            assert r.json() == {"detail": "missing or invalid bearer token"}
        assert read == 0
        r = await http.post("/v1/brackets", content=body(), headers=AUTH)
        assert r.status_code == 422
        assert read == 4
    engine.store.close()


async def test_a_stream_that_falls_behind_is_closed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(api, "STREAM_QUEUE", 3)
    engine, _ = make_engine(tmp_path)
    async with served(create_app(engine, token=TOKEN)) as port:
        async with (
            websockets.connect(
                f"ws://127.0.0.1:{port}/v1/stream?token={TOKEN}", proxy=None
            ) as socket,
            httpx.AsyncClient(
                base_url=f"http://127.0.0.1:{port}", headers=AUTH, trust_env=False
            ) as http,
        ):
            await http.post("/v1/venues/paper/market/BTC-USDT/book", json=BOOK)
            assert (await http.post("/v1/brackets", json=BRACKET)).status_code == 201
            assert json.loads(await asyncio.wait_for(socket.recv(), 5))["type"] == "bracket"
            for _ in range(20):
                engine._notify(engine.get("b1"))
            async with asyncio.timeout(5):
                await socket.wait_closed()
            assert socket.close_code == 4408
        assert not engine._listeners


def test_rate_counts_within_its_window() -> None:
    rate = Rate(2, 1_000)
    for now in (0, 500):
        assert not rate.full("a", now)
        rate.add("a", now)
    assert rate.full("a", 999)
    assert not rate.full("b", 999)
    assert not rate.full("a", 1_000)
    assert not rate.full("a", 1_500)
    assert rate._seen == {}
