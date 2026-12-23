# /// script
# requires-python = ">=3.12"
# dependencies = ["TA-Lib==0.8.4", "numpy==2.5.5"]
# ///
"""Generates the reference fixtures that pin quant-core's indicator library.

Two independent references are written to ``fixtures/indicators/``:

* ``talib.json``: TA-Lib 0.8.4, the C library behind most trading platforms, run on a seeded
  synthetic OHLCV series. Every TA-Lib-family indicator in quant-core must reproduce it.
* ``definitional.json``: indicators TA-Lib does not ship (TradingView built-ins such as
  Supertrend, Ichimoku, Keltner Channels, VWAP, plus the volume profile). They are computed
  here by plain, unoptimised loops that follow each published formula line by line. The
  building blocks of those loops (SMA, EMA, Wilder RMA, WMA, true range, ATR, RSI, ROC,
  rolling extremes, standard deviation) are asserted equal to TA-Lib before they are used.

The input series lives in ``ohlcv.json`` so the Rust tests never depend on a random number
generator. Regenerate with:

    uv run scripts/reference/indicator_fixtures.py
"""

from __future__ import annotations

import itertools
import json
import math
from collections.abc import Callable, Sequence
from datetime import date
from pathlib import Path
from typing import Any

import numpy as np
import talib
import talib.abstract

OUT_DIR = Path(__file__).resolve().parents[2] / "fixtures" / "indicators"

N_BARS = 240
CANDLE_BARS = 3_000
SEED = 20261209
# 2024-12-01T19:00:00Z, hourly bars: the first UTC day boundary falls on bar 5.
START_MS = 1_733_011_200_000 + 19 * 3_600_000
STEP_MS = 3_600_000
# Bars whose open, high, low and close are all equal to the previous close: exercises
# zero-range and zero-change guards (stochastic, BOP, money flow, streaks).
FLAT = range(120, 126)
NAN = math.nan
Series = list[float]


# ---------------------------------------------------------------------------------------------
# Input data
# ---------------------------------------------------------------------------------------------


def make_input() -> dict[str, list[float] | list[int]]:
    rng = np.random.default_rng(SEED)
    opens: Series = []
    highs: Series = []
    lows: Series = []
    closes: Series = []
    volumes: Series = []
    bench: Series = []
    price = 100.0
    bench_price = 50.0
    for i in range(N_BARS):
        drift = 0.002 if 40 <= i < 80 else (-0.0025 if 150 <= i < 190 else 0.0)
        if i in FLAT:
            o = h = lo = c = closes[FLAT.start - 1]
        else:
            o = round(price * math.exp(rng.normal(0.0, 0.003)), 2) if i else 100.0
            c = round(o * math.exp(drift + rng.normal(0.0, 0.012)), 2)
            h = max(round(max(o, c) * math.exp(abs(rng.normal(0.0, 0.006))), 2), o, c)
            lo = min(round(min(o, c) * math.exp(-abs(rng.normal(0.0, 0.006))), 2), o, c)
        ret = math.log(c / price) if i else 0.0
        bench_price = round(bench_price * math.exp(0.6 * ret + rng.normal(0.0, 0.006)), 2)
        opens.append(o)
        highs.append(h)
        lows.append(lo)
        closes.append(c)
        volumes.append(round(float(rng.lognormal(8.0, 0.5)), 3))
        bench.append(bench_price)
        price = c
    return {
        "ts_open": [START_MS + i * STEP_MS for i in range(N_BARS)],
        "open": opens,
        "high": highs,
        "low": lows,
        "close": closes,
        "volume": volumes,
        "benchmark": bench,
    }


# ---------------------------------------------------------------------------------------------
# Naive building blocks (cross-checked against TA-Lib in `self_check`)
# ---------------------------------------------------------------------------------------------


def isnan(x: float) -> bool:
    return x != x


def nans(n: int) -> Series:
    return [NAN] * n


def first_finite(x: Sequence[float]) -> int:
    for i, v in enumerate(x):
        if not isnan(v):
            return i
    return len(x)


def window(x: Sequence[float], t: int, n: int) -> Series | None:
    """The `n` values ending at `t`, or None when the window is incomplete or holds a NaN."""
    if t - n + 1 < 0:
        return None
    w = list(x[t - n + 1 : t + 1])
    return None if any(isnan(v) for v in w) else w


def rolling(x: Sequence[float], n: int, f: Callable[[Series], float]) -> Series:
    out = nans(len(x))
    for t in range(len(x)):
        w = window(x, t, n)
        if w is not None:
            out[t] = f(w)
    return out


def mean(w: Sequence[float]) -> float:
    return sum(w) / len(w)


def pstdev(w: Sequence[float]) -> float:
    m = mean(w)
    return math.sqrt(sum((v - m) ** 2 for v in w) / len(w))


def sma(x: Sequence[float], n: int) -> Series:
    return rolling(x, n, mean)


def highest(x: Sequence[float], n: int) -> Series:
    return rolling(x, n, max)


def lowest(x: Sequence[float], n: int) -> Series:
    return rolling(x, n, min)


def rolling_sum(x: Sequence[float], n: int) -> Series:
    return rolling(x, n, sum)


def wma(x: Sequence[float], n: int) -> Series:
    denom = n * (n + 1) / 2
    return rolling(x, n, lambda w: sum((j + 1) * v for j, v in enumerate(w)) / denom)


def smoothed(x: Sequence[float], n: int, alpha: float) -> Series:
    """EMA-family recursion seeded with the SMA of the first `n` finite values."""
    out = nans(len(x))
    f = first_finite(x)
    seed = f + n - 1
    if seed >= len(x):
        return out
    out[seed] = mean(x[f : seed + 1])
    for t in range(seed + 1, len(x)):
        out[t] = out[t - 1] + alpha * (x[t] - out[t - 1])
    return out


def ema(x: Sequence[float], n: int) -> Series:
    return smoothed(x, n, 2.0 / (n + 1))


def rma(x: Sequence[float], n: int) -> Series:
    return smoothed(x, n, 1.0 / n)


def true_range(h: Series, lo: Series, c: Series) -> Series:
    out = nans(len(c))
    for t in range(1, len(c)):
        out[t] = max(h[t] - lo[t], abs(h[t] - c[t - 1]), abs(lo[t] - c[t - 1]))
    return out


def atr(h: Series, lo: Series, c: Series, n: int) -> Series:
    return rma(true_range(h, lo, c), n)


def change(x: Sequence[float]) -> Series:
    return [NAN] + [x[t] - x[t - 1] for t in range(1, len(x))]


def rsi(x: Sequence[float], n: int) -> Series:
    d = change(x)
    gains = rma([NAN if isnan(v) else max(v, 0.0) for v in d], n)
    losses = rma([NAN if isnan(v) else max(-v, 0.0) for v in d], n)
    out = nans(len(x))
    for t in range(len(x)):
        g, lo = gains[t], losses[t]
        if not isnan(g):
            out[t] = 50.0 if g + lo == 0.0 else 100.0 * g / (g + lo)
    return out


def roc(x: Sequence[float], n: int) -> Series:
    out = nans(len(x))
    for t in range(n, len(x)):
        out[t] = 0.0 if x[t - n] == 0.0 else (x[t] / x[t - n] - 1.0) * 100.0
    return out


def hl2(h: Series, lo: Series) -> Series:
    return [(a + b) / 2.0 for a, b in zip(h, lo, strict=True)]


def hlc3(h: Series, lo: Series, c: Series) -> Series:
    return [(a + b + d) / 3.0 for a, b, d in zip(h, lo, c, strict=True)]


def bbands(x: Series, n: int, mult: float) -> tuple[Series, Series, Series]:
    mid = sma(x, n)
    dev = rolling(x, n, pstdev)
    upper = [m + mult * s for m, s in zip(mid, dev, strict=True)]
    lower = [m - mult * s for m, s in zip(mid, dev, strict=True)]
    return upper, mid, lower


# ---------------------------------------------------------------------------------------------
# Definitional indicators (TradingView built-ins that TA-Lib does not ship)
# ---------------------------------------------------------------------------------------------


def hma(x: Series, n: int) -> Series:
    half = wma(x, n // 2)
    full = wma(x, n)
    raw = [2.0 * a - b for a, b in zip(half, full, strict=True)]
    return wma(raw, math.isqrt(n))


def vwma(x: Series, v: Series, n: int) -> Series:
    out = nans(len(x))
    for t in range(n - 1, len(x)):
        sv = sum(v[t - n + 1 : t + 1])
        num = sum(x[i] * v[i] for i in range(t - n + 1, t + 1))
        out[t] = NAN if sv == 0.0 else num / sv
    return out


def alma(x: Series, n: int, offset: float, sigma: float) -> Series:
    m = offset * (n - 1)
    s = n / sigma
    weights = [math.exp(-((i - m) ** 2) / (2.0 * s * s)) for i in range(n)]
    norm = sum(weights)
    return rolling(x, n, lambda w: sum(wi * vi for wi, vi in zip(weights, w, strict=True)) / norm)


def mcginley(x: Series, n: int) -> Series:
    out = nans(len(x))
    if n - 1 >= len(x):
        return out
    out[n - 1] = mean(x[:n])
    for t in range(n, len(x)):
        prev = out[t - 1]
        out[t] = prev + (x[t] - prev) / (n * (x[t] / prev) ** 4)
    return out


def keltner(
    src: Series, h: Series, lo: Series, c: Series, n: int, mult: float, atr_n: int
) -> tuple[Series, Series, Series]:
    basis = ema(src, n)
    rng = atr(h, lo, c, atr_n)
    upper = [b + mult * r for b, r in zip(basis, rng, strict=True)]
    lower = [b - mult * r for b, r in zip(basis, rng, strict=True)]
    return upper, basis, lower


def donchian(h: Series, lo: Series, n: int) -> tuple[Series, Series, Series]:
    up = highest(h, n)
    dn = lowest(lo, n)
    return up, [(a + b) / 2.0 for a, b in zip(up, dn, strict=True)], dn


def envelopes(x: Series, n: int, pct: float, kind: str) -> tuple[Series, Series, Series]:
    basis = sma(x, n) if kind == "sma" else ema(x, n)
    k = pct / 100.0
    return [b * (1.0 + k) for b in basis], basis, [b * (1.0 - k) for b in basis]


def supertrend(
    h: Series, lo: Series, c: Series, atr_n: int, factor: float
) -> tuple[Series, Series]:
    a = atr(h, lo, c, atr_n)
    src = hl2(h, lo)
    line = nans(len(c))
    direction = nans(len(c))
    upper = nans(len(c))
    lower = nans(len(c))
    for t in range(len(c)):
        if isnan(a[t]):
            continue
        up_raw = src[t] + factor * a[t]
        dn_raw = src[t] - factor * a[t]
        if isnan(a[t - 1]):
            upper[t], lower[t] = up_raw, dn_raw
            line[t], direction[t] = up_raw, -1.0
            continue
        pl, pu = lower[t - 1], upper[t - 1]
        lower[t] = dn_raw if (dn_raw > pl or c[t - 1] < pl) else pl
        upper[t] = up_raw if (up_raw < pu or c[t - 1] > pu) else pu
        if line[t - 1] == pu:
            direction[t] = 1.0 if c[t] > upper[t] else -1.0
        else:
            direction[t] = -1.0 if c[t] < lower[t] else 1.0
        line[t] = lower[t] if direction[t] == 1.0 else upper[t]
    return line, direction


def ichimoku(
    h: Series, lo: Series, c: Series, conv: int, base: int, span_b: int
) -> dict[str, Series]:
    def mid(n: int) -> Series:
        return [(a + b) / 2.0 for a, b in zip(highest(h, n), lowest(lo, n), strict=True)]

    tenkan = mid(conv)
    kijun = mid(base)
    return {
        "conversion": tenkan,
        "base": kijun,
        "span_a": [(a + b) / 2.0 for a, b in zip(tenkan, kijun, strict=True)],
        "span_b": mid(span_b),
        "lagging": list(c),
    }


def tsi(x: Series, long_n: int, short_n: int, signal_n: int) -> tuple[Series, Series]:
    pc = change(x)
    ds = ema(ema(pc, long_n), short_n)
    ads = ema(ema([abs(v) if not isnan(v) else NAN for v in pc], long_n), short_n)
    value = nans(len(x))
    for t in range(len(x)):
        if not isnan(ds[t]):
            value[t] = 0.0 if ads[t] == 0.0 else 100.0 * ds[t] / ads[t]
    return value, ema(value, signal_n)


def vortex(h: Series, lo: Series, c: Series, n: int) -> tuple[Series, Series]:
    plus = nans(len(c))
    minus = nans(len(c))
    tr = true_range(h, lo, c)
    for t in range(n, len(c)):
        rng = range(t - n + 1, t + 1)
        trs = sum(tr[i] for i in rng)
        vp = sum(abs(h[i] - lo[i - 1]) for i in rng)
        vm = sum(abs(lo[i] - h[i - 1]) for i in rng)
        plus[t] = NAN if trs == 0.0 else vp / trs
        minus[t] = NAN if trs == 0.0 else vm / trs
    return plus, minus


def money_flow_multiplier(h: float, lo: float, c: float) -> float:
    return 0.0 if h == lo else ((c - lo) - (h - c)) / (h - lo)


def cmf(h: Series, lo: Series, c: Series, v: Series, n: int) -> Series:
    out = nans(len(c))
    for t in range(n - 1, len(c)):
        rng = range(t - n + 1, t + 1)
        sv = sum(v[i] for i in rng)
        mfv = sum(money_flow_multiplier(h[i], lo[i], c[i]) * v[i] for i in rng)
        out[t] = NAN if sv == 0.0 else mfv / sv
    return out


def efi(c: Series, v: Series, n: int) -> Series:
    raw = [NAN] + [(c[t] - c[t - 1]) * v[t] for t in range(1, len(c))]
    return ema(raw, n)


def eom(h: Series, lo: Series, v: Series, n: int, divisor: float) -> Series:
    mid = hl2(h, lo)
    raw = [NAN] + [
        NAN if v[t] == 0.0 else divisor * (mid[t] - mid[t - 1]) * (h[t] - lo[t]) / v[t]
        for t in range(1, len(v))
    ]
    return sma(raw, n)


def coppock(c: Series, wma_n: int, long_n: int, short_n: int) -> Series:
    a = roc(c, long_n)
    b = roc(c, short_n)
    return wma([x + y for x, y in zip(a, b, strict=True)], wma_n)


def dpo(c: Series, n: int) -> Series:
    back = n // 2 + 1
    ma = sma(c, n)
    out = nans(len(c))
    for t in range(back, len(c)):
        if not isnan(ma[t - back]):
            out[t] = c[t] - ma[t - back]
    return out


def mass_index(h: Series, lo: Series, ema_n: int, sum_n: int) -> Series:
    span = [a - b for a, b in zip(h, lo, strict=True)]
    e1 = ema(span, ema_n)
    e2 = ema(e1, ema_n)
    ratio = [NAN if isnan(b) else (1.0 if b == 0.0 else a / b) for a, b in zip(e1, e2, strict=True)]
    return rolling_sum(ratio, sum_n)


def choppiness(h: Series, lo: Series, c: Series, n: int) -> Series:
    tr = true_range(h, lo, c)
    out = nans(len(c))
    for t in range(n, len(c)):
        rng = range(t - n + 1, t + 1)
        span = max(h[i] for i in rng) - min(lo[i] for i in rng)
        if span != 0.0:
            out[t] = 100.0 * math.log10(sum(tr[i] for i in rng) / span) / math.log10(n)
    return out


def ulcer_index(c: Series, n: int) -> Series:
    hh = highest(c, n)
    dd2 = [NAN if isnan(m) else (100.0 * (x - m) / m) ** 2 for x, m in zip(c, hh, strict=True)]
    return [math.sqrt(v) if not isnan(v) else NAN for v in sma(dd2, n)]


def historical_volatility(c: Series, n: int, periods_per_year: float) -> Series:
    r = [NAN] + [
        math.log(c[t] / c[t - 1]) if c[t] > 0.0 and c[t - 1] > 0.0 else NAN
        for t in range(1, len(c))
    ]
    dev = rolling(r, n, pstdev)
    return [NAN if isnan(d) else 100.0 * d * math.sqrt(periods_per_year) for d in dev]


def pvt(c: Series, v: Series) -> Series:
    out = [0.0]
    for t in range(1, len(c)):
        step = 0.0 if c[t - 1] == 0.0 else (c[t] - c[t - 1]) / c[t - 1] * v[t]
        out.append(out[-1] + step)
    return out


def civil(ms: int) -> tuple[int, int, int]:
    """(year, month, day) of a UTC epoch-millisecond timestamp, via the proleptic calendar."""
    # 719_163 is the proleptic Gregorian ordinal of 1970-01-01.
    d = date.fromordinal(ms // 86_400_000 + 719_163)
    return d.year, d.month, d.day


def anchor_key(ms: int, anchor: str) -> tuple[int, ...]:
    days = ms // 86_400_000
    if anchor == "day":
        return (days,)
    if anchor == "week":
        # 1970-01-01 was a Thursday; ISO weeks start on Monday.
        return ((days + 3) // 7,)
    y, m, _ = civil(ms)
    return {"month": (y, m), "quarter": (y, (m - 1) // 3), "year": (y,)}[anchor]


def vwap(
    h: Series, lo: Series, c: Series, v: Series, ts: list[int], anchor: str, mult: float
) -> tuple[Series, Series, Series]:
    tp = hlc3(h, lo, c)
    mid = nans(len(c))
    upper = nans(len(c))
    lower = nans(len(c))
    start = 0
    for t in range(len(c)):
        if t > 0 and anchor_key(ts[t], anchor) != anchor_key(ts[t - 1], anchor):
            start = t
        rng = range(start, t + 1)
        sv = sum(v[i] for i in rng)
        if sv == 0.0:
            continue
        vw = sum(v[i] * tp[i] for i in rng) / sv
        var = sum(v[i] * (tp[i] - vw) ** 2 for i in rng) / sv
        sd = math.sqrt(var)
        mid[t], upper[t], lower[t] = vw, vw + mult * sd, vw - mult * sd
    return upper, mid, lower


def alligator(h: Series, lo: Series, jaw: int, teeth: int, lips: int) -> dict[str, Series]:
    src = hl2(h, lo)
    return {"jaw": rma(src, jaw), "teeth": rma(src, teeth), "lips": rma(src, lips)}


def streak(c: Series) -> Series:
    out = [0.0]
    for t in range(1, len(c)):
        prev = out[-1]
        if c[t] > c[t - 1]:
            out.append(prev + 1.0 if prev >= 0.0 else 1.0)
        elif c[t] < c[t - 1]:
            out.append(prev - 1.0 if prev <= 0.0 else -1.0)
        else:
            out.append(0.0)
    return out


def percent_rank(x: Series, n: int) -> Series:
    out = nans(len(x))
    for t in range(n, len(x)):
        prev = x[t - n : t]
        if isnan(x[t]) or any(isnan(v) for v in prev):
            continue
        out[t] = 100.0 * sum(1 for v in prev if v <= x[t]) / n
    return out


def connors_rsi(c: Series, rsi_n: int, streak_n: int, rank_n: int) -> Series:
    a = rsi(c, rsi_n)
    b = rsi(streak(c), streak_n)
    r = percent_rank(roc(c, 1), rank_n)
    return [
        NAN if isnan(x) or isnan(y) or isnan(z) else (x + y + z) / 3.0
        for x, y, z in zip(a, b, r, strict=True)
    ]


def volume_oscillator(v: Series, short_n: int, long_n: int) -> Series:
    s = ema(v, short_n)
    lg = ema(v, long_n)
    return [
        NAN if isnan(b) or b == 0.0 else 100.0 * (a - b) / b for a, b in zip(s, lg, strict=True)
    ]


def fisher(h: Series, lo: Series, n: int) -> tuple[Series, Series]:
    src = hl2(h, lo)
    hh = highest(src, n)
    ll = lowest(src, n)
    fish = nans(len(src))
    trig = nans(len(src))
    value = 0.0
    prev_fish = 0.0
    for t in range(n - 1, len(src)):
        span = hh[t] - ll[t]
        pos = 0.0 if span == 0.0 else (src[t] - ll[t]) / span - 0.5
        value = 0.66 * pos + 0.67 * value
        value = 0.999 if value > 0.99 else (-0.999 if value < -0.99 else value)
        f = 0.5 * math.log((1.0 + value) / (1.0 - value)) + 0.5 * prev_fish
        fish[t] = f
        if t > n - 1:
            trig[t] = prev_fish
        prev_fish = f
    return fish, trig


def volume_profile(
    h: Series, lo: Series, v: Series, rows: int, value_area: float
) -> dict[str, Any]:
    top = max(h)
    bottom = min(lo)
    width = (top - bottom) / rows
    vols = [0.0] * rows
    for hi, low, vol in zip(h, lo, v, strict=True):
        if hi == low:
            idx = min(int((hi - bottom) / width), rows - 1)
            vols[idx] += vol
            continue
        for k in range(rows):
            b_lo = bottom + k * width
            b_hi = top if k == rows - 1 else bottom + (k + 1) * width
            overlap = min(hi, b_hi) - max(low, b_lo)
            if overlap > 0.0:
                vols[k] += vol * overlap / (hi - low)
    poc = max(range(rows), key=lambda k: (vols[k], -k))
    target = value_area * sum(vols)
    lo_i = hi_i = poc
    acc = vols[poc]
    while acc < target and (lo_i > 0 or hi_i < rows - 1):
        above = vols[hi_i + 1] if hi_i < rows - 1 else -1.0
        below = vols[lo_i - 1] if lo_i > 0 else -1.0
        if above >= below:
            hi_i += 1
            acc += above
        if below >= above:
            lo_i -= 1
            acc += below
    return {
        "bottom": bottom,
        "top": top,
        "row_volumes": vols,
        "poc_row": poc,
        "value_area_low_row": lo_i,
        "value_area_high_row": hi_i,
    }


# ---------------------------------------------------------------------------------------------
# Fixture assembly
# ---------------------------------------------------------------------------------------------


CANDLE_PATTERNS: list[tuple[str, str, dict[str, Any], tuple[float, ...]]] = [
    ("cdl_engulfing", "CDLENGULFING", {}, ()),
    ("cdl_hammer", "CDLHAMMER", {}, ()),
    ("cdl_hanging_man", "CDLHANGINGMAN", {}, ()),
    ("cdl_inverted_hammer", "CDLINVERTEDHAMMER", {}, ()),
    ("cdl_shooting_star", "CDLSHOOTINGSTAR", {}, ()),
    ("cdl_doji", "CDLDOJI", {}, ()),
    ("cdl_morning_star", "CDLMORNINGSTAR", {}, (0.3,)),
    ("cdl_morning_star", "CDLMORNINGSTAR", {"penetration": 0.0}, (0.0,)),
    ("cdl_evening_star", "CDLEVENINGSTAR", {}, (0.3,)),
    ("cdl_evening_star", "CDLEVENINGSTAR", {"penetration": 0.0}, (0.0,)),
    ("cdl_harami", "CDLHARAMI", {}, ()),
    ("cdl_piercing", "CDLPIERCING", {}, ()),
    ("cdl_dark_cloud_cover", "CDLDARKCLOUDCOVER", {}, (0.5,)),
    ("cdl_dark_cloud_cover", "CDLDARKCLOUDCOVER", {"penetration": 0.2}, (0.2,)),
]


def make_candles() -> dict[str, list[float] | list[int]]:
    """Gappy candles with a wide spread of body sizes, so every pattern occurs: opens jump
    from the previous close, bodies range from dojis to several times the average."""
    rng = np.random.default_rng(SEED + 1)
    columns: dict[str, list[float]] = {"open": [], "high": [], "low": [], "close": []}
    prev = 100.0
    for _ in range(CANDLE_BARS):
        o = round(prev * math.exp(rng.normal(0.0, 0.012)), 2)
        body = rng.choice([0.0005, 0.004, 0.012, 0.03]) * rng.normal(0.0, 1.0)
        c = round(o * math.exp(body), 2)
        h = round(
            max(o, c) * math.exp(abs(rng.normal(0.0, 0.006)) * rng.choice([0.1, 1.0, 3.0])), 2
        )
        lo = round(
            min(o, c) * math.exp(-abs(rng.normal(0.0, 0.006)) * rng.choice([0.1, 1.0, 3.0])), 2
        )
        for k, x in zip(columns, (o, max(h, o, c), min(lo, o, c), c), strict=True):
            columns[k].append(x)
        prev = c
    return {
        "ts_open": [START_MS + i * STEP_MS for i in range(CANDLE_BARS)],
        **columns,
        "volume": [1.0] * CANDLE_BARS,
    }


def candle(
    name: str, o: np.ndarray, h: np.ndarray, lo: np.ndarray, c: np.ndarray, *args: float
) -> np.ndarray:
    """A TA-Lib pattern as floats, NaN before its first output."""
    out = getattr(talib, name)(o, h, lo, c, *args).astype(np.float64)
    out[: talib.abstract.Function(name).lookback] = np.nan
    return out


def to_json_series(x: Sequence[float] | np.ndarray) -> list[float | None]:
    return [None if isnan(float(v)) else float(v) for v in x]


class ReferenceMismatchError(RuntimeError):
    """A naive building block disagrees with TA-Lib, so nothing built on it can be trusted."""


def close_enough(a: Sequence[float], b: Sequence[float] | np.ndarray, what: str) -> None:
    for i, (x, ref) in enumerate(zip(a, b, strict=True)):
        y = float(ref)
        if isnan(x) or isnan(y):
            same = isnan(x) and isnan(y)
        else:
            same = abs(x - y) <= 1e-9 * max(1.0, abs(y))
        if not same:
            raise ReferenceMismatchError(f"{what}: {x} != TA-Lib {y} at index {i}")


def self_check(d: dict[str, np.ndarray]) -> None:
    """The naive building blocks must agree with TA-Lib before they define anything else."""
    h, lo, c = d["high"], d["low"], d["close"]
    hs, ls, cs = list(h), list(lo), list(c)
    for n in (2, 9, 20):
        close_enough(sma(cs, n), talib.SMA(c, n), f"sma{n}")
        close_enough(ema(cs, n), talib.EMA(c, n), f"ema{n}")
        close_enough(wma(cs, n), talib.WMA(c, n), f"wma{n}")
        close_enough(atr(hs, ls, cs, n), talib.ATR(h, lo, c, n), f"atr{n}")
        close_enough(rsi(cs, n), talib.RSI(c, n), f"rsi{n}")
        close_enough(roc(cs, n), talib.ROC(c, n), f"roc{n}")
        close_enough(highest(hs, n), talib.MAX(h, n), f"max{n}")
        close_enough(lowest(ls, n), talib.MIN(lo, n), f"min{n}")
        close_enough(rolling(cs, n, pstdev), talib.STDDEV(c, n, 1.0), f"stddev{n}")
        for mine, ref in zip(bbands(cs, n, 2.0), talib.BBANDS(c, n, 2.0, 2.0), strict=True):
            close_enough(mine, ref, f"bbands{n}")
    close_enough(true_range(hs, ls, cs), talib.TRANGE(h, lo, c), "trange")


Case = dict[str, Any]


def talib_cases(d: dict[str, np.ndarray]) -> list[Case]:
    o, h, lo, c, v, bench = (d[k] for k in ("open", "high", "low", "close", "volume", "benchmark"))
    hl2_ = (h + lo) / 2.0
    hlc3_ = (h + lo + c) / 3.0
    cases: list[Case] = []

    def add(ident: str, params: dict[str, Any], reference: str, **outputs: np.ndarray) -> None:
        cases.append(
            {
                "id": ident,
                "params": params,
                "reference": reference,
                "outputs": {k: to_json_series(x) for k, x in outputs.items()},
            }
        )

    # Overlap studies.
    add("sma", {"period": 20}, "SMA(close, 20)", value=talib.SMA(c, 20))
    add("sma", {"period": 7, "source": "hl2"}, "SMA(hl2, 7)", value=talib.SMA(hl2_, 7))
    add("ema", {"period": 20}, "EMA(close, 20)", value=talib.EMA(c, 20))
    add("ema", {"period": 9, "source": "hlc3"}, "EMA(hlc3, 9)", value=talib.EMA(hlc3_, 9))
    add("wma", {"period": 20}, "WMA(close, 20)", value=talib.WMA(c, 20))
    add("dema", {"period": 20}, "DEMA(close, 20)", value=talib.DEMA(c, 20))
    add("tema", {"period": 20}, "TEMA(close, 20)", value=talib.TEMA(c, 20))
    add("trima", {"period": 20}, "TRIMA(close, 20)", value=talib.TRIMA(c, 20))
    add("trima", {"period": 15}, "TRIMA(close, 15)", value=talib.TRIMA(c, 15))
    add("kama", {"period": 30}, "KAMA(close, 30)", value=talib.KAMA(c, 30))
    add("kama", {"period": 10}, "KAMA(close, 10)", value=talib.KAMA(c, 10))
    add("t3", {"period": 5, "v_factor": 0.7}, "T3(close, 5, 0.7)", value=talib.T3(c, 5, 0.7))
    up, mid, dn = talib.BBANDS(c, 20, 2.0, 2.0, 0)
    add(
        "bbands",
        {"period": 20, "multiplier": 2.0},
        "BBANDS(close, 20, 2, 2, SMA)",
        upper=up,
        middle=mid,
        lower=dn,
    )
    add("midpoint", {"period": 14}, "MIDPOINT(close, 14)", value=talib.MIDPOINT(c, 14))
    add("midprice", {"period": 14}, "MIDPRICE(high, low, 14)", value=talib.MIDPRICE(h, lo, 14))
    add(
        "sar",
        {"acceleration": 0.02, "maximum": 0.2},
        "SAR(high, low, 0.02, 0.2)",
        value=talib.SAR(h, lo, 0.02, 0.2),
    )
    up, mid, dn = talib.ACCBANDS(h, lo, c, 20)
    add(
        "accbands", {"period": 20}, "ACCBANDS(high, low, close, 20)", upper=up, middle=mid, lower=dn
    )

    # Momentum.
    add("rsi", {"period": 14}, "RSI(close, 14)", value=talib.RSI(c, 14))
    add("rsi", {"period": 2}, "RSI(close, 2)", value=talib.RSI(c, 2))
    for fast, slow, sig in ((12, 26, 9), (5, 35, 5)):
        m, s, hist = talib.MACD(c, fast, slow, sig)
        add(
            "macd",
            {"fast_period": fast, "slow_period": slow, "signal_period": sig},
            f"MACD(close, {fast}, {slow}, {sig})",
            macd=m,
            signal=s,
            histogram=hist,
        )
    for k, ks, dp in ((14, 3, 3), (5, 3, 3)):
        sk, sd = talib.STOCH(h, lo, c, k, ks, 0, dp, 0)
        add(
            "stoch",
            {"k_period": k, "k_smoothing": ks, "d_period": dp},
            f"STOCH(high, low, close, {k}, {ks}, SMA, {dp}, SMA)",
            k=sk,
            d=sd,
        )
    fk, fd = talib.STOCHF(h, lo, c, 14, 3, 0)
    add(
        "stoch",
        {"k_period": 14, "k_smoothing": 1, "d_period": 3},
        "STOCHF(high, low, close, 14, 3, SMA)",
        k=fk,
        d=fd,
    )
    fk, fd = talib.STOCHRSI(c, 14, 5, 3, 0)
    add(
        "stochrsi",
        {"rsi_period": 14, "stoch_period": 5, "k_smoothing": 1, "d_period": 3},
        "STOCHRSI(close, 14, 5, 3, SMA)",
        k=fk,
        d=fd,
    )
    r14 = talib.RSI(c, 14)
    sk, sd = talib.STOCH(r14, r14, r14, 14, 3, 0, 3, 0)
    add(
        "stochrsi",
        {"rsi_period": 14, "stoch_period": 14, "k_smoothing": 3, "d_period": 3},
        "STOCH(rsi14, rsi14, rsi14, 14, 3, SMA, 3, SMA)",
        k=sk,
        d=sd,
    )
    add("adx", {"period": 14}, "ADX(14)", value=talib.ADX(h, lo, c, 14))
    add("adxr", {"period": 14}, "ADXR(14)", value=talib.ADXR(h, lo, c, 14))
    add("dx", {"period": 14}, "DX(14)", value=talib.DX(h, lo, c, 14))
    add("plus_di", {"period": 14}, "PLUS_DI(14)", value=talib.PLUS_DI(h, lo, c, 14))
    add("minus_di", {"period": 14}, "MINUS_DI(14)", value=talib.MINUS_DI(h, lo, c, 14))
    add(
        "dmi",
        {"period": 14},
        "PLUS_DI(14), MINUS_DI(14), ADX(14)",
        plus_di=talib.PLUS_DI(h, lo, c, 14),
        minus_di=talib.MINUS_DI(h, lo, c, 14),
        adx=talib.ADX(h, lo, c, 14),
    )
    add("plus_dm", {"period": 14}, "PLUS_DM(14)", value=talib.PLUS_DM(h, lo, 14))
    add("minus_dm", {"period": 14}, "MINUS_DM(14)", value=talib.MINUS_DM(h, lo, 14))
    add("cci", {"period": 20}, "CCI(20)", value=talib.CCI(h, lo, c, 20))
    add("cmo", {"period": 14}, "CMO(close, 14)", value=talib.CMO(c, 14))
    add("mom", {"period": 10}, "MOM(close, 10)", value=talib.MOM(c, 10))
    add("roc", {"period": 10}, "ROC(close, 10)", value=talib.ROC(c, 10))
    add("rocp", {"period": 10}, "ROCP(close, 10)", value=talib.ROCP(c, 10))
    add("rocr", {"period": 10}, "ROCR(close, 10)", value=talib.ROCR(c, 10))
    add("rocr100", {"period": 10}, "ROCR100(close, 10)", value=talib.ROCR100(c, 10))
    add("willr", {"period": 14}, "WILLR(14)", value=talib.WILLR(h, lo, c, 14))
    add("mfi", {"period": 14}, "MFI(14)", value=talib.MFI(h, lo, c, v, 14))
    for n in (14, 25):
        a_dn, a_up = talib.AROON(h, lo, n)
        add("aroon", {"period": n}, f"AROON(high, low, {n})", up=a_up, down=a_dn)
    add("aroonosc", {"period": 14}, "AROONOSC(high, low, 14)", value=talib.AROONOSC(h, lo, 14))
    add("bop", {}, "BOP(open, high, low, close)", value=talib.BOP(o, h, lo, c))
    for ma, code in (("sma", 0), ("ema", 1)):
        add(
            "ppo",
            {"fast_period": 12, "slow_period": 26, "ma_type": ma},
            f"PPO(close, 12, 26, {ma.upper()})",
            value=talib.PPO(c, 12, 26, code),
        )
        add(
            "apo",
            {"fast_period": 12, "slow_period": 26, "ma_type": ma},
            f"APO(close, 12, 26, {ma.upper()})",
            value=talib.APO(c, 12, 26, code),
        )
    add("trix", {"period": 18}, "TRIX(close, 18)", value=talib.TRIX(c, 18))
    add(
        "ultosc",
        {"period_1": 7, "period_2": 14, "period_3": 28},
        "ULTOSC(7, 14, 28)",
        value=talib.ULTOSC(h, lo, c, 7, 14, 28),
    )
    add("imi", {"period": 14}, "IMI(open, close, 14)", value=talib.IMI(o, c, 14))

    # Volatility.
    add("atr", {"period": 14}, "ATR(14)", value=talib.ATR(h, lo, c, 14))
    add("natr", {"period": 14}, "NATR(14)", value=talib.NATR(h, lo, c, 14))
    add("trange", {}, "TRANGE", value=talib.TRANGE(h, lo, c))
    add(
        "stddev",
        {"period": 20, "multiplier": 1.0},
        "STDDEV(close, 20, 1)",
        value=talib.STDDEV(c, 20, 1.0),
    )
    add(
        "stddev",
        {"period": 5, "multiplier": 2.0},
        "STDDEV(close, 5, 2)",
        value=talib.STDDEV(c, 5, 2.0),
    )
    add("var", {"period": 20}, "VAR(close, 20)", value=talib.VAR(c, 20))
    add("avgdev", {"period": 20}, "AVGDEV(close, 20)", value=talib.AVGDEV(c, 20))

    # Volume.
    add("obv", {}, "OBV(close, volume)", value=talib.OBV(c, v))
    add("ad", {}, "AD(high, low, close, volume)", value=talib.AD(h, lo, c, v))
    add(
        "adosc",
        {"fast_period": 3, "slow_period": 10},
        "ADOSC(3, 10)",
        value=talib.ADOSC(h, lo, c, v, 3, 10),
    )

    # Statistics.
    add("linearreg", {"period": 14}, "LINEARREG(close, 14)", value=talib.LINEARREG(c, 14))
    add(
        "linearreg_slope",
        {"period": 14},
        "LINEARREG_SLOPE(close, 14)",
        value=talib.LINEARREG_SLOPE(c, 14),
    )
    add(
        "linearreg_intercept",
        {"period": 14},
        "LINEARREG_INTERCEPT(close, 14)",
        value=talib.LINEARREG_INTERCEPT(c, 14),
    )
    add(
        "linearreg_angle",
        {"period": 14},
        "LINEARREG_ANGLE(close, 14)",
        value=talib.LINEARREG_ANGLE(c, 14),
    )
    add("tsf", {"period": 14}, "TSF(close, 14)", value=talib.TSF(c, 14))
    add("highest", {"period": 14, "source": "high"}, "MAX(high, 14)", value=talib.MAX(h, 14))
    add("lowest", {"period": 14, "source": "low"}, "MIN(low, 14)", value=talib.MIN(lo, 14))
    add("beta", {"period": 5}, "BETA(benchmark, close, 5)", value=talib.BETA(bench, c, 5))
    add("beta", {"period": 20}, "BETA(benchmark, close, 20)", value=talib.BETA(bench, c, 20))
    add("correl", {"period": 20}, "CORREL(close, benchmark, 20)", value=talib.CORREL(c, bench, 20))

    # Price transforms.
    add("avgprice", {}, "AVGPRICE", value=talib.AVGPRICE(o, h, lo, c))
    add("medprice", {}, "MEDPRICE", value=talib.MEDPRICE(h, lo))
    add("typprice", {}, "TYPPRICE", value=talib.TYPPRICE(h, lo, c))
    add("wclprice", {}, "WCLPRICE", value=talib.WCLPRICE(h, lo, c))

    # Candlestick patterns: TA-Lib's integer output, NaN over its lookback.
    for ident, name, params, args in CANDLE_PATTERNS:
        add(
            ident,
            params,
            f"{name}(open, high, low, close{''.join(f', {a}' for a in args)})",
            value=candle(name, o, h, lo, c, *args),
        )
    return cases


# --- More TradingView built-ins ---


def median(x: Series, n: int) -> Series:
    def middle(w: Series) -> float:
        s = sorted(w)
        return s[n // 2] if n % 2 else (s[n // 2 - 1] + s[n // 2]) / 2.0

    return rolling(x, n, middle)


def linreg_channel(x: Series, n: int, k: float) -> tuple[Series, Series, Series]:
    """Ordinary least squares with x = 0 (oldest) .. n - 1 (newest)."""
    up, mid, dn = nans(len(x)), nans(len(x)), nans(len(x))
    for t in range(n - 1, len(x)):
        w = x[t - n + 1 : t + 1]
        mx, my = (n - 1) / 2.0, mean(w)
        slope = sum((i - mx) * (y - my) for i, y in enumerate(w)) / sum(
            (i - mx) ** 2 for i in range(n)
        )
        fitted = [my + slope * (i - mx) for i in range(n)]
        sd = math.sqrt(sum((y - f) ** 2 for y, f in zip(w, fitted, strict=True)) / n)
        mid[t] = fitted[-1]
        up[t], dn[t] = mid[t] + k * sd, mid[t] - k * sd
    return up, mid, dn


def twap(x: Series, ts: list[int], anchor: str) -> Series:
    """Mean of every value since the bar whose anchor period is the current one."""
    out: Series = []
    for t in range(len(x)):
        same = [
            x[i] for i in range(t + 1) if anchor_key(ts[i], anchor) == anchor_key(ts[t], anchor)
        ]
        out.append(mean(same))
    return out


PIVOT_LEVELS = ("pivot", "r1", "r2", "r3", "r4", "r5", "s1", "s2", "s3", "s4", "s5")


def pivot_levels(
    kind: str, op: float, hi: float, lo: float, cl: float, now: float
) -> dict[str, float]:
    """The published formulas, from the previous period's prices and the new period's open."""
    p = (hi + lo + cl) / 3
    r = hi - lo
    if kind == "traditional":
        return {
            "pivot": p,
            "r1": p * 2 - lo,
            "s1": p * 2 - hi,
            "r2": p + r,
            "s2": p - r,
            "r3": p * 2 + (hi - 2 * lo),
            "s3": p * 2 - (2 * hi - lo),
            "r4": p * 3 + (hi - 3 * lo),
            "s4": p * 3 - (3 * hi - lo),
            "r5": p * 4 + (hi - 4 * lo),
            "s5": p * 4 - (4 * hi - lo),
        }
    if kind == "fibonacci":
        out = {"pivot": p}
        for i, f in enumerate((0.382, 0.618, 1.0), start=1):
            out[f"r{i}"], out[f"s{i}"] = p + f * r, p - f * r
        return out
    if kind == "woodie":
        p = (hi + lo + 2 * now) / 4
        r3, s3 = hi + 2 * (p - lo), lo - 2 * (hi - p)
        return {
            "pivot": p,
            "r1": 2 * p - lo,
            "s1": 2 * p - hi,
            "r2": p + r,
            "s2": p - r,
            "r3": r3,
            "s3": s3,
            "r4": r3 + r,
            "s4": s3 - r,
        }
    if kind == "classic":
        out = {"pivot": p, "r1": 2 * p - lo, "s1": 2 * p - hi}
        for i in (2, 3, 4):
            out[f"r{i}"], out[f"s{i}"] = p + (i - 1) * r, p - (i - 1) * r
        return out
    if kind == "dm":
        if op == cl:
            x = hi + lo + 2 * cl
        elif cl > op:
            x = 2 * hi + lo + cl
        else:
            x = 2 * lo + hi + cl
        return {"pivot": x / 4, "r1": x / 2 - lo, "s1": x / 2 - hi}
    out = {"pivot": p}
    for i, d in enumerate((12, 6, 4, 2), start=1):
        out[f"r{i}"], out[f"s{i}"] = cl + 1.1 * r / d, cl - 1.1 * r / d
    out["r5"] = hi / lo * cl
    out["s5"] = cl - (out["r5"] - cl)
    return out


def pivot_points(
    o: Series, h: Series, lo: Series, c: Series, ts: list[int], kind: str, anchor: str
) -> dict[str, Series]:
    """Levels of each period from the one before; the first period, joined halfway, is skipped."""
    out = {name: nans(len(c)) for name in PIVOT_LEVELS}
    keys = [anchor_key(t, anchor) for t in ts]
    periods = sorted(set(keys))
    for before, period in itertools.pairwise(periods[1:]):
        prev = [i for i, k in enumerate(keys) if k == before]
        bars = [i for i, k in enumerate(keys) if k == period]
        levels = pivot_levels(
            kind,
            o[prev[0]],
            max(h[i] for i in prev),
            min(lo[i] for i in prev),
            c[prev[-1]],
            o[bars[0]],
        )
        for name, value in levels.items():
            for i in bars:
                out[name][i] = value
    return out


def chandelier(h: Series, lo: Series, c: Series, n: int, k: float) -> tuple[Series, Series]:
    a = atr(h, lo, c, n)
    long = [x - k * y for x, y in zip(highest(h, n), a, strict=True)]
    short = [x + k * y for x, y in zip(lowest(lo, n), a, strict=True)]
    return long, short


def volatility_stop(
    x: Series, h: Series, lo: Series, c: Series, n: int, k: float
) -> tuple[Series, Series]:
    a = atr(h, lo, c, n)
    start = first_finite(a)
    stop, side = nans(len(c)), nans(len(c))
    since = start  # the bar the current trend began on
    up = True
    for t in range(start, len(c)):
        d = k * a[t]
        extreme = max(x[since : t + 1]) if up else min(x[since : t + 1])
        level = extreme - d if up else extreme + d
        if t > since:
            level = max(stop[t - 1], level) if up else min(stop[t - 1], level)
        if (x[t] >= level) != up:
            up, since = not up, t
            level = x[t] - d if up else x[t] + d
        stop[t], side[t] = level, 1.0 if up else -1.0
    return stop, side


def fractals(x: Series, n: int, sign: float) -> Series:
    """Williams fractals of `sign * x`, written `n` bars after the point."""
    y = [sign * v for v in x]
    out = nans(len(x))
    for p in range(n, len(x) - n):
        if any(y[p + i] >= y[p] for i in range(1, n + 1)):
            continue
        for run in range(5):
            if p - run - n < 0:
                break
            level = all(y[p - i] <= y[p] for i in range(1, run + 1))
            if level and all(y[p - run - i] < y[p] for i in range(1, n + 1)):
                out[p + n] = x[p]
                break
    return out


def swing_points(x: Series, left: int, right: int, sign: float) -> Series:
    y = [sign * v for v in x]
    out = nans(len(x))
    for p in range(left, len(x) - right):
        if y[p] >= max(y[p - left : p]) and y[p] > max(y[p + 1 : p + right + 1]):
            out[p + right] = x[p]
    return out


def zigzag(h: Series, lo: Series, pct: float) -> dict[str, Series]:
    """Replays the bars seen so far from the last turning point, without running state."""
    out = {k: nans(len(h)) for k in ("pivot", "pivot_age", "swing", "swing_age")}
    k = pct / 100.0
    side = 0  # 1: the leg under way rises, -1: it falls, 0: no turning point yet
    start = 0  # first bar of the leg under way
    for t in range(len(h)):
        bars = range(start, t + 1)
        top = max(bars, key=lambda i: (h[i], i))
        bottom = min(bars, key=lambda i: (lo[i], -i))
        turned = None
        if side >= 0 and top != t and lo[t] <= h[top] * (1.0 - k):
            turned = (h[top], top, -1)
        elif side <= 0 and bottom != t and h[t] >= lo[bottom] * (1.0 + k):
            turned = (lo[bottom], bottom, 1)
        if turned is not None:
            price, at, side = turned
            start = t
            top = bottom = t
            out["pivot"][t], out["pivot_age"][t] = price, float(t - at)
        if side != 0:
            at = top if side > 0 else bottom
            out["swing"][t] = h[at] if side > 0 else lo[at]
            out["swing_age"][t] = float(t - at)
    return out


def kst(x: Series, rocs: Sequence[int], smas: Sequence[int], signal: int) -> tuple[Series, Series]:
    parts = [sma(roc(x, r), s) for r, s in zip(rocs, smas, strict=True)]
    value = [sum((k + 1) * p[t] for k, p in enumerate(parts)) for t in range(len(x))]
    return value, sma(value, signal)


def stochastic_momentum(
    h: Series, lo: Series, c: Series, n: int, smooth: int, signal: int
) -> tuple[Series, Series]:
    hh, ll = highest(h, n), lowest(lo, n)
    rel = [x - (a + b) / 2.0 for x, a, b in zip(c, hh, ll, strict=True)]
    rng = [a - b for a, b in zip(hh, ll, strict=True)]
    num, den = ema(ema(rel, smooth), smooth), ema(ema(rng, smooth), smooth)
    value = [
        NAN if isnan(d) else (0.0 if d == 0.0 else 200.0 * a / d)
        for a, d in zip(num, den, strict=True)
    ]
    return value, ema(value, signal)


def swma(x: Series) -> Series:
    return rolling(x, 4, lambda w: (w[0] + 2.0 * w[1] + 2.0 * w[2] + w[3]) / 6.0)


def relative_vigor(o: Series, h: Series, lo: Series, c: Series, n: int) -> tuple[Series, Series]:
    num = rolling_sum(swma([a - b for a, b in zip(c, o, strict=True)]), n)
    den = rolling_sum(swma([a - b for a, b in zip(h, lo, strict=True)]), n)
    value = [
        NAN if isnan(d) else (0.0 if d == 0.0 else a / d) for a, d in zip(num, den, strict=True)
    ]
    return value, swma(value)


def relative_volatility(x: Series, n: int, smooth: int) -> Series:
    dev = rolling(x, n, pstdev)
    d = change(x)
    up = [
        NAN if isnan(s) or isnan(v) else (s if v > 0 else 0.0) for s, v in zip(dev, d, strict=True)
    ]
    dn = [
        NAN if isnan(s) or isnan(v) else (0.0 if v > 0 else s) for s, v in zip(dev, d, strict=True)
    ]
    return [
        NAN if isnan(a) else (0.0 if a + b == 0.0 else 100.0 * a / (a + b))
        for a, b in zip(ema(up, smooth), ema(dn, smooth), strict=True)
    ]


def pearson(a: Sequence[float], b: Sequence[float]) -> float:
    ma, mb = mean(a), mean(b)
    num = sum((x - ma) * (y - mb) for x, y in zip(a, b, strict=True))
    den = math.sqrt(sum((x - ma) ** 2 for x in a) * sum((y - mb) ** 2 for y in b))
    return 0.0 if den == 0.0 else num / den


def rank_correlation(x: Series, n: int) -> Series:
    """Spearman: Pearson correlation of the bar number with the average rank of the price."""

    def one(w: Series) -> float:
        ranks = [sum(v < u for v in w) + (sum(v == u for v in w) + 1) / 2.0 for u in w]
        return 100.0 * pearson(list(range(n)), ranks)

    return rolling(x, n, one)


def trend_strength(x: Series, n: int) -> Series:
    return rolling(x, n, lambda w: pearson(list(range(n)), w))


def bbtrend(x: Series, short: int, long: int, mult: float) -> Series:
    su, sm, sl = bbands(x, short, mult)
    lu, _, ll = bbands(x, long, mult)
    return [
        (abs(sl[t] - ll[t]) - abs(su[t] - lu[t])) / sm[t] * 100.0 if not isnan(ll[t]) else NAN
        for t in range(len(x))
    ]


def klinger(
    h: Series, lo: Series, c: Series, v: Series, fast: int, slow: int, signal: int
) -> tuple[Series, Series]:
    tp = hlc3(h, lo, c)
    # Two sums of the same prices can differ in the last bit; that is no fall.
    signed = [NAN] + [
        v[t] if tp[t] >= tp[t - 1] or math.isclose(tp[t], tp[t - 1], rel_tol=2e-14) else -v[t]
        for t in range(1, len(tp))
    ]
    value = [a - b for a, b in zip(ema(signed, fast), ema(signed, slow), strict=True)]
    return value, ema(value, signal)


def volume_index(c: Series, v: Series, falling: bool) -> Series:
    out = [1000.0]
    for t in range(1, len(c)):
        counts = v[t] < v[t - 1] if falling else v[t] > v[t - 1]
        out.append(out[-1] * (c[t] / c[t - 1]) if counts else out[-1])
    return out


def technical_ratings(h: Series, lo: Series, c: Series, v: Series) -> dict[str, Series]:
    """TradingView's published rules, bar by bar; indicators still warming up do not vote."""
    ha, la, ca = (np.asarray(x, dtype=np.float64) for x in (h, lo, c))
    lines = [f(c, n) for n in (10, 20, 30, 50, 100, 200) for f in (sma, ema)]
    lines += [hma(c, 9), vwma(c, v, 20)]
    cloud = ichimoku(h, lo, c, 9, 26, 52)
    rsi14 = rsi(c, 14)
    k, d = (list(x) for x in talib.STOCH(ha, la, ca, 14, 3, 0, 3, 0))
    cci = list(talib.CCI(ha, la, ca, 20))
    adx, plus, minus = (list(f(ha, la, ca, 14)) for f in (talib.ADX, talib.PLUS_DI, talib.MINUS_DI))
    mid = hl2(h, lo)
    ao = [a - b for a, b in zip(sma(mid, 5), sma(mid, 34), strict=True)]
    mom = [NAN if t < 10 else c[t] - c[t - 10] for t in range(len(c))]
    macd, macd_signal, _ = (list(x) for x in talib.MACD(ca, 12, 26, 9))
    r = np.asarray(rsi14)
    rk, rd = (list(x) for x in talib.STOCH(r, r, r, 14, 3, 0, 3, 0))
    wr = list(talib.WILLR(ha, la, ca, 14))
    e13, e50 = ema(c, 13), ema(c, 50)
    bull = [a - b for a, b in zip(h, e13, strict=True)]
    bear = [a - b for a, b in zip(lo, e13, strict=True)]
    uo = list(talib.ULTOSC(ha, la, ca, 7, 14, 28))
    out = {name: nans(len(c)) for name in ("value", "averages", "oscillators")}
    for t in range(len(c)):
        # Each ballot is (values the rule needs, buy, sell); a NaN among the values: no vote.
        ma = [([x[t]], x[t] < c[t], x[t] > c[t]) for x in lines]
        a, b, base, conv = (cloud[n][t] for n in ("span_a", "span_b", "base", "conversion"))
        ma.append(([a, b, base, conv], c[t] > conv > base > a > b, c[t] < conv < base < a < b))
        p = t - 1

        def back(x: Series, n: int = 1, t: int = t) -> float:
            return x[t - n] if t >= n else NAN

        osc = [
            (
                [rsi14[t], back(rsi14)],
                rsi14[t] < 30 and rsi14[t] > rsi14[p],
                rsi14[t] > 70 and rsi14[t] < rsi14[p],
            ),
            ([k[t], d[t]], d[t] < k[t] < 20, 80 < k[t] < d[t]),
            ([cci[t], back(cci)], cci[p] < cci[t] < -100, 100 < cci[t] < cci[p]),
            (
                [adx[t], back(adx)],
                adx[t] > max(20.0, adx[p]) and plus[t] > minus[t],
                adx[t] > max(20.0, adx[p]) and plus[t] < minus[t],
            ),
            (
                [ao[t], back(ao), back(ao, 2)],
                ao[t] > 0 and (ao[p] <= 0 or (ao[t] > ao[p] and ao[p] < ao[t - 2])),
                ao[t] < 0 and (ao[p] >= 0 or (ao[t] < ao[p] and ao[p] > ao[t - 2])),
            ),
            ([mom[t], back(mom)], mom[t] > mom[p], mom[t] < mom[p]),
            ([macd[t], macd_signal[t]], macd[t] > macd_signal[t], macd[t] < macd_signal[t]),
            (
                [rk[t], rd[t], e50[t]],
                c[t] < e50[t] and rd[t] < rk[t] < 20,
                c[t] > e50[t] and 80 < rk[t] < rd[t],
            ),
            ([wr[t], back(wr)], wr[p] < wr[t] < -80, -20 < wr[t] < wr[p]),
            (
                [back(bull), e50[t]],
                c[t] > e50[t] and bear[p] < bear[t] < 0,
                c[t] < e50[t] and 0 < bull[t] < bull[p],
            ),
            ([uo[t]], uo[t] > 70, uo[t] < 30),
        ]
        rated: list[float] = []
        for name, ballots in (("averages", ma), ("oscillators", osc)):
            votes = [
                (1.0 if buy else (-1.0 if sell else 0.0))
                for needs, buy, sell in ballots
                if not any(isnan(x) for x in needs)
            ]
            if votes:
                out[name][t] = mean(votes)
                rated.append(out[name][t])
        if rated:
            out["value"][t] = mean(rated)
    return out


def definitional_cases(raw: dict[str, Any]) -> tuple[list[Case], dict[str, Any]]:
    o: Series = raw["open"]
    h: Series = raw["high"]
    lo: Series = raw["low"]
    c: Series = raw["close"]
    v: Series = raw["volume"]
    ts: list[int] = raw["ts_open"]
    cases: list[Case] = []

    def add(ident: str, params: dict[str, Any], formula: str, **outputs: Series) -> None:
        cases.append(
            {
                "id": ident,
                "params": params,
                "reference": formula,
                "outputs": {k: to_json_series(x) for k, x in outputs.items()},
            }
        )

    add("rma", {"period": 14}, "Wilder RMA, alpha 1/n, SMA seed", value=rma(c, 14))
    add("hma", {"period": 20}, "WMA(2*WMA(n/2) - WMA(n), floor(sqrt n))", value=hma(c, 20))
    add("hma", {"period": 9}, "WMA(2*WMA(n/2) - WMA(n), floor(sqrt n))", value=hma(c, 9))
    add("vwma", {"period": 20}, "sum(close*volume)/sum(volume)", value=vwma(c, v, 20))
    add(
        "alma",
        {"period": 9, "offset": 0.85, "sigma": 6.0},
        "Arnaud Legoux MA",
        value=alma(c, 9, 0.85, 6.0),
    )
    add("mcginley", {"period": 14}, "McGinley Dynamic", value=mcginley(c, 14))
    up, mid, dn = keltner(c, h, lo, c, 20, 2.0, 10)
    add(
        "keltner",
        {"period": 20, "multiplier": 2.0, "atr_period": 10},
        "EMA(close, 20) +/- 2 * ATR(10)",
        upper=up,
        middle=mid,
        lower=dn,
    )
    up, mid, dn = donchian(h, lo, 20)
    add(
        "donchian",
        {"period": 20},
        "highest(high), lowest(low), midpoint",
        upper=up,
        middle=mid,
        lower=dn,
    )
    for kind in ("sma", "ema"):
        up, mid, dn = envelopes(c, 20, 10.0, kind)
        add(
            "envelopes",
            {"period": 20, "percent": 10.0, "ma_type": kind},
            f"{kind.upper()}(close, 20) * (1 +/- 10%)",
            upper=up,
            middle=mid,
            lower=dn,
        )
    line, direction = supertrend(h, lo, c, 10, 3.0)
    add(
        "supertrend",
        {"atr_period": 10, "factor": 3.0},
        "Supertrend(10, 3)",
        value=line,
        direction=direction,
    )
    add(
        "ichimoku",
        {"conversion_period": 9, "base_period": 26, "span_b_period": 52, "displacement": 26},
        "Ichimoku Kinko Hyo (unshifted values)",
        **ichimoku(h, lo, c, 9, 26, 52),
    )
    up, mid, dn = bbands(c, 20, 2.0)
    pct_b = [
        NAN if isnan(u) or u == d_ else (x - d_) / (u - d_)
        for x, u, d_ in zip(c, up, dn, strict=True)
    ]
    width = [
        NAN if isnan(m) or m == 0.0 else (u - d_) / m for u, m, d_ in zip(up, mid, dn, strict=True)
    ]
    add(
        "bb_percent_b",
        {"period": 20, "multiplier": 2.0},
        "(close - lower)/(upper - lower)",
        value=pct_b,
    )
    add("bb_bandwidth", {"period": 20, "multiplier": 2.0}, "(upper - lower)/middle", value=width)
    val, sig = tsi(c, 25, 13, 13)
    add(
        "tsi",
        {"long_period": 25, "short_period": 13, "signal_period": 13},
        "100 * EMA(EMA(change))/EMA(EMA(|change|))",
        value=val,
        signal=sig,
    )
    mid2 = hl2(h, lo)
    add(
        "awesome_oscillator",
        {"fast_period": 5, "slow_period": 34},
        "SMA(hl2,5) - SMA(hl2,34)",
        value=[a - b for a, b in zip(sma(mid2, 5), sma(mid2, 34), strict=True)],
    )
    vp, vm = vortex(h, lo, c, 14)
    add("vortex", {"period": 14}, "sum|h - l[1]| / sum TR", plus=vp, minus=vm)
    add("cmf", {"period": 20}, "Chaikin Money Flow", value=cmf(h, lo, c, v, 20))
    add("efi", {"period": 13}, "EMA(change(close) * volume, 13)", value=efi(c, v, 13))
    add(
        "eom",
        {"period": 14, "divisor": 10000.0},
        "SMA(div * change(hl2) * (h-l) / volume)",
        value=eom(h, lo, v, 14, 10000.0),
    )
    add(
        "coppock",
        {"wma_period": 10, "long_roc_period": 14, "short_roc_period": 11},
        "WMA(ROC(14) + ROC(11), 10)",
        value=coppock(c, 10, 14, 11),
    )
    add("dpo", {"period": 21}, "close - SMA(close, n)[n/2 + 1]", value=dpo(c, 21))
    add(
        "mass_index",
        {"ema_period": 9, "sum_period": 25},
        "sum(EMA(range)/EMA(EMA(range)))",
        value=mass_index(h, lo, 9, 25),
    )
    add(
        "choppiness",
        {"period": 14},
        "100 log10(sum TR / range) / log10 n",
        value=choppiness(h, lo, c, 14),
    )
    add("ulcer_index", {"period": 14}, "sqrt(SMA(drawdown^2))", value=ulcer_index(c, 14))
    add(
        "historical_volatility",
        {"period": 10, "periods_per_year": 365.0},
        "100 * stdev(log returns) * sqrt(periods per year)",
        value=historical_volatility(c, 10, 365.0),
    )
    add("pvt", {}, "cumulative change/close[1] * volume", value=pvt(c, v))
    for anchor, mult in (("day", 1.0), ("week", 2.0), ("month", 1.0)):
        up, mid, dn = vwap(h, lo, c, v, ts, anchor, mult)
        add(
            "vwap",
            {"anchor": anchor, "band_multiplier": mult},
            f"anchored VWAP of hlc3, reset each UTC {anchor}",
            upper=up,
            vwap=mid,
            lower=dn,
        )
    add(
        "alligator",
        {
            "jaw_period": 13,
            "teeth_period": 8,
            "lips_period": 5,
            "jaw_offset": 8,
            "teeth_offset": 5,
            "lips_offset": 3,
        },
        "SMMA(hl2) 13/8/5 (unshifted values)",
        **alligator(h, lo, 13, 8, 5),
    )
    add(
        "connors_rsi",
        {"rsi_period": 3, "streak_period": 2, "rank_period": 100},
        "(RSI(3) + RSI(streak, 2) + percentrank(ROC(1), 100)) / 3",
        value=connors_rsi(c, 3, 2, 100),
    )
    add(
        "volume_oscillator",
        {"short_period": 5, "long_period": 10},
        "100 * (EMA(v,5) - EMA(v,10)) / EMA(v,10)",
        value=volume_oscillator(v, 5, 10),
    )
    fish, trig = fisher(h, lo, 9)
    add("fisher", {"period": 9}, "Ehlers Fisher transform of hl2", value=fish, trigger=trig)

    add("median", {"period": 9}, "median of the last 9 closes", value=median(c, 9))
    add("median", {"period": 4}, "median of the last 4 closes", value=median(c, 4))
    for kind, f in (("sma", sma), ("ema", ema)):
        add(
            "ma_ribbon",
            {"ma_type": kind, "period_1": 20, "period_2": 50, "period_3": 100, "period_4": 200},
            f"{kind.upper()} of the close over 20, 50, 100 and 200 bars",
            **{f"ma_{i}": f(c, n) for i, n in enumerate((20, 50, 100, 200), start=1)},
        )
    up, mid, dn = linreg_channel(c, 100, 2.0)
    add(
        "linreg_channel",
        {"period": 100, "deviations": 2.0},
        "OLS end point +/- 2 residual standard deviations",
        upper=up,
        middle=mid,
        lower=dn,
    )
    ohlc4 = [(a + b + d + e) / 4.0 for a, b, d, e in zip(o, h, lo, c, strict=True)]
    for anchor in ("day", "week", "month", "quarter", "year"):
        add(
            "twap",
            {"source": "ohlc4", "anchor": anchor},
            f"mean of ohlc4 since the UTC {anchor} began",
            value=twap(ohlc4, ts, anchor),
        )
    for kind in ("traditional", "fibonacci", "woodie", "classic", "dm", "camarilla"):
        add(
            "pivot_points",
            {"kind": kind, "anchor": "day"},
            f"{kind} pivot levels of the previous UTC day",
            **pivot_points(o, h, lo, c, ts, kind, "day"),
        )
    # Hourly bars: "auto" is the week.
    add(
        "pivot_points",
        {"kind": "traditional", "anchor": "auto"},
        "traditional pivot levels of the previous week",
        **pivot_points(o, h, lo, c, ts, "traditional", "week"),
    )
    long, short = chandelier(h, lo, c, 22, 3.0)
    add(
        "chandelier_exit",
        {"period": 22, "multiplier": 3.0},
        "highest(high, 22) - 3 ATR(22), lowest(low, 22) + 3 ATR(22)",
        long=long,
        short=short,
    )
    long, short = chandelier(h, lo, c, 10, 1.0)
    add(
        "chande_kroll_stop",
        {"atr_period": 10, "multiplier": 1.0, "stop_period": 9},
        "lowest(lowest(low, 10) + ATR(10), 9), highest(highest(high, 10) - ATR(10), 9)",
        long=lowest(short, 9),
        short=highest(long, 9),
    )
    for n, k in ((20, 2.0), (10, 1.0)):
        stop, side = volatility_stop(c, h, lo, c, n, k)
        add(
            "volatility_stop",
            {"period": n, "multiplier": k},
            f"{k} ATR({n}) behind the best close of the trend",
            value=stop,
            direction=side,
        )
    for n in (2, 1):
        add(
            "williams_fractals",
            {"period": n},
            f"fractals with {n} bars a side, on the bar that confirms them",
            high=fractals(h, n, 1.0),
            low=fractals(lo, n, -1.0),
        )
    for left, right in ((10, 10), (4, 2)):
        add(
            "pivots_high_low",
            {"left_bars": left, "right_bars": right},
            f"swing points, {left} bars before and {right} after, on the bar that confirms them",
            high=swing_points(h, left, right, 1.0),
            low=swing_points(lo, left, right, -1.0),
        )
    for pct in (5.0, 1.5):
        add(
            "zigzag",
            {"deviation": pct},
            f"turning points reversed by {pct}%, on the bar that confirms them",
            **zigzag(h, lo, pct),
        )
    add(
        "technical_ratings",
        {},
        "TradingView's published voting rules over 15 averages and 11 oscillators",
        **technical_ratings(h, lo, c, v),
    )
    ao = [a - b for a, b in zip(sma(mid2, 5), sma(mid2, 34), strict=True)]
    add(
        "accelerator_oscillator",
        {"fast_period": 5, "slow_period": 34, "signal_period": 5},
        "AO - SMA(AO, 5)",
        value=[a - b for a, b in zip(ao, sma(ao, 5), strict=True)],
    )
    e13 = ema(c, 13)
    add(
        "bull_bear_power",
        {"period": 13},
        "high + low - 2 EMA(close, 13)",
        value=[a + b - 2.0 * e for a, b, e in zip(h, lo, e13, strict=True)],
    )
    val, sig = kst(c, (10, 15, 20, 30), (10, 10, 10, 15), 9)
    add(
        "kst",
        {
            "roc_period_1": 10,
            "roc_period_2": 15,
            "roc_period_3": 20,
            "roc_period_4": 30,
            "sma_period_1": 10,
            "sma_period_2": 10,
            "sma_period_3": 10,
            "sma_period_4": 15,
            "signal_period": 9,
        },
        "sum(k * SMA(ROC)) for k = 1..4, SMA(9) signal",
        value=val,
        signal=sig,
    )
    val, sig = stochastic_momentum(h, lo, c, 10, 3, 3)
    add(
        "stochastic_momentum",
        {"period": 10, "smoothing": 3, "signal_period": 3},
        "200 * EMA(EMA(close - middle)) / EMA(EMA(range))",
        value=val,
        signal=sig,
    )
    val, sig = tsi(c, 20, 5, 5)
    val, sig = [x / 100.0 for x in val], [x / 100.0 for x in sig]
    add(
        "smi_ergodic",
        {"long_period": 20, "short_period": 5, "signal_period": 5},
        "TSI(20, 5) / 100, EMA(5) signal and their difference",
        value=val,
        signal=sig,
        histogram=[a - b for a, b in zip(val, sig, strict=True)],
    )
    val, sig = relative_vigor(o, h, lo, c, 10)
    add(
        "relative_vigor",
        {"period": 10},
        "sum(SWMA(close - open)) / sum(SWMA(high - low)), SWMA signal",
        value=val,
        signal=sig,
    )
    add(
        "relative_volatility",
        {"period": 10, "smoothing": 14},
        "100 * EMA(stdev on rises) / EMA(stdev), 10 and 14 bars",
        value=relative_volatility(c, 10, 14),
    )
    add(
        "rank_correlation",
        {"short_period": 10, "mid_period": 30, "long_period": 50},
        "Spearman correlation of price and time, times 100",
        short=rank_correlation(c, 10),
        mid=rank_correlation(c, 30),
        long=rank_correlation(c, 50),
    )
    add(
        "trend_strength",
        {"period": 14},
        "Pearson correlation of price and bar number",
        value=trend_strength(c, 14),
    )
    ca, ha, la = (np.asarray(x, dtype=np.float64) for x in (c, h, lo))
    add(
        "woodies_cci",
        {"cci_period": 14, "turbo_period": 6},
        "TA-Lib CCI(14) and CCI(6)",
        cci=list(talib.CCI(ha, la, ca, 14)),
        turbo=list(talib.CCI(ha, la, ca, 6)),
    )
    add(
        "adr",
        {"period": 14},
        "SMA(high - low, 14)",
        value=sma([a - b for a, b in zip(h, lo, strict=True)], 14),
    )
    add(
        "bbtrend",
        {"short_period": 20, "long_period": 50, "multiplier": 2.0},
        "100 * (|lower20 - lower50| - |upper20 - upper50|) / middle20",
        value=bbtrend(c, 20, 50, 2.0),
    )
    val, sig = klinger(h, lo, c, v, 34, 55, 13)
    add(
        "klinger",
        {"fast_period": 34, "slow_period": 55, "signal_period": 13},
        "EMA(signed volume, 34) - EMA(signed volume, 55), EMA(13) signal",
        value=val,
        signal=sig,
    )
    val = volume_oscillator(v, 12, 26)
    sig = ema(val, 9)
    add(
        "pvo",
        {"fast_period": 12, "slow_period": 26, "signal_period": 9},
        "100 * (EMA(v, 12) - EMA(v, 26)) / EMA(v, 26), EMA(9) signal",
        value=val,
        signal=sig,
        histogram=[a - b for a, b in zip(val, sig, strict=True)],
    )
    for ident, falling in (("nvi", True), ("pvi", False)):
        val = volume_index(c, v, falling)
        add(
            ident,
            {"signal_period": 50},
            f"1000 compounded with the return on bars of {'less' if falling else 'more'} volume",
            value=val,
            signal=ema(val, 50),
        )
    add(
        "net_volume",
        {},
        "volume with the sign of the close's change",
        value=[NAN] + [v[t] * ((c[t] > c[t - 1]) - (c[t] < c[t - 1])) for t in range(1, len(c))],
    )
    add(
        "relative_volume",
        {"period": 20},
        "volume / mean volume of the 20 bars before",
        value=[NAN if t < 20 else v[t] / mean(v[t - 20 : t]) for t in range(len(v))],
    )

    profiles = {
        "rows_24_va_70": volume_profile(h, lo, v, 24, 0.7),
        "rows_7_va_50": volume_profile(h, lo, v, 7, 0.5),
    }
    return cases, profiles


def dump(name: str, payload: Any) -> None:
    path = OUT_DIR / name
    with path.open("w", encoding="utf-8") as fh:
        json.dump(payload, fh, allow_nan=False, separators=(",", ":"))
        fh.write("\n")
    print(f"wrote {path.relative_to(OUT_DIR.parents[1])} ({path.stat().st_size} bytes)")


def main() -> None:
    raw = make_input()
    arrays = {k: np.asarray(raw[k], dtype=np.float64) for k in raw if k != "ts_open"}
    self_check(arrays)
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    generator = {
        "script": "scripts/reference/indicator_fixtures.py",
        "talib": talib.__version__,
        "numpy": np.__version__,
        "seed": SEED,
    }
    dump("ohlcv.json", {"generator": generator, **raw})
    dump("talib.json", {"generator": generator, "cases": talib_cases(arrays)})
    cases, profiles = definitional_cases(raw)
    dump("definitional.json", {"generator": generator, "cases": cases, "volume_profiles": profiles})
    candles = make_candles()
    o, h, lo, c = (
        np.asarray(candles[k], dtype=np.float64) for k in ("open", "high", "low", "close")
    )
    pattern_cases = [
        {
            "id": ident,
            "params": params,
            "reference": f"{name}(open, high, low, close{''.join(f', {a}' for a in args)})",
            "outputs": {"value": to_json_series(candle(name, o, h, lo, c, *args))},
        }
        for ident, name, params, args in CANDLE_PATTERNS
    ]
    dump("candles.json", {"generator": generator, **candles, "cases": pattern_cases})


if __name__ == "__main__":
    main()
