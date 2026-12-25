"""Users, account scoping, chart rooms over the y-websocket protocol, comments and signaling,
against a real uvicorn server (Starlette's TestClient needs httpx 2)."""

from __future__ import annotations

import asyncio
import base64
import json
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from typing import Any, cast

import httpx
import pytest
import uvicorn
import websockets
from fastapi import WebSocket
from pycrdt import Doc, Map
from test_api import BOOK, BRACKET, TOKEN, make_engine

from quantterminal_oms import api
from quantterminal_oms import auth as auth_module
from quantterminal_oms import collab as collab_module
from quantterminal_oms.api import create_app
from quantterminal_oms.collab import (
    MESSAGE_AUTH,
    MESSAGE_AWARENESS,
    MESSAGE_SYNC,
    SYNC_STEP1,
    SYNC_STEP2,
    SYNC_UPDATE,
    Collab,
    CollabError,
    Peer,
    Reader,
    awareness_message,
    parse_awareness,
    sync_message,
)
from quantterminal_oms.engine import Engine
from quantterminal_oms.extension import Extension
from quantterminal_oms.identity import Identity, Principal
from quantterminal_oms.venues.paper import PaperVenue

pytestmark = pytest.mark.anyio

ADMIN = {"Authorization": f"Bearer {TOKEN}"}


@asynccontextmanager
async def running(
    tmp_path: Path,
    extensions: Callable[[Engine, Identity, Collab], list[Extension]] | None = None,
) -> AsyncIterator[tuple[httpx.AsyncClient, int, Engine, Collab]]:
    engine, _ = make_engine(tmp_path)
    identity = Identity(tmp_path / "oms.sqlite")
    collab = Collab(tmp_path / "oms.sqlite", identity, clock=engine.clock)
    app = create_app(
        engine,
        token=TOKEN,
        identity=identity,
        collab=collab,
        extensions=extensions(engine, identity, collab) if extensions is not None else (),
    )
    config = uvicorn.Config(
        app, host="127.0.0.1", port=0, log_level="warning", timeout_graceful_shutdown=5
    )
    server = uvicorn.Server(config)
    task = asyncio.create_task(server.serve())
    async with asyncio.timeout(10):
        while not server.started:
            if task.done():
                task.result()
            await asyncio.sleep(0.01)
    port = server.servers[0].sockets[0].getsockname()[1]
    try:
        async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}", trust_env=False) as http:
            yield http, port, engine, collab
    finally:
        server.should_exit = True
        await task


async def user(http: httpx.AsyncClient, name: str, accounts: list[str]) -> tuple[str, str]:
    r = await http.post("/v1/users", json={"name": name, "accounts": accounts}, headers=ADMIN)
    assert r.status_code == 201, r.text
    body = r.json()
    return body["user"]["user_id"], body["token"]


def auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


class YClient:
    """A minimal y-websocket client over a pycrdt document."""

    def __init__(self, socket: Any, doc: Doc[Any] | None = None) -> None:
        self.socket = socket
        self.doc: Doc[Any] = doc if doc is not None else Doc()
        self.awareness: dict[int, Any] = {}
        self.synced = asyncio.Event()
        self.updates = 0
        self.task = asyncio.create_task(self._read())

    @classmethod
    @asynccontextmanager
    async def connect(
        cls, port: int, name: str, token: str, doc: Doc[Any] | None = None
    ) -> AsyncIterator[YClient]:
        """Connects (with ``doc``, a document edited offline, to reconnect with it)."""
        url = f"ws://127.0.0.1:{port}/v1/collab/{name}?token={token}"
        async with websockets.connect(url, proxy=None) as socket:
            client = cls(socket, doc)
            await socket.send(sync_message(SYNC_STEP1, client.doc.get_state()))
            async with asyncio.timeout(5):
                await client.synced.wait()
            try:
                yield client
            finally:
                client.task.cancel()

    async def _read(self) -> None:
        async for message in self.socket:
            reader = Reader(message)
            kind = reader.var_uint()
            if kind == MESSAGE_SYNC:
                step = reader.var_uint()
                payload = reader.var_bytes()
                if step == SYNC_STEP1:
                    await self.socket.send(sync_message(SYNC_STEP2, self.doc.get_update(payload)))
                else:
                    self.doc.apply_update(payload)
                    self.updates += 1
                    if step == SYNC_STEP2:
                        self.synced.set()
            elif kind == MESSAGE_AWARENESS:
                for client, _clock, state in parse_awareness(reader.var_bytes()):
                    self.awareness[client] = state

    async def edit(self, key: str, value: Any) -> None:
        before = self.doc.get_state()
        self.doc.get("chart", type=Map)[key] = value
        await self.socket.send(sync_message(SYNC_UPDATE, self.doc.get_update(before)))

    async def delete(self, key: str) -> None:
        before = self.doc.get_state()
        del self.doc.get("chart", type=Map)[key]
        await self.socket.send(sync_message(SYNC_UPDATE, self.doc.get_update(before)))

    def chart(self) -> dict[str, Any]:
        return self.doc.get("chart", type=Map).to_py() or {}


async def eventually(check: Any, timeout: float = 5.0) -> None:
    async with asyncio.timeout(timeout):
        while not check():
            await asyncio.sleep(0.02)


async def test_users_act_on_their_own_accounts(tmp_path: Path) -> None:
    async with running(tmp_path) as (http, _, engine, _):
        await http.post("/v1/venues/paper/market/BTC-USDT/book", json=BOOK, headers=ADMIN)
        alice, alice_token = await user(http, "alice", ["acct"])
        _, bob_token = await user(http, "bob", ["bob-paper"])
        r = await http.post(
            "/v1/users", json={"name": "Carol", "accounts": ["acct"]}, headers=ADMIN
        )
        assert r.status_code == 422
        assert "another user" in r.json()["detail"]
        me = (await http.get("/v1/me", headers=auth(alice_token))).json()
        assert me == {"user_id": alice, "name": "alice", "admin": False, "accounts": ["acct"]}
        r = await http.post("/v1/brackets", json=BRACKET, headers=auth(bob_token))
        assert r.status_code == 403
        r = await http.post("/v1/brackets", json=BRACKET, headers=auth(alice_token))
        assert r.status_code == 201
        assert [
            b["order"]["order_id"]
            for b in (await http.get("/v1/brackets", headers=auth(alice_token))).json()
        ] == ["b1"]
        assert (await http.get("/v1/brackets", headers=auth(bob_token))).json() == []
        assert (await http.get("/v1/brackets/b1", headers=auth(bob_token))).status_code == 403
        assert (
            await http.post("/v1/brackets/b1/cancel", headers=auth(bob_token))
        ).status_code == 403
        assert (
            await http.get("/v1/accounts/acct/positions", headers=auth(bob_token))
        ).status_code == 403
        # Server configuration stays with the administrator.
        r = await http.post(
            "/v1/venues/paper/market/BTC-USDT/book", json=BOOK, headers=auth(alice_token)
        )
        assert r.status_code == 403
        assert (await http.get("/v1/users", headers=auth(alice_token))).status_code == 403
        assert (await http.get("/v1/users/directory", headers=auth(bob_token))).status_code == 200
        # A rotated token stops working at once.
        new = (await http.post(f"/v1/users/{alice}/token", headers=ADMIN)).json()["token"]
        assert (await http.get("/v1/me", headers=auth(alice_token))).status_code == 401
        assert (await http.get("/v1/me", headers=auth(new))).status_code == 200
        assert engine.get("b1").order.account_id == "acct"


async def test_users_stream_only_their_brackets(tmp_path: Path) -> None:
    async with running(tmp_path) as (http, port, _, _):
        await http.post("/v1/venues/paper/market/BTC-USDT/book", json=BOOK, headers=ADMIN)
        _, alice = await user(http, "alice", ["acct"])
        _, bob = await user(http, "bob", ["bob-paper"])
        async with (
            websockets.connect(f"ws://127.0.0.1:{port}/v1/stream?token={alice}", proxy=None) as a,
            websockets.connect(f"ws://127.0.0.1:{port}/v1/stream?token={bob}", proxy=None) as b,
        ):
            assert (
                await http.post("/v1/brackets", json=BRACKET, headers=auth(alice))
            ).status_code == 201
            first = json.loads(await asyncio.wait_for(a.recv(), 5))
            assert first["data"]["order"]["order_id"] == "b1"
            with pytest.raises(TimeoutError):
                await asyncio.wait_for(b.recv(), 0.5)


async def until_closed(socket: Any) -> tuple[list[Any], int | None]:
    """What still arrives on ``socket`` and the code it is closed with."""
    late: list[Any] = []
    with suppress(websockets.ConnectionClosed):
        async with asyncio.timeout(5):
            while True:
                late.append(await socket.recv())
    return late, socket.close_code


Change = Callable[[Identity, str], object]
CHANGES: dict[str, Change] = {
    "token": lambda identity, user_id: identity.rotate(user_id),
    "disabled": lambda identity, user_id: identity.set_disabled(user_id, True),
    "accounts": lambda identity, user_id: identity.set_accounts(user_id, []),
}


@pytest.mark.parametrize("change", CHANGES.values(), ids=CHANGES.keys())
async def test_the_stream_ends_when_the_users_access_changes(
    tmp_path: Path, change: Change
) -> None:
    async with running(tmp_path) as (http, port, engine, collab):
        await http.post("/v1/venues/paper/market/BTC-USDT/book", json=BOOK, headers=ADMIN)
        alice, token = await user(http, "alice", ["acct"])
        _, bob = await user(http, "bob", [])
        url = f"ws://127.0.0.1:{port}/v1/stream?token="
        async with (
            websockets.connect(url + token, proxy=None) as a,
            websockets.connect(url + bob, proxy=None) as b,
        ):
            await http.post("/v1/brackets", json=BRACKET, headers=ADMIN)
            await settled(engine)
            assert json.loads(await asyncio.wait_for(a.recv(), 5))["type"] == "bracket"
            with suppress(TimeoutError):
                while True:
                    await asyncio.wait_for(a.recv(), 0.3)
            change(collab.identity, alice)
            await http.post("/v1/brackets/b1/cancel", headers=ADMIN)
            await settled(engine)
            assert await until_closed(a) == ([], 4401)
            await b.ping()  # another user's stream goes on
            assert b.state is websockets.State.OPEN


def bearer_protocol(token: str) -> str:
    return "qt.bearer." + base64.urlsafe_b64encode(token.encode()).decode().rstrip("=")


@pytest.mark.parametrize("path", ["stream", "collab/signal", "collab/workspace:{user_id}"])
async def test_a_socket_takes_the_token_as_a_subprotocol(tmp_path: Path, path: str) -> None:
    async with running(tmp_path) as (http, port, _, _):
        alice, token = await user(http, "alice", ["acct"])
        url = f"ws://127.0.0.1:{port}/v1/{path.format(user_id=alice)}"
        offered = [websockets.Subprotocol("qt.v1"), websockets.Subprotocol(bearer_protocol(token))]
        async with websockets.connect(url, proxy=None, subprotocols=offered) as socket:
            # The answer names the plain protocol, never the one that carries the token.
            assert socket.subprotocol == "qt.v1"
            await socket.ping()
        for wrong in (bearer_protocol("qtu_example-wrong"), "qt.bearer.%%%"):
            refused = [websockets.Subprotocol("qt.v1"), websockets.Subprotocol(wrong)]
            with pytest.raises(websockets.InvalidStatus):
                async with websockets.connect(url, proxy=None, subprotocols=refused):
                    pass


async def test_signaling_takes_the_token_as_its_first_message(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async with running(tmp_path) as (http, port, _, _):
        _, token = await user(http, "alice", [])
        created = await http.post("/v1/rooms", json={"name": "BTC"}, headers=auth(token))
        topic = f"room:{created.json()['room_id']}"
        url = f"ws://127.0.0.1:{port}/v1/collab/signal"
        async with websockets.connect(url, proxy=None) as socket:
            await socket.send(json.dumps({"type": "auth", "token": token}))
            await socket.send(json.dumps({"type": "subscribe", "topics": [topic]}))
            await socket.send(json.dumps({"type": "publish", "topic": topic, "data": "x"}))
            got = json.loads(await asyncio.wait_for(socket.recv(), 5))
            assert got["data"] == "x"
            assert got["sender"]["name"] == "alice"
        for first in (
            json.dumps({"type": "auth", "token": "qtu_example-wrong"}),
            json.dumps({"type": "auth"}),
            json.dumps({"type": "subscribe", "topics": [topic]}),
            "not json",
        ):
            async with websockets.connect(url, proxy=None) as socket:
                await socket.send(first)
                assert await until_closed(socket) == ([], 4401)
        monkeypatch.setattr(auth_module, "FIRST_MESSAGE_S", 0.2)
        async with websockets.connect(url, proxy=None) as socket:
            assert await until_closed(socket) == ([], 4401)


async def settled(engine: Engine) -> None:
    for _ in range(3):
        for venue in engine.venues.values():
            assert isinstance(venue, PaperVenue)
            await venue.idle()
        await engine.idle()


@pytest.mark.parametrize("path", ["stream", "collab/signal", "collab/workspace:{user_id}"])
async def test_a_user_revoked_during_the_handshake_gets_no_connection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, path: str
) -> None:
    async with running(tmp_path) as (http, port, _, collab):
        await http.post("/v1/venues/paper/market/BTC-USDT/book", json=BOOK, headers=ADMIN)
        await http.post("/v1/brackets", json=BRACKET, headers=ADMIN)
        alice, token = await user(http, "alice", ["acct"])
        accept = WebSocket.accept

        async def then_disabled(socket: WebSocket, subprotocol: str | None = None) -> None:
            await accept(socket, subprotocol)
            collab.identity.set_disabled(alice, True)

        monkeypatch.setattr(WebSocket, "accept", then_disabled)
        url = f"ws://127.0.0.1:{port}/v1/{path.format(user_id=alice)}?token={token}"
        async with websockets.connect(url, proxy=None) as socket:
            assert await until_closed(socket) == ([], 4401)


async def test_deletions_reach_the_room_and_stay_deleted(tmp_path: Path) -> None:
    async with running(tmp_path) as (http, port, _, collab):
        _, alice_token = await user(http, "alice", [])
        bob, bob_token = await user(http, "bob", [])
        created = await http.post("/v1/rooms", json={"name": "BTC"}, headers=auth(alice_token))
        room_id = created.json()["room_id"]
        doc = f"room:{room_id}"
        await http.put(
            f"/v1/rooms/{room_id}/members/{bob}", json={"role": "view"}, headers=auth(alice_token)
        )
        async with (
            YClient.connect(port, doc, alice_token) as alice,
            YClient.connect(port, doc, bob_token) as viewer,
        ):
            await alice.edit("line", 1)
            await alice.edit("note", 2)
            await eventually(lambda: viewer.chart() == {"line": 1.0, "note": 2.0})
            # A viewer's deletion goes nowhere; an editor's reaches everyone.
            await viewer.delete("note")
            await alice.delete("line")
            await eventually(lambda: "line" not in viewer.chart())
            assert alice.chart() == {"note": 2.0}
        await eventually(lambda: doc not in collab._docs)
        # Loaded again from the stored log, and synced again with a browser that knows it all.
        assert collab.document(doc).get("chart", type=Map).to_py() == {"note": 2.0}
        count = "SELECT count(*) FROM doc_updates WHERE doc = ?"
        stored = collab._con.execute(count, (doc,)).fetchone()
        async with YClient.connect(port, doc, alice_token, alice.doc) as again:
            await asyncio.sleep(0.1)
            assert again.chart() == {"note": 2.0}
        assert collab._con.execute(count, (doc,)).fetchone() == stored


async def test_rooms_roles_and_shared_documents(tmp_path: Path) -> None:
    async with running(tmp_path) as (http, port, _, _):
        alice, alice_token = await user(http, "alice", [])
        bob, bob_token = await user(http, "bob", [])
        _, eve_token = await user(http, "eve", [])
        room = (
            await http.post("/v1/rooms", json={"name": "BTC desk"}, headers=auth(alice_token))
        ).json()
        room_id = room["room_id"]
        assert room["role"] == "edit"
        assert (await http.get(f"/v1/rooms/{room_id}", headers=auth(bob_token))).status_code == 404
        r = await http.put(
            f"/v1/rooms/{room_id}/members/{bob}", json={"role": "view"}, headers=auth(bob_token)
        )
        assert r.status_code == 404
        r = await http.put(
            f"/v1/rooms/{room_id}/members/{bob}",
            json={"role": "view"},
            headers=auth(alice_token),
        )
        assert [m["role"] for m in r.json()["members"]] == ["edit", "view"]
        r = await http.put(
            f"/v1/rooms/{room_id}/members/{alice}",
            json={"role": "view"},
            headers=auth(alice_token),
        )
        assert r.status_code == 422  # the owner always edits

        doc = f"room:{room_id}"
        with pytest.raises(websockets.InvalidStatus):
            async with websockets.connect(
                f"ws://127.0.0.1:{port}/v1/collab/{doc}?token={eve_token}", proxy=None
            ) as s:
                await s.recv()
        async with (
            YClient.connect(port, doc, alice_token) as editor,
            YClient.connect(port, doc, bob_token) as viewer,
        ):
            await editor.edit("symbol", "BTC-USDT")
            await eventually(lambda: viewer.chart().get("symbol") == "BTC-USDT")
            # A viewer's change is dropped by the server: nobody else sees it.
            await viewer.edit("symbol", "DOGE-USDT")
            await editor.edit("timeframe", "1h")
            await eventually(lambda: viewer.chart().get("timeframe") == "1h")
            await asyncio.sleep(0.2)
            assert editor.chart() == {"symbol": "BTC-USDT", "timeframe": "1h"}

            # Presence carries the server's idea of who is who.
            spoof = {"user": {"id": alice, "name": "alice", "role": "edit"}, "cursor": [1, 2]}
            await viewer.socket.send(awareness_message([(4242, 1, json.dumps(spoof))]))
            await eventually(lambda: 4242 in editor.awareness)
            assert editor.awareness[4242]["user"] == {"id": bob, "name": "bob", "role": "view"}
            assert editor.awareness[4242]["cursor"] == [1, 2]
            # Another connection cannot speak for that client id.
            taken = {"cursor": [9, 9]}
            await editor.socket.send(awareness_message([(4242, 2, json.dumps(taken))]))
            await asyncio.sleep(0.3)
            assert viewer.awareness.get(4242) is None
            assert editor.awareness[4242]["cursor"] == [1, 2]
        # Everything persisted: a new connection gets the document from the update log.
        async with YClient.connect(port, doc, alice_token) as again:
            assert again.chart() == {"symbol": "BTC-USDT", "timeframe": "1h"}


async def test_presence_leaves_with_the_connection(tmp_path: Path) -> None:
    async with running(tmp_path) as (http, port, _, _):
        _, alice = await user(http, "alice", [])
        room_id = (await http.post("/v1/rooms", json={"name": "r"}, headers=auth(alice))).json()[
            "room_id"
        ]
        doc = f"room:{room_id}"
        async with YClient.connect(port, doc, alice) as first:
            async with YClient.connect(port, doc, TOKEN) as second:
                await second.socket.send(awareness_message([(7, 1, json.dumps({"crosshair": 1}))]))
                await eventually(lambda: first.awareness.get(7) is not None)
                assert first.awareness[7]["user"]["name"] == "admin"
            await eventually(lambda: 7 in first.awareness and first.awareness[7] is None)


async def test_comments_are_written_by_the_server(tmp_path: Path) -> None:
    async with running(tmp_path) as (http, port, _, _):
        alice, alice_token = await user(http, "alice", [])
        bob, bob_token = await user(http, "bob", [])
        room_id = (
            await http.post("/v1/rooms", json={"name": "r"}, headers=auth(alice_token))
        ).json()["room_id"]
        await http.put(
            f"/v1/rooms/{room_id}/members/{bob}",
            json={"role": "view"},
            headers=auth(alice_token),
        )
        name = f"room:{room_id}:comments"
        async with YClient.connect(port, name, bob_token) as reader:
            thread = {
                "price": 64_250.5,
                "ts": 1_765_000_000_000,
                "text": "Liquidity sweep here",
                "symbol": "BTC-USDT",
            }
            r = await http.post(
                f"/v1/rooms/{room_id}/comments", json=thread, headers=auth(bob_token)
            )
            assert r.status_code == 403  # viewers read comments only
            r = await http.post(
                f"/v1/rooms/{room_id}/comments", json=thread, headers=auth(alice_token)
            )
            assert r.status_code == 201
            thread_id = r.json()["id"]
            await eventually(
                lambda: thread_id in (reader.doc.get("threads", type=Map).to_py() or {})
            )
            pinned = reader.doc.get("threads", type=Map).to_py()[thread_id]
            assert pinned["price"] == 64_250.5
            assert pinned["ts"] == 1_765_000_000_000
            assert pinned["author_id"] == alice
            assert pinned["messages"][0]["text"] == "Liquidity sweep here"
            # The comments document is read-only for every client, editors included.
            before = reader.doc.get_state()
            reader.doc.get("threads", type=Map)["forged"] = Map({"author_id": alice})
            await reader.socket.send(sync_message(SYNC_UPDATE, reader.doc.get_update(before)))
            r = await http.post(
                f"/v1/rooms/{room_id}/comments/{thread_id}/replies",
                json={"text": "Agreed"},
                headers=auth(alice_token),
            )
            assert r.status_code == 201
            r = await http.post(
                f"/v1/rooms/{room_id}/comments/{thread_id}/resolve",
                json={"resolved": True},
                headers=auth(alice_token),
            )
            assert r.status_code == 204
        threads = (await http.get(f"/v1/rooms/{room_id}/comments", headers=auth(bob_token))).json()
        assert [t["id"] for t in threads] == [thread_id]
        assert threads[0]["resolved"] is True
        assert [m["text"] for m in threads[0]["messages"]] == ["Liquidity sweep here", "Agreed"]


async def test_signaling_roles_and_huddle_senders(tmp_path: Path) -> None:
    async with running(tmp_path) as (http, port, _, _):
        alice, alice_token = await user(http, "alice", [])
        bob, bob_token = await user(http, "bob", [])
        _, eve_token = await user(http, "eve", [])
        room_id = (
            await http.post("/v1/rooms", json={"name": "r"}, headers=auth(alice_token))
        ).json()["room_id"]
        await http.put(
            f"/v1/rooms/{room_id}/members/{bob}",
            json={"role": "view"},
            headers=auth(alice_token),
        )
        url = f"ws://127.0.0.1:{port}/v1/collab/signal?token="
        async with (
            websockets.connect(url + alice_token, proxy=None) as a,
            websockets.connect(url + bob_token, proxy=None) as b,
            websockets.connect(url + eve_token, proxy=None) as e,
        ):

            async def recv(s: Any) -> dict[str, Any]:
                message: dict[str, Any] = json.loads(await asyncio.wait_for(s.recv(), 5))
                return message

            await a.send(
                json.dumps(
                    {"type": "subscribe", "topics": [f"room:{room_id}", f"huddle:{room_id}"]}
                )
            )
            await b.send(
                json.dumps(
                    {"type": "subscribe", "topics": [f"room:{room_id}", f"huddle:{room_id}"]}
                )
            )
            assert await recv(b) == {
                "type": "error",
                "topic": f"room:{room_id}",
                "reason": "forbidden",
            }
            await e.send(json.dumps({"type": "subscribe", "topics": [f"huddle:{room_id}"]}))
            assert (await recv(e))["reason"] == "forbidden"
            await b.send(json.dumps({"type": "ping"}))
            assert await recv(b) == {"type": "pong"}
            offer = {
                "type": "publish",
                "topic": f"huddle:{room_id}",
                "kind": "hello",
                "from": "p1",
                "sender": {"id": alice},
            }
            await b.send(json.dumps(offer))
            got = await recv(a)
            assert got["sender"] == {"id": bob, "name": "bob"}
            assert got["kind"] == "hello"
            assert got["clients"] == 2
            # The viewer never hears the room's y-webrtc topic.
            await a.send(json.dumps({"type": "publish", "topic": f"room:{room_id}", "data": "x"}))
            assert (await recv(a))["data"] == "x"
            own = await recv(b)
            assert own["topic"] == f"huddle:{room_id}"
            with pytest.raises(TimeoutError):
                await asyncio.wait_for(b.recv(), 0.3)


async def test_removed_members_are_disconnected(tmp_path: Path) -> None:
    async with running(tmp_path) as (http, port, _, _):
        _, alice = await user(http, "alice", [])
        bob, bob_token = await user(http, "bob", [])
        room_id = (await http.post("/v1/rooms", json={"name": "r"}, headers=auth(alice))).json()[
            "room_id"
        ]
        await http.put(
            f"/v1/rooms/{room_id}/members/{bob}", json={"role": "edit"}, headers=auth(alice)
        )
        async with YClient.connect(port, f"room:{room_id}", bob_token) as client:
            await http.delete(f"/v1/rooms/{room_id}/members/{bob}", headers=auth(alice))
            await eventually(lambda: client.task.done())
        r = await http.get(f"/v1/rooms/{room_id}", headers=auth(bob_token))
        assert r.status_code == 404


@pytest.mark.parametrize("change", CHANGES.values(), ids=CHANGES.keys())
async def test_rooms_and_signaling_end_when_the_users_access_changes(
    tmp_path: Path, change: Change
) -> None:
    async with running(tmp_path) as (http, port, _, collab):
        _, alice_token = await user(http, "alice", [])
        bob, bob_token = await user(http, "bob", ["bob-paper"])
        room_id = (
            await http.post("/v1/rooms", json={"name": "r"}, headers=auth(alice_token))
        ).json()["room_id"]
        await http.put(
            f"/v1/rooms/{room_id}/members/{bob}", json={"role": "edit"}, headers=auth(alice_token)
        )
        url = f"ws://127.0.0.1:{port}/v1/collab/signal?token="
        huddle = f"huddle:{room_id}"
        async with (
            YClient.connect(port, f"room:{room_id}", alice_token) as a_doc,
            YClient.connect(port, f"room:{room_id}", bob_token) as b_doc,
            websockets.connect(url + alice_token, proxy=None) as a,
            websockets.connect(url + bob_token, proxy=None) as b,
        ):
            for socket in (a, b):
                await socket.send(json.dumps({"type": "subscribe", "topics": [huddle]}))
                await socket.send(json.dumps({"type": "ping"}))
                assert json.loads(await asyncio.wait_for(socket.recv(), 5)) == {"type": "pong"}
            seen = b_doc.updates
            change(collab.identity, bob)
            await a_doc.edit("private", 1)
            await a.send(json.dumps({"type": "publish", "topic": huddle, "kind": "hello"}))
            assert json.loads(await asyncio.wait_for(a.recv(), 5))["clients"] == 1
            assert await until_closed(b) == ([], 4401)
            await eventually(lambda: b_doc.task.done())
            assert b_doc.updates == seen
            assert b_doc.socket.close_code == 4401
            assert not a_doc.task.done()


async def test_members_learn_of_every_change_of_access(tmp_path: Path) -> None:
    """Browsers linked over WebRTC end those links themselves, so they have to hear of it."""
    async with running(tmp_path) as (http, port, _, collab):
        _, alice_token = await user(http, "alice", [])
        bob, _ = await user(http, "bob", [])
        eve, _ = await user(http, "eve", [])
        room_id = (
            await http.post("/v1/rooms", json={"name": "r"}, headers=auth(alice_token))
        ).json()["room_id"]
        member = f"/v1/rooms/{room_id}/members/{bob}"
        comments = f"room:{room_id}:comments"
        async with YClient.connect(port, comments, alice_token) as alice:

            def access() -> dict[str, Any]:
                return alice.doc.get("access", type=Map).to_py() or {}

            async def changed(before: Any) -> dict[str, Any]:
                await eventually(lambda: access().get(bob) != before)
                entry: dict[str, Any] = access()[bob]
                return entry

            assert access() == {}
            await http.put(member, json={"role": "edit"}, headers=auth(alice_token))
            edit = await changed(None)
            assert (edit["role"], edit["ended"]) == ("edit", False)
            await http.put(member, json={"role": "view"}, headers=auth(alice_token))
            view = await changed(edit)
            assert (view["role"], view["ended"]) == ("view", False)
            collab.identity.rotate(bob)
            rotated = await changed(view)
            assert (rotated["role"], rotated["ended"]) == ("view", True)
            collab.identity.rotate(bob)
            again = await changed(rotated)  # the same change twice is told twice
            await http.delete(member, headers=auth(alice_token))
            removed = await changed(again)
            assert (removed["role"], removed["ended"]) == (None, True)
            collab.identity.rotate(eve)  # not a member: the room hears nothing
            await asyncio.sleep(0.1)
            assert set(access()) == {bob}


async def test_a_room_holds_a_limited_number_of_drawings(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(collab_module, "MAX_ROOM_DRAWINGS", 3)
    identity = Identity(tmp_path / "oms.sqlite")
    collab = Collab(tmp_path / "oms.sqlite", identity, clock=lambda: 1)
    _, token = identity.create("bob", [], 1)
    who = identity.resolve(token)
    assert who is not None
    room = collab.create_room(who, "r")
    live = collab._load(room.doc)
    peer = Peer(principal=who, role="edit", readonly=False)
    browser: Doc[Any] = Doc()
    drawings = browser.get("drawings", type=Map)

    def send(change: Callable[[], None]) -> None:
        before = browser.get_state()
        change()
        collab.handle(live, peer, sync_message(SYNC_UPDATE, browser.get_update(before)))

    def stored() -> set[str]:
        return set(live.doc.get("drawings", type=Map).to_py() or {})

    for name in ("a", "b", "c"):
        send(lambda name=name: drawings.__setitem__(name, 1))  # type: ignore[misc]
    send(lambda: drawings.__setitem__("a", 2))  # a full room can still be edited
    watcher = Peer(principal=who, role="view", readonly=True)
    live.peers |= {peer, watcher}
    follower: Doc[Any] = Doc()
    follower.apply_update(live.doc.get_update())

    def received(by: Peer, doc: Doc[Any]) -> set[str]:
        assert not by.outbox.empty()
        while not by.outbox.empty():
            reader = Reader(by.outbox.get_nowait())
            assert (reader.var_uint(), reader.var_uint()) == (MESSAGE_SYNC, SYNC_UPDATE)
            doc.apply_update(reader.var_bytes())
        return set(doc.get("drawings", type=Map).to_py() or {})

    send(lambda: drawings.__setitem__("d", 1))
    assert stored() == {"a", "b", "c"}
    assert received(watcher, follower) == {"a", "b", "c"}
    assert received(peer, browser) == {"a", "b", "c"}  # its own drawing is taken back
    assert set(collab.document(room.doc).get("drawings", type=Map).to_py() or {}) == {"a", "b", "c"}
    collab.close()
    identity.close()


class HeldSocket:
    """A connection whose client never answers the close and goes on sending."""

    def __init__(self) -> None:
        self.incoming: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self.sent: list[bytes] = []
        self.closed: int | None = None

    async def receive(self) -> dict[str, Any]:
        return await self.incoming.get()

    async def send_bytes(self, message: bytes) -> None:
        self.sent.append(message)

    async def close(self, code: int = 1000, reason: str | None = None) -> None:
        self.closed = code


async def test_an_edit_that_arrives_after_the_revocation_is_dropped(tmp_path: Path) -> None:
    identity = Identity(tmp_path / "oms.sqlite")
    collab = Collab(tmp_path / "oms.sqlite", identity, clock=lambda: 1)
    bob, token = identity.create("bob", [], 1)
    who = identity.resolve(token)
    assert who is not None
    room = collab.create_room(who, "r")
    socket = HeldSocket()
    serving = asyncio.create_task(collab.serve(cast(WebSocket, socket), who, room.doc))
    await eventually(lambda: socket.sent)
    identity.rotate(bob.user_id)
    late: Doc[Any] = Doc()
    late.get("chart", type=Map)["late"] = 1
    update = sync_message(SYNC_UPDATE, late.get_update())
    socket.incoming.put_nowait({"type": "websocket.receive", "bytes": update})
    async with asyncio.timeout(5):
        await serving
    assert socket.closed == 4401
    assert (collab.document(room.doc).get("chart", type=Map).to_py() or {}) == {}
    collab.close()
    identity.close()


class StalledSocket(HeldSocket):
    """A connection whose client stops reading: nothing more is sent until ``reads`` is set."""

    def __init__(self) -> None:
        super().__init__()
        self.reads = asyncio.Event()

    async def send_bytes(self, message: bytes) -> None:
        await self.reads.wait()
        await super().send_bytes(message)

    async def send_text(self, message: str) -> None:
        await self.send_bytes(message.encode())


def solo(tmp_path: Path) -> tuple[Identity, Collab, Principal]:
    identity = Identity(tmp_path / "oms.sqlite")
    collab = Collab(tmp_path / "oms.sqlite", identity, clock=lambda: 1)
    _, token = identity.create("bob", [], 1)
    who = identity.resolve(token)
    assert who is not None
    return identity, collab, who


async def test_a_client_that_stops_reading_is_let_go(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(collab_module, "MAX_WAITING_BYTES", 10_000)
    identity, collab, who = solo(tmp_path)
    room = collab.create_room(who, "r")
    socket = StalledSocket()
    serving = asyncio.create_task(collab.serve(cast(WebSocket, socket), who, room.doc))
    live = collab._load(room.doc)
    await eventually(lambda: live.peers)
    (stalled,) = live.peers
    await eventually(lambda: stalled.outbox.empty())  # the first message is on its way

    # One message may be larger than the limit: a document has to arrive in one piece.
    stalled.send(b"x" * 20_000)
    assert not stalled.closed
    assert stalled.outbox.waiting == 20_000
    stalled.send(b"x")
    assert stalled.closed
    assert stalled.outbox.waiting == 0

    socket.reads.set()
    await eventually(lambda: socket.closed)
    assert socket.closed == 4000  # the browser connects again and gets the document
    socket.incoming.put_nowait({"type": "websocket.disconnect"})
    async with asyncio.timeout(5):
        await serving
    assert max(len(m) for m in socket.sent) < 1_000
    collab.close()
    identity.close()


async def test_presence_is_small(tmp_path: Path) -> None:
    identity, collab, who = solo(tmp_path)
    live = collab._load(collab.create_room(who, "r").doc)
    peer, watcher = (Peer(principal=who, role="view", readonly=True) for _ in range(2))
    live.peers |= {peer, watcher}

    def say(*states: tuple[int, int, str]) -> list[tuple[int, int, Any]]:
        """What the others hear of an awareness message."""
        collab.handle(live, peer, awareness_message(list(states)))
        if watcher.outbox.empty():
            return []
        reader = Reader(watcher.outbox.get_nowait())
        assert reader.var_uint() == MESSAGE_AWARENESS
        return parse_awareness(reader.var_bytes())

    large = json.dumps({"cursor": "x" * collab_module.MAX_PRESENCE_BYTES})
    assert say((1, 1, large)) == []
    assert live.awareness == {}
    # The same client a thousand times in one message is told once, as it is at the end.
    heard = say(*((2, clock, json.dumps({"cursor": clock})) for clock in range(1_000)))
    assert [(client, clock, state["cursor"]) for client, clock, state in heard] == [(2, 999, 999)]
    collab.close()
    identity.close()


async def test_signaling_keeps_the_newest_messages_of_a_stalled_client(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(collab_module, "MAX_WAITING_SIGNAL_BYTES", 5_000)
    identity, collab, who = solo(tmp_path)
    topic = f"huddle:{collab.create_room(who, 'r').room_id}"
    stalled, speaker = StalledSocket(), StalledSocket()
    speaker.reads.set()

    def tell(socket: HeldSocket, **message: Any) -> None:
        socket.incoming.put_nowait({"type": "websocket.receive", "text": json.dumps(message)})

    serving = [
        asyncio.create_task(collab.signal(cast(WebSocket, s), who)) for s in (stalled, speaker)
    ]
    for socket in (stalled, speaker):
        tell(socket, type="subscribe", topics=[topic])
    for n in range(20):
        tell(speaker, type="publish", topic=topic, n=n, data="x" * 1_000)
        await eventually(lambda sent=n + 1: len(speaker.sent) == sent)
    (peer,) = (p for p in collab._signal_peers if not p.outbox.empty())
    assert peer.outbox.waiting <= 5_000
    stalled.reads.set()
    await eventually(lambda: peer.outbox.empty())
    numbers = [json.loads(m)["n"] for m in stalled.sent]
    assert numbers[0] == 0  # was on its way
    assert numbers[1:] == [16, 17, 18, 19]
    for socket in (stalled, speaker):
        socket.incoming.put_nowait({"type": "websocket.disconnect"})
    async with asyncio.timeout(5):
        await asyncio.gather(*serving)
    collab.close()
    identity.close()


async def test_a_user_holds_a_limited_number_of_connections(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(collab_module, "MAX_CONNECTIONS", 2)
    identity, collab, who = solo(tmp_path)
    room = collab.create_room(who, "r")
    _, token = identity.create("carol", [], 1)
    carol = identity.resolve(token)
    assert carol is not None

    def open_room(by: Principal) -> tuple[HeldSocket, asyncio.Task[None]]:
        socket = HeldSocket()
        doc = room.doc if by is who else f"workspace:{by.user_id}"
        return socket, asyncio.create_task(collab.serve(cast(WebSocket, socket), by, doc))

    first, serving = open_room(who)
    signaling = HeldSocket()
    voice = asyncio.create_task(collab.signal(cast(WebSocket, signaling), who))
    await eventually(lambda: first.sent and collab._signal_peers)

    for refused in (
        open_room(who),
        (s := HeldSocket(), asyncio.create_task(collab.signal(cast(WebSocket, s), who))),
    ):
        async with asyncio.timeout(5):
            await refused[1]
        assert refused[0].closed == 1013  # the browser tries again later
        assert refused[0].sent == []
    other, others = open_room(carol)  # each user has a number of their own
    await eventually(lambda: other.sent)

    first.incoming.put_nowait({"type": "websocket.disconnect"})
    async with asyncio.timeout(5):
        await serving
    again, serving = open_room(who)  # room again once one of them ends
    await eventually(lambda: again.sent)
    for socket in (again, other, signaling):
        socket.incoming.put_nowait({"type": "websocket.disconnect"})
    async with asyncio.timeout(5):
        await asyncio.gather(serving, others, voice)
    assert not collab._connections
    collab.close()
    identity.close()


async def test_a_user_has_a_limited_number_of_streams(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(api, "MAX_STREAMS", 2)
    async with running(tmp_path) as (http, port, _, _):
        _, alice = await user(http, "alice", ["acct"])
        _, bob = await user(http, "bob", [])
        url = f"ws://127.0.0.1:{port}/v1/stream?token="
        async with websockets.connect(url + alice, proxy=None) as first:
            async with websockets.connect(url + alice, proxy=None):
                async with websockets.connect(url + alice, proxy=None) as third:
                    assert await until_closed(third) == ([], 4429)
                async with websockets.connect(url + bob, proxy=None) as other:
                    await other.ping()
            await asyncio.sleep(0.1)
            async with websockets.connect(url + alice, proxy=None) as again:
                with pytest.raises(TimeoutError):
                    await asyncio.wait_for(again.recv(), 0.3)
            await first.ping()


async def test_a_user_moves_orders_a_limited_number_of_times(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(api, "MAX_MOVES", 3)
    async with running(tmp_path) as (http, _, engine, _):
        await http.post("/v1/venues/paper/market/BTC-USDT/book", json=BOOK, headers=ADMIN)
        _, alice = await user(http, "alice", ["acct"])
        r = await http.post("/v1/brackets", json=BRACKET, headers=auth(alice))
        assert r.status_code == 201

        async def move(price: float, headers: dict[str, str]) -> int:
            body = {"stop_price": price}
            r = await http.patch("/v1/brackets/b1/stop", json=body, headers=headers)
            return r.status_code

        assert [await move(90.0 + i, auth(alice)) for i in range(4)] == [200, 200, 200, 429]
        entry = await http.patch(
            "/v1/brackets/b1/entry", json={"entry_price": 99.0}, headers=auth(alice)
        )
        assert entry.status_code == 429
        assert engine.get("b1").order.stop_loss_leg.stop_price == 92.0
        assert await move(91.0, ADMIN) == 200
        # Getting out is never limited.
        r = await http.post("/v1/brackets/b1/cancel", headers=auth(alice))
        assert r.status_code == 200


async def test_a_document_has_a_limited_size(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(collab_module, "MAX_DOC_BYTES", 4_000)
    identity = Identity(tmp_path / "oms.sqlite")
    now = iter(range(1, 10_000))
    collab = Collab(tmp_path / "oms.sqlite", identity, clock=lambda: next(now))
    user_, _ = identity.create("alice", [], 0)
    who = Principal(user_id=user_.user_id, name="alice", admin=False)
    live = collab._load(collab.create_room(who, "r").doc)
    peer, other = Peer(who, "edit", False), Peer(who, "edit", False)
    live.peers |= {peer, other}
    doc: Doc[Any] = Doc()

    def send(key: str, text: str) -> None:
        before = doc.get_state()
        doc.get("chart", type=Map)[key] = text
        collab.handle(live, peer, sync_message(SYNC_UPDATE, doc.get_update(before)))

    def rows() -> list[int]:
        found = collab._con.execute(
            "SELECT length(data) FROM doc_updates WHERE doc = ?", [live.name]
        )
        return [n for (n,) in found.fetchall()]

    # One value that changes again and again leaves only its last state behind.
    for i in range(30):
        send("a", f"{i:03}" + "x" * 500)
    assert live.doc.get("chart", type=Map)["a"].startswith("029")
    assert sum(rows()) == live.stored <= 4_000
    # What does not fit is refused, and so is what builds on it: the others see none of it.
    told = other.outbox.qsize()
    send("b", "y" * 3_900)
    send("c", "z")
    assert set(live.doc.get("chart", type=Map).keys()) == {"a"}
    assert other.outbox.qsize() == told
    refusals = []
    while not peer.outbox.empty():
        reader = Reader(peer.outbox.get_nowait())
        if reader.var_uint() == MESSAGE_AUTH:
            assert reader.var_uint() == 0
            refusals.append(reader.var_string())
    assert refusals == ["the document is full"]
    reopened = Collab(tmp_path / "oms.sqlite", identity, clock=lambda: 1)
    assert reopened._load(live.name).stored == live.stored
    reopened.close()
    collab.close()


async def test_a_user_stores_a_limited_amount(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(collab_module, "MAX_ROOMS", 2)
    monkeypatch.setattr(collab_module, "MAX_OWNER_BYTES", 6_000)
    monkeypatch.setattr(collab_module, "OWNER_CHECK_BYTES", 500)
    identity = Identity(tmp_path / "oms.sqlite")
    collab = Collab(tmp_path / "oms.sqlite", identity, clock=lambda: 1)
    alice, bob = (
        Principal(user_id=identity.create(n, [], 0)[0].user_id, name=n, admin=False)
        for n in ("alice", "bob")
    )
    rooms = [collab.create_room(alice, str(i)) for i in range(2)]
    with pytest.raises(CollabError, match="2 rooms"):
        collab.create_room(alice, "third")
    admin = Principal(user_id="admin", name="admin", admin=True)
    for _ in range(3):
        collab.create_room(admin, "any")

    def send(who: Principal, name: str, size: int) -> int:
        """What a new connection's edit adds to the document."""
        live = collab._load(name)
        peer = Peer(who, "edit", False)
        doc: Doc[Any] = Doc()
        doc.get("chart", type=Map)[str(size)] = "x" * size
        before = live.stored
        collab.handle(live, peer, sync_message(SYNC_UPDATE, doc.get_update()))
        return live.stored - before

    # What anyone writes counts for the owner of the document.
    collab.set_member(alice, rooms[0].room_id, bob.user_id, "edit")
    assert send(bob, rooms[0].doc, 3_000) > 3_000
    assert send(alice, rooms[1].doc, 2_000) > 2_000
    assert send(alice, f"workspace:{alice.user_id}", 2_100) == 0
    assert send(bob, rooms[0].doc, 1_900) == 0
    assert send(bob, f"workspace:{bob.user_id}", 5_000) > 5_000
    collab.close()


async def test_comments_fill_a_room_only_so_far(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(collab_module, "MAX_DOC_BYTES", 20_000)
    identity = Identity(tmp_path / "oms.sqlite")
    collab = Collab(tmp_path / "oms.sqlite", identity, clock=lambda: 1)
    who = Principal(user_id=identity.create("a", [], 0)[0].user_id, name="a", admin=False)
    room = collab.create_room(who, "r").room_id
    where: dict[str, Any] = {"price": 1.0, "ts": 1, "symbol": None, "timeframe": None}
    thread = collab.add_thread(who, room, text="hello", **where)
    replies = 0
    with suppress(CollabError):
        for _ in range(20):
            collab.reply(who, room, thread["id"], "x" * 2_000)
            replies += 1
    assert 3 <= replies < 10
    with pytest.raises(CollabError, match="full"):
        collab.add_thread(who, room, text="x" * 2_000, **where)
    # A small change still fits.
    for i in range(100):
        collab.resolve_thread(who, room, thread["id"], i % 2 == 0)
    assert collab._load(f"room:{room}:comments").stored <= 20_000
    collab.close()
