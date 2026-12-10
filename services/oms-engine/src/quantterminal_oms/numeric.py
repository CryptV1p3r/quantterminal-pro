"""Exact tick and lot arithmetic (decimal, from the shortest float text) and take-profit
allocation in whole lots."""

from __future__ import annotations

from collections.abc import Sequence
from decimal import ROUND_CEILING, ROUND_FLOOR, ROUND_HALF_EVEN, Decimal
from typing import Literal

Rounding = Literal["down", "up", "nearest"]
_MODES = {"down": ROUND_FLOOR, "up": ROUND_CEILING, "nearest": ROUND_HALF_EVEN}


def dec(value: float) -> Decimal:
    """The decimal a float prints as (``0.1`` is ``Decimal("0.1")``, not its binary value)."""
    return Decimal(repr(value))


def to_step(value: float, step: float, rounding: Rounding = "nearest") -> float:
    """``value`` rounded to a multiple of ``step``."""
    units = (dec(value) / dec(step)).to_integral_value(_MODES[rounding])
    return float(units * dec(step))


def steps(value: float, step: float) -> int:
    """Whole steps in ``value`` (rounded down)."""
    return int((dec(value) / dec(step)).to_integral_value(ROUND_FLOOR))


def same(a: float, b: float, step: float) -> bool:
    """Equal to within half a step."""
    return abs(dec(a) - dec(b)) * 2 < dec(step)


def allocate(total: float, fractions: Sequence[float], lot: float) -> list[float]:
    """Splits ``total`` into whole lots by ``fractions`` (largest remainder, ties to the earlier
    leg). The legs together take the whole lots in ``total * sum(fractions)``, never more, so
    rounding never closes more than the take-profits were meant to."""
    lot_d = dec(lot)
    exact = [dec(total) * dec(f) / lot_d for f in fractions]
    base = [int(e.to_integral_value(ROUND_FLOOR)) for e in exact]
    target = int(sum(exact, Decimal(0)).to_integral_value(ROUND_FLOOR))
    spare = target - sum(base)
    by_remainder = sorted(range(len(exact)), key=lambda i: (-(exact[i] - base[i]), i))
    for i in by_remainder[:spare]:
        base[i] += 1
    return [float(n * lot_d) for n in base]
