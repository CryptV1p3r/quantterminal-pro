"""The slice of a ccxt.pro exchange the CCXT adapter uses, with Binance-like semantics.

Orders and trades are ccxt's unified structures. Conditional (stop) orders live in their own
book, reachable only with ``{"trigger": True}``, and fire by placing a market order under a new
id that the stop names in ``info.actualOrderId`` (as Binance's algo orders do). Websocket
methods wait on queues the exchange feeds; a test can make a stream drop once, lose the
response of a request the exchange did carry out, or refuse edits.
"""

from __future__ import annotations

import asyncio
import copy
from typing import Any

import ccxt

TAKER, MAKER = 0.0005, 0.0002
T0 = 1_765_000_000_000


class FakeExchange:
    id = "fakex"

    def __init__(self, *, market_type: str = "swap", contract_size: float = 1.0) -> None:
        swap = market_type == "swap"
        self.symbol = "BTC/USDT:USDT" if swap else "BTC/USDT"
        self.contract_size = contract_size if swap else 1.0
        step = 0.001 / self.contract_size
        self.has: dict[str, Any] = {
            "editOrder": True,
            "createStopLossOrder": swap,
            "createStopMarketOrder": swap,
            "createStopLimitOrder": True,
            "fetchOrder": True,
            "watchOrders": True,
            "watchMyTrades": True,
            "fetchPositions": swap,
        }
        self.precisionMode = ccxt.TICK_SIZE
        self.timeframes = {"1m": "1m", "1h": "1h"}
        self.markets: dict[str, dict[str, Any]] = {
            self.symbol: {
                "symbol": self.symbol,
                "type": market_type,
                "contractSize": self.contract_size if swap else None,
                "taker": TAKER,
                "maker": MAKER,
                "precision": {"amount": step, "price": 0.1},
                "limits": {"amount": {"min": step}},
            }
        }
        self.now = T0
        self.last = 100_000.0
        self.orders: dict[str, dict[str, Any]] = {}
        self.algo: dict[str, dict[str, Any]] = {}
        self.trades: list[dict[str, Any]] = []
        self.position = 0.0  # base units
        self.entry = 0.0
        self.balance = {"BTC": 0.0, "USDT": 100_000.0}
        self.calls: list[tuple[str, tuple[Any, ...]]] = []
        self.lose_response: Exception | None = None
        self.hold_answers: asyncio.Event | None = None
        """New orders are answered only once this is set (the streams are faster)."""
        self.refuse: dict[str, Exception] = {}
        self.drop: set[str] = set()
        self.queues: dict[str, asyncio.Queue[Any]] = {}
        self.waiting: set[str] = set()
        self.closed = False
        self.coin_fees = False
        """Spot buys pay their fee in the coin bought (Binance without BNB) and sells of more
        than is held are refused."""
        self._seq = 0

    # -- plumbing -------------------------------------------------------------------------------

    def _id(self, prefix: str = "") -> str:
        self._seq += 1
        return f"{prefix}{1000 + self._seq}"

    def _tick(self) -> int:
        self.now += 10
        return self.now

    def _queue(self, name: str) -> asyncio.Queue[Any]:
        return self.queues.setdefault(name, asyncio.Queue())

    def _push(self, name: str, item: Any) -> None:
        self._queue(name).put_nowait(copy.deepcopy(item))

    async def _watch(self, name: str) -> Any:
        if name in self.drop:
            self.drop.discard(name)
            raise ccxt.NetworkError(f"{name} socket closed")
        queue = self._queue(name)
        self.waiting.add(name)
        try:
            return await queue.get()
        finally:
            self.waiting.discard(name)

    def quiet(self) -> bool:
        """Every stream the adapter opened is waiting on an empty queue."""
        return all(q.empty() for q in self.queues.values()) and set(self.queues) <= self.waiting

    def _market(self, symbol: str) -> dict[str, Any]:
        if symbol not in self.markets:
            raise ccxt.BadSymbol(f"{self.id} does not have market symbol {symbol}")
        return self.markets[symbol]

    def _record(self, name: str, *args: Any) -> None:
        self.calls.append((name, args))
        if name in self.refuse:
            raise self.refuse.pop(name)

    def _answer(self, value: dict[str, Any]) -> dict[str, Any]:
        if self.lose_response is not None:
            error, self.lose_response = self.lose_response, None
            raise error
        return dict(copy.deepcopy(value))

    # -- markets --------------------------------------------------------------------------------

    async def load_markets(self, reload: bool = False) -> dict[str, Any]:
        return self.markets

    def market(self, symbol: str) -> dict[str, Any]:
        return self._market(symbol)

    async def close(self) -> None:
        self.closed = True

    # -- matching -------------------------------------------------------------------------------

    def _open_cid(self, cid: str) -> bool:
        books = (*self.orders.values(), *self.algo.values())
        return any(o["clientOrderId"] == cid and o["status"] == "open" for o in books)

    def _fill(self, order: dict[str, Any], price: float, maker: bool) -> None:
        contracts = order["amount"] - order["filled"]
        base = contracts * self.contract_size
        signed = base if order["side"] == "buy" else -base
        if self.position * signed >= 0:
            total = abs(self.position) + base
            self.entry = (self.entry * abs(self.position) + price * base) / total
        self.position += signed
        if abs(self.position) < 1e-12:
            self.position, self.entry = 0.0, 0.0
        rate = MAKER if maker else TAKER
        fee = {"cost": price * base * rate, "currency": "USDT"}
        if self.coin_fees and order["side"] == "buy":
            fee = {"cost": base * rate, "currency": "BTC"}
            self.balance["BTC"] -= base * rate
        else:
            self.balance["USDT"] -= price * base * rate
        self.balance["BTC"] += signed
        self.balance["USDT"] -= signed * price
        order["filled"] = order["amount"]
        order["average"] = price
        order["status"] = "closed"
        trade = {
            "id": self._id("T"),
            "order": order["id"],
            "symbol": order["symbol"],
            "side": order["side"],
            "amount": contracts,
            "price": price,
            "timestamp": self._tick(),
            "takerOrMaker": "maker" if maker else "taker",
            "fee": fee,
            "fees": [fee],
        }
        self.trades.append(trade)
        self._push("orders", [order])
        self._push("my_trades", [trade])

    def _crosses(self, order: dict[str, Any], price: float) -> bool:
        limit = float(order["price"])
        return price <= limit if order["side"] == "buy" else price >= limit

    def trade(self, *prices: float, size: float = 1.0) -> None:
        """Public trades, delivered in one batch: they fill resting limits and fire stops."""
        for price in prices:
            self._match(price)
        ts = self._tick()
        self._push("trades", [{"price": p, "amount": size, "timestamp": ts} for p in prices])

    def _match(self, price: float) -> None:
        self.last = price
        self._push("book", self.book())
        for order in list(self.orders.values()):
            resting = order["status"] == "open" and order["type"] == "limit"
            if resting and self._crosses(order, price):
                self._fill(order, order["price"], maker=True)
        for stop in list(self.algo.values()):
            trigger = stop["triggerPrice"]
            fired = price <= trigger if stop["side"] == "sell" else price >= trigger
            if stop["status"] != "open" or not fired:
                continue
            placed = self._new(stop["side"], stop["type"], stop["amount"], stop["price"], "")
            placed["clientOrderId"] = f"auto-{placed['id']}"  # not the stop's client id
            self.orders[placed["id"]] = placed
            stop["status"] = "closed"  # Binance: TRIGGERED
            stop["info"]["actualOrderId"] = placed["id"]
            if placed["type"] == "market":
                self._fill(placed, price, maker=False)
            else:
                self._push("orders", [placed])
            stop["filled"] = placed["filled"]
            self._push("orders", [stop])

    def book(self) -> dict[str, Any]:
        bids = [[self.last - 0.5 - i, 2.0] for i in range(5)]
        asks = [[self.last + 0.5 + i, 2.0] for i in range(5)]
        return {"bids": bids, "asks": asks, "timestamp": self.now}

    def _new(
        self, side: str, kind: str, amount: float, price: float | None, cid: str
    ) -> dict[str, Any]:
        return {
            "id": self._id(),
            "clientOrderId": cid,
            "symbol": self.symbol,
            "type": kind,
            "side": side,
            "amount": amount,
            "price": price,
            "filled": 0.0,
            "average": None,
            "status": "open",
            "timestamp": self._tick(),
            "triggerPrice": None,
            "stopLossPrice": None,
            "reduceOnly": False,
            "info": {},
        }

    # -- requests -------------------------------------------------------------------------------

    async def create_order(
        self,
        symbol: str,
        type: str,
        side: str,
        amount: float,
        price: float | None = None,
        params: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        params = dict(params or {})
        self._record("create_order", symbol, type, side, amount, price, params)
        self._market(symbol)
        cid = str(params.get("clientOrderId") or "")
        if cid and self._open_cid(cid):
            raise ccxt.DuplicateOrderId(f"{self.id} Duplicate clientOrderId {cid}")
        if params.get("reduceOnly"):
            closing = -1 if side == "buy" else 1
            if self.position * closing <= 0:
                raise ccxt.InvalidOrder(f"{self.id} ReduceOnly Order is rejected.")
        if self.coin_fees and side == "sell":
            resting = sum(
                o["amount"] - o["filled"]
                for o in self.orders.values()
                if o["status"] == "open" and o["side"] == "sell"
            )
            if amount > self.balance["BTC"] - resting + 1e-9:
                raise ccxt.InsufficientFunds(f"{self.id} Account has insufficient balance.")
        order = self._new(side, type, amount, price, cid)
        order["reduceOnly"] = bool(params.get("reduceOnly"))
        trigger = params.get("stopLossPrice") or params.get("triggerPrice")
        if trigger is not None:
            fires_now = self.last <= trigger if side == "sell" else self.last >= trigger
            if fires_now:
                raise ccxt.InvalidOrder(f"{self.id} Order would immediately trigger.")
            order["id"] = self._id("A")
            order["triggerPrice"] = float(trigger)
            order["stopLossPrice"] = params.get("stopLossPrice")
            order["info"] = {"algoId": order["id"]}
            self.algo[order["id"]] = order
            self._push("orders", [order])
            return self._answer(order)
        self.orders[order["id"]] = order
        if type == "market":
            self._fill(order, self.last + (0.5 if side == "buy" else -0.5), maker=False)
        elif self._crosses(order, self.last):
            self._fill(order, self.last, maker=False)
        else:
            self._push("orders", [order])
        if self.hold_answers is not None:
            await self.hold_answers.wait()
        return self._answer(order)

    def _book_of(self, params: dict[str, Any] | None) -> dict[str, dict[str, Any]]:
        return self.algo if (params or {}).get("trigger") else self.orders

    async def cancel_order(
        self, id: str, symbol: str | None = None, params: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        self._record("cancel_order", id, symbol, params)
        order = self._book_of(params).get(id)
        if order is None or order["status"] != "open":
            raise ccxt.OrderNotFound(f"{self.id} Unknown order sent.")
        order["status"] = "canceled"
        self._push("orders", [order])
        return self._answer(order)

    async def edit_order(
        self,
        id: str,
        symbol: str,
        type: str,
        side: str,
        amount: float | None = None,
        price: float | None = None,
        params: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        self._record("edit_order", id, symbol, type, side, amount, price, params)
        if (params or {}).get("trigger"):
            raise ccxt.NotSupported(f"{self.id} editOrder() supports limit orders only")
        order = self.orders.get(id)
        if order is None or order["status"] != "open":
            raise ccxt.OrderNotFound(f"{self.id} Unknown order sent.")
        order["amount"] = amount if amount is not None else order["amount"]
        order["price"] = price
        if self._crosses(order, self.last):
            self._fill(order, self.last, maker=False)
        else:
            self._push("orders", [order])
        return self._answer(order)

    async def fetch_order(
        self, id: str | None, symbol: str | None = None, params: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        self._record("fetch_order", id, symbol, params)
        book = self._book_of(params)
        if id is None:
            cid = (params or {}).get("clientOrderId")
            found = [o for o in book.values() if o["clientOrderId"] == cid]
            if not found:
                raise ccxt.OrderNotFound(f"{self.id} Order does not exist.")
            return dict(copy.deepcopy(found[-1]))
        if id not in book:
            raise ccxt.OrderNotFound(f"{self.id} Order does not exist.")
        return dict(copy.deepcopy(book[id]))

    async def fetch_open_orders(
        self,
        symbol: str | None = None,
        since: int | None = None,
        limit: int | None = None,
        params: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        self._record("fetch_open_orders", symbol, params)
        return [copy.deepcopy(o) for o in self._book_of(params).values() if o["status"] == "open"]

    async def fetch_closed_orders(
        self,
        symbol: str | None = None,
        since: int | None = None,
        limit: int | None = None,
        params: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        self._record("fetch_closed_orders", symbol, params)
        book = self._book_of(params).values()
        return [copy.deepcopy(o) for o in book if o["status"] != "open"]

    async def fetch_my_trades(
        self,
        symbol: str | None = None,
        since: int | None = None,
        limit: int | None = None,
        params: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        return [copy.deepcopy(t) for t in self.trades if since is None or t["timestamp"] >= since]

    async def fetch_positions(self) -> list[dict[str, Any]]:
        if not self.position:
            return []
        return [
            {
                "symbol": self.symbol,
                "contracts": abs(self.position) / self.contract_size,
                "contractSize": self.contract_size,
                "side": "long" if self.position > 0 else "short",
                "entryPrice": self.entry,
                "markPrice": self.last,
                "unrealizedPnl": (self.last - self.entry) * self.position,
                "initialMargin": abs(self.position) * self.last / 10,
            }
        ]

    async def fetch_balance(self) -> dict[str, Any]:
        return {k: {"total": v} for k, v in self.balance.items()}

    async def fetch_order_book(self, symbol: str, limit: int | None = None) -> dict[str, Any]:
        self._market(symbol)
        return self.book()

    async def fetch_ohlcv(
        self, symbol: str, timeframe: str, since: int | None = None, limit: int | None = None
    ) -> list[list[float]]:
        step = 60_000 if timeframe == "1m" else 3_600_000
        start = since or self.now - 10 * step
        start -= start % step
        rows: list[list[float]] = []
        ts = start
        while ts <= self.now and (limit is None or len(rows) < limit):
            base = 100_000.0 + (ts - start) / step
            rows.append([ts, base, base + 5, base - 5, base + 1, 2.0])
            ts += step
        return rows

    # -- websockets -----------------------------------------------------------------------------

    async def watch_orders(self) -> list[dict[str, Any]]:
        return list(await self._watch("orders"))

    async def watch_my_trades(self) -> list[dict[str, Any]]:
        return list(await self._watch("my_trades"))

    async def watch_trades(self, symbol: str) -> list[dict[str, Any]]:
        return list(await self._watch("trades"))

    async def watch_order_book(self, symbol: str) -> dict[str, Any]:
        return dict(await self._watch("book"))
