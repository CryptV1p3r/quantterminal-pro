"""Live bars and ATR for ATR trailing stops.

Prices arrive as ``PriceUpdate`` events; :class:`AtrFeed` folds them into bars of each tracked
timeframe and, whenever a bar closes, recomputes the Average True Range with the Rust core
(``quantterminal.indicators``, the same TA-Lib-exact implementation the charts use) and emits an
``AtrUpdate``. Venue history seeds the series so the ATR is ready before the first live bar
closes.
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field

import pyarrow as pa

from quantterminal import NormalizedBar, indicators, timeframe_duration_ms

from .domain import AtrUpdate, PriceUpdate

HISTORY_PERIODS = 10
"""Bars kept per series, in multiples of the ATR period: Wilder's smoothing forgets its start
geometrically, so ten periods pin the value to well under a tick on any real instrument."""
MIN_BARS = 200


@dataclass
class _Bar:
    ts_open: int
    open: float
    high: float
    low: float
    close: float


@dataclass
class _Series:
    duration_ms: int
    periods: set[int]
    bars: deque[_Bar]
    current: _Bar | None = None
    last_atr: dict[int, float] = field(default_factory=dict)


class AtrFeed:
    def __init__(self) -> None:
        self._series: dict[tuple[str, str, str], _Series] = {}

    def track(
        self,
        venue: str,
        symbol: str,
        timeframe: str,
        period: int,
        history: list[NormalizedBar],
        now: int,
    ) -> AtrUpdate | None:
        """Starts (or widens) a series; returns the ATR the history already gives, if any."""
        duration = timeframe_duration_ms(timeframe)
        if duration is None:
            raise ValueError(f"ATR trailing needs a fixed-length timeframe, not {timeframe!r}")
        key = (venue, symbol, timeframe)
        series = self._series.get(key)
        keep = max(MIN_BARS, HISTORY_PERIODS * period)
        if series is None:
            series = _Series(duration_ms=duration, periods={period}, bars=deque(maxlen=keep))
            self._series[key] = series
        else:
            series.periods.add(period)
            if series.bars.maxlen is not None and series.bars.maxlen < keep:
                series.bars = deque(series.bars, maxlen=keep)
        known = {b.ts_open for b in series.bars}
        current_open = series.current.ts_open if series.current else None
        for bar in sorted(history, key=lambda b: b.ts_open):
            closed = bar.ts_open + duration <= now
            if closed and bar.ts_open not in known and bar.ts_open != current_open:
                series.bars.append(_Bar(bar.ts_open, bar.open, bar.high, bar.low, bar.close))
        series.bars = deque(sorted(series.bars, key=lambda b: b.ts_open), maxlen=series.bars.maxlen)
        return self._atr(key, series, period, now)

    def release(self, venue: str, symbol: str, timeframe: str, period: int) -> None:
        """Ends a period that no bracket uses any more, and its series with the last one."""
        key = (venue, symbol, timeframe)
        series = self._series.get(key)
        if series is None:
            return
        series.periods.discard(period)
        series.last_atr.pop(period, None)
        if not series.periods:
            del self._series[key]
            return
        keep = max(MIN_BARS, HISTORY_PERIODS * max(series.periods))
        if series.bars.maxlen != keep:
            series.bars = deque(series.bars, maxlen=keep)

    def periods(self, venue: str, symbol: str, timeframe: str) -> set[int]:
        series = self._series.get((venue, symbol, timeframe))
        return set(series.periods) if series else set()

    def on_price(self, event: PriceUpdate) -> list[AtrUpdate]:
        """Folds a price into every tracked timeframe of its instrument; returns the ATRs of
        bars that closed."""
        out: list[AtrUpdate] = []
        for key, series in self._series.items():
            if key[0] != event.venue or key[1] != event.symbol:
                continue
            ts_open = event.ts - event.ts % series.duration_ms
            current = series.current
            if current is not None and ts_open < current.ts_open:
                continue  # a late price for a bar already closed
            if current is not None and ts_open > current.ts_open:
                series.bars.append(current)
                series.current = None
                for period in sorted(series.periods):
                    update = self._atr(key, series, period, event.ts)
                    if update is not None:
                        out.append(update)
            if series.current is None:
                p = event.price
                series.current = _Bar(ts_open, p, p, p, p)
            else:
                bar = series.current
                bar.high = max(bar.high, event.price)
                bar.low = min(bar.low, event.price)
                bar.close = event.price
        return out

    def _atr(
        self, key: tuple[str, str, str], series: _Series, period: int, now: int
    ) -> AtrUpdate | None:
        if len(series.bars) <= period:
            return None
        bars = list(series.bars)
        table = pa.table(
            {
                "open": pa.array([b.open for b in bars], pa.float64()),
                "high": pa.array([b.high for b in bars], pa.float64()),
                "low": pa.array([b.low for b in bars], pa.float64()),
                "close": pa.array([b.close for b in bars], pa.float64()),
                "volume": pa.array([0.0] * len(bars), pa.float64()),
            }
        )
        value = indicators.compute("atr", table, period=period)[0].values[-1].as_py()
        if value is None or value != value or value <= 0:
            return None
        series.last_atr[period] = value
        venue, symbol, timeframe = key
        return AtrUpdate(
            ts=now, venue=venue, symbol=symbol, timeframe=timeframe, period=period, atr=value
        )
