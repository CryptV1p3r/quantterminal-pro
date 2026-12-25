"""Interactive Brokers through TWS or IB Gateway with ``ib_async``.

Every order carries the OMS client id in ``orderRef``, which IBKR keeps on the order and on its
executions, so orders and fills are found again after a disconnect or a restart (use a fixed
``clientId``: IBKR lets a client change only the orders it placed). The venue order id is the
``permId``, which IBKR assigns once and keeps across sessions.

``ib_async`` turns IBKR's error messages into trade state: a refused new order ends Cancelled
with the error in its log, a refused modification leaves the order live (``ValidationError``)
and a refused cancel leaves it as it was. Requests here wait for that state, or for TWS to echo
the new terms of a modified order, and give up as "unavailable" (look it up) after a timeout.

Fills are reported with their commission, which IBKR sends just after the execution; if it does
not arrive within ``commission_wait_s`` the fill is reported without it.
"""

from __future__ import annotations

import asyncio
import dataclasses
import logging
import math
from collections.abc import Awaitable, Callable, Mapping
from datetime import UTC, date, datetime
from decimal import Decimal
from typing import Any, Literal, TypeVar

from ib_async import IB, Contract, ExecutionFilter, Fill, Order, Trade
from ib_async.util import UNSET_DOUBLE

from quantterminal import NormalizedBar, PortfolioPosition, timeframe_duration_ms

from ..domain import (
    Event,
    InstrumentSpec,
    OrderAccepted,
    OrderCancelled,
    OrderFilled,
    OrderRejected,
    PriceUpdate,
    VenueCapabilities,
    VenueOrder,
)
from .base import (
    BookLevel,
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

log = logging.getLogger("quantterminal_oms.venues.ibkr")

Clock = Callable[[], int]
T = TypeVar("T")
AssetClass = Literal["CRYPTO", "EQUITY", "FX", "FUTURES", "OPTIONS"]

_ASSET_CLASS: dict[str, AssetClass] = {
    "STK": "EQUITY",
    "FUT": "FUTURES",
    "CONTFUT": "FUTURES",
    "CASH": "FX",
    "OPT": "OPTIONS",
    "FOP": "OPTIONS",
    "CRYPTO": "CRYPTO",
}
_BAR_SIZES = {
    "1m": "1 min",
    "2m": "2 mins",
    "3m": "3 mins",
    "5m": "5 mins",
    "15m": "15 mins",
    "30m": "30 mins",
    "1h": "1 hour",
    "2h": "2 hours",
    "4h": "4 hours",
    "1d": "1 day",
    "1w": "1 week",
}
_OPEN = frozenset({"PendingSubmit", "ApiPending", "PreSubmitted", "Submitted", "PendingCancel"})
_RECONNECT_BACKOFF_S = (1.0, 2.0, 5.0, 10.0, 30.0)


class IbkrVenue(Venue):
    def __init__(
        self,
        ib: IB,
        *,
        account_id: str,
        contracts: Mapping[str, Contract],
        clock: Clock,
        name: str = "ibkr",
        connect: Callable[[], Awaitable[Any]] | None = None,
        reserves_balance: bool = False,
        outside_rth: bool = False,
        request_timeout_s: float = 10.0,
        commission_wait_s: float = 2.0,
    ) -> None:
        """``contracts`` maps the OMS symbol (``AAPL``, ``ES-2026-03``) to its IBKR contract.

        ``connect`` (re)connects ``ib`` to TWS; with it the venue reconnects after a drop.
        ``reserves_balance`` is for cash accounts, where resting sells count against the shares
        held, so the stop is kept server-side next to the take-profits.
        """
        self.ib = ib
        self.name = name
        self.account_id = account_id
        self.contracts = dict(contracts)
        self.clock = clock
        self._connect = connect
        self.outside_rth = outside_rth
        self.request_timeout_s = request_timeout_s
        self.commission_wait_s = commission_wait_s
        self.capabilities = VenueCapabilities(
            native_stop=True,
            native_stop_limit=True,
            amend=True,
            amend_stops=True,
            reduce_only=False,
            reserves_balance=reserves_balance,
        )
        self._sink: Sink | None = None
        self._queue: asyncio.Queue[Event] = asyncio.Queue()
        self._changed = asyncio.Event()
        self._tasks: set[asyncio.Task[None]] = set()
        self._qualified: dict[str, Contract] = {}
        self._symbol_of: dict[int, str] = {}
        self._tickers: dict[str, Any] = {}
        self._last: dict[str, float] = {}
        self._accepted: set[tuple[str, int]] = set()
        self._ended: set[str] = set()
        self._held: dict[str, asyncio.Task[None]] = {}  # execId -> report without commission
        self._reported: set[str] = set()
        self._stopping = False

    # -- lifecycle --------------------------------------------------------------------------------

    async def start(self, sink: Sink) -> None:
        self._sink = sink
        self._stopping = False
        ib = self.ib
        ib.orderStatusEvent += self._on_status
        ib.openOrderEvent += self._on_change
        ib.errorEvent += self._on_error
        ib.execDetailsEvent += self._on_execution
        ib.commissionReportEvent += self._on_commission
        ib.pendingTickersEvent += self._on_tickers
        ib.disconnectedEvent += self._on_disconnect
        self._spawn(self._pump())
        if not ib.isConnected() and self._connect is not None:
            self._spawn(self._reconnect())

    async def stop(self) -> None:
        self._stopping = True
        ib = self.ib
        ib.orderStatusEvent -= self._on_status
        ib.openOrderEvent -= self._on_change
        ib.errorEvent -= self._on_error
        ib.execDetailsEvent -= self._on_execution
        ib.commissionReportEvent -= self._on_commission
        ib.pendingTickersEvent -= self._on_tickers
        ib.disconnectedEvent -= self._on_disconnect
        for task in [*self._tasks, *self._held.values()]:
            task.cancel()
        await asyncio.gather(*self._tasks, *self._held.values(), return_exceptions=True)
        self._tasks.clear()
        self._held.clear()
        self._sink = None
        if ib.isConnected():
            ib.disconnect()

    def _spawn(self, work: Awaitable[None]) -> asyncio.Task[None]:
        task: asyncio.Task[None] = asyncio.ensure_future(work)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return task

    async def _pump(self) -> None:
        """Delivers events in the order IBKR reported them."""
        while True:
            event = await self._queue.get()
            if self._sink is not None:
                try:
                    await self._sink(self.name, event)
                except Exception:
                    log.exception("%s: event %s not delivered", self.name, type(event).__name__)

    def _on_disconnect(self) -> None:
        self._changed.set()
        if not self._stopping and self._connect is not None:
            log.warning("%s: disconnected from TWS; reconnecting", self.name)
            self._spawn(self._reconnect())

    async def _reconnect(self) -> None:
        assert self._connect is not None
        failures = 0
        while not self._stopping and not self.ib.isConnected():
            try:
                await self._connect()
            except (OSError, TimeoutError, ConnectionError) as error:
                delay = _RECONNECT_BACKOFF_S[min(failures, len(_RECONNECT_BACKOFF_S) - 1)]
                failures += 1
                log.warning("%s: reconnect failed (%s); retrying in %.0fs", self.name, error, delay)
                await asyncio.sleep(delay)
        if self.ib.isConnected():
            for symbol in list(self._tickers):
                self._tickers[symbol] = self.ib.reqMktData(self._qualified[symbol])
            self._changed.set()

    # -- contracts --------------------------------------------------------------------------------

    def holds(self, account_id: str) -> bool:
        return account_id == self.account_id

    def _require_connection(self) -> None:
        if not self.ib.isConnected():
            raise VenueUnavailableError(f"{self.name}: not connected to TWS")

    async def _contract(self, symbol: str) -> Contract:
        if symbol in self._qualified:
            return self._qualified[symbol]
        if symbol not in self.contracts:
            raise VenueConfigError(f"{self.name} has no contract configured for {symbol}")
        self._require_connection()
        [qualified] = await self.ib.qualifyContractsAsync(self.contracts[symbol])
        if not isinstance(qualified, Contract) or not qualified.conId:
            raise VenueConfigError(f"IBKR does not know the contract for {symbol}")
        self._qualified[symbol] = qualified
        self._symbol_of[qualified.conId] = symbol
        return qualified

    def _asset_class(self, contract: Contract) -> AssetClass:
        return _ASSET_CLASS.get(contract.secType, "EQUITY")

    async def instrument(self, symbol: str) -> InstrumentSpec:
        contract = await self._contract(symbol)
        details = await self.ib.reqContractDetailsAsync(contract)
        if not details:
            raise VenueConfigError(f"IBKR has no contract details for {symbol}")
        d = details[0]
        tick = _number(d.minTick)
        if tick is None:
            raise VenueConfigError(f"IBKR reports no tick size for {symbol}")
        lot = _number(d.sizeIncrement) or 1.0
        return InstrumentSpec(
            symbol=symbol, tick_size=tick, lot_size=lot, min_qty=_number(d.minSize) or lot
        )

    async def subscribe(self, symbol: str) -> None:
        contract = await self._contract(symbol)
        if symbol not in self._tickers:
            self._tickers[symbol] = self.ib.reqMktData(contract)

    # -- events -----------------------------------------------------------------------------------

    def _put(self, event: Event) -> None:
        self._queue.put_nowait(event)

    def _on_change(self, *_: Any) -> None:
        self._changed.set()

    def _on_error(self, *_: Any) -> None:
        self._changed.set()

    def _ours(self, trade: Trade) -> str | None:
        account = trade.order.account
        if not trade.order.orderRef or (account and account != self.account_id):
            return None
        return str(trade.order.orderRef)

    def _on_status(self, trade: Trade) -> None:
        self._changed.set()
        client_id = self._ours(trade)
        if client_id is None:
            return
        now = self.clock()
        status = trade.orderStatus.status
        perm = trade.orderStatus.permId or trade.order.permId
        if status in ("PreSubmitted", "Submitted") and perm:
            if (client_id, perm) not in self._accepted:
                self._accepted.add((client_id, perm))
                self._put(OrderAccepted(ts=now, client_id=client_id, venue_order_id=str(perm)))
        elif trade.isDone() and status != "Filled" and client_id not in self._ended:
            self._ended.add(client_id)
            reason = _error_of(trade)
            if status == "Inactive" or (reason and not _accepted(trade)):
                self._put(OrderRejected(ts=now, client_id=client_id, reason=reason or "inactive"))
            else:
                self._put(OrderCancelled(ts=now, client_id=client_id, reason=reason or status))

    def _on_execution(self, trade: Trade, fill: Fill) -> None:
        self._changed.set()
        exec_id = fill.execution.execId
        if self._ours(trade) is None or exec_id in self._reported or exec_id in self._held:
            return

        async def report_without_commission() -> None:
            await asyncio.sleep(self.commission_wait_s)
            self._held.pop(exec_id, None)
            log.warning("%s: no commission report for %s; reported without", self.name, exec_id)
            self._report(trade, fill, 0.0)

        self._held[exec_id] = asyncio.ensure_future(report_without_commission())

    def _on_commission(self, trade: Trade, fill: Fill, report: Any) -> None:
        if self._ours(trade) is None:
            return
        held = self._held.pop(fill.execution.execId, None)
        if held is not None:
            held.cancel()
        self._report(trade, fill, _number(report.commissionAndFees) or 0.0)

    def _report(self, trade: Trade, fill: Fill, fee: float) -> None:
        if fill.execution.execId in self._reported:
            return
        self._reported.add(fill.execution.execId)
        event = self._fill_event(str(trade.order.orderRef), fill, fee)
        if event is not None:
            self._put(event)

    def _fill_event(self, client_id: str, fill: Fill, fee: float) -> OrderFilled | None:
        ex = fill.execution
        qty = _number(ex.shares)
        if qty is None:
            return None
        when = ex.time if isinstance(ex.time, datetime) else fill.time
        liquidity: Literal["MAKER", "TAKER"] = "MAKER" if ex.lastLiquidity == 1 else "TAKER"
        return OrderFilled(
            ts=int(when.timestamp() * 1000) if isinstance(when, datetime) else self.clock(),
            client_id=client_id,
            trade_id=ex.execId,
            qty=qty,
            price=_float(ex.price),
            fee=fee,
            liquidity=liquidity,
        )

    def _on_tickers(self, tickers: Any) -> None:
        now = self.clock()
        for ticker in tickers:
            symbol = self._symbol_of.get(ticker.contract.conId) if ticker.contract else None
            if symbol is None:
                continue
            price = _number(ticker.last) or _number(ticker.midpoint())
            if price is None or self._last.get(symbol) == price:
                continue
            self._last[symbol] = price
            self._put(PriceUpdate(ts=now, venue=self.name, symbol=symbol, price=price))

    # -- requests ---------------------------------------------------------------------------------

    async def _until(self, done: Callable[[], T | None], what: str) -> T:
        """Waits for ``done`` to return something, re-checking on every message from TWS."""
        loop = asyncio.get_running_loop()
        deadline = loop.time() + self.request_timeout_s
        while (result := done()) is None:
            remaining = deadline - loop.time()
            if remaining <= 0 or not self.ib.isConnected():
                raise VenueUnavailableError(f"{self.name}: no answer to {what}; looking it up")
            self._changed.clear()
            try:
                await asyncio.wait_for(self._changed.wait(), remaining)
            except TimeoutError:
                continue
        return result

    def _ib_order(self, order: VenueOrder, base: Order | None = None) -> Order:
        self.require_account(order.account_id)
        ib_order = dataclasses.replace(base) if base is not None else Order()
        ib_order.action = order.side
        ib_order.totalQuantity = _decimal(order.qty)
        ib_order.orderRef = order.client_id
        ib_order.account = self.account_id
        ib_order.outsideRth = self.outside_rth
        ib_order.tif = "DAY" if order.type == "MARKET" else "GTC"
        match order.type:
            case "LIMIT":
                ib_order.orderType, ib_order.lmtPrice = "LMT", _decimal(order.price)
            case "MARKET":
                ib_order.orderType = "MKT"
            case "STOP_MARKET":
                ib_order.orderType, ib_order.auxPrice = "STP", _decimal(order.trigger_price)
            case "STOP_LIMIT":
                ib_order.orderType = "STP LMT"
                ib_order.lmtPrice = _decimal(order.price)
                ib_order.auxPrice = _decimal(order.trigger_price)
        return ib_order

    async def _trade_of(self, client_id: str, refresh: bool = True) -> Trade | None:
        found = [t for t in self.ib.trades() if t.order.orderRef == client_id]
        if not found and refresh:
            await self.ib.reqAllOpenOrdersAsync()
            found = [t for t in self.ib.trades() if t.order.orderRef == client_id]
        return max(found, key=lambda t: t.order.orderId) if found else None

    async def place(self, order: VenueOrder) -> list[Event]:
        try:
            self.require_account(order.account_id)
        except VenueConfigError as error:
            return [OrderRejected(ts=self.clock(), client_id=order.client_id, reason=str(error))]
        contract = await self._contract(order.symbol)
        self._require_connection()
        ib_order = self._ib_order(order)
        self._ended.discard(order.client_id)
        trade = self.ib.placeOrder(contract, ib_order)

        def answered() -> list[Event] | None:
            now = self.clock()
            if trade.isDone() and not trade.fills:
                reason = _error_of(trade) or trade.orderStatus.status
                self._ended.add(order.client_id)
                if _accepted(trade):
                    return [OrderCancelled(ts=now, client_id=order.client_id, reason=reason)]
                return [OrderRejected(ts=now, client_id=order.client_id, reason=reason)]
            perm = trade.orderStatus.permId or trade.order.permId
            if perm:
                self._accepted.add((order.client_id, perm))
                return [OrderAccepted(ts=now, client_id=order.client_id, venue_order_id=str(perm))]
            return None

        return await self._until(answered, f"order {order.client_id}")

    async def amend(self, order: VenueOrder) -> list[Event]:
        contract = await self._contract(order.symbol)
        self._require_connection()
        trade = await self._trade_of(order.client_id)
        if trade is None or trade.isDone():
            raise VenueUnavailableError(f"{order.client_id} is not open at IBKR; looking it up")
        ib_order = self._ib_order(order, base=trade.order)
        logged = len(trade.log)
        self.ib.placeOrder(contract, ib_order)

        def answered() -> str | None:
            refused = [e for e in trade.log[logged:] if e.errorCode]
            if refused:
                return f"refused: {refused[-1].message}"
            if trade.isDone():
                return "done"
            server = trade.serverOrder
            if server is not None and _same_terms(server, ib_order):
                return "applied"
            return None

        outcome = await self._until(answered, f"the change to {order.client_id}")
        now = self.clock()
        if outcome == "applied":
            perm = str(trade.orderStatus.permId or trade.order.permId)
            return [OrderAccepted(ts=now, client_id=order.client_id, venue_order_id=perm)]
        if outcome == "done":
            raise VenueUnavailableError(f"{order.client_id} ended while changing; looking it up")
        return await self._withdraw(order, trade, outcome)

    async def _withdraw(self, order: VenueOrder, trade: Trade, reason: str) -> list[Event]:
        """A modification was refused: cancel the order so the venue matches a rejected slot.

        IBKR leaves an order live on its old terms when a change is refused; reporting a
        rejection while it rests would let the bracket place the slot again next to it.
        """
        self._ended.add(order.client_id)  # report the rejection, not the cancel that follows
        try:
            await self._cancel_trade(trade, order.client_id)
        except VenueUnavailableError:
            self._ended.discard(order.client_id)
            raise
        return [OrderRejected(ts=self.clock(), client_id=order.client_id, reason=reason)]

    async def _cancel_trade(self, trade: Trade, client_id: str) -> None:
        logged = len(trade.log)
        self.ib.cancelOrder(trade.order)

        def answered() -> str | None:
            if trade.isDone():
                return trade.orderStatus.status
            refused = [e for e in trade.log[logged:] if e.errorCode]
            return f"refused: {refused[-1].message}" if refused else None

        outcome = await self._until(answered, f"the cancel of {client_id}")
        if outcome.startswith("refused") or outcome == "Filled":
            raise VenueUnavailableError(f"cancel of {client_id} not confirmed ({outcome})")

    async def cancel(self, order: VenueOrder) -> list[Event]:
        self._require_connection()
        trade = await self._trade_of(order.client_id)
        if trade is None or trade.isDone():
            raise VenueUnavailableError(f"{order.client_id} is not open at IBKR; looking it up")
        self._ended.add(order.client_id)
        try:
            await self._cancel_trade(trade, order.client_id)
        except VenueUnavailableError:
            self._ended.discard(order.client_id)
            raise
        return [OrderCancelled(ts=self.clock(), client_id=order.client_id, reason="cancelled")]

    async def lookup(self, order: VenueOrder) -> OrderSnapshot | None:
        if not self.holds(order.account_id):
            return None  # never sent
        self._require_connection()
        trade = await self._trade_of(order.client_id)
        if trade is None:
            completed = await self.ib.reqCompletedOrdersAsync(True)
            done = [t for t in completed if t.order.orderRef == order.client_id]
            trade = done[-1] if done else None
        if trade is None:
            return None
        fills = await self._fills_of(order.client_id)
        status = trade.orderStatus.status
        filled = sum(f.qty for f in fills)
        if status == "Filled" or (trade.isDone() and filled >= order.qty - 1e-12):
            snapshot_status = "FILLED"
        elif status in _OPEN or status == "ValidationError":
            snapshot_status = "OPEN"
        elif status == "Inactive" or (_error_of(trade) and not _accepted(trade)):
            snapshot_status = "REJECTED"
        else:
            snapshot_status = "CANCELLED"
        o = trade.order
        perm = trade.orderStatus.permId or o.permId
        return OrderSnapshot(
            client_id=order.client_id,
            venue_order_id=str(perm or o.orderId),
            status=snapshot_status,  # type: ignore[arg-type]
            qty=_float(o.totalQuantity),
            price=_number(o.lmtPrice) if o.orderType in ("LMT", "STP LMT") else None,
            trigger_price=_number(o.auxPrice) if o.orderType in ("STP", "STP LMT") else None,
            fills=fills,
            triggered=bool(fills) and o.orderType in ("STP", "STP LMT"),
            reason=_error_of(trade) if snapshot_status in ("REJECTED", "CANCELLED") else "",
        )

    async def _fills_of(self, client_id: str) -> tuple[OrderFilled, ...]:
        fills = await self.ib.reqExecutionsAsync(ExecutionFilter(acctCode=self.account_id))
        events = []
        for fill in fills:
            if fill.execution.orderRef != client_id:
                continue
            report = fill.commissionReport
            fee = _number(report.commissionAndFees) if report is not None else None
            event = self._fill_event(client_id, fill, fee or 0.0)
            if event is not None:
                events.append(event)
        return tuple(events)

    # -- account and market -----------------------------------------------------------------------

    async def positions(self, account_id: str) -> list[PortfolioPosition]:
        if account_id != self.account_id:
            return []
        out = []
        for item in self.ib.portfolio(account_id):
            qty = _float(item.position)
            symbol = self._symbol_of.get(item.contract.conId)
            if not qty or symbol is None:
                continue
            multiplier = _number(item.contract.multiplier) or 1.0
            out.append(
                PortfolioPosition(
                    position_id=f"{account_id}:{self.name}:{symbol}",
                    account_id=account_id,
                    venue=self.name,
                    asset_class=self._asset_class(item.contract),
                    symbol=symbol,
                    net_qty=qty,
                    avg_entry=_float(item.averageCost) / multiplier,
                    mark_price=_float(item.marketPrice),
                    unrealized_pnl=_float(item.unrealizedPNL),
                    realized_pnl=_float(item.realizedPNL),
                    # IBKR reports margin for the account, not per position.
                    margin_used=0.0,
                    delta_exposure=_float(item.marketValue),
                    beta_benchmark=1.0,
                )
            )
        return out

    async def preview(self, request: PreviewRequest) -> ExecutionPreview:
        """Top of book from the live quote, and IBKR's own commission and margin estimate."""
        self.require_account(request.account_id)
        self._require_connection()
        await self.subscribe(request.symbol)
        contract = self._qualified[request.symbol]
        ticker = self._tickers[request.symbol]
        bid, ask = _number(ticker.bid), _number(ticker.ask)
        if bid is None or ask is None:
            raise VenueUnavailableError(f"{self.name}: no quote for {request.symbol} yet")
        book = OrderBook(
            bids=(BookLevel(bid, _number(ticker.bidSize) or 0.0),),
            asks=(BookLevel(ask, _number(ticker.askSize) or 0.0),),
        )
        preview = preview_from_book(self.name, request, book, 0.0)
        probe = Order(
            action=request.side,
            totalQuantity=_decimal(request.qty),
            orderType="MKT" if request.limit_price is None else "LMT",
            lmtPrice=_decimal(request.limit_price),
            account=self.account_id,
            whatIf=True,
        )
        state = await self.ib.whatIfOrderAsync(contract, probe)
        fee = _number(getattr(state, "commissionAndFees", None)) or 0.0
        multiplier = _number(contract.multiplier) or 1.0
        notional = preview.fillable_qty * preview.expected_avg_price * multiplier
        notes = [*preview.notes, "top of book only", "IBKR charges no gas"]
        margin = _signed(getattr(state, "initMarginChange", None))
        if margin is not None:
            notes.append(f"initial margin change {margin:,.2f}")
        if getattr(state, "warningText", ""):
            notes.append(str(state.warningText))
        return dataclasses.replace(
            preview, fee=fee, fee_rate=fee / notional if notional else 0.0, notes=tuple(notes)
        )

    async def history(self, symbol: str, timeframe: str, limit: int) -> list[NormalizedBar]:
        duration = timeframe_duration_ms(timeframe)
        if duration is None or timeframe not in _BAR_SIZES:
            return []
        contract = await self._contract(symbol)
        seconds = (limit + 1) * duration // 1000
        span = f"{seconds} S" if seconds <= 86_400 else f"{math.ceil(seconds / 86_400)} D"
        if seconds > 365 * 86_400:
            span = f"{math.ceil(seconds / (365 * 86_400))} Y"
        bars = await self.ib.reqHistoricalDataAsync(
            contract,
            endDateTime="",
            durationStr=span,
            barSizeSetting=_BAR_SIZES[timeframe],  # type: ignore[arg-type]
            whatToShow="MIDPOINT" if contract.secType == "CASH" else "TRADES",
            useRTH=False,
            formatDate=2,
        )
        now = self.clock()
        out = []
        for bar in bars:
            ts = _epoch_ms(bar.date)
            if ts + duration > now:
                continue  # still forming
            volume = max(_float(bar.volume), 0.0)
            average = _number(bar.average) or _float(bar.close)
            out.append(
                NormalizedBar.model_validate(
                    {
                        "symbol": symbol,
                        "venue": self.name,
                        "asset_class": self._asset_class(contract),
                        "timeframe": timeframe,
                        "ts_open": ts,
                        "open": _float(bar.open),
                        "high": _float(bar.high),
                        "low": _float(bar.low),
                        "close": _float(bar.close),
                        "volume": volume,
                        "quote_volume": volume * average,
                        "trades_count": max(int(bar.barCount), 0),
                    }
                )
            )
        return out[-limit:]


def _number(value: Any) -> float | None:
    """A usable positive number from IBKR, or ``None`` for unset, NaN and sentinel values."""
    if value is None or value == "":
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(number) or number <= 0 or number >= UNSET_DOUBLE or number >= 1e30:
        return None
    return number


def _float(value: Any) -> float:
    """IBKR's ``Decimal | None`` fields as a float (unset is 0)."""
    return _signed(value) or 0.0


def _signed(value: Any) -> float | None:
    """Like ``_number`` but keeps negative values (a margin change can be a release)."""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(number) or abs(number) >= 1e30:
        return None
    return number


def _decimal(value: float | None) -> Decimal | None:
    return None if value is None else Decimal(repr(value))


def _accepted(trade: Trade) -> bool:
    return trade.serverOrder is not None or bool(trade.orderStatus.permId)


def _error_of(trade: Trade) -> str:
    errors = [e for e in trade.log if e.errorCode]
    return errors[-1].message if errors else ""


def _same_terms(server: Order, sent: Order) -> bool:
    def close(a: Any, b: Any) -> bool:
        x, y = _number(a), _number(b)
        return x == y or (x is not None and y is not None and math.isclose(x, y, rel_tol=1e-9))

    return (
        close(server.totalQuantity, sent.totalQuantity)
        and close(server.lmtPrice, sent.lmtPrice)
        and close(server.auxPrice, sent.auxPrice)
    )


def _epoch_ms(value: datetime | date | int | str) -> int:
    if isinstance(value, datetime):
        stamp = value if value.tzinfo else value.replace(tzinfo=UTC)
        return int(stamp.timestamp() * 1000)
    if isinstance(value, date):
        return int(datetime(value.year, value.month, value.day, tzinfo=UTC).timestamp() * 1000)
    return int(value) * 1000
