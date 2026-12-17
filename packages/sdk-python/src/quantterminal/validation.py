"""Issue codes and the rule checker shared by every primitive.

The rule set is specified in ``schemas/README.md`` and pinned by the conformance fixtures in
``schemas/conformance``, which the Rust and TypeScript implementations run as well.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from enum import StrEnum


class IssueCode(StrEnum):
    """Machine-readable reason a primitive is invalid."""

    EMPTY_STRING = "EMPTY_STRING"
    SYMBOL_WHITESPACE = "SYMBOL_WHITESPACE"
    INVALID_VENUE = "INVALID_VENUE"
    NOT_FINITE = "NOT_FINITE"
    NEGATIVE_TIMESTAMP = "NEGATIVE_TIMESTAMP"
    NEGATIVE = "NEGATIVE"
    NOT_POSITIVE = "NOT_POSITIVE"
    INVALID_TIMEFRAME = "INVALID_TIMEFRAME"
    HIGH_BELOW_BODY = "HIGH_BELOW_BODY"
    LOW_ABOVE_BODY = "LOW_ABOVE_BODY"
    SELF_PARENT = "SELF_PARENT"
    FRACTION_OUT_OF_RANGE = "FRACTION_OUT_OF_RANGE"
    FRACTIONS_EXCEED_ONE = "FRACTIONS_EXCEED_ONE"
    DUPLICATE_LEG_ID = "DUPLICATE_LEG_ID"
    TARGET_WRONG_SIDE = "TARGET_WRONG_SIDE"
    STOP_WRONG_SIDE = "STOP_WRONG_SIDE"
    TRAIL_PERCENT_OUT_OF_RANGE = "TRAIL_PERCENT_OUT_OF_RANGE"
    ACTIVATION_WRONG_SIDE = "ACTIVATION_WRONG_SIDE"
    LEG_STATUS_INCONSISTENT = "LEG_STATUS_INCONSISTENT"
    FLAT_WITH_UNREALIZED_PNL = "FLAT_WITH_UNREALIZED_PNL"
    INVALID_STRATEGY_HASH = "INVALID_STRATEGY_HASH"
    RESOLUTION_BEFORE_ENTRY = "RESOLUTION_BEFORE_ENTRY"
    UNRESOLVED_R_MULTIPLE = "UNRESOLVED_R_MULTIPLE"


@dataclass(frozen=True, order=True, slots=True)
class Issue:
    """One broken rule: what and where (``take_profit_legs[1].qty_fraction``)."""

    code: IssueCode
    field: str


_VENUE = re.compile(r"[a-z0-9][a-z0-9_.-]*")
_WHITESPACE = re.compile(r"\s")


def is_venue_slug(text: str) -> bool:
    """True for lowercase venue slugs: ``^[a-z0-9][a-z0-9_.-]*$``."""
    return _VENUE.fullmatch(text) is not None


class Checker:
    """Accumulates issues. Each check returns whether the value passed, so rules that depend
    on it can be skipped instead of producing cascades."""

    __slots__ = ("issues",)

    def __init__(self) -> None:
        self.issues: list[Issue] = []

    def push(self, code: IssueCode, field: str) -> None:
        self.issues.append(Issue(code, field))

    def non_empty(self, field: str, value: str) -> bool:
        if not value:
            self.push(IssueCode.EMPTY_STRING, field)
            return False
        return True

    def symbol(self, field: str, value: str) -> None:
        if self.non_empty(field, value) and _WHITESPACE.search(value):
            self.push(IssueCode.SYMBOL_WHITESPACE, field)

    def venue(self, field: str, value: str) -> None:
        if self.non_empty(field, value) and not is_venue_slug(value):
            self.push(IssueCode.INVALID_VENUE, field)

    def finite(self, field: str, value: float) -> bool:
        if not math.isfinite(value):
            self.push(IssueCode.NOT_FINITE, field)
            return False
        return True

    def non_negative(self, field: str, value: float) -> bool:
        if not self.finite(field, value):
            return False
        if value < 0:
            self.push(IssueCode.NEGATIVE, field)
            return False
        return True

    def positive(self, field: str, value: float) -> bool:
        if not self.finite(field, value):
            return False
        if value <= 0:
            self.push(IssueCode.NOT_POSITIVE, field)
            return False
        return True

    def timestamp(self, field: str, value: int) -> None:
        if value < 0:
            self.push(IssueCode.NEGATIVE_TIMESTAMP, field)


class InvalidRowError(ValueError):
    """Raised at a storage boundary when a row breaks a rule; nothing is written."""

    def __init__(self, row: int, issues: list[Issue]) -> None:
        self.row = row
        self.issues = issues
        detail = ", ".join(f"{i.code.value} at {i.field}" for i in issues)
        super().__init__(f"row {row} failed validation: {detail}")
