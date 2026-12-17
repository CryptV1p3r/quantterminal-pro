"""An in-memory Hyperliquid API that checks signatures the way the exchange does.

It answers the SDK's ``/info`` and ``/exchange`` requests through a stand-in for
``requests.Session``. L1 actions (orders, cancels, modifies) must be signed by an agent the
master approved; ``approveAgent`` must be signed by the master. Orders rest, fill or trigger
when the test moves the price with :meth:`FakeHyperliquid.trade`.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any

from hyperliquid.utils.signing import (
    recover_agent_or_user_from_l1_action,
    recover_user_from_user_signed_action,
)

from quantterminal_oms.venues.hyperliquid import APPROVE_AGENT, APPROVE_AGENT_TYPES

META: dict[str, Any] = {
    "universe": [
        {"name": "BTC", "szDecimals": 5, "maxLeverage": 40},
        {"name": "ETH", "szDecimals": 4, "maxLeverage": 25},
    ]
}
SPOT_META: dict[str, Any] = {"universe": [], "tokens": []}


@dataclass
class _Order:
    oid: int
    user: str
    coin: str
    is_buy: bool
    px: float
    sz: float
    orig: float
    reduce_only: bool
    tif: str | None
    trigger: dict[str, Any] | None
    cloid: str | None
    status: str = "open"
    triggered: bool = False


@dataclass
class _Response:
    payload: Any
    status_code: int = 200
    headers: dict[str, str] = field(default_factory=dict)

    @property
    def text(self) -> str:
        return json.dumps(self.payload)

    def json(self) -> Any:
        return self.payload


class FakeHyperliquid:
    def __init__(self, *, mainnet: bool = True, mid: float = 100_000.0) -> None:
        self.mainnet = mainnet
        self.mids: dict[str, float] = {"BTC": mid, "ETH": 4000.0}
        self.agents: dict[str, str] = {}  # agent -> master
        self.orders: dict[int, _Order] = {}
        self.fills: list[dict[str, Any]] = []
        self.positions: dict[tuple[str, str], float] = {}
        self.requests: list[dict[str, Any]] = []
        self.next_oid = 1000
        self.next_tid = 1
        self.down = False
        self.headers: dict[str, str] = {}
        self.outbox: list[dict[str, Any]] = []
        """Websocket messages (orderUpdates, userFills) the exchange would push."""

    # The SDK only calls ``session.post`` and ``session.headers.update``.
    def post(self, url: str, json: Any = None, timeout: Any = None) -> _Response:
        if self.down:
            from requests import ConnectionError

            raise ConnectionError("network unreachable")
        self.requests.append({"url": url, "body": json})
        if url.endswith("/info"):
            return _Response(self._info(json))
        return _Response(self._exchange(json))

    # -- /info ------------------------------------------------------------------------------------

    def _info(self, body: dict[str, Any]) -> Any:
        kind = body["type"]
        if "user" in body:
            body = {**body, "user": body["user"].lower()}
        if kind == "meta":
            return META
        if kind == "spotMeta":
            return SPOT_META
        if kind == "allMids":
            return {coin: str(px) for coin, px in self.mids.items()}
        if kind == "orderStatus":
            order = self._by_cloid(body["user"], body["oid"])
            if order is None:
                return {"status": "unknownOid"}
            return {
                "status": "order",
                "order": {"order": self._wire(order), "status": order.status},
            }
        if kind == "userFills":
            return [f for f in self.fills if f["user"] == body["user"]][::-1]
        if kind == "userFees":
            return {"userCrossRate": "0.0004", "userAddRate": "0.0001"}
        if kind == "l2Book":
            mid = self.mids[body["coin"]]
            return {
                "coin": body["coin"],
                "time": 1,
                "levels": [
                    [
                        {"px": str(mid - 1), "sz": "0.5", "n": 3},
                        {"px": str(mid - 2), "sz": "2", "n": 5},
                    ],
                    [
                        {"px": str(mid + 1), "sz": "0.5", "n": 2},
                        {"px": str(mid + 2), "sz": "2", "n": 4},
                    ],
                ],
            }
        if kind == "clearinghouseState":
            return {
                "assetPositions": [
                    {
                        "position": {
                            "coin": coin,
                            "szi": str(sz),
                            "entryPx": str(self.mids[coin]),
                            "unrealizedPnl": "0.0",
                            "marginUsed": str(abs(sz) * self.mids[coin] / 10),
                        }
                    }
                    for (user, coin), sz in self.positions.items()
                    if user == body["user"] and sz != 0
                ]
            }
        if kind == "candleSnapshot":
            req = body["req"]
            step = {"1m": 60_000, "1h": 3_600_000}[req["interval"]]
            start = req["startTime"] - req["startTime"] % step
            return [
                {
                    "t": t,
                    "T": t + step - 1,
                    "s": req["coin"],
                    "i": req["interval"],
                    "o": "100",
                    "h": "102",
                    "l": "99",
                    "c": "101",
                    "v": "3",
                    "n": 7,
                }
                for t in range(start, req["endTime"], step)
            ]
        raise AssertionError(f"unexpected info request {kind}")

    # -- /exchange --------------------------------------------------------------------------------

    def _exchange(self, body: dict[str, Any]) -> Any:
        action = body["action"]
        if action["type"] == "approveAgent":
            signer = recover_user_from_user_signed_action(
                dict(action), body["signature"], APPROVE_AGENT_TYPES, APPROVE_AGENT, self.mainnet
            )
            self.agents[action["agentAddress"].lower()] = signer.lower()
            return {"status": "ok", "response": {"type": "default"}}
        signer = recover_agent_or_user_from_l1_action(
            action,
            body["signature"],
            body["vaultAddress"],
            body["nonce"],
            body["expiresAfter"],
            self.mainnet,
        ).lower()
        user = self.agents.get(signer)
        if user is None:
            return {"status": "err", "response": f"User or API Wallet {signer} does not exist."}
        if action["type"] == "order":
            return self._ok("order", [self._new(user, wire) for wire in action["orders"]])
        if action["type"] == "cancelByCloid":
            out: list[Any] = []
            for cancel in action["cancels"]:
                order = self._by_cloid(user, cancel["cloid"])
                if order is None or order.status != "open":
                    out.append({"error": "Order was never placed, already canceled, or filled."})
                else:
                    order.status = "canceled"
                    self._push(order)
                    out.append("success")
            return self._ok("cancel", out)
        if action["type"] == "batchModify":
            out = []
            for modify in action["modifies"]:
                order = self._by_cloid(user, modify["oid"])
                if order is None or order.status != "open":
                    out.append({"error": "Cannot modify canceled or filled order"})
                    continue
                if float(modify["order"]["s"]) * self.mids[order.coin] < 10:
                    out.append({"error": "Order must have minimum value of $10."})
                    continue  # refused before anything changed: the old order still rests
                order.status = "canceled"
                self._push(order)
                out.append(self._new(user, modify["order"]))
            return self._ok("order", out)
        raise AssertionError(f"unexpected action {action['type']}")

    @staticmethod
    def _ok(kind: str, statuses: list[Any]) -> dict[str, Any]:
        return {"status": "ok", "response": {"type": kind, "data": {"statuses": statuses}}}

    def _new(self, user: str, wire: dict[str, Any]) -> Any:
        coin = next(a["name"] for i, a in enumerate(META["universe"]) if i == wire["a"])
        sz = float(wire["s"])
        if sz * self.mids[coin] < 10:
            return {"error": "Order must have minimum value of $10."}
        self.next_oid += 1
        limit = wire["t"].get("limit")
        order = _Order(
            oid=self.next_oid,
            user=user,
            coin=coin,
            is_buy=wire["b"],
            px=float(wire["p"]),
            sz=sz,
            orig=sz,
            reduce_only=wire["r"],
            tif=limit["tif"] if limit else None,
            trigger=wire["t"].get("trigger"),
            cloid=wire.get("c"),
        )
        self.orders[order.oid] = order
        self._push(order)
        if order.tif == "Ioc":
            self._fill(order, self.mids[coin] + (1 if order.is_buy else -1), crossed=True)
            return {
                "filled": {
                    "totalSz": str(order.orig),
                    "avgPx": str(self.mids[coin]),
                    "oid": order.oid,
                }
            }
        return {"resting": {"oid": order.oid}}

    # -- market -----------------------------------------------------------------------------------

    def trade(self, coin: str, px: float) -> None:
        """The market trades at ``px``: resting limits through it fill, stops trigger."""
        self.mids[coin] = px
        for order in list(self.orders.values()):
            if order.coin != coin or order.status != "open":
                continue
            if order.trigger and not order.triggered:
                trigger = float(order.trigger["triggerPx"])
                if (px >= trigger) if order.is_buy else (px <= trigger):
                    order.triggered = True
                    order.status = "triggered"
                    self._push(order)
                    order.status = "open"
                    self._fill(order, px, crossed=True)
            elif order.tif == "Gtc" and ((px <= order.px) if order.is_buy else (px >= order.px)):
                self._fill(order, order.px, crossed=False)

    def _fill(self, order: _Order, px: float, *, crossed: bool) -> None:
        fill = {
            "user": order.user,
            "coin": order.coin,
            "px": str(px),
            "sz": str(order.sz),
            "side": "B" if order.is_buy else "A",
            "time": 1_765_000_000_000 + self.next_tid,
            "oid": order.oid,
            "crossed": crossed,
            "fee": str(round(order.sz * px * 0.0004, 6)),
            "tid": self.next_tid,
            "closedPnl": "0.0",
            "hash": "0x" + "ab" * 32,
        }
        self.fills.append(fill)
        self.outbox.append({"channel": "userFills", "data": {"isSnapshot": False, "fills": [fill]}})
        self.next_tid += 1
        key = (order.user, order.coin)
        self.positions[key] = self.positions.get(key, 0.0) + (
            order.sz if order.is_buy else -order.sz
        )
        order.sz = 0.0
        order.status = "filled"
        self._push(order)

    def _push(self, order: _Order) -> None:
        self.outbox.append(
            {
                "channel": "orderUpdates",
                "data": [{"order": self._wire(order), "status": order.status}],
            }
        )

    def _by_cloid(self, user: str, cloid: str) -> _Order | None:
        mine = [o for o in self.orders.values() if o.user == user and o.cloid == cloid]
        return max(mine, key=lambda o: o.oid) if mine else None  # a modify replaces the order

    def _wire(self, order: _Order) -> dict[str, Any]:
        out: dict[str, Any] = {
            "coin": order.coin,
            "side": "B" if order.is_buy else "A",
            "limitPx": str(order.px),
            "sz": str(order.sz),
            "origSz": str(order.orig),
            "oid": order.oid,
            "cloid": order.cloid,
            "reduceOnly": order.reduce_only,
            "isTrigger": bool(order.trigger),
        }
        if order.trigger:
            out["triggerPx"] = str(order.trigger["triggerPx"])
        return out
