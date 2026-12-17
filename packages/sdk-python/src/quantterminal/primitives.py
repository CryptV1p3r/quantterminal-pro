"""The five canonical data primitives as strict pydantic models.

Field names, optionality and enumerations mirror the TypeScript interfaces in SPEC.md. Models
are strict (no type coercion: ``"1"`` is not a float), reject unknown keys, and are frozen.
Decoding problems raise ``pydantic.ValidationError``; rule violations are reported by
``.issues()`` so a malformed payload and an inconsistent one are never confused.
"""

from __future__ import annotations

import math
import re
from abc import abstractmethod
from enum import Enum
from typing import Annotated, Any, Literal

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, PlainSerializer

from .validation import Checker, Issue, IssueCode

INT64_MIN = -(2**63)
INT64_MAX = 2**63 - 1

AssetClass = Literal["CRYPTO", "EQUITY", "FX", "FUTURES", "OPTIONS"]
Side = Literal["BUY", "SELL"]
Direction = Literal["LONG", "SHORT"]
EntryType = Literal["MARKET", "LIMIT", "STOP_LIMIT"]
LegStatus = Literal["PENDING", "TRIGGERED", "FILLED", "CANCELLED"]
StopTriggerType = Literal["MARKET", "LIMIT"]
TrailType = Literal["PERCENT", "ABSOLUTE"]
BracketState = Literal[
    "IDLE", "ENTRY_SUBMITTED", "ENTRY_FILLED", "BRACKETS_ACTIVE", "CLOSED", "REJECTED"
]

Int64 = Annotated[int, Field(ge=INT64_MIN, le=INT64_MAX)]
"""Strict signed 64-bit integer (epoch milliseconds, counts)."""

_DECIMAL = re.compile(r"-?[0-9]+")


def _parse_decimal_int64(value: Any) -> Any:
    if isinstance(value, str):
        if _DECIMAL.fullmatch(value) is None:
            raise ValueError(f"{value!r} is not a decimal int64 string")
        return int(value)
    return value


EpochNanos = Annotated[
    int,
    BeforeValidator(_parse_decimal_int64),
    Field(ge=INT64_MIN, le=INT64_MAX),
    PlainSerializer(str, return_type=str, when_used="json"),
]
"""Epoch nanoseconds. JSON form is a decimal string because values exceed 2**53."""

_TIMEFRAME = re.compile(r"[1-9][0-9]*[smhdwM]")
_SHA256_HEX = re.compile(r"[0-9a-f]{64}")
FRACTION_SUM_TOLERANCE = 1e-9
_PRE_FILL: frozenset[str] = frozenset({"IDLE", "ENTRY_SUBMITTED", "REJECTED"})
_ALLOWED_LEG_STATUS: dict[str, frozenset[str]] = {
    "IDLE": frozenset({"PENDING"}),
    "ENTRY_SUBMITTED": frozenset({"PENDING"}),
    "REJECTED": frozenset({"PENDING", "CANCELLED"}),
    "CLOSED": frozenset({"FILLED", "CANCELLED"}),
    "ENTRY_FILLED": frozenset({"PENDING", "TRIGGERED", "FILLED", "CANCELLED"}),
    "BRACKETS_ACTIVE": frozenset({"PENDING", "TRIGGERED", "FILLED", "CANCELLED"}),
}


def is_valid_timeframe(text: str) -> bool:
    """True for ``^[1-9][0-9]*(s|m|h|d|w|M)$`` whose count fits in an unsigned 32-bit int."""
    return _TIMEFRAME.fullmatch(text) is not None and int(text[:-1]) <= 0xFFFF_FFFF


_TIMEFRAME_UNIT_MS = {"s": 1_000, "m": 60_000, "h": 3_600_000, "d": 86_400_000, "w": 604_800_000}


def timeframe_duration_ms(text: str) -> int | None:
    """Fixed duration of a timeframe in milliseconds; ``None`` for months or invalid input."""
    if not is_valid_timeframe(text) or text[-1] == "M":
        return None
    return int(text[:-1]) * _TIMEFRAME_UNIT_MS[text[-1]]


class _Primitive(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", frozen=True)

    @abstractmethod
    def issues(self) -> list[Issue]:
        """Every rule the value breaks; empty when valid."""

    def is_valid(self) -> bool:
        return not self.issues()


class NormalizedBar(_Primitive):
    """One OHLCV bar; ``ts_open`` is the bar open in epoch milliseconds (UTC)."""

    symbol: str
    venue: str
    asset_class: AssetClass
    timeframe: str
    ts_open: Int64
    open: float
    high: float
    low: float
    close: float
    volume: float
    quote_volume: float
    trades_count: Int64
    funding_rate: float | None = None
    open_interest: float | None = None

    def issues(self) -> list[Issue]:
        c = Checker()
        c.symbol("symbol", self.symbol)
        c.venue("venue", self.venue)
        if not is_valid_timeframe(self.timeframe):
            c.push(IssueCode.INVALID_TIMEFRAME, "timeframe")
        c.timestamp("ts_open", self.ts_open)
        o = c.finite("open", self.open)
        h = c.finite("high", self.high)
        lo = c.finite("low", self.low)
        cl = c.finite("close", self.close)
        c.non_negative("volume", self.volume)
        c.non_negative("quote_volume", self.quote_volume)
        if self.trades_count < 0:
            c.push(IssueCode.NEGATIVE, "trades_count")
        if self.funding_rate is not None:
            c.finite("funding_rate", self.funding_rate)
        if self.open_interest is not None:
            c.non_negative("open_interest", self.open_interest)
        if o and cl and h and self.high < max(self.open, self.close):
            c.push(IssueCode.HIGH_BELOW_BODY, "high")
        if o and cl and lo and self.low > min(self.open, self.close):
            c.push(IssueCode.LOW_ABOVE_BODY, "low")
        return c.issues


class Level2Delta(BaseModel):
    """Change in resting depth observed alongside a trade."""

    model_config = ConfigDict(strict=True, extra="forbid", frozen=True)

    bid_depth_change: float
    ask_depth_change: float


class NormalizedTick(_Primitive):
    """One aggressor-classified trade print; ``ts_ns`` is epoch nanoseconds."""

    symbol: str
    venue: str
    ts_ns: EpochNanos
    price: float
    size: float
    aggressor_side: Side
    trade_id: str
    level2_delta: Level2Delta | None = None

    def issues(self) -> list[Issue]:
        c = Checker()
        c.symbol("symbol", self.symbol)
        c.venue("venue", self.venue)
        c.timestamp("ts_ns", self.ts_ns)
        c.finite("price", self.price)
        c.positive("size", self.size)
        c.non_empty("trade_id", self.trade_id)
        if self.level2_delta is not None:
            c.finite("level2_delta.bid_depth_change", self.level2_delta.bid_depth_change)
            c.finite("level2_delta.ask_depth_change", self.level2_delta.ask_depth_change)
        return c.issues


class TakeProfitLeg(BaseModel):
    """One take-profit leg; ``qty_fraction`` of the bracket quantity, in ``(0, 1]``."""

    model_config = ConfigDict(strict=True, extra="forbid", frozen=True)

    leg_id: str
    target_price: float
    qty_fraction: float
    status: LegStatus


class TrailingConfig(BaseModel):
    """Trailing stop behaviour; ``PERCENT`` values are percentage points."""

    model_config = ConfigDict(strict=True, extra="forbid", frozen=True)

    trail_type: TrailType
    trail_value: float
    activation_price: float | None = None


class StopLossLeg(BaseModel):
    """The protective stop of a bracket."""

    model_config = ConfigDict(strict=True, extra="forbid", frozen=True)

    stop_price: float
    trigger_type: StopTriggerType
    trailing_config: TrailingConfig | None = None
    status: LegStatus


class BracketOrder(_Primitive):
    """Entry order with OCO take-profit legs and a stop, managed server-side."""

    order_id: str
    parent_id: str | None = None
    oco_group_id: str
    account_id: str
    venue: str
    symbol: str
    side: Side
    entry_type: EntryType
    entry_price: float
    qty: float
    take_profit_legs: list[TakeProfitLeg]
    stop_loss_leg: StopLossLeg
    state_machine_status: BracketState
    gas_estimate: float | None = None
    created_at: Int64

    def issues(self) -> list[Issue]:
        c = Checker()
        c.non_empty("order_id", self.order_id)
        if (
            self.parent_id is not None
            and c.non_empty("parent_id", self.parent_id)
            and self.parent_id == self.order_id
        ):
            c.push(IssueCode.SELF_PARENT, "parent_id")
        c.non_empty("oco_group_id", self.oco_group_id)
        c.non_empty("account_id", self.account_id)
        c.venue("venue", self.venue)
        c.symbol("symbol", self.symbol)
        entry = c.finite("entry_price", self.entry_price)
        c.positive("qty", self.qty)
        if self.gas_estimate is not None:
            c.non_negative("gas_estimate", self.gas_estimate)
        c.timestamp("created_at", self.created_at)

        sign = 1.0 if self.side == "BUY" else -1.0
        state = self.state_machine_status
        allowed = _ALLOWED_LEG_STATUS[state]
        seen: set[str] = set()
        fraction_sum = 0.0
        fractions_finite = True
        for i, leg in enumerate(self.take_profit_legs):
            path = f"take_profit_legs[{i}]"
            if c.non_empty(f"{path}.leg_id", leg.leg_id):
                if leg.leg_id in seen:
                    c.push(IssueCode.DUPLICATE_LEG_ID, f"{path}.leg_id")
                seen.add(leg.leg_id)
            if (
                c.finite(f"{path}.target_price", leg.target_price)
                and entry
                and not sign * (leg.target_price - self.entry_price) > 0
            ):
                c.push(IssueCode.TARGET_WRONG_SIDE, f"{path}.target_price")
            if c.finite(f"{path}.qty_fraction", leg.qty_fraction):
                if not 0 < leg.qty_fraction <= 1:
                    c.push(IssueCode.FRACTION_OUT_OF_RANGE, f"{path}.qty_fraction")
                fraction_sum += leg.qty_fraction
            else:
                fractions_finite = False
            if leg.status not in allowed:
                c.push(IssueCode.LEG_STATUS_INCONSISTENT, f"{path}.status")
        if fractions_finite and fraction_sum > 1 + FRACTION_SUM_TOLERANCE:
            c.push(IssueCode.FRACTIONS_EXCEED_ONE, "take_profit_legs")

        stop = self.stop_loss_leg
        if (
            c.finite("stop_loss_leg.stop_price", stop.stop_price)
            and entry
            and state in _PRE_FILL
            and sign * (self.entry_price - stop.stop_price) <= 0
        ):
            c.push(IssueCode.STOP_WRONG_SIDE, "stop_loss_leg.stop_price")
        trail = stop.trailing_config
        if trail is not None:
            value_path = "stop_loss_leg.trailing_config.trail_value"
            if (
                c.positive(value_path, trail.trail_value)
                and trail.trail_type == "PERCENT"
                and trail.trail_value >= 100
            ):
                c.push(IssueCode.TRAIL_PERCENT_OUT_OF_RANGE, value_path)
            if trail.activation_price is not None:
                path = "stop_loss_leg.trailing_config.activation_price"
                if (
                    c.finite(path, trail.activation_price)
                    and entry
                    and sign * (trail.activation_price - self.entry_price) < 0
                ):
                    c.push(IssueCode.ACTIVATION_WRONG_SIDE, path)
        if stop.status not in allowed:
            c.push(IssueCode.LEG_STATUS_INCONSISTENT, "stop_loss_leg.status")
        return c.issues

    def take_profit_quantities(self) -> list[float]:
        """Quantity closed by each take-profit leg, in leg order."""
        return [leg.qty_fraction * self.qty for leg in self.take_profit_legs]

    def runner_qty(self) -> float:
        """Quantity not covered by any take-profit leg."""
        covered = sum(leg.qty_fraction for leg in self.take_profit_legs)
        return max(self.qty * (1 - covered), 0.0)


class PortfolioPosition(_Primitive):
    """Current state of one position in one account."""

    position_id: str
    account_id: str
    venue: str
    asset_class: AssetClass
    symbol: str
    net_qty: float
    avg_entry: float
    mark_price: float
    unrealized_pnl: float
    realized_pnl: float
    margin_used: float
    delta_exposure: float
    beta_benchmark: float

    def issues(self) -> list[Issue]:
        c = Checker()
        c.non_empty("position_id", self.position_id)
        c.non_empty("account_id", self.account_id)
        c.venue("venue", self.venue)
        c.symbol("symbol", self.symbol)
        qty = c.finite("net_qty", self.net_qty)
        c.finite("avg_entry", self.avg_entry)
        c.finite("mark_price", self.mark_price)
        upnl = c.finite("unrealized_pnl", self.unrealized_pnl)
        c.finite("realized_pnl", self.realized_pnl)
        c.non_negative("margin_used", self.margin_used)
        c.finite("delta_exposure", self.delta_exposure)
        c.finite("beta_benchmark", self.beta_benchmark)
        if qty and upnl and self.net_qty == 0 and self.unrealized_pnl != 0:
            c.push(IssueCode.FLAT_WITH_UNREALIZED_PNL, "unrealized_pnl")
        return c.issues


class VerifiedSignal(_Primitive):
    """A published trade idea tied to the hash of the strategy that produced it."""

    signal_id: str
    author_id: str
    strategy_hash: str
    symbol: str
    direction: Direction
    entry_ts: Int64
    entry_price: float
    stop_price: float
    target_price: float
    linked_execution_id: str | None = None
    resolution_ts: Int64 | None = None
    realized_r_multiple: float | None = None
    sharpe_contribution: float | None = None
    reputation_score: float

    def issues(self) -> list[Issue]:
        c = Checker()
        c.non_empty("signal_id", self.signal_id)
        c.non_empty("author_id", self.author_id)
        if _SHA256_HEX.fullmatch(self.strategy_hash) is None:
            c.push(IssueCode.INVALID_STRATEGY_HASH, "strategy_hash")
        c.symbol("symbol", self.symbol)
        if self.linked_execution_id is not None:
            c.non_empty("linked_execution_id", self.linked_execution_id)
        c.timestamp("entry_ts", self.entry_ts)
        entry = c.finite("entry_price", self.entry_price)
        stop = c.finite("stop_price", self.stop_price)
        target = c.finite("target_price", self.target_price)
        c.finite("reputation_score", self.reputation_score)
        if self.realized_r_multiple is not None:
            c.finite("realized_r_multiple", self.realized_r_multiple)
        if self.sharpe_contribution is not None:
            c.finite("sharpe_contribution", self.sharpe_contribution)
        if self.direction == "LONG":
            stop_ok = self.stop_price < self.entry_price
            target_ok = self.target_price > self.entry_price
        else:
            stop_ok = self.stop_price > self.entry_price
            target_ok = self.target_price < self.entry_price
        if entry and stop and not stop_ok:
            c.push(IssueCode.STOP_WRONG_SIDE, "stop_price")
        if entry and target and not target_ok:
            c.push(IssueCode.TARGET_WRONG_SIDE, "target_price")
        if self.resolution_ts is not None:
            c.timestamp("resolution_ts", self.resolution_ts)
            if self.resolution_ts < self.entry_ts:
                c.push(IssueCode.RESOLUTION_BEFORE_ENTRY, "resolution_ts")
        elif self.realized_r_multiple is not None:
            c.push(IssueCode.UNRESOLVED_R_MULTIPLE, "realized_r_multiple")
        return c.issues

    def r_multiple_at(self, exit_price: float) -> float | None:
        """Outcome of an exit at ``exit_price`` in units of initial risk ``|entry - stop|``."""
        risk = abs(self.entry_price - self.stop_price)
        if not risk > 0:
            return None
        sign = 1.0 if self.direction == "LONG" else -1.0
        r = sign * (exit_price - self.entry_price) / risk
        return r if math.isfinite(r) else None


Primitive = NormalizedBar | NormalizedTick | BracketOrder | PortfolioPosition | VerifiedSignal


class PrimitiveKind(Enum):
    """Names one of the five primitives and links its model and table."""

    BAR = ("NormalizedBar", "normalized_bars")
    TICK = ("NormalizedTick", "normalized_ticks")
    BRACKET_ORDER = ("BracketOrder", "bracket_orders")
    PORTFOLIO_POSITION = ("PortfolioPosition", "portfolio_positions")
    VERIFIED_SIGNAL = ("VerifiedSignal", "verified_signals")

    @property
    def type_name(self) -> str:
        return self.value[0]

    @property
    def table_name(self) -> str:
        return self.value[1]

    @property
    def model(self) -> type[Primitive]:
        return _MODELS[self.type_name]

    @classmethod
    def parse(cls, name: str | PrimitiveKind) -> PrimitiveKind:
        """Accepts a kind, a type name (``NormalizedBar``) or a table name (``normalized_bars``)."""
        if isinstance(name, PrimitiveKind):
            return name
        for kind in cls:
            if name in kind.value:
                return kind
        raise ValueError(f"unknown primitive {name!r}")

    @classmethod
    def of(cls, value: Primitive) -> PrimitiveKind:
        return cls.parse(type(value).__name__)


_MODELS: dict[str, type[Primitive]] = {
    "NormalizedBar": NormalizedBar,
    "NormalizedTick": NormalizedTick,
    "BracketOrder": BracketOrder,
    "PortfolioPosition": PortfolioPosition,
    "VerifiedSignal": VerifiedSignal,
}


def decode(kind: str | PrimitiveKind, data: Any) -> Primitive:
    """Decodes a JSON-compatible object (``json.loads`` output) as the named primitive."""
    return PrimitiveKind.parse(kind).model.model_validate(data)
