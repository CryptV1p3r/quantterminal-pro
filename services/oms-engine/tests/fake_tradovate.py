"""Tradovate as the adapter sees it: REST through httpx's MockTransport and the user and
market data websockets served for real on localhost, speaking Tradovate's frame protocol
(``o``, ``h``, ``a[...]``; ``endpoint\\nid\\nquery\\nbody`` requests; ``props`` events).

Orders move PendingNew -> Working -> Filled/Canceled/Rejected with an OrderVersion per change,
fills come with a FillFee of the same id, and failures can be injected: a refused order, an
exchange rejection, a lost response, a refused change, a throttled or captcha sign-in, expired
tokens, withheld fees and dropped sockets.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
from websockets.asyncio.server import Server, ServerConnection, serve
from websockets.exceptions import ConnectionClosed

from quantterminal_oms.venues.tradovate import default_connect

PASSWORD = "correct-horse"
FEES = {"commission": 0.59, "exchangeFee": 1.38, "nfaFee": 0.02, "clearingFee": 0.1}


def iso(when: datetime) -> str:
    return when.isoformat(timespec="milliseconds").replace("+00:00", "Z")


class Conn:
    def __init__(self, ws: ServerConnection, kind: str) -> None:
        self.ws = ws
        self.kind = kind
        self.queue: asyncio.Queue[str] = asyncio.Queue()
        self.authorized = False
        self.synced = False
        self.quotes = False


class FakeTradovate:
    def __init__(self) -> None:
        self.account = {"id": 7001, "name": "DEMO123", "userId": 501, "active": True}
        self.contract = {"id": 4001, "name": "ESH6", "contractMaturityId": 3001}
        self.contracts = {"ESH6": self.contract}
        """What ``contract/find`` answers, by the name that is asked for."""
        self.no_quotes: set[str] = set()
        """Contracts whose quotes are refused (no market data subscription for them)."""
        self.quoted: list[str] = []
        self.product = {"id": 2001, "name": "ES", "tickSize": 0.25, "valuePerPoint": 50.0}
        self.last = 6_000.0
        self.orders: dict[int, dict[str, Any]] = {}
        self.versions: dict[int, list[dict[str, Any]]] = {}
        self.fills: list[dict[str, Any]] = []
        self.fees: dict[int, dict[str, Any]] = {}
        self.position: dict[str, Any] = {
            "id": 8001,
            "accountId": 7001,
            "contractId": 4001,
            "netPos": 0,
            "netPrice": None,
            "bought": 0,
            "boughtValue": 0.0,
            "sold": 0,
            "soldValue": 0.0,
            "prevPos": 0,
            "prevPrice": None,
        }
        self.tokens: set[str] = set()
        self.token_seq = 0
        self.token_life = timedelta(minutes=80)
        self.renewals = 0
        self.sign_ins: list[dict[str, Any]] = []
        self.requests: list[tuple[str, str, Any]] = []
        self.seq = 10_000
        self.conns: list[Conn] = []
        self.heartbeats = 0
        self.connections = {"user": 0, "md": 0}
        self.server: Server | None = None
        self.port = 0
        # failures to inject
        self.throttle_once = False
        self.captcha = False
        self.refuse_next: tuple[str, str] | None = None
        self.exchange_reject_next: str | None = None
        self.lose_place_response = False
        self.refuse_modify: tuple[str, str] | None = None
        self.withhold_fees = False

    def _id(self) -> int:
        self.seq += 1
        return self.seq

    # -- websockets -----------------------------------------------------------------------------

    async def start(self) -> None:
        quiet = logging.getLogger("fake_tradovate.server")  # Tradovate's side: not under test
        quiet.setLevel(logging.INFO)
        self.server = await serve(self._serve, "127.0.0.1", 0, logger=quiet)
        self.port = self.server.sockets[0].getsockname()[1]

    async def stop(self) -> None:
        if self.server is not None:
            self.server.close()
            await self.server.wait_closed()

    async def connect(self, url: str) -> Any:
        """The venue's ``connect``: Tradovate's URLs, served here."""
        host = url.split("//", 1)[1].split("/", 1)[0]
        path = "md" if host.startswith("md") else "user"
        return await default_connect(f"ws://127.0.0.1:{self.port}/{path}", proxy=None)

    def drop(self, kind: str = "user") -> None:
        for conn in list(self.conns):
            if conn.kind == kind:
                conn.queue.put_nowait('c[3000,"Go away!"]')

    async def _serve(self, ws: ServerConnection) -> None:
        kind = "md" if ws.request is not None and ws.request.path.endswith("md") else "user"
        conn = Conn(ws, kind)
        self.connections[kind] += 1
        self.conns.append(conn)
        sender = asyncio.ensure_future(self._send(conn))
        await ws.send("o")
        try:
            async for raw in ws:
                self._receive(conn, str(raw))
        except ConnectionClosed:
            pass
        finally:
            self.conns.remove(conn)
            sender.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await sender

    async def _send(self, conn: Conn) -> None:
        while True:
            frame = await conn.queue.get()
            await conn.ws.send(frame)
            if frame.startswith("c"):
                await conn.ws.close()
                return

    def _reply(self, conn: Conn, request_id: int, data: Any = None, status: int = 200) -> None:
        message: dict[str, Any] = {"s": status, "i": request_id}
        if data is not None:
            message["d"] = data
        conn.queue.put_nowait("a" + json.dumps([message]))

    def _receive(self, conn: Conn, raw: str) -> None:
        if raw == "[]":
            self.heartbeats += 1
            return
        endpoint, request_id_text, _query, body = [*raw.split("\n", 3), "", "", ""][:4]
        request_id = int(request_id_text)
        if endpoint == "authorize":
            token = body.removeprefix("md-") if conn.kind == "md" else body
            conn.authorized = token in self.tokens
            self._reply(
                conn,
                request_id,
                None if conn.authorized else "Access is denied",
                200 if conn.authorized else 401,
            )
            return
        if not conn.authorized:
            self._reply(conn, request_id, "Access is denied", 401)
            return
        payload = json.loads(body) if body else {}
        if endpoint == "user/syncrequest":
            conn.synced = True
            self._reply(
                conn,
                request_id,
                {
                    "users": [{"id": 501}],
                    "contractGroups": [],
                    "orders": list(self.orders.values()),
                },
            )
        elif endpoint == "md/subscribeQuote":
            self.quoted.append(payload["symbol"])
            if payload["symbol"] in self.no_quotes:
                self._reply(conn, request_id, "no market data for this contract", 403)
                return
            conn.quotes = conn.quotes or payload["symbol"] == self.contract["name"]
            self._reply(conn, request_id, {"mode": "RealTime"})
            if conn.quotes:
                self._quote(only=conn)
        elif endpoint == "md/getChart":
            chart_id = self._id()
            self._reply(conn, request_id, {"historicalId": chart_id, "realtimeId": chart_id + 1})
            self._chart(conn, chart_id, payload)
        elif endpoint == "md/cancelChart":
            self._reply(conn, request_id)
        else:
            self._reply(conn, request_id, f"unknown endpoint {endpoint}", 404)

    def _event(self, kind: str, message: dict[str, Any]) -> None:
        frame = "a" + json.dumps([message])
        for conn in self.conns:
            if conn.kind == kind and (conn.synced or conn.quotes):
                conn.queue.put_nowait(frame)

    def _props(self, entity_type: str, event_type: str, entity: dict[str, Any]) -> None:
        data = {"entityType": entity_type, "eventType": event_type, "entity": dict(entity)}
        self._event("user", {"e": "props", "d": data})

    def _quote(self, only: Conn | None = None) -> None:
        quote = {
            "timestamp": iso(datetime.now(UTC)),
            "contractId": self.contract["id"],
            "entries": {
                "Bid": {"price": self.last - 0.25, "size": 14},
                "Offer": {"price": self.last + 0.25, "size": 11},
                "Trade": {"price": self.last, "size": 2},
            },
        }
        frame = "a" + json.dumps([{"e": "md", "d": {"quotes": [quote]}}])
        for conn in [only] if only else self.conns:
            if conn.kind == "md" and conn.quotes:
                conn.queue.put_nowait(frame)

    def _chart(self, conn: Conn, chart_id: int, payload: dict[str, Any]) -> None:
        minutes = int(payload["chartDescription"]["elementSize"])
        count = int(payload["timeRange"]["asMuchAsElements"])
        step_s = minutes * 60
        now = datetime.fromtimestamp(int(datetime.now(UTC).timestamp()) // step_s * step_s, UTC)
        bars = []
        for i in range(count - 1, -1, -1):  # oldest first, the last one still forming
            start = now - timedelta(minutes=minutes * i)
            base = 6_000 + i
            bars.append(
                {
                    "timestamp": iso(start),
                    "open": base,
                    "high": base + 2,
                    "low": base - 2,
                    "close": base + 1,
                    "upVolume": 60,
                    "downVolume": 40,
                    "upTicks": 12,
                    "downTicks": 9,
                    "bidVolume": 45,
                    "offerVolume": 55,
                }
            )
        half = len(bars) // 2
        for part in (bars[:half], bars[half:]):
            message = {
                "e": "chart",
                "d": {"charts": [{"id": chart_id, "td": 20251208, "bars": part}]},
            }
            conn.queue.put_nowait("a" + json.dumps([message]))
        end = {"e": "chart", "d": {"charts": [{"id": chart_id, "eoh": True}]}}
        conn.queue.put_nowait("a" + json.dumps([end]))

    # -- REST -----------------------------------------------------------------------------------

    def transport(self) -> httpx.MockTransport:
        return httpx.MockTransport(self._handle)

    def expire_tokens(self) -> None:
        self.tokens.clear()

    def _token(self) -> dict[str, Any]:
        self.token_seq += 1
        token = f"tok-{self.token_seq}"
        self.tokens.add(token)
        return {
            "accessToken": token,
            "mdAccessToken": f"md-{token}",
            "expirationTime": iso(datetime.now(UTC) + self.token_life),
            "userId": 501,
            "name": "trader",
            "userStatus": "Active",
            "hasLive": False,
        }

    def _handle(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path.removeprefix("/v1/")
        body = json.loads(request.content) if request.content else None
        self.requests.append((request.method, path, body))
        if path == "auth/accesstokenrequest":
            return httpx.Response(200, json=self._sign_in(body or {}))
        token = request.headers.get("Authorization", "").removeprefix("Bearer ")
        if token not in self.tokens:
            return httpx.Response(401, text="Access is denied")
        params = dict(request.url.params)
        if path == "auth/renewaccesstoken":
            self.renewals += 1
            self.tokens.discard(token)
            return httpx.Response(200, json=self._token())
        handler = getattr(self, "_" + path.replace("/", "_").lower(), None)
        if handler is None:
            return httpx.Response(404, text=f"no {path}")
        result = handler(body, params)
        if isinstance(result, httpx.Response):
            return result
        return httpx.Response(200, json=result)

    def _sign_in(self, body: dict[str, Any]) -> dict[str, Any]:
        self.sign_ins.append(dict(body))
        if self.captcha:
            return {"p-captcha": True}
        if self.throttle_once and "p-ticket" not in body:
            self.throttle_once = False
            return {"p-ticket": "ticket-1", "p-time": 0.01}
        if body.get("password") != PASSWORD or not body.get("sec"):
            return {"errorText": "Incorrect username or password. Please try again."}
        return self._token()

    def _account_list(self, body: Any, params: dict[str, str]) -> list[dict[str, Any]]:
        return [self.account]

    def _contract_find(self, body: Any, params: dict[str, str]) -> Any:
        found = self.contracts.get(params["name"])
        return found or httpx.Response(404, text="Contract not found")

    def _contract_item(self, body: Any, params: dict[str, str]) -> Any:
        return self.contract

    def _contractmaturity_item(self, body: Any, params: dict[str, str]) -> Any:
        return {"id": 3001, "productId": self.product["id"], "expirationMonth": 202603}

    def _product_item(self, body: Any, params: dict[str, str]) -> Any:
        return self.product

    def _order_placeorder(self, body: dict[str, Any], params: dict[str, str]) -> Any:
        if self.refuse_next is not None:
            (reason, text), self.refuse_next = self.refuse_next, None
            return {"failureReason": reason, "failureText": text}
        order_id = self._id()
        order = {
            "id": order_id,
            "accountId": body["accountId"],
            "contractId": self.contract["id"],
            "timestamp": iso(datetime.now(UTC)),
            "action": body["action"],
            "ordStatus": "PendingNew",
            "admin": False,
            "clOrdId": body.get("clOrdId"),
        }
        self.orders[order_id] = order
        self._new_version(order_id, body)
        self._props("order", "Created", order)
        if self.exchange_reject_next is not None:
            text, self.exchange_reject_next = self.exchange_reject_next, None
            report = {
                "id": self._id(),
                "orderId": order_id,
                "execType": "Rejected",
                "ordStatus": "Rejected",
                "text": text,
                "rejectReason": "ExchangeRejected",
            }
            self._props("executionReport", "Created", report)
            order["ordStatus"] = "Rejected"
            self._props("order", "Updated", order)
        else:
            order["ordStatus"] = "Working"
            self._props("order", "Updated", order)
            self._match(order)
        if self.lose_place_response:
            self.lose_place_response = False
            raise httpx.ReadTimeout("the response was lost")
        return {"orderId": order_id}

    def _new_version(self, order_id: int, body: dict[str, Any]) -> None:
        version = {
            "id": self._id(),
            "orderId": order_id,
            "orderQty": body["orderQty"],
            "orderType": body["orderType"],
            "price": body.get("price"),
            "stopPrice": body.get("stopPrice"),
            "timeInForce": body.get("timeInForce"),
        }
        self.versions.setdefault(order_id, []).append(version)
        self._props("orderVersion", "Created", version)

    def _order_modifyorder(self, body: dict[str, Any], params: dict[str, str]) -> Any:
        order = self.orders.get(body["orderId"])
        if order is None or order["ordStatus"] != "Working":
            return {"failureReason": "TooLate", "failureText": "Order is not working"}
        if self.refuse_modify is not None:
            (reason, text), self.refuse_modify = self.refuse_modify, None
            return {"failureReason": reason, "failureText": text}
        self._new_version(order["id"], body)
        self._props("order", "Updated", order)
        self._match(order)
        return {"commandId": self._id()}

    def _order_cancelorder(self, body: dict[str, Any], params: dict[str, str]) -> Any:
        order = self.orders.get(body["orderId"])
        if order is None or order["ordStatus"] != "Working":
            return {"failureReason": "TooLate", "failureText": "Order is not working"}
        order["ordStatus"] = "Canceled"
        self._props("order", "Updated", order)
        return {"commandId": self._id()}

    def _order_deps(self, body: Any, params: dict[str, str]) -> Any:
        return [o for o in self.orders.values() if str(o["accountId"]) == params.get("masterid")]

    def _orderversion_deps(self, body: Any, params: dict[str, str]) -> Any:
        return self.versions.get(int(params["masterid"]), [])

    def _fill_deps(self, body: Any, params: dict[str, str]) -> Any:
        return [f for f in self.fills if f["orderId"] == int(params["masterid"])]

    def _fillfee_items(self, body: Any, params: dict[str, str]) -> Any:
        ids = {int(i) for i in params["ids"].split(",")}
        return [fee for fee_id, fee in self.fees.items() if fee_id in ids]

    def _position_deps(self, body: Any, params: dict[str, str]) -> Any:
        return [self.position]

    # -- matching -------------------------------------------------------------------------------

    def trade(self, price: float) -> None:
        self.last = price
        self._quote()
        for order in list(self.orders.values()):
            self._match(order)

    def _match(self, order: dict[str, Any]) -> None:
        if order["ordStatus"] != "Working":
            return
        version = self.versions[order["id"]][-1]
        buy = order["action"] == "Buy"
        kind, price = version["orderType"], self.last
        if kind == "Market":
            self._fill(order, version, price)
        elif kind == "Limit" and (
            (price <= version["price"]) if buy else (price >= version["price"])
        ):
            self._fill(order, version, version["price"])
        elif kind in ("Stop", "StopLimit"):
            stop = version["stopPrice"]
            if (price >= stop) if buy else (price <= stop):
                fill_price = price if kind == "Stop" else version["price"]
                self._fill(order, version, fill_price)

    def _fill(self, order: dict[str, Any], version: dict[str, Any], price: float) -> None:
        qty = int(version["orderQty"])
        fill_id = self._id()
        now = datetime.now(UTC)
        fill = {
            "id": fill_id,
            "orderId": order["id"],
            "contractId": self.contract["id"],
            "timestamp": iso(now),
            "tradeDate": {"year": now.year, "month": now.month, "day": now.day},
            "action": order["action"],
            "qty": qty,
            "price": price,
            "active": True,
            "finallyPaired": 0,
        }
        self.fills.append(fill)
        fee = {"id": fill_id, **{k: v * qty for k, v in FEES.items()}, "commissionCurrencyId": 1}
        self.fees[fill_id] = fee
        p = self.position
        if order["action"] == "Buy":
            p["bought"] += qty
            p["boughtValue"] += qty * price
            p["netPos"] += qty
        else:
            p["sold"] += qty
            p["soldValue"] += qty * price
            p["netPos"] -= qty
        if p["netPos"] > 0:
            p["netPrice"] = p["boughtValue"] / p["bought"]
        elif p["netPos"] < 0:
            p["netPrice"] = p["soldValue"] / p["sold"]
        else:
            p["netPrice"] = None
        order["ordStatus"] = "Filled"
        self._props("fill", "Created", fill)
        if not self.withhold_fees:
            self._props("fillFee", "Created", fee)
        self._props("order", "Updated", order)
        self._props("position", "Updated", p)
