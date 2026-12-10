"""TWS behind ``ib_async``'s IB interface, as the IBKR adapter uses it.

Built from ib_async's own objects (Trade, OrderStatus, Fill, Execution, CommissionReport,
Ticker, ...) and eventkit events, and answering the way ib_async reports TWS's messages: a new
order is acknowledged with a permId on the next loop turn, a refused one ends Cancelled with
the error in its log, a refused modification leaves the order live with ``ValidationError``, a
refused cancel only logs the error, and each execution is followed by its commission report.
"""

# ruff: noqa: N802, N803 - the methods and arguments mirror ib_async's camelCase API
from __future__ import annotations

import asyncio
import copy
import dataclasses
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any

from eventkit import Event
from ib_async import (
    BarData,
    CommissionReport,
    Contract,
    ContractDetails,
    Execution,
    Fill,
    Order,
    OrderState,
    OrderStatus,
    PortfolioItem,
    Ticker,
    Trade,
    TradeLogEntry,
)

ACCOUNT = "DU1234567"
COMMISSION_PER_UNIT = 2.25
T0 = datetime(2025, 12, 6, 14, 0, tzinfo=UTC)


class FakeIB:
    def __init__(self) -> None:
        self.orderStatusEvent = Event("orderStatusEvent")
        self.openOrderEvent = Event("openOrderEvent")
        self.errorEvent = Event("errorEvent")
        self.execDetailsEvent = Event("execDetailsEvent")
        self.commissionReportEvent = Event("commissionReportEvent")
        self.pendingTickersEvent = Event("pendingTickersEvent")
        self.disconnectedEvent = Event("disconnectedEvent")
        self.connected = True
        self.connects = 0
        self.refuse_connects = 0
        self.now = T0
        self.last = 5_000.0
        self.multiplier = "50"
        self.next_order_id = 10
        self.next_perm = 900_000
        self.next_exec = 0
        self.orders: dict[int, Trade] = {}  # TWS's view, by orderId
        self.local: dict[int, Trade] = {}  # what ib_async has cached this session
        self.executions: list[Fill] = []
        self.position = 0.0
        self.avg_cost = 0.0
        self.tickers: list[Ticker] = []
        self.refuse_next: tuple[int, str] | None = None
        self.refuse_modify: tuple[int, str] | None = None
        self.refuse_cancel: tuple[int, str] | None = None
        self.silent = False
        self.withhold_commission = False
        self.placed: list[Order] = []

    # -- connection -----------------------------------------------------------------------------

    def isConnected(self) -> bool:
        return self.connected

    def disconnect(self) -> None:
        if self.connected:
            self.connected = False
            self.disconnectedEvent.emit()

    async def connect(self) -> None:
        """What the server passes as ``connect``: ``ib.connectAsync(host, port, clientId)``."""
        self.connects += 1
        if self.refuse_connects:
            self.refuse_connects -= 1
            raise ConnectionRefusedError("TWS is not listening")
        self.connected = True
        self.local = dict(self.orders)  # ib_async fetches open and completed orders on start

    def forget(self) -> None:
        """A fresh session: ib_async has not loaded any orders yet."""
        self.local = {}

    # -- plumbing -------------------------------------------------------------------------------

    def _later(self, fn: Any, *args: Any) -> None:
        asyncio.get_running_loop().call_soon(fn, *args)

    def _tick(self) -> datetime:
        self.now += timedelta(milliseconds=10)
        return self.now

    def _log(self, trade: Trade, message: str = "", code: int = 0) -> None:
        trade.log.append(TradeLogEntry(self._tick(), trade.orderStatus.status, message, code))

    def _status(self, trade: Trade, status: str) -> None:
        trade.orderStatus.status = status
        self.orderStatusEvent.emit(trade)
        trade.statusEvent.emit(trade)

    def _error(self, trade: Trade, code: int, message: str) -> None:
        self._log(trade, f"Error {code}, reqId {trade.order.orderId}: {message}", code)
        self.errorEvent.emit(trade.order.orderId, code, message, trade.contract)

    # -- orders ---------------------------------------------------------------------------------

    def trades(self) -> list[Trade]:
        return list(self.local.values())

    def placeOrder(self, contract: Contract, order: Order) -> Trade:
        self.placed.append(copy.copy(order))
        existing = self.local.get(order.orderId) if order.orderId else None
        if existing is not None:
            self._log(existing, "Modify")
            existing.modifyUnconfirmed = existing.serverOrder is not None
            if not self.silent:
                self._later(self._answer_modify, existing, dataclasses.replace(order))
            return existing
        order = dataclasses.replace(order, orderId=self.next_order_id, clientId=7)
        self.next_order_id += 1
        status = OrderStatus(orderId=order.orderId, status=OrderStatus.PendingSubmit)
        trade = Trade(contract, order, status, [], [TradeLogEntry(self._tick(), "PendingSubmit")])
        self.local[order.orderId] = trade
        self.orders[order.orderId] = trade
        if not self.silent:
            self._later(self._answer_new, trade)
        return trade

    def answer_all(self) -> None:
        """TWS answers what it held back while ``silent``."""
        self.silent = False
        for trade in self.orders.values():
            if trade.orderStatus.status == OrderStatus.PendingSubmit:
                self._answer_new(trade)

    def _answer_new(self, trade: Trade) -> None:
        if self.refuse_next is not None:
            (code, message), self.refuse_next = self.refuse_next, None
            trade.orderStatus.status = OrderStatus.Cancelled
            self._error(trade, code, message)
            self._status(trade, OrderStatus.Cancelled)
            return
        self.next_perm += 1
        trade.order.permId = self.next_perm
        trade.orderStatus.permId = self.next_perm
        trade.serverOrder = dataclasses.replace(trade.order)
        self.openOrderEvent.emit(trade)
        stop = trade.order.orderType in ("STP", "STP LMT")
        self._status(trade, OrderStatus.PreSubmitted if stop else OrderStatus.Submitted)
        if trade.order.orderType == "MKT":
            self._fill(trade, self.last)

    def _answer_modify(self, trade: Trade, order: Order) -> None:
        if self.refuse_modify is not None:
            (code, message), self.refuse_modify = self.refuse_modify, None
            trade.orderStatus.status = OrderStatus.ValidationError
            self._error(trade, code, message)
            self._status(trade, OrderStatus.ValidationError)
            return  # TWS keeps the old terms
        trade.order = order
        trade.serverOrder = dataclasses.replace(order)
        trade.modifyUnconfirmed = False
        self.openOrderEvent.emit(trade)
        self._status(trade, "PreSubmitted" if order.orderType.startswith("STP") else "Submitted")
        self._match(trade, self.last)

    def cancelOrder(self, order: Order) -> Trade | None:
        trade = self.local.get(order.orderId)
        if trade is None:
            return None
        self._later(self._answer_cancel, trade)
        return trade

    def _answer_cancel(self, trade: Trade) -> None:
        if self.refuse_cancel is not None or trade.isDone():
            code, message = self.refuse_cancel or (161, "Cancel attempted when order is filled")
            self.refuse_cancel = None
            self._error(trade, code, message)
            self.orderStatusEvent.emit(trade)
            return
        self._log(trade, "Cancelled by API")
        self._status(trade, OrderStatus.Cancelled)

    async def reqAllOpenOrdersAsync(self) -> list[Trade]:
        open_ = [t for t in self.orders.values() if not t.isDone()]
        for trade in open_:
            self.local[trade.order.orderId] = trade
        return open_

    async def reqCompletedOrdersAsync(self, apiOnly: bool) -> list[Trade]:
        return [t for t in self.orders.values() if t.isDone()]

    async def reqExecutionsAsync(self, execFilter: Any = None) -> list[Fill]:
        account = getattr(execFilter, "acctCode", "")
        return [f for f in self.executions if not account or f.execution.acctNumber == account]

    # -- matching -------------------------------------------------------------------------------

    def trade(self, price: float) -> None:
        """A print at ``price``: updates the quote, fills limits through it, fires stops."""
        self.last = price
        for ticker in self.tickers:
            ticker.last = price
            ticker.bid, ticker.ask = price - 0.25, price + 0.25
            ticker.bidSize, ticker.askSize = 12.0, 9.0
        if self.tickers:
            self.pendingTickersEvent.emit(set(self.tickers))
        for trade in list(self.orders.values()):
            self._match(trade, price)

    def _match(self, trade: Trade, price: float) -> None:
        o = trade.order
        if trade.isDone() or not o.permId or trade.orderStatus.status == "ValidationError":
            return
        buy = o.action == "BUY"
        if o.orderType in ("STP", "STP LMT"):
            aux = float(o.auxPrice or 0)
            if (price >= aux) if buy else (price <= aux):
                if o.orderType == "STP":
                    self._fill(trade, price)
                    return
                o.orderType = "LMT"  # a fired stop-limit works as a limit
        if o.orderType == "LMT":
            limit = float(o.lmtPrice or 0)
            if (price <= limit) if buy else (price >= limit):
                self._fill(trade, limit, maker=True)

    def _fill(self, trade: Trade, price: float, maker: bool = False) -> None:
        o = trade.order
        qty = float(o.totalQuantity or 0) - float(trade.orderStatus.filled or 0)
        signed = qty if o.action == "BUY" else -qty
        if self.position * signed >= 0:
            total = abs(self.position) + qty
            per_unit = price * float(self.multiplier)
            self.avg_cost = (self.avg_cost * abs(self.position) + per_unit * qty) / total
        self.position += signed
        if abs(self.position) < 1e-12:
            self.position, self.avg_cost = 0.0, 0.0
        self.next_exec += 1
        execution = Execution(
            execId=f"0000e1a7.{self.next_exec:08d}.01.01",
            time=self._tick(),
            acctNumber=ACCOUNT,
            side="BOT" if o.action == "BUY" else "SLD",
            shares=Decimal(repr(qty)),
            price=Decimal(repr(price)),
            permId=o.permId,
            clientId=7,
            orderId=o.orderId,
            orderRef=o.orderRef,
            lastLiquidity=1 if maker else 2,
        )
        fill = Fill(trade.contract, execution, CommissionReport(), execution.time)
        trade.fills.append(fill)
        trade.orderStatus.filled = o.totalQuantity
        trade.orderStatus.remaining = Decimal(0)
        self.execDetailsEvent.emit(trade, fill)
        report = CommissionReport(
            execId=execution.execId,
            commissionAndFees=Decimal(repr(COMMISSION_PER_UNIT * qty)),
            currency="USD",
        )
        reported = dataclasses.replace(fill, commissionReport=report)
        self.executions.append(reported)
        if not self.withhold_commission:
            self.commissionReportEvent.emit(trade, reported, report)
        self._status(trade, OrderStatus.Filled)

    # -- contracts and market data --------------------------------------------------------------

    async def qualifyContractsAsync(self, *contracts: Contract) -> list[Contract | None]:
        out: list[Contract | None] = []
        for contract in contracts:
            if contract.symbol == "NOPE":
                out.append(None)
                continue
            qualified = copy.copy(contract)
            qualified.conId = 495_512_000 + len(contract.symbol)
            qualified.multiplier = self.multiplier
            out.append(qualified)
        return out

    async def reqContractDetailsAsync(self, contract: Contract) -> list[ContractDetails]:
        return [
            ContractDetails(
                contract=contract,
                minTick=Decimal("0.25"),
                sizeIncrement=Decimal(1),
                minSize=Decimal(1),
            )
        ]

    def reqMktData(self, contract: Contract) -> Ticker:
        ticker = Ticker(
            contract=contract,
            bid=self.last - 0.25,
            ask=self.last + 0.25,
            bidSize=12.0,
            askSize=9.0,
            last=self.last,
        )
        self.tickers.append(ticker)
        return ticker

    async def whatIfOrderAsync(self, contract: Contract, order: Order) -> OrderState:
        qty = float(order.totalQuantity or 0)
        return OrderState(
            commissionAndFees=Decimal(repr(COMMISSION_PER_UNIT * qty)),
            initMarginChange=str(16_500.0 * qty),
        )

    def portfolio(self, account: str = "") -> list[PortfolioItem]:
        if not self.position or not self.tickers:
            return []
        contract = self.tickers[0].contract
        assert contract is not None
        mult = float(self.multiplier)
        value = self.position * self.last * mult
        return [
            PortfolioItem(
                contract=contract,
                position=Decimal(repr(self.position)),
                marketPrice=Decimal(repr(self.last)),
                marketValue=Decimal(repr(value)),
                averageCost=Decimal(repr(self.avg_cost)),
                unrealizedPNL=Decimal(repr(value - self.position * self.avg_cost)),
                realizedPNL=Decimal(0),
                account=ACCOUNT,
            )
        ]

    async def reqHistoricalDataAsync(
        self,
        contract: Contract,
        endDateTime: Any,
        durationStr: str,
        barSizeSetting: str,
        whatToShow: str,
        useRTH: bool,
        formatDate: int = 1,
    ) -> list[BarData]:
        self.history_request = (durationStr, barSizeSetting, whatToShow, formatDate)
        step = timedelta(minutes=1)
        end = self.now.replace(second=0, microsecond=0)
        bars = []
        for i in range(6, -1, -1):  # the last one is still forming
            start = end - i * step
            base = 5_000 + i
            bars.append(
                BarData(
                    date=start,
                    open=Decimal(base),
                    high=Decimal(base + 2),
                    low=Decimal(base - 2),
                    close=Decimal(base + 1),
                    volume=Decimal(100),
                    average=Decimal(base + 0.5),
                    barCount=40,
                )
            )
        return bars
