"""A local paper-trading venue with a realistic fill model.

It is fed real (or replayed) market data, :meth:`PaperVenue.on_book` and
:meth:`PaperVenue.on_trade`, and matches our orders against it the way an exchange would:

* **Latency.** Every request takes ``latency_ms`` to reach the matching engine; a market order
  executes against the book as it is *then*, not as it was when it was sent.
* **Market orders walk the book** level by level (one fill per level) and use up the liquidity
  they take until the next snapshot; depth beyond the snapshot costs ``depth_overflow_bps`` more
  than its last level. With no book, the last trade price plus
  ``no_book_slippage_bps`` is used; with no price at all the order is rejected.
* **Limit orders** that cross take liquidity (taker fee) and the rest rests (maker fee). A
  resting order joins the back of the queue: the visible size at its price is ahead of it, trades
  at its price consume that queue first, and visible-size drops shorten it. A trade *through*
  the price, or the opposite side of the book crossing it, fills it completely.
* **Stops** trigger on trades at or through the trigger, then execute as market (``STOP_MARKET``)
  or rest as limit (``STOP_LIMIT``) orders.
* **Two positions per market.** A long and a short stand side by side, as in the hedge mode of
  an exchange: an entry only ever opens or adds to the position of its own side, so a sell never
  closes a long, and the stops and targets of both keep working.
* **Reduce-only** orders close the position of the other side. They are refused with nothing to
  reduce and trimmed to the position when they execute.
* **Live prices.** A venue that follows a :class:`PriceSource` (``live = true``) knows every
  market of the source, streams the ones it needs, and lets a market order wait for the first
  book instead of refusing it.
* **Spot mode** (``spot=True``) behaves like a spot exchange: no native stops, no short selling,
  and resting sells reserve the balance they would deliver.

State (orders, positions, trade numbers) is written atomically to ``state_path`` after every
change, so a paper account survives restarts like a real one does.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import tempfile
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Literal, Protocol

from quantterminal import NormalizedBar, PortfolioPosition

from ..domain import (
    Event,
    InstrumentSpec,
    Liquidity,
    OrderAccepted,
    OrderCancelled,
    OrderFilled,
    OrderRejected,
    OrderTriggered,
    OrderType,
    PriceUpdate,
    Side,
    VenueCapabilities,
    VenueOrder,
)
from ..numeric import same
from .base import (
    BookLevel,
    ExecutionPreview,
    OrderBook,
    OrderSnapshot,
    PreviewRequest,
    Sink,
    Venue,
    VenueConfigError,
    preview_from_book,
)

EPS = 1e-12
MAX_VALUE = 1e18
"""The most an order that opens a position may be worth, in quote currency: far beyond any market,
and small enough that fees, averages and totals stay numbers."""
KEEP_ENDED_MS = 60 * 60_000
"""How long an ended order can still be looked up and recognised when it is sent again. It counts
from the end or, for one that ended before a restart, from that start: the engine asks about its
working orders as it starts and every ``audit_s`` after that."""
TOO_LARGE = "the order is too large"
log = logging.getLogger(__name__)

Clock = Callable[[], int]
PositionSide = Literal["LONG", "SHORT"]
HistorySource = Callable[[str, str, int], Awaitable[list[NormalizedBar]]]


@dataclass(frozen=True)
class PaperConfig:
    maker_fee: float = 0.0002
    taker_fee: float = 0.0005
    latency_ms: int = 50
    depth_overflow_bps: float = 10.0
    no_book_slippage_bps: float = 5.0
    leverage: float = 1.0
    spot: bool = False
    asset_class: Literal["CRYPTO", "EQUITY", "FX", "FUTURES", "OPTIONS"] = "CRYPTO"


@dataclass(frozen=True, slots=True)
class PaperTrade:
    """A trade somebody made on the market the venue copies."""

    price: float
    size: float
    aggressor: Side


class PriceSource(Protocol):
    """Where a paper venue gets live prices, instrument rules and history."""

    async def instrument(self, symbol: str) -> InstrumentSpec: ...

    def watch(self, venue: str, symbol: str) -> None: ...

    async def ready(self, venue: str, symbol: str) -> bool: ...

    async def history(self, symbol: str, timeframe: str, limit: int) -> list[NormalizedBar]: ...


@dataclass
class _Order:
    client_id: str
    venue_order_id: str
    account_id: str
    symbol: str
    side: Side
    type: OrderType
    qty: float
    price: float | None
    trigger_price: float | None
    reduce_only: bool
    status: Literal["PENDING", "OPEN", "FILLED", "CANCELLED", "REJECTED"] = "PENDING"
    """``PENDING`` until the request has crossed the latency to the matching engine."""
    filled: float = 0.0
    triggered: bool = False
    queue_ahead: float = 0.0
    reason: str = ""
    fills: list[dict[str, object]] = field(default_factory=list)

    @property
    def remaining(self) -> float:
        return max(self.qty - self.filled, 0.0)

    @property
    def live(self) -> bool:
        return self.status == "OPEN"

    @property
    def limit(self) -> float | None:
        """The price the order trades at or better once working, ``None`` for market."""
        if self.type == "LIMIT" or (self.type == "STOP_LIMIT" and self.triggered):
            return self.price
        return None


@dataclass
class _Position:
    qty: float = 0.0
    """Negative for a short."""
    avg: float = 0.0
    realized: float = 0.0
    fees: float = 0.0


class PaperVenue(Venue):
    simulated = True

    def __init__(
        self,
        instruments: dict[str, InstrumentSpec],
        *,
        name: str = "paper",
        config: PaperConfig | None = None,
        clock: Clock,
        state_path: str | Path | None = None,
        history_source: HistorySource | None = None,
    ) -> None:
        self.name = name
        self.config = config or PaperConfig()
        self.capabilities = VenueCapabilities(
            native_stop=not self.config.spot,
            native_stop_limit=not self.config.spot,
            amend=True,
            reduce_only=not self.config.spot,
            reserves_balance=self.config.spot,
        )
        self._instruments = dict(instruments)
        self._clock = clock
        self._state_path = Path(state_path) if state_path is not None else None
        self._history = history_source
        self._sink: Sink | None = None
        self._orders: dict[str, _Order] = {}
        self._ended: dict[str, int] = {}
        """Client id to the time an order was first seen to have ended."""
        self._positions: dict[tuple[str, str, PositionSide], _Position] = {}
        self._books: dict[str, OrderBook] = {}
        self._last: dict[str, float] = {}
        self._seq = 0
        self._tasks: set[asyncio.Task[None]] = set()
        self._subscribed: set[str] = set()
        self._source: PriceSource | None = None
        self._learned: dict[str, InstrumentSpec] = {}
        """Rules that came from the source, kept with the orders that were rounded to them."""
        self._load()

    def follow(self, source: PriceSource) -> None:
        """Takes live prices, and the markets the configuration does not list, from ``source``."""
        self._source = source

    def in_use(self) -> set[str]:
        """Symbols with a working order or an open position."""
        orders = {o.symbol for o in self._orders.values() if o.status in ("PENDING", "OPEN")}
        held = {symbol for (_, symbol, _), p in self._positions.items() if abs(p.qty) > EPS}
        return orders | held

    # -- lifecycle --------------------------------------------------------------------------------

    async def start(self, sink: Sink) -> None:
        self._sink = sink

    async def stop(self) -> None:
        for task in list(self._tasks):
            task.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks.clear()
        self._sink = None

    async def idle(self) -> None:
        """Waits until no request is still crossing the simulated latency."""
        while pending := [t for t in self._tasks if not t.done()]:
            # ``asyncio.wait`` always yields, so finished tasks' callbacks get to run; a gather
            # of already-finished tasks completes without yielding and would spin forever.
            await asyncio.wait(pending)

    async def instrument(self, symbol: str) -> InstrumentSpec:
        spec = self._instruments.get(symbol)
        if spec is None:
            if self._source is None:
                raise VenueConfigError(f"{self.name} does not list {symbol}")
            spec = await self._source.instrument(symbol)
            self._instruments[symbol] = self._learned[symbol] = spec
            self._save()
        return spec

    async def subscribe(self, symbol: str) -> None:
        await self.instrument(symbol)
        self._subscribed.add(symbol)
        if self._source is not None:
            self._source.watch(self.name, symbol)

    async def history(self, symbol: str, timeframe: str, limit: int) -> list[NormalizedBar]:
        if self._history is not None:
            return await self._history(symbol, timeframe, limit)
        if self._source is not None:
            return await self._source.history(symbol, timeframe, limit)
        return []

    # -- requests ---------------------------------------------------------------------------------

    async def place(self, order: VenueOrder) -> list[Event]:
        now = self._clock()
        existing = self._orders.get(order.client_id)
        if existing is not None:
            if existing.status == "REJECTED":
                return [OrderRejected(ts=now, client_id=existing.client_id, reason=existing.reason)]
            if (existing.qty, existing.price, existing.trigger_price, existing.side) == (
                order.qty,
                order.price,
                order.trigger_price,
                order.side,
            ):
                return [self._ack(existing, now)]  # a re-send: the venue deduplicates it
            return [OrderRejected(ts=now, client_id=order.client_id, reason="duplicate client id")]
        spec = await self.instrument(order.symbol)
        reason = self._refusal(order, spec)
        self._seq += 1
        o = _Order(
            client_id=order.client_id,
            venue_order_id=f"{self.name}-o{self._seq}",
            account_id=order.account_id,
            symbol=order.symbol,
            side=order.side,
            type=order.type,
            qty=order.qty,
            price=order.price,
            trigger_price=order.trigger_price,
            reduce_only=order.reduce_only,
        )
        self._orders[o.client_id] = o
        if reason is not None:
            o.status, o.reason = "REJECTED", reason
            self._save()
            return [OrderRejected(ts=now, client_id=o.client_id, reason=reason)]
        self._save()
        self._later(self._arrive(o.client_id))
        return [self._ack(o, now)]

    async def cancel(self, order: VenueOrder) -> list[Event]:
        o = self._orders.get(order.client_id)
        if o is None or o.status in ("FILLED", "CANCELLED", "REJECTED"):
            return []
        o.status, o.reason = "CANCELLED", "cancelled by request"
        self._save()
        return [OrderCancelled(ts=self._clock(), client_id=o.client_id, reason=o.reason)]

    async def amend(self, order: VenueOrder) -> list[Event]:
        o = self._orders.get(order.client_id)
        now = self._clock()
        if o is None or o.status in ("FILLED", "CANCELLED", "REJECTED"):
            return [OrderRejected(ts=now, client_id=order.client_id, reason="no such open order")]
        if order.qty < o.filled - EPS:
            return [OrderRejected(ts=now, client_id=o.client_id, reason="qty below filled")]
        price_changed = order.price != o.price or order.trigger_price != o.trigger_price
        o.qty, o.price, o.trigger_price = order.qty, order.price, order.trigger_price
        if price_changed and o.limit is not None:
            o.queue_ahead = self._visible(o.symbol, o.side, o.limit)  # back of the new queue
        events: list[Event] = []
        if o.remaining <= EPS:
            o.status, o.reason = "CANCELLED", "amended down to its filled quantity"
            events.append(OrderCancelled(ts=now, client_id=o.client_id, reason=o.reason))
        self._save()
        if o.live:
            events += self._match_book(o, now)
        return events

    async def lookup(self, order: VenueOrder) -> OrderSnapshot | None:
        o = self._orders.get(order.client_id)
        if o is None:
            return None
        status: Literal["OPEN", "FILLED", "CANCELLED", "REJECTED"] = (
            "OPEN" if o.status == "PENDING" else o.status
        )
        return OrderSnapshot(
            client_id=o.client_id,
            venue_order_id=o.venue_order_id,
            status=status,
            qty=o.qty,
            price=o.price,
            trigger_price=o.trigger_price,
            fills=tuple(OrderFilled.model_validate(f) for f in o.fills),
            triggered=o.triggered,
            reason=o.reason,
        )

    # -- account ----------------------------------------------------------------------------------

    async def positions(self, account_id: str) -> list[PortfolioPosition]:
        out = []
        for (account, symbol, side), p in sorted(self._positions.items(), key=lambda kv: kv[0]):
            if account != account_id or (abs(p.qty) <= EPS and p.realized == 0):
                continue
            mark = self._mark(symbol) or p.avg
            qty = 0.0 if abs(p.qty) <= EPS else p.qty
            out.append(
                PortfolioPosition(
                    position_id=f"{account}:{self.name}:{symbol}:{side.lower()}",
                    account_id=account,
                    venue=self.name,
                    asset_class=self.config.asset_class,
                    symbol=symbol,
                    net_qty=qty,
                    avg_entry=p.avg if qty else 0.0,
                    mark_price=mark,
                    unrealized_pnl=(mark - p.avg) * qty if qty else 0.0,
                    realized_pnl=p.realized - p.fees,
                    margin_used=abs(qty) * mark / self.config.leverage,
                    delta_exposure=qty * mark,
                    beta_benchmark=1.0,
                )
            )
        return out

    async def preview(self, request: PreviewRequest) -> ExecutionPreview:
        if self._source is not None:
            await self.instrument(request.symbol)
            await self._source.ready(self.name, request.symbol)
        book = self._books.get(request.symbol)
        if book is None or not book.bids or not book.asks:
            raise VenueConfigError(f"no order book for {request.symbol} yet")
        return preview_from_book(self.name, request, book, self.config.taker_fee)

    # -- market data ------------------------------------------------------------------------------

    async def on_book(self, symbol: str, book: OrderBook) -> None:
        """A new book snapshot: shortens queues, fills resting orders the book crossed."""
        self._books[symbol] = book
        events: list[Event] = []
        ts = book.ts or self._clock()
        for o in self._working(symbol):
            limit = o.limit
            if limit is None:
                continue
            o.queue_ahead = min(o.queue_ahead, self._visible(symbol, o.side, limit))
            opposite = book.asks if o.side == "BUY" else book.bids
            if opposite and _better_or_equal(o.side, opposite[0].price, limit):
                events += self._fill(o, o.remaining, limit, "MAKER", ts)
        if events:
            self._save()
        await self._emit(events)

    def drop_book(self, symbol: str) -> None:
        """The book is no longer current: market orders wait for the next one."""
        self._books.pop(symbol, None)

    async def on_trade(
        self, symbol: str, price: float, size: float, aggressor: Side, ts: int
    ) -> None:
        """A trade on the venue: consumes queues, fills through-trades, triggers stops."""
        await self.on_trades(symbol, [PaperTrade(price, size, aggressor)], ts)

    async def on_trades(self, symbol: str, trades: Sequence[PaperTrade], ts: int) -> None:
        """Trades that arrived together, in order. Each one is matched; the engine hears only
        the prices that can matter to it: every new high and low of the batch, and the last."""
        high = low = None
        for i, trade in enumerate(trades):
            told = high is None or low is None or trade.price > high or trade.price < low
            high = trade.price if high is None else max(high, trade.price)
            low = trade.price if low is None else min(low, trade.price)
            await self._match_trade(symbol, trade, ts, tell=told or i == len(trades) - 1)

    async def _match_trade(self, symbol: str, trade: PaperTrade, ts: int, *, tell: bool) -> None:
        price, aggressor = trade.price, trade.aggressor
        self._last[symbol] = price
        events: list[Event] = []
        if tell and symbol in self._subscribed:
            events.append(PriceUpdate(ts=ts, venue=self.name, symbol=symbol, price=price))
        prices = len(events)
        available = trade.size
        for o in self._working(symbol):
            if o.type in ("STOP_MARKET", "STOP_LIMIT") and not o.triggered:
                trigger = o.trigger_price
                assert trigger is not None
                if (price >= trigger) if o.side == "BUY" else (price <= trigger):
                    o.triggered = True
                    events.append(OrderTriggered(ts=ts, client_id=o.client_id))
                    if o.type == "STOP_MARKET":
                        self._later(self._execute_market(o.client_id))
                    else:
                        assert o.price is not None
                        o.queue_ahead = self._visible(symbol, o.side, o.price)
                        events += self._match_book(o, ts)
                continue
            limit = o.limit
            if limit is None:
                continue
            if _strictly_better(o.side, price, limit):
                events += self._fill(o, o.remaining, limit, "MAKER", ts)
            elif price == limit and aggressor != o.side and available > EPS:
                consumed = min(available, o.queue_ahead)
                o.queue_ahead -= consumed
                available -= consumed
                take = min(available, o.remaining)
                if take > EPS:
                    available -= take
                    events += self._fill(o, take, limit, "MAKER", ts)
        if len(events) > prices:
            self._save()
        await self._emit(events)

    # -- matching ---------------------------------------------------------------------------------

    def _refusal(self, order: VenueOrder, spec: InstrumentSpec) -> str | None:
        if order.qty < spec.smallest_qty - EPS:
            return f"qty {order.qty} below minimum {spec.smallest_qty}"
        if order.type in ("LIMIT", "STOP_LIMIT") and order.price is None:
            return "limit order without price"
        prices = (order.price, order.trigger_price, self._mark(order.symbol))
        if self._too_large(order, max((abs(p) for p in prices if p is not None), default=0.0)):
            return TOO_LARGE
        if order.type in ("STOP_MARKET", "STOP_LIMIT"):
            if self.config.spot:
                return "stop orders are not supported"
            if order.trigger_price is None:
                return "stop order without trigger"
            last = self._mark(order.symbol)
            if last is not None and (
                last >= order.trigger_price if order.side == "BUY" else last <= order.trigger_price
            ):
                return "stop would trigger immediately"
        position = self._position(
            order.account_id, order.symbol, self._holds(order.side, order.reduce_only)
        ).qty
        if order.reduce_only and abs(position) <= EPS:
            return "reduce-only: no position to reduce"
        if self.config.spot and order.side == "SELL":
            reserved = sum(
                o.remaining
                for o in self._orders.values()
                if o.symbol == order.symbol
                and o.account_id == order.account_id
                and o.side == "SELL"
                and o.status in ("PENDING", "OPEN")
            )
            if reserved + order.qty > position + EPS:
                return "insufficient balance"
        return None

    def _ack(self, o: _Order, ts: int) -> OrderAccepted:
        return OrderAccepted(ts=ts, client_id=o.client_id, venue_order_id=o.venue_order_id)

    async def _arrive(self, client_id: str) -> None:
        o = self._orders[client_id]
        if o.status != "PENDING":
            return  # cancelled while in flight
        o.status = "OPEN"
        now = self._clock()
        if o.type == "MARKET":
            await self._execute_market(client_id)
            return
        events: list[Event] = []
        if o.limit is not None:
            o.queue_ahead = self._visible(o.symbol, o.side, o.limit)
            events += self._match_book(o, now)
        self._save()
        await self._emit(events)

    async def _execute_market(self, client_id: str) -> None:
        o = self._orders[client_id]
        if not o.live:
            return
        waited = self._source is not None and o.symbol not in self._books
        if waited and self._source is not None:
            await self._source.ready(self.name, o.symbol)
            if not o.live:
                return  # cancelled while it waited for a price
        now = self._clock()
        events: list[Event] = []
        book = self._books.get(o.symbol)
        levels = book.asks if (book and o.side == "BUY") else (book.bids if book else ())
        if levels:
            events += self._walk(o, levels, now)
        else:
            last = None if waited else self._last.get(o.symbol)
            if last is None:
                o.status, o.reason = "REJECTED", "no live price" if waited else "no market data"
                events.append(OrderRejected(ts=now, client_id=o.client_id, reason=o.reason))
            else:
                bps = self.config.no_book_slippage_bps
                events += self._fill(o, o.remaining, _slip(o.side, last, bps), "TAKER", now)
        self._save()
        await self._emit(events)

    def _match_book(self, o: _Order, ts: int) -> list[Event]:
        """Takes liquidity a limit order crosses on arrival or after an amendment."""
        book = self._books.get(o.symbol)
        limit = o.limit
        if book is None or limit is None:
            return []
        levels = book.asks if o.side == "BUY" else book.bids
        crossing = tuple(lv for lv in levels if _better_or_equal(o.side, lv.price, limit))
        if not crossing:
            return []
        events = self._walk(o, crossing, ts, overflow=False)
        if o.live:
            o.queue_ahead = 0.0  # what is left rests at the front: the crossed level is gone
        return events

    def _walk(
        self, o: _Order, levels: tuple[BookLevel, ...], ts: int, *, overflow: bool = True
    ) -> list[Event]:
        events: list[Event] = []
        taken: dict[float, float] = {}
        for level in levels:
            if o.remaining <= EPS or not o.live:
                break
            take = min(o.remaining, level.size)
            if take > EPS:
                filled = self._fill(o, take, level.price, "TAKER", ts)
                taken[level.price] = sum(e.qty for e in filled if isinstance(e, OrderFilled))
                events += filled
        self._consume(o.symbol, o.side, taken)
        if overflow and o.live and o.remaining > EPS:
            worst = levels[-1].price
            price = _slip(o.side, worst, self.config.depth_overflow_bps)
            events += self._fill(o, o.remaining, price, "TAKER", ts)
        return events

    def _consume(self, symbol: str, side: Side, taken: dict[float, float]) -> None:
        """Removes what we took from the book until the next snapshot replaces it."""
        book = self._books.get(symbol)
        if book is None or not taken:
            return
        levels = book.asks if side == "BUY" else book.bids
        left = tuple(
            BookLevel(lv.price, lv.size - taken.get(lv.price, 0.0))
            for lv in levels
            if lv.size - taken.get(lv.price, 0.0) > EPS
        )
        if side == "BUY":
            self._books[symbol] = OrderBook(bids=book.bids, asks=left, ts=book.ts)
        else:
            self._books[symbol] = OrderBook(bids=left, asks=book.asks, ts=book.ts)

    def _fill(
        self, o: _Order, qty: float, price: float, liquidity: Liquidity, ts: int
    ) -> list[Event]:
        if self._too_large(o, price):
            o.status, o.reason = "CANCELLED", TOO_LARGE
            return [OrderCancelled(ts=ts, client_id=o.client_id, reason=o.reason)]
        position = self._position(o.account_id, o.symbol, self._holds(o.side, o.reduce_only))
        if o.reduce_only:
            closable = abs(position.qty)
            if closable <= EPS:
                o.status, o.reason = "CANCELLED", "reduce-only: no position left to reduce"
                return [OrderCancelled(ts=ts, client_id=o.client_id, reason=o.reason)]
            qty = min(qty, closable)
        spec = self._instruments[o.symbol]
        if qty <= EPS:
            return []
        fee = (
            qty * price * (self.config.maker_fee if liquidity == "MAKER" else self.config.taker_fee)
        )
        self._seq += 1
        fill = OrderFilled(
            ts=ts,
            client_id=o.client_id,
            trade_id=f"{self.name}-t{self._seq}",
            qty=qty,
            price=price,
            fee=fee,
            liquidity=liquidity,
        )
        o.fills.append(fill.model_dump())
        o.filled += qty
        if o.remaining <= EPS or same(o.filled, o.qty, spec.lot_size):
            o.status = "FILLED"
        _book_fill(position, 1 if o.side == "BUY" else -1, qty, price, fee)
        events: list[Event] = [fill]
        if o.reduce_only and o.live and abs(position.qty) <= EPS:
            o.status, o.reason = "CANCELLED", "reduce-only: position closed"
            events.append(OrderCancelled(ts=ts, client_id=o.client_id, reason=o.reason))
        return events

    # -- helpers ----------------------------------------------------------------------------------

    def _working(self, symbol: str) -> list[_Order]:
        return [o for o in self._orders.values() if o.symbol == symbol and o.live]

    def _holds(self, side: Side, reduce_only: bool) -> PositionSide:
        """The position an order opens, adds to or closes. A spot account only ever owns coins."""
        return "LONG" if self.config.spot or (side == "BUY") != reduce_only else "SHORT"

    def _too_large(self, order: VenueOrder | _Order, price: float) -> bool:
        """Whether an order that opens or adds to a position is worth more than ``MAX_VALUE``. One
        that closes is bounded by its position, and has to go through whatever the price."""
        closes = order.reduce_only or (self.config.spot and order.side == "SELL")
        return not closes and not order.qty * abs(price) <= MAX_VALUE

    def _position(self, account_id: str, symbol: str, side: PositionSide) -> _Position:
        return self._positions.setdefault((account_id, symbol, side), _Position())

    def _visible(self, symbol: str, side: Side, price: float) -> float:
        book = self._books.get(symbol)
        if book is None:
            return 0.0
        levels = book.bids if side == "BUY" else book.asks
        return sum(level.size for level in levels if level.price == price)

    def _mark(self, symbol: str) -> float | None:
        last = self._last.get(symbol)
        if last is not None:
            return last
        book = self._books.get(symbol)
        if book is not None and book.bids and book.asks:
            return book.mid
        return None

    def _later(self, work: Awaitable[None]) -> None:
        async def run() -> None:
            if self.config.latency_ms:
                await asyncio.sleep(self.config.latency_ms / 1000)
            await work

        task = asyncio.get_running_loop().create_task(run())
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _emit(self, events: list[Event]) -> None:
        if self._sink is None:
            return
        for event in events:
            try:
                await self._sink(self.name, event)
            except Exception:  # the other orders still need theirs; the engine looks this one up
                log.exception("%s: %s was not taken in", self.name, event.kind)

    # -- persistence ------------------------------------------------------------------------------

    def _forget_ended(self) -> None:
        now = self._clock()
        for client_id, o in list(self._orders.items()):
            if o.status in ("PENDING", "OPEN"):
                continue
            if now - self._ended.setdefault(client_id, now) > KEEP_ENDED_MS:
                del self._orders[client_id], self._ended[client_id]

    def _save(self) -> None:
        self._forget_ended()
        if self._state_path is None:
            return
        state = {
            "seq": self._seq,
            "orders": [asdict(o) for o in self._orders.values()],
            "positions": [
                {"account_id": a, "symbol": s, "side": side, **asdict(p)}
                for (a, s, side), p in self._positions.items()
            ],
            "last": self._last,
            "instruments": [spec.model_dump() for spec in self._learned.values()],
        }
        directory = self._state_path.parent
        fd, tmp = tempfile.mkstemp(dir=directory, prefix=".paper-", suffix=".json")
        with os.fdopen(fd, "w") as out:
            json.dump(state, out, separators=(",", ":"))
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp, self._state_path)

    def _load(self) -> None:
        if self._state_path is None or not self._state_path.exists():
            return
        state = json.loads(self._state_path.read_text())
        self._seq = int(state["seq"])
        for raw in state["orders"]:
            o = _Order(**raw)
            if o.status == "PENDING":
                o.status = "OPEN"  # it had reached the venue's books when the process stopped
            self._orders[o.client_id] = o
        if all("side" in raw for raw in state["positions"]):
            for raw in state["positions"]:
                key = (raw.pop("account_id"), raw.pop("symbol"), raw.pop("side"))
                self._positions[key] = _Position(**raw)
        else:
            self._separate_sides()
        self._last = {str(k): float(v) for k, v in state["last"].items()}
        for raw in state.get("instruments", []):
            spec = InstrumentSpec.model_validate(raw)
            self._learned[spec.symbol] = spec
            self._instruments.setdefault(spec.symbol, spec)

    def _separate_sides(self) -> None:
        """Works the positions out again from the fills, for a file from when a long and a short
        in one market were set off against each other."""
        fills = [(o, OrderFilled.model_validate(f)) for o in self._orders.values() for f in o.fills]
        for o, f in sorted(fills, key=lambda of: int(of[1].trade_id.rpartition("-t")[2])):
            position = self._position(o.account_id, o.symbol, self._holds(o.side, o.reduce_only))
            _book_fill(position, 1 if o.side == "BUY" else -1, f.qty, f.price, f.fee)


def _book_fill(p: _Position, sign: int, qty: float, price: float, fee: float) -> None:
    """Average-cost position accounting: realizes PnL on the part that closes. An order that
    closes is never larger than the position, so a position never changes its side."""
    signed = sign * qty
    p.fees += fee
    if p.qty == 0 or (p.qty > 0) == (signed > 0):
        total = p.qty + signed
        p.avg = (p.avg * abs(p.qty) + price * qty) / abs(total)
        p.qty = total
        return
    closing = min(qty, abs(p.qty))
    p.realized += closing * (price - p.avg) * (1 if p.qty > 0 else -1)
    p.qty += signed
    if abs(p.qty) <= EPS:
        p.qty, p.avg = 0.0, 0.0


def _slip(side: Side, price: float, bps: float) -> float:
    return price * (1 + bps / 10_000) if side == "BUY" else price * (1 - bps / 10_000)


def _better_or_equal(side: Side, price: float, limit: float) -> bool:
    """Whether trading at ``price`` is allowed by a ``side`` order limited at ``limit``."""
    return price <= limit if side == "BUY" else price >= limit


def _strictly_better(side: Side, price: float, limit: float) -> bool:
    return price < limit if side == "BUY" else price > limit
