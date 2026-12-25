"""What the engine needs from a venue, and the shared vocabulary for adapters.

A venue adapter turns the engine's three commands (place, cancel, amend) into venue calls and
turns everything the venue reports into :mod:`quantterminal_oms.domain` events, delivered to the
engine's sink. Rules every adapter follows:

* **Client ids are the identity.** Each order is sent with ``VenueOrder.client_id`` (or a
  deterministic encoding of it, e.g. a 128-bit hash on Hyperliquid) so a re-send after a timeout
  is deduplicated by the venue and :meth:`Venue.lookup` can find the order after a restart.
* **Transport failures raise** (:class:`VenueUnavailableError` or any other exception): the engine
  cannot know whether the request arrived, so it looks the order up before re-sending.
  **Definitive answers are events**: a venue that refuses an order returns ``OrderRejected``.
* **Events may repeat.** The response to a request and the venue's stream can both report the
  same acceptance or fill; the state machine and the store are idempotent for that.
* **No secrets in events, errors or logs.** Adapters that sign hold only delegated keys (see
  :mod:`quantterminal_oms.keys`).
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Literal

from quantterminal import NormalizedBar, PortfolioPosition

from ..domain import (
    Event,
    InstrumentSpec,
    OrderAccepted,
    OrderCancelled,
    OrderFilled,
    OrderRejected,
    OrderTriggered,
    Side,
    VenueCapabilities,
    VenueOrder,
)

Sink = Callable[[str, Event], Awaitable[None]]
"""``await sink(venue_name, event)``: how a venue delivers events to the engine."""


class VenueUnavailableError(Exception):
    """The request may or may not have reached the venue (timeout, disconnect, 5xx)."""


class VenueConfigError(Exception):
    """The adapter is missing something it needs (credentials, an unknown account or symbol)."""


@dataclass(frozen=True)
class OrderSnapshot:
    """What the venue knows about one of our orders, found by client id."""

    client_id: str
    venue_order_id: str
    status: Literal["OPEN", "FILLED", "CANCELLED", "REJECTED"]
    qty: float
    price: float | None
    trigger_price: float | None
    fills: tuple[OrderFilled, ...] = ()
    triggered: bool = False
    reason: str = ""

    def events(self, ts: int, known_status: str) -> list[Event]:
        """The events that bring an order last seen in ``known_status`` up to this snapshot.
        Fills are all included; the store drops the ones it already has."""
        out: list[Event] = []
        if known_status == "INTENT":
            out.append(
                OrderAccepted(ts=ts, client_id=self.client_id, venue_order_id=self.venue_order_id)
            )
        if self.triggered:
            out.append(OrderTriggered(ts=ts, client_id=self.client_id))
        out.extend(self.fills)
        if self.status == "CANCELLED":
            out.append(OrderCancelled(ts=ts, client_id=self.client_id, reason=self.reason))
        elif self.status == "REJECTED":
            out.append(OrderRejected(ts=ts, client_id=self.client_id, reason=self.reason))
        return out


@dataclass(frozen=True)
class PreviewRequest:
    account_id: str
    symbol: str
    side: Side
    qty: float
    limit_price: float | None = None
    """``None`` previews a market order."""


@dataclass(frozen=True)
class ExecutionPreview:
    """Expected cost of an order before it is sent.

    ``slippage_bps`` is measured from the mid price, in the trade's direction, so a positive
    number is always a cost. ``gas_*`` is the on-chain cost of the transaction(s) the order
    needs (zero for off-chain matching engines, which charge no gas per order).
    """

    venue: str
    symbol: str
    side: Side
    qty: float
    mid_price: float
    expected_avg_price: float
    worst_price: float
    slippage_bps: float
    fillable_qty: float
    fee_rate: float
    fee: float
    gas_units: int = 0
    gas_price: float = 0.0
    gas_fee: float = 0.0
    gas_asset: str = ""
    notes: tuple[str, ...] = field(default_factory=tuple)


@dataclass(frozen=True)
class BookLevel:
    price: float
    size: float


@dataclass(frozen=True)
class OrderBook:
    bids: tuple[BookLevel, ...]
    """Best (highest) first."""
    asks: tuple[BookLevel, ...]
    """Best (lowest) first."""
    ts: int = 0

    @property
    def mid(self) -> float:
        if not self.bids or not self.asks:
            raise ValueError("the book has an empty side")
        return (self.bids[0].price + self.asks[0].price) / 2


MAX_BOOK_AGE_MS = 5_000
"""How long a streamed book stands for the market. A quiet or lost stream leaves an older one."""


class BookCache:
    """The latest order book of each symbol, and when it came."""

    def __init__(self, clock: Callable[[], int]) -> None:
        self._clock = clock
        self._books: dict[str, tuple[int, OrderBook]] = {}

    def put(self, symbol: str, book: OrderBook) -> None:
        self._books[symbol] = (self._clock(), book)

    def latest(self, symbol: str) -> OrderBook | None:
        """The last book, however old: good for a mark, not for the price of an order."""
        kept = self._books.get(symbol)
        return kept[1] if kept is not None else None

    def fresh(self, symbol: str) -> OrderBook | None:
        kept = self._books.get(symbol)
        if kept is None or self._clock() - kept[0] >= MAX_BOOK_AGE_MS:
            return None
        return kept[1]

    def clear(self) -> None:
        self._books.clear()


def walk_book(
    book: OrderBook, side: Side, qty: float, limit_price: float | None = None
) -> tuple[float, float, float]:
    """Takes ``qty`` from the opposite side of ``book``, no further than ``limit_price``.

    Returns ``(filled_qty, average_price, worst_price)``; ``filled_qty`` is less than ``qty``
    when the book (or the limit) runs out. Raises ``ValueError`` if nothing can fill.
    """
    levels = book.asks if side == "BUY" else book.bids
    remaining, notional, worst = qty, 0.0, 0.0
    for level in levels:
        if limit_price is not None and (
            level.price > limit_price if side == "BUY" else level.price < limit_price
        ):
            break
        take = min(remaining, level.size)
        if take <= 0:
            continue
        notional += take * level.price
        remaining -= take
        worst = level.price
        if remaining <= 1e-12:
            remaining = 0.0
            break
    filled = qty - remaining
    if filled <= 0:
        raise ValueError(f"no liquidity for a {side} of {qty}")
    return filled, notional / filled, worst


def preview_from_book(
    venue: str, request: PreviewRequest, book: OrderBook, fee_rate: float
) -> ExecutionPreview:
    """Slippage and fee preview of an order against an order book snapshot."""
    mid = book.mid
    filled, avg, worst = walk_book(book, request.side, request.qty, request.limit_price)
    sign = 1 if request.side == "BUY" else -1
    notes: list[str] = []
    if filled < request.qty:
        notes.append(f"only {filled} of {request.qty} is available at or inside the limit")
    return ExecutionPreview(
        venue=venue,
        symbol=request.symbol,
        side=request.side,
        qty=request.qty,
        mid_price=mid,
        expected_avg_price=avg,
        worst_price=worst,
        slippage_bps=sign * (avg - mid) / mid * 10_000,
        fillable_qty=filled,
        fee_rate=fee_rate,
        fee=filled * avg * fee_rate,
        notes=tuple(notes),
    )


class EarlyFills[T]:
    """Fills reported before the venue's answer said which order id is ours. An account's stream
    also carries orders placed elsewhere, so only the latest ``limit`` order ids are kept."""

    def __init__(self, limit: int = 256) -> None:
        self._limit = limit
        self._fills: OrderedDict[str, list[T]] = OrderedDict()

    def keep(self, venue_order_id: str, fill: T) -> None:
        self._fills.setdefault(venue_order_id, []).append(fill)
        self._fills.move_to_end(venue_order_id)
        if len(self._fills) > self._limit:
            self._fills.popitem(last=False)

    def take(self, venue_order_id: str) -> list[T]:
        """The fills kept for an order that turned out to be ours (once)."""
        return self._fills.pop(venue_order_id, [])


class Venue(ABC):
    """One trading venue (and the accounts the adapter was configured with)."""

    name: str
    capabilities: VenueCapabilities
    simulated: bool = False
    """Fills are simulated (paper trading): the graduation lock does not apply."""

    def holds(self, account_id: str) -> bool:
        """Whether the adapter trades ``account_id``. The engine refuses orders and previews for
        any other account before it asks the venue anything."""
        return True

    def require_account(self, account_id: str) -> None:
        if not self.holds(account_id):
            raise VenueConfigError(f"{self.name} does not trade account {account_id}")

    @abstractmethod
    async def start(self, sink: Sink) -> None:
        """Connects streams; events go to ``sink`` from now on."""

    @abstractmethod
    async def stop(self) -> None:
        """Closes connections. Resting orders stay at the venue."""

    @abstractmethod
    async def instrument(self, symbol: str) -> InstrumentSpec:
        """Tick, lot and minimum size of ``symbol``."""

    @abstractmethod
    async def place(self, order: VenueOrder) -> list[Event]:
        """Sends a new order; returns what the response already says (accepted, rejected,
        filled)."""

    @abstractmethod
    async def cancel(self, order: VenueOrder) -> list[Event]:
        """Cancels the order with ``order.client_id``."""

    @abstractmethod
    async def amend(self, order: VenueOrder) -> list[Event]:
        """Changes price, trigger or quantity of a resting order to those of ``order``.
        Only called when ``capabilities.amend``."""

    @abstractmethod
    async def lookup(self, order: VenueOrder) -> OrderSnapshot | None:
        """The venue's view of the order with ``order.client_id``, or ``None`` if the venue has
        no record of it. Raises :class:`VenueUnavailableError` if the venue cannot be asked."""

    @abstractmethod
    async def subscribe(self, symbol: str) -> None:
        """Starts delivering ``PriceUpdate`` events for ``symbol``."""

    @abstractmethod
    async def positions(self, account_id: str) -> list[PortfolioPosition]:
        """Open positions of ``account_id``."""

    @abstractmethod
    async def preview(self, request: PreviewRequest) -> ExecutionPreview:
        """Expected slippage, fees and gas of an order, from the live book."""

    @abstractmethod
    async def history(self, symbol: str, timeframe: str, limit: int) -> list[NormalizedBar]:
        """The latest ``limit`` closed bars, oldest first (seeds ATR trailing). A venue
        without bar history returns an empty list and the ATR forms from live prices."""
