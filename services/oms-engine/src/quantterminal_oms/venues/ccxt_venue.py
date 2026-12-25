"""Centralized exchanges through CCXT Pro (one exchange account per venue).

REST calls place, cancel, amend and look orders up; CCXT Pro websockets (``watchOrders``,
``watchMyTrades``, ``watchTrades``, ``watchOrderBook``) deliver acceptances, fills and prices,
reconnecting with backoff. Client ids are sent as the exchange's client order id in a compact
form every major exchange accepts (``qt`` + 30 hex digits of a SHA-256), which is also how
orders are found again after a restart.

Use a **trade-only API key without withdrawal permission**; it is read from the environment by
the server, never stored by the OMS.

Spot markets lock the balance of resting sells and most have no stop-market orders, so on spot
the stop stays server-side (``reserves_balance``); derivatives get native reduce-only stops.
"""

from __future__ import annotations

import asyncio
import dataclasses
import hashlib
import logging
from collections.abc import Callable
from decimal import Decimal
from typing import Any, Literal

import ccxt

from quantterminal import NormalizedBar, PortfolioPosition, timeframe_duration_ms

from ..domain import (
    Event,
    InstrumentSpec,
    OrderAccepted,
    OrderCancelled,
    OrderFilled,
    OrderRejected,
    OrderTriggered,
    PriceUpdate,
    VenueCapabilities,
    VenueOrder,
)
from .base import (
    BookCache,
    BookLevel,
    EarlyFills,
    ExecutionPreview,
    OrderBook,
    OrderSnapshot,
    PreviewRequest,
    Sink,
    Venue,
    VenueConfigError,
    VenueUnavailableError,
    preview_from_book,
)

log = logging.getLogger("quantterminal_oms.venues.ccxt")

MarketType = Literal["spot", "swap"]
Clock = Callable[[], int]
_STREAM_BACKOFF_S = (0.5, 1.0, 2.0, 5.0, 10.0, 30.0)


def exchange_client_id(client_id: str) -> str:
    """A client order id every major exchange accepts (alphanumeric, 32 characters)."""
    return "qt" + hashlib.sha256(client_id.encode()).hexdigest()[:30]


class CcxtVenue(Venue):
    def __init__(
        self,
        exchange: Any,
        *,
        name: str,
        account_id: str,
        market_type: MarketType,
        clock: Clock,
        asset_class: Literal["CRYPTO", "EQUITY", "FX", "FUTURES", "OPTIONS"] = "CRYPTO",
        streams: bool = True,
        amend_stops: bool = False,
    ) -> None:
        """``exchange`` is a ``ccxt.pro`` exchange instance with credentials set."""
        self.exchange = exchange
        self.name = name
        self.account_id = account_id
        self.market_type = market_type
        self.clock = clock
        self.asset_class = asset_class
        self._streams = streams
        has = exchange.has
        derivative = market_type == "swap"
        native_stop = derivative and bool(
            has.get("createStopLossOrder") or has.get("createStopMarketOrder")
        )
        self.capabilities = VenueCapabilities(
            native_stop=native_stop,
            native_stop_limit=native_stop and bool(has.get("createStopLimitOrder")),
            amend=bool(has.get("editOrder")),
            # Exchanges differ on editing trigger orders (Binance edits limit orders only), so a
            # moved stop is cancelled and placed again unless the caller knows better.
            amend_stops=amend_stops,
            reduce_only=derivative,
            reserves_balance=not derivative,
        )
        self._sink: Sink | None = None
        self._tasks: set[asyncio.Task[None]] = set()
        self._ours: dict[str, str] = {}  # exchange client id -> OMS client id
        self._ids: dict[str, str] = {}  # OMS client id -> its current exchange order id
        self._owner: dict[str, str] = {}  # every exchange order id we placed -> OMS client id
        self._linked: dict[str, str] = {}  # order a triggered stop placed -> OMS client id
        self._early: EarlyFills[dict[str, Any]] = EarlyFills()  # by exchange order id
        self._amending: set[str] = set()
        self._books = BookCache(clock)
        self._symbols: set[str] = set()
        self._loaded = False

    # -- symbols ----------------------------------------------------------------------------------

    def holds(self, account_id: str) -> bool:
        return account_id == self.account_id

    def market_symbol(self, symbol: str) -> str:
        """``BTC-USDT`` is ``BTC/USDT`` on spot and ``BTC/USDT:USDT`` on linear swaps."""
        base, sep, quote = symbol.partition("-")
        if not sep or not base or not quote or set(symbol) & set("/:"):
            raise VenueConfigError(f"{symbol}: expected BASE-QUOTE")
        return f"{base}/{quote}:{quote}" if self.market_type == "swap" else f"{base}/{quote}"

    def canonical(self, market_symbol: str) -> str:
        pair = market_symbol.split(":")[0]
        return pair.replace("/", "-")

    async def _market(self, symbol: str) -> dict[str, Any]:
        if not self._loaded:
            await self._call(self.exchange.load_markets)
            self._loaded = True
        try:
            market = dict(self.exchange.market(self.market_symbol(symbol)))
        except ccxt.BadSymbol:
            raise VenueConfigError(f"{self.name} does not list {symbol}") from None
        linear = self.market_type != "swap" or market.get("linear") is not False
        if market.get("type") != self.market_type or not linear:
            kind = "linear swap" if self.market_type == "swap" else self.market_type
            raise VenueConfigError(f"{symbol} is not a {kind} market of {self.name}")
        return market

    async def instrument(self, symbol: str) -> InstrumentSpec:
        market = await self._market(symbol)
        precision, limits = market["precision"], market.get("limits", {})
        size = self._contract_size(self.market_symbol(symbol))
        tick, lot = self._step(precision["price"]), self._step(precision["amount"]) * size
        minimum = float((limits.get("amount") or {}).get("min") or 0.0) * size
        return InstrumentSpec(symbol=symbol, tick_size=tick, lot_size=lot, min_qty=minimum or lot)

    def _step(self, precision: float | int) -> float:
        if self.exchange.precisionMode == ccxt.TICK_SIZE:
            return float(precision)
        return float(Decimal(1).scaleb(-int(precision)))

    # -- lifecycle --------------------------------------------------------------------------------

    async def start(self, sink: Sink) -> None:
        self._sink = sink
        if self._streams:
            self._spawn(self._stream_orders())
            self._spawn(self._stream_fills())

    async def stop(self) -> None:
        self._sink = None
        for task in list(self._tasks):
            task.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks.clear()
        await self.exchange.close()

    async def subscribe(self, symbol: str) -> None:
        await self._market(symbol)
        if symbol in self._symbols:
            return
        self._symbols.add(symbol)
        if self._streams:
            self._spawn(self._stream_trades(symbol))
            self._spawn(self._stream_book(symbol))

    def _spawn(self, work: Any) -> None:
        task = asyncio.get_running_loop().create_task(work)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _forever(self, what: str, step: Callable[[], Any]) -> None:
        failures = 0
        while True:
            try:
                await step()
                failures = 0
            except asyncio.CancelledError:
                raise
            except Exception as error:
                delay = _STREAM_BACKOFF_S[min(failures, len(_STREAM_BACKOFF_S) - 1)]
                failures += 1
                log.warning(
                    "%s %s stream: %s; reconnecting in %.1fs",
                    self.name,
                    what,
                    type(error).__name__,
                    delay,
                )
                await asyncio.sleep(delay)

    async def _stream_orders(self) -> None:
        fill_stream = bool(self.exchange.has.get("watchMyTrades"))

        async def step() -> None:
            for order in await self.exchange.watch_orders():
                await self._emit(self._order_events(order))
                linked = _linked_id(order) is not None
                if (linked or not fill_stream) and float(order.get("filled") or 0.0) > 0:
                    # Fills of a fired stop, or no fill stream: fetch this order's trades
                    # (fills are deduplicated by trade id, so seeing one twice is harmless).
                    await self._emit(list(await self._fills_of(str(order["symbol"]), order)))

        await self._forever("orders", step)

    async def _stream_fills(self) -> None:
        if not self.exchange.has.get("watchMyTrades"):
            return

        async def step() -> None:
            for trade in await self.exchange.watch_my_trades():
                event = self._fill_event(trade)
                if event is not None:
                    await self._emit([event])
                elif trade.get("order"):  # perhaps ours: the answer may still be coming
                    self._early.keep(str(trade["order"]), trade)

        await self._forever("fills", step)

    async def _stream_trades(self, symbol: str) -> None:
        market = self.market_symbol(symbol)

        async def step() -> None:
            await self._emit(
                [
                    PriceUpdate(
                        ts=int(trade["timestamp"]),
                        venue=self.name,
                        symbol=symbol,
                        price=float(trade["price"]),
                    )
                    for trade in _turning_points(await self.exchange.watch_trades(market))
                ]
            )

        await self._forever(f"{symbol} trades", step)

    async def _stream_book(self, symbol: str) -> None:
        market = self.market_symbol(symbol)

        async def step() -> None:
            data = await self.exchange.watch_order_book(market)
            self._books.put(symbol, _book(data, self._contract_size(market)))

        await self._forever(f"{symbol} book", step)

    async def _emit(self, events: list[Event]) -> None:
        if self._sink is not None:
            for event in events:
                await self._sink(self.name, event)

    # -- translation ------------------------------------------------------------------------------

    def _contract_size(self, market_symbol: str) -> float:
        """Base units per contract: ccxt amounts on derivatives are contracts (OKX BTC: 0.01)."""
        if self.market_type != "swap":
            return 1.0
        return float(self.exchange.market(market_symbol).get("contractSize") or 1.0)

    def _amount(self, order: VenueOrder) -> float:
        return round(order.qty / self._contract_size(self.market_symbol(order.symbol)), 12)

    def _client_of(self, data: dict[str, Any]) -> str | None:
        return self._ours.get(str(data.get("clientOrderId") or ""))

    def _remember(self, order: VenueOrder) -> str:
        cid = exchange_client_id(order.client_id)
        self._ours[cid] = order.client_id
        return cid

    def _track(self, client_id: str, venue_id: str) -> None:
        self._ids[client_id] = venue_id
        self._owner[venue_id] = client_id

    def _link(self, client_id: str, data: dict[str, Any]) -> str | None:
        """Records the order a triggered stop placed (its fills carry that order's id)."""
        linked = _linked_id(data)
        if linked is not None:
            self._linked[linked] = client_id
        return linked

    def _claim(self, *order_ids: str | None) -> list[Event]:
        """The fills that arrived before these order ids were known to be ours."""
        fills = [f for i in order_ids if i is not None for f in self._early.take(i)]
        return [event for f in fills if (event := self._fill_event(f)) is not None]

    def _order_events(self, data: dict[str, Any]) -> list[Event]:
        venue_id = str(data["id"])
        client_id = self._client_of(data) or self._owner.get(venue_id)
        if client_id is None:
            return []
        now = self.clock()
        status = data.get("status")
        events: list[Event] = []
        self._owner[venue_id] = client_id  # a market order can be done before it is answered
        linked = self._link(client_id, data)
        if linked is not None or (status == "closed" and _is_trigger(data)):
            events.append(OrderTriggered(ts=now, client_id=client_id))
        events += self._claim(venue_id, linked)
        if status == "open":
            self._track(client_id, venue_id)
            return [OrderAccepted(ts=now, client_id=client_id, venue_order_id=venue_id), *events]
        replaced = client_id in self._amending or self._ids.get(client_id, venue_id) != venue_id
        if status in ("canceled", "expired") and not replaced:
            events.append(OrderCancelled(ts=now, client_id=client_id, reason=str(status)))
        elif status == "rejected" and not replaced:
            reason = "rejected by the exchange"
            events.append(OrderRejected(ts=now, client_id=client_id, reason=reason))
        # "closed": fills arrive as trades. A replaced order's cancel is part of its amend.
        return events

    def _fill_event(self, trade: dict[str, Any]) -> OrderFilled | None:
        order_id = str(trade.get("order") or "")
        client_id = self._owner.get(order_id) or self._linked.get(order_id)
        if client_id is None:
            return None
        qty = float(trade["amount"]) * self._contract_size(str(trade["symbol"]))
        price = float(trade["price"])
        fee, base_fee = self._fees(trade, qty, price)
        return OrderFilled(
            ts=int(trade["timestamp"]),
            client_id=client_id,
            trade_id=str(trade["id"]),
            qty=qty,
            price=price,
            fee=fee,
            base_fee=base_fee,
            liquidity="MAKER" if trade.get("takerOrMaker") == "maker" else "TAKER",
        )

    def _fees(self, trade: dict[str, Any], qty: float, price: float) -> tuple[float, float]:
        """A trade's fee in quote currency, and the part of it taken out of the coins bought.

        Spot exchanges charge a buy in the coin it buys unless the account pays in the
        exchange's own token, so a buy of 1 BTC can leave 0.999 BTC to sell. A fee in a third
        currency is valued at the market's listed rate, since no price for it is at hand.
        """
        market = str(trade["symbol"])
        base, _, quote = market.partition(":")[0].partition("/")
        fees = trade.get("fees") or [trade.get("fee") or {}]
        total, coins = 0.0, 0.0
        for fee in fees:
            cost, currency = float(fee.get("cost") or 0.0), fee.get("currency")
            if currency == base:
                total += cost * price
                if self.market_type == "spot" and trade.get("side") == "buy":
                    coins += max(cost, 0.0)
            elif currency in (None, quote):
                total += cost
            elif cost:
                kind = "maker" if trade.get("takerOrMaker") == "maker" else "taker"
                rate = float(self.exchange.market(market).get(kind) or 0.0)
                total += qty * price * rate
        return total, coins

    def _request(self, order: VenueOrder) -> tuple[str, str, float | None, dict[str, Any]]:
        params: dict[str, Any] = {"clientOrderId": exchange_client_id(order.client_id)}
        if order.reduce_only and self.capabilities.reduce_only:
            params["reduceOnly"] = True
        side = order.side.lower()
        # Protective stops are stop-losses (ccxt picks the exchange's stop-loss type); a stop
        # entry is a plain trigger order.
        key = "stopLossPrice" if order.role in ("STOP", "FLATTEN") else "triggerPrice"
        match order.type:
            case "LIMIT":
                return "limit", side, order.price, params
            case "MARKET":
                return "market", side, None, params
            case "STOP_MARKET":
                return "market", side, None, {**params, key: order.trigger_price}
            case "STOP_LIMIT":
                return "limit", side, order.price, {**params, key: order.trigger_price}
        raise VenueConfigError(f"unsupported order type {order.type}")

    async def _call(self, fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
        try:
            return await fn(*args, **kwargs)
        except ccxt.OperationFailed as error:  # network, rate limit, maintenance, cancel pending
            raise VenueUnavailableError(f"{self.name}: {type(error).__name__}") from error

    async def _fills_of(self, market: str, data: dict[str, Any]) -> tuple[OrderFilled, ...]:
        ids = {str(data["id"])} | ({linked} if (linked := _linked_id(data)) else set())
        trades = await self._call(
            self.exchange.fetch_my_trades, market, data.get("timestamp"), None, {}
        )
        events = (self._fill_event(t) for t in trades if str(t.get("order")) in ids)
        return tuple(e for e in events if e is not None)

    def _account(self, order: VenueOrder) -> None:
        self.require_account(order.account_id)

    def _venue_id(self, order: VenueOrder) -> str:
        venue_id = self._ids.get(order.client_id) or order.venue_order_id
        if venue_id is None:
            raise VenueUnavailableError("exchange order id unknown; looking it up")
        return venue_id

    # -- requests ---------------------------------------------------------------------------------

    async def place(self, order: VenueOrder) -> list[Event]:
        try:
            self._account(order)
        except VenueConfigError as error:
            return [OrderRejected(ts=self.clock(), client_id=order.client_id, reason=str(error))]
        await self._market(order.symbol)
        self._remember(order)
        kind, side, price, params = self._request(order)
        market = self.market_symbol(order.symbol)
        now = self.clock()
        try:
            data = await self._call(
                self.exchange.create_order, market, kind, side, self._amount(order), price, params
            )
        except ccxt.DuplicateOrderId as error:
            raise VenueUnavailableError("already at the exchange; looking it up") from error
        except ccxt.ExchangeError as error:  # a definite refusal: nothing was placed
            return [OrderRejected(ts=now, client_id=order.client_id, reason=_reason(error))]
        venue_id = str(data["id"])
        self._track(order.client_id, venue_id)
        if data.get("status") == "rejected":
            return [OrderRejected(ts=now, client_id=order.client_id, reason="rejected")]
        accepted = OrderAccepted(ts=now, client_id=order.client_id, venue_order_id=venue_id)
        return [accepted, *self._claim(venue_id)]

    async def cancel(self, order: VenueOrder) -> list[Event]:
        self._account(order)
        venue_id = self._venue_id(order)
        market = self.market_symbol(order.symbol)
        try:
            await self._call(self.exchange.cancel_order, venue_id, market, _trigger(order))
        except ccxt.ExchangeError as error:  # filled, already gone, or refused: look it up
            raise VenueUnavailableError(f"cancel not confirmed: {_reason(error)}") from error
        return [OrderCancelled(ts=self.clock(), client_id=order.client_id, reason="cancelled")]

    async def amend(self, order: VenueOrder) -> list[Event]:
        self._account(order)
        venue_id = self._venue_id(order)
        kind, side, price, params = self._request(order)
        market = self.market_symbol(order.symbol)
        self._remember(order)
        self._amending.add(order.client_id)
        try:
            try:
                data = await self._call(
                    self.exchange.edit_order,
                    venue_id,
                    market,
                    kind,
                    side,
                    self._amount(order),
                    price,
                    {**params, **_trigger(order)},
                )
            except ccxt.OrderNotFound as error:
                raise VenueUnavailableError("not open at the exchange; looking it up") from error
            except ccxt.ExchangeError as error:
                return await self._withdraw(order, venue_id, market, _reason(error))
            new_id = str(data["id"])
            self._track(order.client_id, new_id)
        finally:
            self._amending.discard(order.client_id)
        accepted = OrderAccepted(ts=self.clock(), client_id=order.client_id, venue_order_id=new_id)
        return [accepted, *self._claim(new_id)]

    async def _withdraw(
        self, order: VenueOrder, venue_id: str, market: str, reason: str
    ) -> list[Event]:
        """An amend was refused: cancel the old order so the venue matches a rejected slot.

        Reporting a rejection while the old order still rests would let the bracket re-place
        the slot next to it. If the cancel is not confirmed, the order is looked up instead.
        """
        try:
            await self._call(self.exchange.cancel_order, venue_id, market, _trigger(order))
        except ccxt.ExchangeError as error:
            message = f"amend refused ({reason}); cancel not confirmed"
            raise VenueUnavailableError(message) from error
        return [OrderRejected(ts=self.clock(), client_id=order.client_id, reason=reason)]

    async def lookup(self, order: VenueOrder) -> OrderSnapshot | None:
        self._account(order)
        await self._market(order.symbol)
        cid = self._remember(order)
        market = self.market_symbol(order.symbol)
        data = await self._find(order, cid, market)
        if data is None:
            return None
        venue_id = str(data["id"])
        self._track(order.client_id, venue_id)
        linked = self._link(order.client_id, data)
        fills = await self._fills_of(market, data)
        raw = str(data.get("status"))
        triggered = linked is not None or (raw == "closed" and _is_trigger(data))
        if linked is not None and raw == "closed":
            # The stop fired: what matters now is the order it placed.
            try:
                placed = await self._call(self.exchange.fetch_order, linked, market)
                raw = str(placed.get("status"))
            except ccxt.OrderNotFound:
                raw = "open"  # just placed and not visible yet: the next audit sees it
        status = {"open": "OPEN", "closed": "FILLED", "rejected": "REJECTED"}.get(raw, "CANCELLED")
        trigger = data.get("triggerPrice") or data.get("stopPrice") or data.get("stopLossPrice")
        amount = data.get("amount")
        size = self._contract_size(market)
        return OrderSnapshot(
            client_id=order.client_id,
            venue_order_id=venue_id,
            status=status,  # type: ignore[arg-type]
            qty=order.qty if amount is None else float(amount) * size,
            price=None if data.get("type") == "market" else _float(data.get("price")),
            trigger_price=_float(trigger),
            fills=fills,
            triggered=triggered,
            reason="" if status in ("OPEN", "FILLED") else raw,
        )

    async def _find(self, order: VenueOrder, cid: str, market: str) -> dict[str, Any] | None:
        flag = _trigger(order)
        venue_id = self._ids.get(order.client_id) or order.venue_order_id
        if venue_id is not None:
            try:
                return dict(await self._call(self.exchange.fetch_order, venue_id, market, flag))
            except ccxt.OrderNotFound:
                return None
        if self.exchange.has.get("fetchOrder"):
            try:
                found = await self._call(
                    self.exchange.fetch_order, None, market, {"clientOrderId": cid, **flag}
                )
                if found and found.get("clientOrderId") == cid:
                    return dict(found)
            except (ccxt.OrderNotFound, ccxt.ArgumentsRequired, ccxt.BadRequest):
                # Not every exchange looks orders up by client id: search the lists.
                found = None
        for fetch in (self.exchange.fetch_open_orders, self.exchange.fetch_closed_orders):
            for data in await self._call(fetch, market, None, None, flag):
                if data.get("clientOrderId") == cid:
                    return dict(data)
        return None

    # -- account and market -----------------------------------------------------------------------

    async def positions(self, account_id: str) -> list[PortfolioPosition]:
        if account_id != self.account_id:
            return []
        if self.market_type == "swap":
            raw = await self._call(self.exchange.fetch_positions)
            out = []
            for p in raw:
                contracts = float(p.get("contracts") or 0.0)
                if not contracts:
                    continue
                qty = contracts * float(p.get("contractSize") or 1.0)
                qty = -qty if p.get("side") == "short" else qty
                mark = float(p.get("markPrice") or p.get("entryPrice") or 0.0)
                symbol = self.canonical(p["symbol"])
                out.append(
                    PortfolioPosition(
                        position_id=f"{account_id}:{self.name}:{symbol}",
                        account_id=account_id,
                        venue=self.name,
                        asset_class=self.asset_class,
                        symbol=symbol,
                        net_qty=qty,
                        avg_entry=float(p.get("entryPrice") or 0.0),
                        mark_price=mark,
                        unrealized_pnl=float(p.get("unrealizedPnl") or 0.0),
                        realized_pnl=float(p.get("realizedPnl") or 0.0),
                        margin_used=float(p.get("initialMargin") or p.get("collateral") or 0.0),
                        delta_exposure=qty * mark,
                        beta_benchmark=1.0,
                    )
                )
            return out
        balance = await self._call(self.exchange.fetch_balance)
        out = []
        for symbol in sorted(self._symbols):
            base = symbol.split("-")[0]
            qty = float((balance.get(base) or {}).get("total") or 0.0)
            if not qty:
                continue
            book = self._books.latest(symbol)
            mark = book.mid if book is not None else 0.0
            out.append(
                PortfolioPosition(
                    position_id=f"{account_id}:{self.name}:{symbol}",
                    account_id=account_id,
                    venue=self.name,
                    asset_class=self.asset_class,
                    symbol=symbol,
                    net_qty=qty,
                    avg_entry=0.0,  # spot balances carry no cost basis
                    mark_price=mark,
                    unrealized_pnl=0.0,
                    realized_pnl=0.0,
                    margin_used=0.0,
                    delta_exposure=qty * mark,
                    beta_benchmark=1.0,
                )
            )
        return out

    async def preview(self, request: PreviewRequest) -> ExecutionPreview:
        self.require_account(request.account_id)
        market = await self._market(request.symbol)
        book = self._books.fresh(request.symbol)
        if book is None:
            name = self.market_symbol(request.symbol)
            data = await self._call(self.exchange.fetch_order_book, name, 50)
            book = _book(data, self._contract_size(name))
        fee = float(market.get("taker") or 0.0)
        preview = preview_from_book(self.name, request, book, fee)
        return dataclasses.replace(
            preview, notes=(*preview.notes, f"{self.name} is a centralized exchange: no gas")
        )

    async def history(self, symbol: str, timeframe: str, limit: int) -> list[NormalizedBar]:
        duration = timeframe_duration_ms(timeframe)
        if duration is None or timeframe not in getattr(self.exchange, "timeframes", {}):
            return []
        now = self.clock()
        rows = await self._call(
            self.exchange.fetch_ohlcv,
            self.market_symbol(symbol),
            timeframe,
            now - (limit + 1) * duration,
            limit + 1,
        )
        bars = []
        for ts, o, h, low, c, v in rows:
            if ts + duration > now:
                continue
            bars.append(
                NormalizedBar.model_validate(
                    {
                        "symbol": symbol,
                        "venue": self.name,
                        "asset_class": self.asset_class,
                        "timeframe": timeframe,
                        "ts_open": int(ts),
                        "open": float(o),
                        "high": float(h),
                        "low": float(low),
                        "close": float(c),
                        "volume": float(v),
                        "quote_volume": float(v) * (h + low + c) / 3,
                        "trades_count": 0,
                    }
                )
            )
        return bars[-limit:]


def _book(data: dict[str, Any], contract_size: float) -> OrderBook:
    """A ccxt order book in base units (derivative books are quoted in contracts)."""
    return OrderBook(
        bids=tuple(BookLevel(float(p), float(s) * contract_size) for p, s, *_ in data["bids"]),
        asks=tuple(BookLevel(float(p), float(s) * contract_size) for p, s, *_ in data["asks"]),
        ts=int(data.get("timestamp") or 0),
    )


def _turning_points(trades: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The first highest, the first lowest and the last of a batch of trades, in order. A busy
    market delivers many trades at once, and a stop kept here must see the one that touched it,
    not only the last."""
    if not trades:
        return []
    prices = [float(t["price"]) for t in trades]
    picked = {prices.index(max(prices)), prices.index(min(prices)), len(trades) - 1}
    return [trades[i] for i in sorted(picked)]


_LINK_KEYS = ("actualOrderId", "ai", "ordId")
"""Where a fired trigger order names the order it placed: Binance REST, Binance websocket, OKX."""


def _linked_id(data: dict[str, Any]) -> str | None:
    info = data.get("info") or {}
    for key in _LINK_KEYS:
        value = info.get(key)
        if value not in (None, "", "0", 0, -1) and str(value) != str(data.get("id")):
            return str(value)
    return None


def _is_trigger(data: dict[str, Any]) -> bool:
    return any(data.get(k) for k in ("triggerPrice", "stopPrice", "stopLossPrice"))


def _trigger(order: VenueOrder) -> dict[str, Any]:
    """ccxt's flag that routes cancels and lookups of conditional orders to their endpoints."""
    return {"trigger": True} if order.type in ("STOP_MARKET", "STOP_LIMIT") else {}


def _float(value: Any) -> float | None:
    return None if value is None else float(value)


def _reason(error: Exception) -> str:
    return f"{type(error).__name__}: {str(error)[:200]}"
