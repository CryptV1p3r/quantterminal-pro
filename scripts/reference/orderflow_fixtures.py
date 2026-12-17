# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Generates the reference fixtures that pin quant-core's order flow and session analytics.

Everything here is an independent, deliberately plain implementation of what
``crates/quant-core/src/orderflow`` and ``crates/quant-core/src/sessions.rs`` document, written
in a different shape from the Rust code:

* prices go to ticks through ``decimal.Decimal`` (exact decimal arithmetic), not float division;
* the tick test looks back for the last *different* price instead of carrying the last change;
* footprint bars group trades by bucket first, then fill dense ``dict`` rows;
* cumulative delta candles come from closed-form sums since the last reset, not a running total;
* icebergs are found per price level: each level's events are cut into episodes and each
  episode is scored afterwards;
* absorption re-sums the window from scratch for every trade.

The input is a synthetic 15-minute tape on a 0.1 tick grid with a level-2 book (snapshot, then
deltas, resynchronising snapshots that drop a level), an iceberg seller and a heavily absorbed
bid; plus four days of 5-minute bars with session windows, a session that starts after its
initial balance period, an empty session and zero-volume bars. Sizes are multiples of 1/8, so
every volume sum is exact in binary floating point and Rust must match to the last bit.

Output goes to ``fixtures/orderflow/``: ``tape.json`` (trades and book), ``expected.json``
(classification, quotes, book snapshots, footprints, profiles, delta bars, icebergs, absorption)
and ``sessions.json`` (bars, windows and session analytics). Regenerate with:

    uv run scripts/reference/orderflow_fixtures.py
"""

from __future__ import annotations

import json
import math
import random
import statistics
from datetime import UTC, datetime
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path
from typing import Any

OUT_DIR = Path(__file__).resolve().parents[2] / "fixtures" / "orderflow"
SEED = 20_261_210
TICK = Decimal("0.1")
HOUR = 3_600_000
DAY = 24 * HOUR
DAY0 = int(datetime(2026, 12, 7, tzinfo=UTC).timestamp() * 1000)  # sessions start here
T0 = int(datetime(2026, 12, 8, 7, tzinfo=UTC).timestamp() * 1000)  # the tape starts here
MINUTES = 15
BASE_TICK = 970_000  # 97,000.0
NAN = float("nan")

Json = dict[str, Any]


def price_of(tick: int) -> float:
    return float(Decimal(tick) * TICK)


def tick_of(price: float) -> int:
    return int((Decimal(repr(price)) / TICK).to_integral_value(rounding=ROUND_HALF_UP))


def clean(x: Any) -> Any:
    """NaN and infinities become JSON null, as serde_json writes them."""
    if isinstance(x, float) and not math.isfinite(x):
        return None
    if isinstance(x, dict):
        return {k: clean(v) for k, v in x.items()}
    if isinstance(x, list | tuple):
        return [clean(v) for v in x]
    return x


# ---------------------------------------------------------------------------------------------
# Synthetic tape and book


def generate_tape() -> tuple[Json, Json]:
    rng = random.Random(SEED)

    def trade_size(scale: float = 1.0) -> float:
        # Multiples of 1/8: exact in binary, so sums do not depend on their order.
        return (1 + int(rng.random() ** 3 * 40 * scale)) / 8

    def depth_size() -> float:
        return (8 + int(rng.random() * 120)) / 8

    bids: dict[int, float] = {}
    asks: dict[int, float] = {}
    trades: Json = {"ts_ms": [], "price": [], "size": [], "side": []}
    book: Json = {"ts_ms": [], "side": [], "price": [], "size": [], "snapshot": []}

    def emit(t: int, side: int, tick: int, size: float, snapshot: int = 0) -> None:
        book["ts_ms"].append(t)
        book["side"].append(side)
        book["price"].append(price_of(tick))
        book["size"].append(size)
        book["snapshot"].append(snapshot)

    def set_level(t: int, side: int, tick: int, size: float) -> None:
        levels = bids if side > 0 else asks
        if size > 0:
            levels[tick] = size
        else:
            levels.pop(tick, None)
        emit(t, side, tick, size)

    def print_trade(t: int, tick: int, size: float, side: int) -> None:
        trades["ts_ms"].append(t)
        trades["price"].append(price_of(tick))
        trades["size"].append(size)
        trades["side"].append(side)

    def snapshot(t: int, drop: bool) -> None:
        if drop:
            # A resync: one deep level vanished without a delta; the snapshot simply lacks it.
            levels = bids if rng.random() < 0.5 else asks
            ordered = sorted(levels, reverse=levels is bids)
            if len(ordered) > 6:
                levels.pop(ordered[5 + int(rng.random() * (len(ordered) - 5))])
        for tick in sorted(bids, reverse=True):
            emit(t, 1, tick, bids[tick], 1)
        for tick in sorted(asks):
            emit(t, -1, tick, asks[tick], 1)

    for d in range(10):
        bids[BASE_TICK - d] = depth_size()
        asks[BASE_TICK + 1 + d] = depth_size()
    t = T0
    snapshot(t, drop=False)
    end = T0 + MINUTES * 60_000
    next_snapshot = T0 + 300_000
    iceberg: dict[str, Any] | None = None
    absorbing: int | None = None
    while True:
        t += int(rng.random() ** 2 * 400)
        if t >= end:
            break
        if t >= next_snapshot:
            snapshot(t, drop=True)
            next_snapshot += 300_000
            continue
        minute = (t - T0) // 60_000
        if minute == 5 and iceberg is None:
            # An iceberg seller joins at the best offer: 2 lots shown, 60 hidden.
            tick = min(asks)
            iceberg = {"tick": tick, "display": 2.0, "hidden": 60.0, "done": False}
            set_level(t, -1, tick, 2.0)
        if minute >= 8 and iceberg is not None:
            iceberg["done"] = True
        if minute == 10 and absorbing is None:
            absorbing = max(bids)
            set_level(t, 1, absorbing, 400.0)
        if minute >= 12:
            absorbing = None
        ice_live = iceberg is not None and not iceberg["done"] and iceberg["tick"] in asks
        if ice_live:
            p_buy = 0.72
        elif absorbing is not None:
            p_buy = 0.22
        else:
            p_buy = 0.5 + 0.15 * math.sin(minute)
        protected = {absorbing, iceberg["tick"] if ice_live and iceberg else None}
        r = rng.random()
        best_bid, best_ask = max(bids), min(asks)
        if r < 0.45:
            side = 1 if rng.random() < p_buy else -1
            if side > 0:
                tick = best_ask
                avail = asks[tick]
                size = trade_size()
                if ice_live and iceberg is not None and tick == iceberg["tick"]:
                    size = min(size * 2, avail + iceberg["hidden"])
                    rest = avail - size
                    if rest <= 0:
                        iceberg["hidden"] += rest
                        refill = min(iceberg["display"], iceberg["hidden"])
                        iceberg["hidden"] -= refill
                        rest = refill
                else:
                    size = min(size, avail)
                    rest = avail - size
                print_trade(t, tick, size, side)
                set_level(t, -1, tick, rest)
                if rest == 0:
                    set_level(t, -1, max(asks) + 1, depth_size())
            else:
                tick = best_bid
                avail = bids[tick]
                size = min(trade_size(4.0 if absorbing is not None else 1.0), avail)
                rest = avail - size
                if tick == absorbing and rest < 100:
                    rest = 400.0  # the passive buyer re-ups
                print_trade(t, tick, size, side)
                set_level(t, 1, tick, rest)
                if rest == 0:
                    set_level(t, 1, min(bids) - 1, depth_size())
        elif r < 0.47:
            # A midpoint print (hidden or negotiated) when the spread is an even number of ticks.
            spread = best_ask - best_bid
            if spread >= 2 and spread % 2 == 0:
                tick = (best_bid + best_ask) // 2
                print_trade(t, tick, trade_size(), 1 if rng.random() < 0.5 else -1)
        else:
            side = 1 if rng.random() < 0.5 else -1
            levels = bids if side > 0 else asks
            ordered = sorted(levels, reverse=side > 0)
            spread = best_ask - best_bid
            q = rng.random()
            if spread >= 2 and q < 0.5:
                set_level(t, side, (best_bid + 1) if side > 0 else (best_ask - 1), depth_size())
            elif q < 0.75:
                tick = ordered[int(rng.random() ** 2 * len(ordered))]
                if tick not in protected:
                    set_level(t, side, tick, depth_size())
            elif q < 0.88:
                if len(ordered) > 6:
                    tick = ordered[1 + int(rng.random() * (len(ordered) - 1))]
                    if tick not in protected:
                        set_level(t, side, tick, 0.0)
            elif len(ordered) < 14:
                set_level(t, side, (min(bids) - 1) if side > 0 else (max(asks) + 1), depth_size())
    return trades, book


# ---------------------------------------------------------------------------------------------
# Book replay, quotes, classification


def snapshot_starts(book: Json) -> list[bool]:
    ts, snap = book["ts_ms"], book["snapshot"]
    return [
        snap[u] == 1 and (u == 0 or snap[u - 1] != 1 or ts[u - 1] != ts[u]) for u in range(len(ts))
    ]


def replay_states(
    book: Json, times: list[float], strictly_before: bool
) -> list[tuple[dict[int, float], dict[int, float]]]:
    """Book (bids, asks by tick) after the updates stamped before (or at) each time."""
    starts = snapshot_starts(book)
    bids: dict[int, float] = {}
    asks: dict[int, float] = {}
    out = []
    u = 0
    n = len(book["ts_ms"])
    for t in times:
        while u < n and (book["ts_ms"][u] < t if strictly_before else book["ts_ms"][u] <= t):
            if starts[u]:
                bids, asks = {}, {}
            levels = bids if book["side"][u] > 0 else asks
            tick = tick_of(book["price"][u])
            if book["size"][u] > 0:
                levels[tick] = book["size"][u]
            else:
                levels.pop(tick, None)
            u += 1
        out.append((dict(bids), dict(asks)))
    return out


def prevailing_quotes(book: Json, trade_ts: list[float]) -> Json:
    states = replay_states(book, trade_ts, strictly_before=True)
    return {
        "bid": [price_of(max(b)) if b else NAN for b, _ in states],
        "ask": [price_of(min(a)) if a else NAN for _, a in states],
    }


def book_snapshots(book: Json, at_ms: list[float], depth: int) -> list[Json]:
    out = []
    for t, (bids, asks) in zip(
        at_ms, replay_states(book, at_ms, strictly_before=False), strict=True
    ):
        out.append(
            {
                "ts_ms": t,
                "bids": [
                    {"price": price_of(k), "size": bids[k]}
                    for k in sorted(bids, reverse=True)[:depth]
                ],
                "asks": [{"price": price_of(k), "size": asks[k]} for k in sorted(asks)[:depth]],
                "bid_levels": len(bids),
                "ask_levels": len(asks),
            }
        )
    return out


def classify(price: list[float], quotes: Json) -> Json:
    """Lee-Ready: the quote midpoint first, then the tick test against the last different price."""
    sides: list[int] = []
    rules: list[str] = []
    for i, p in enumerate(price):
        b, a = quotes["bid"][i], quotes["ask"][i]
        if math.isfinite(b) and math.isfinite(a) and b <= a and p != (b + a) / 2:
            sides.append(1 if p > (b + a) / 2 else -1)
            rules.append("quote")
            continue
        j = i - 1
        while j >= 0 and price[j] == p:
            j -= 1
        if j >= 0:
            sides.append(1 if p > price[j] else -1)
            rules.append("tick")
        else:
            sides.append(0)
            rules.append("none")
    return {"side": sides, "rule": rules}


# ---------------------------------------------------------------------------------------------
# Profiles and footprints


def value_area(vols: list[float], share: float) -> tuple[int, int, int]:
    """POC (lowest row on a tie) and the value area grown one row at a time toward the larger
    neighbour, both sides on a tie, until it holds ``share`` of the volume."""
    last = len(vols) - 1
    poc = max(range(len(vols)), key=lambda k: (vols[k], -k))
    target = share * sum(vols)
    lo = hi = poc
    acc = vols[poc]
    while acc < target and (lo > 0 or hi < last):
        above = vols[hi + 1] if hi < last else -1.0
        below = vols[lo - 1] if lo > 0 else -1.0
        if above >= below:
            hi += 1
            acc += above
        if below >= above:
            lo -= 1
            acc += below
    return poc, lo, hi


def rows_profile(rows: dict[int, list[float]], row_ticks: int, share: float) -> Json:
    """Dense rows from the lowest to the highest traded row; ``rows[r] = [bid, ask]``."""
    lo_row, hi_row = min(rows), max(rows)
    span = range(lo_row, hi_row + 1)
    bid = [rows.get(r, [0.0, 0.0])[0] for r in span]
    ask = [rows.get(r, [0.0, 0.0])[1] for r in span]
    prices = [price_of(r * row_ticks) for r in span]
    poc, lo, hi = value_area([b + a for b, a in zip(bid, ask, strict=True)], share)
    return {
        "prices": prices,
        "bid": bid,
        "ask": ask,
        "poc": prices[poc],
        "value_area_low": prices[lo],
        "value_area_high": prices[hi],
    }


def trade_profile(tr: Json, row_ticks: int, share: float) -> Json:
    rows: dict[int, list[float]] = {}
    for p, s, side in zip(tr["price"], tr["size"], tr["side"], strict=True):
        cell = rows.setdefault(tick_of(p) // row_ticks, [0.0, 0.0])
        cell[1 if side > 0 else 0] += s
    return rows_profile(rows, row_ticks, share)


def dominates(cell: float, other: float, cfg: Json) -> bool:
    return (
        cell > 0 and cell >= cfg["min_imbalance_volume"] and cell >= cfg["imbalance_ratio"] * other
    )


def runs(flags: list[bool], min_rows: int) -> list[tuple[int, int]]:
    out = []
    j = 0
    while j < len(flags):
        if flags[j]:
            k = j
            while k + 1 < len(flags) and flags[k + 1]:
                k += 1
            if k - j + 1 >= min_rows:
                out.append((j, k))
            j = k + 1
        else:
            j += 1
    return out


def footprint(tr: Json, cfg: Json) -> Json:
    tf, rt = cfg["timeframe_ms"], cfg["row_ticks"]
    groups: dict[int, list[int]] = {}
    for i, ts in enumerate(tr["ts_ms"]):
        groups.setdefault(math.floor(ts) // tf * tf, []).append(i)
    bars: list[Json] = []
    for open_ms, idx in groups.items():
        prices = [tr["price"][i] for i in idx]
        signed = [tr["side"][i] * tr["size"][i] for i in idx]
        buy = sum(s for s in signed if s > 0)
        sell = -sum(s for s in signed if s < 0)
        running = [sum(signed[: k + 1]) for k in range(len(signed))]
        rows: dict[int, list[float]] = {}
        for i in idx:
            cell = rows.setdefault(tick_of(tr["price"][i]) // rt, [0.0, 0.0])
            cell[1 if tr["side"][i] > 0 else 0] += tr["size"][i]
        profile = rows_profile(rows, rt, cfg["value_area"])
        bid, ask = profile["bid"], profile["ask"]
        n = len(bid)

        def at(col: list[float], j: int) -> float:
            """Rows outside the bar traded nothing."""
            return col[j] if 0 <= j < len(col) else 0.0

        if cfg["imbalance"] == "diagonal":
            buy_imb = [dominates(ask[j], at(bid, j - 1), cfg) for j in range(n)]
            sell_imb = [dominates(bid[j], at(ask, j + 1), cfg) for j in range(n)]
        else:
            buy_imb = [dominates(ask[j], bid[j], cfg) for j in range(n)]
            sell_imb = [dominates(bid[j], ask[j], cfg) for j in range(n)]
        bars.append(
            {
                "ts_open_ms": open_ms,
                "open": prices[0],
                "high": max(prices),
                "low": min(prices),
                "close": prices[-1],
                "volume": buy + sell,
                "buy_volume": buy,
                "sell_volume": sell,
                "delta": buy - sell,
                "delta_min": min(running),
                "delta_max": max(running),
                "trades": len(idx),
                **profile,
                "buy_imbalance": buy_imb,
                "sell_imbalance": sell_imb,
            }
        )
    zones: list[Json] = []
    for k, bar in enumerate(bars):
        found = []
        for order, (side, flags) in enumerate(
            (("buy", bar["buy_imbalance"]), ("sell", bar["sell_imbalance"]))
        ):
            for lo, hi in runs(flags, cfg["stacked_rows"]):
                low, high = bar["prices"][lo], bar["prices"][hi]
                later = [
                    m
                    for m in range(k + 1, len(bars))
                    if (bars[m]["low"] < low if side == "buy" else bars[m]["high"] > high)
                ]
                mitigated = later[0] if later else None
                zone = {
                    "side": side,
                    "bar": k,
                    "ts_open_ms": bar["ts_open_ms"],
                    "low": low,
                    "high": high,
                    "rows": hi - lo + 1,
                    "mitigated_bar": mitigated,
                    "mitigated_ts_ms": bars[mitigated]["ts_open_ms"]
                    if mitigated is not None
                    else None,
                }
                found.append(((low, order), zone))
        zones.extend(z for _, z in sorted(found, key=lambda kv: kv[0]))
    return {"tick_size": float(TICK), "row_size": price_of(rt), "bars": bars, "zones": zones}


def delta_bars(tr: Json, tf: int, resets: list[float]) -> Json:
    """Cumulative delta since the last reset at or before each trade, sampled per bar."""
    n = len(tr["ts_ms"])
    signed = [tr["side"][i] * tr["size"][i] for i in range(n)]

    def since_reset(i: int) -> int:
        """First trade counted in the running total that trade ``i`` sees."""
        last = max((r for r in resets if r <= tr["ts_ms"][i]), default=None)
        if last is None:
            return 0
        return next(j for j in range(n) if tr["ts_ms"][j] >= last)

    before, after = [], []
    for i in range(n):
        s = since_reset(i)
        before.append(sum(signed[s:i]))
        after.append(sum(signed[s : i + 1]))
    out: Json = {"ts_open_ms": [], "open": [], "high": [], "low": [], "close": []}
    groups: dict[int, list[int]] = {}
    for i, ts in enumerate(tr["ts_ms"]):
        groups.setdefault(math.floor(ts) // tf * tf, []).append(i)
    for open_ms, idx in groups.items():
        seen = [before[i] for i in idx] + [after[i] for i in idx]
        out["ts_open_ms"].append(open_ms)
        out["open"].append(before[idx[0]])
        out["high"].append(max(seen))
        out["low"].append(min(seen))
        out["close"].append(after[idx[-1]])
    return out


# ---------------------------------------------------------------------------------------------
# Depth-of-market events


def icebergs(book: Json, tr: Json, cfg: Json) -> list[Json]:
    """Cuts each price level's history into episodes (from appearing or first trading until a
    zero-size update or a snapshot without it), then scores every episode on its own."""
    events = sorted(
        [(t, 0, i) for i, t in enumerate(tr["ts_ms"])]
        + [(t, 1, u) for u, t in enumerate(book["ts_ms"])]
    )
    starts = snapshot_starts(book)
    open_eps: dict[tuple[str, int], Json] = {}
    episodes: list[Json] = []

    def close(key: tuple[str, int], end: float | None) -> None:
        ep = open_eps.pop(key)
        ep["end"] = end
        episodes.append(ep)

    for t, kind, k in events:
        if kind == 0:
            key = ("ask" if tr["side"][k] > 0 else "bid", tick_of(tr["price"][k]))
            if key not in open_eps:
                open_eps[key] = {"key": key, "start": t, "initial": 0.0, "events": []}
            open_eps[key]["events"].append(("trade", t, tr["size"][k]))
            continue
        if starts[k]:
            present = set()
            m = k
            while m < len(book["ts_ms"]) and book["snapshot"][m] == 1 and book["ts_ms"][m] == t:
                if book["size"][m] > 0:
                    present.add(
                        ("bid" if book["side"][m] > 0 else "ask", tick_of(book["price"][m]))
                    )
                m += 1
            for key in [key for key in open_eps if key not in present]:
                close(key, t)
        key = ("bid" if book["side"][k] > 0 else "ask", tick_of(book["price"][k]))
        size = book["size"][k]
        if key in open_eps:
            open_eps[key]["events"].append(("update", t, size))
            if size == 0:
                close(key, t)
        elif size > 0:
            open_eps[key] = {"key": key, "start": t, "initial": size, "events": []}
    for key in list(open_eps):
        close(key, None)

    found = []
    for ep in episodes:
        displayed = max_displayed = ep["initial"]
        traded = since = 0.0
        refills = 0
        detected = None
        for what, t, size in ep["events"]:
            if what == "trade":
                traded += size
                since += size
            else:
                if since > 0 and size > max(displayed - since, 0.0):
                    refills += 1
                displayed = size
                max_displayed = max(max_displayed, size)
                since = 0.0
            if (
                detected is None
                and traded > 0
                and traded >= cfg["min_iceberg_volume"]
                and traded > cfg["iceberg_ratio"] * max_displayed
                and refills >= cfg["min_refills"]
            ):
                detected = t
        if detected is not None:
            side, tick = ep["key"]
            found.append(
                {
                    "side": side,
                    "price": price_of(tick),
                    "start_ts_ms": ep["start"],
                    "detected_ts_ms": detected,
                    "end_ts_ms": ep["end"],
                    "traded": traded,
                    "max_displayed": max_displayed,
                    "refills": refills,
                }
            )
    found.sort(key=lambda e: (e["detected_ts_ms"], e["price"], 0 if e["side"] == "bid" else 1))
    return found


def absorption(tr: Json, cfg: Json) -> list[Json]:
    window_ms = cfg["absorption_window_ms"]
    volume = cfg["absorption_volume"]
    threshold = volume if volume is not None else 20 * statistics.median(tr["size"])
    ticks = [tick_of(p) for p in tr["price"]]
    keys = [("ask" if s > 0 else "bid", t) for s, t in zip(tr["side"], ticks, strict=True)]
    events: list[Json] = []
    active: dict[tuple[str, int], int] = {}
    for i, ts in enumerate(tr["ts_ms"]):
        window = [j for j in range(i + 1) if tr["ts_ms"][j] > ts - window_ms]
        for key, k in list(active.items()):
            if (ticks[i] < key[1]) if key[0] == "bid" else (ticks[i] > key[1]):
                events[k]["broken_ts_ms"] = ts
                del active[key]
        key = keys[i]
        vol = sum(tr["size"][j] for j in window if keys[j] == key)
        if key[0] == "bid":
            held = min(ticks[j] for j in window) >= key[1]
        else:
            held = max(ticks[j] for j in window) <= key[1]
        if vol >= threshold and held and key not in active:
            active[key] = len(events)
            events.append(
                {
                    "side": key[0],
                    "price": price_of(key[1]),
                    "ts_ms": ts,
                    "volume": vol,
                    "broken_ts_ms": None,
                }
            )
    return events


# ---------------------------------------------------------------------------------------------
# Sessions


def make_session_bars() -> Json:
    rng = random.Random(SEED + 1)
    start = DAY0 - 4 * HOUR  # 2026-12-06T20:00:00Z
    end = DAY0 + 3 * DAY + 22 * HOUR  # 2026-12-10T22:00:00Z: the last session is still open
    gap = (DAY0 + 2 * DAY + 8 * HOUR, DAY0 + 2 * DAY + 14 * HOUR)  # no bars Dec 9 08:00-14:00
    out: Json = {k: [] for k in ("ts_open_ms", "high", "low", "close", "volume")}
    close = 2650.0
    for t in range(start, end, 300_000):
        o = close
        close = round(o * math.exp(rng.gauss(0.0, 0.0015)), 2)
        if gap[0] <= t < gap[1]:
            continue
        high = round(max(o, close) + abs(rng.gauss(0.0, 1.2)), 2)
        low = round(min(o, close) - abs(rng.gauss(0.0, 1.2)), 2)
        volume = round(10 + rng.random() * 90, 3)
        if t in (DAY0, DAY0 + 300_000) or rng.random() < 0.01:
            volume = 0.0  # zero-volume bars, including the first two of Dec 7's Asian session
        out["ts_open_ms"].append(t)
        out["high"].append(high)
        out["low"].append(low)
        out["close"].append(close)
        out["volume"].append(volume)
    return out


def session_windows() -> list[Json]:
    windows = []
    for d in range(4):
        base = DAY0 + d * DAY
        spans = [(0, 8), (12, 16), (21, 24)]
        if d == 2:
            spans.insert(1, (9, 10))  # inside the data gap: an empty session
        windows.extend({"start_ms": base + a * HOUR, "end_ms": base + b * HOUR} for a, b in spans)
    return windows


def volume_profile(
    h: list[float], lo: list[float], v: list[float], rows: int, share: float
) -> Json:
    if not h:
        return {
            "bottom": NAN,
            "top": NAN,
            "row_volumes": [0.0] * rows,
            "poc_row": 0,
            "value_area_low_row": 0,
            "value_area_high_row": 0,
        }
    top, bottom = max(h), min(lo)
    width = (top - bottom) / rows
    vols = [0.0] * rows
    for hi, low, vol in zip(h, lo, v, strict=True):
        if hi == low:
            idx = 0 if width == 0 else int((hi - bottom) / width)
            vols[min(idx, rows - 1)] += vol
            continue
        for k in range(rows):
            b_lo = bottom + k * width
            b_hi = top if k == rows - 1 else bottom + (k + 1) * width
            overlap = min(hi, b_hi) - max(low, b_lo)
            if overlap > 0.0:
                vols[k] += vol * overlap / (hi - low)
    poc, lo_i, hi_i = value_area(vols, share)
    return {
        "bottom": bottom,
        "top": top,
        "row_volumes": vols,
        "poc_row": poc,
        "value_area_low_row": lo_i,
        "value_area_high_row": hi_i,
    }


def row_bounds(p: Json, row: int) -> tuple[float, float]:
    rows = len(p["row_volumes"])
    h = (p["top"] - p["bottom"]) / rows
    low = p["bottom"] + row * h
    return low, p["top"] if row + 1 == rows else p["bottom"] + (row + 1) * h


def session_analytics(bars: Json, windows: list[Json], cfg: Json) -> Json:
    ts, high, low, close, vol = (bars[k] for k in ("ts_open_ms", "high", "low", "close", "volume"))
    n = len(ts)
    ib_ms = cfg["ib_minutes"] * 60_000
    session = [-1] * n
    vwap = [NAN] * n
    stdev = [NAN] * n
    ib_high = [NAN] * n
    ib_low = [NAN] * n
    ib_done = [False] * n
    summaries = []
    for s, w in enumerate(windows):
        idx = [i for i in range(n) if w["start_ms"] <= ts[i] < w["end_ms"]]
        pv = pv2 = v = 0.0
        in_ib = [i for i in idx if ts[i] - w["start_ms"] < ib_ms]
        for i in idx:
            session[i] = s
            tp = (high[i] + low[i] + close[i]) / 3.0
            pv += tp * vol[i]
            pv2 += tp * tp * vol[i]
            v += vol[i]
            if v > 0:
                vwap[i] = pv / v
                stdev[i] = math.sqrt(max(pv2 / v - vwap[i] * vwap[i], 0.0))
            seen = [j for j in in_ib if j <= i]
            if seen:
                ib_high[i] = max(high[j] for j in seen)
                ib_low[i] = min(low[j] for j in seen)
            ib_done[i] = i not in in_ib
        profile = volume_profile(
            [high[i] for i in idx],
            [low[i] for i in idx],
            [vol[i] for i in idx],
            cfg["profile_rows"],
            cfg["value_area"],
        )
        if idx:
            poc_lo, poc_hi = row_bounds(profile, profile["poc_row"])
            poc = 0.5 * (poc_lo + poc_hi)
            vah = row_bounds(profile, profile["value_area_high_row"])[1]
            val = row_bounds(profile, profile["value_area_low_row"])[0]
        else:
            poc = vah = val = NAN
        last = idx[-1] if idx else None
        summaries.append(
            {
                "start_ms": w["start_ms"],
                "end_ms": w["end_ms"],
                "first_bar": idx[0] if idx else None,
                "last_bar": last,
                "high": max(high[i] for i in idx) if idx else NAN,
                "low": min(low[i] for i in idx) if idx else NAN,
                "close": close[last] if last is not None else NAN,
                "volume": v,
                "vwap": vwap[last] if last is not None else NAN,
                "stdev": stdev[last] if last is not None else NAN,
                "ib_high": max(high[i] for i in in_ib) if in_ib else NAN,
                "ib_low": min(low[i] for i in in_ib) if in_ib else NAN,
                "ib_complete": any(ib_done[i] for i in idx),
                "poc": poc,
                "value_area_high": vah,
                "value_area_low": val,
                "profile": profile,
            }
        )
    bands = [
        {
            "multiplier": m,
            "upper": [a + m * s for a, s in zip(vwap, stdev, strict=True)],
            "lower": [a - m * s for a, s in zip(vwap, stdev, strict=True)],
        }
        for m in cfg["bands"]
    ]
    spacing = min((ts[i + 1] - ts[i] for i in range(n - 1)), default=0)
    events = []
    broke_up = broke_down = False
    for i in range(n):
        s = session[i]
        if s < 0:
            continue

        def push(kind: str, band: float | None, price: float, i: int = i, s: int = s) -> None:
            events.append(
                {"bar": i, "ts_ms": ts[i], "session": s, "kind": kind, "band": band, "price": price}
            )

        continues = i > 0 and session[i - 1] == s
        if not continues:
            push("session_open", None, close[i])
            broke_up = broke_down = False
        else:
            if close[i - 1] <= vwap[i - 1] and close[i] > vwap[i]:
                push("vwap_cross_up", None, vwap[i])
            if close[i - 1] >= vwap[i - 1] and close[i] < vwap[i]:
                push("vwap_cross_down", None, vwap[i])
            for b in bands:
                if close[i - 1] <= b["upper"][i - 1] and close[i] > b["upper"][i]:
                    push("upper_band_cross_up", b["multiplier"], b["upper"][i])
                if close[i - 1] >= b["lower"][i - 1] and close[i] < b["lower"][i]:
                    push("lower_band_cross_down", b["multiplier"], b["lower"][i])
        if ib_done[i]:
            if not (continues and ib_done[i - 1]):
                push("ib_complete", None, ib_high[i])
            if not broke_up and close[i] > ib_high[i]:
                broke_up = True
                push("ib_break_up", None, ib_high[i])
            if not broke_down and close[i] < ib_low[i]:
                broke_down = True
                push("ib_break_down", None, ib_low[i])
        if i + 1 < n:
            ends = session[i + 1] != s
        else:
            ends = spacing > 0 and ts[i] + spacing >= windows[s]["end_ms"]
        if ends:
            push("session_close", None, close[i])
    return {
        "session": session,
        "vwap": vwap,
        "bands": bands,
        "ib_high": ib_high,
        "ib_low": ib_low,
        "sessions": summaries,
        "events": events,
    }


# ---------------------------------------------------------------------------------------------
# Fixture assembly


FOOTPRINTS = [
    {
        "timeframe_ms": 60_000,
        "row_ticks": 1,
        "imbalance": "diagonal",
        "imbalance_ratio": 3.0,
        "min_imbalance_volume": 0.0,
        "stacked_rows": 3,
        "value_area": 0.7,
    },
    {
        "timeframe_ms": 15_000,
        "row_ticks": 2,
        "imbalance": "horizontal",
        "imbalance_ratio": 2.5,
        "min_imbalance_volume": 1.0,
        "stacked_rows": 2,
        "value_area": 0.68,
    },
]
DOM_CONFIGS = [
    {
        "iceberg_ratio": 2.0,
        "min_refills": 1,
        "min_iceberg_volume": 0.0,
        "absorption_window_ms": 5_000.0,
        "absorption_volume": None,
    },
    {
        "iceberg_ratio": 3.0,
        "min_refills": 2,
        "min_iceberg_volume": 10.0,
        "absorption_window_ms": 3_000.0,
        "absorption_volume": 40.0,
    },
]
SESSION_CONFIGS = [
    {"ib_minutes": 60.0, "bands": [1.0, 2.0, 3.0], "profile_rows": 24, "value_area": 0.7},
    {"ib_minutes": 30.0, "bands": [0.5, 2.0], "profile_rows": 12, "value_area": 0.68},
]


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    trades, book = generate_tape()
    quotes = prevailing_quotes(book, trades["ts_ms"])
    at_ms = sorted(
        {T0 + k * 20_000 for k in range(MINUTES * 3)} | {T0 + 300_000 + 1, T0 + 600_000 + 1}
    )
    resets = [T0 + 300_000, T0 + 450_017, T0 + 450_020]
    expected = {
        "classify": classify(trades["price"], quotes),
        "prevailing_quotes": quotes,
        "book_snapshots": {"at_ms": at_ms, "depth": 10, "result": book_snapshots(book, at_ms, 10)},
        "footprint": [{"config": c, "result": footprint(trades, c)} for c in FOOTPRINTS],
        "trade_profile": [
            {"row_ticks": rt, "value_area": va, "result": trade_profile(trades, rt, va)}
            for rt, va in ((1, 0.7), (5, 0.8))
        ],
        "delta_bars": [
            {"timeframe_ms": tf, "reset_ms": r, "result": delta_bars(trades, tf, r)}
            for tf, r in ((60_000, resets), (15_000, []))
        ],
        "icebergs": [{"config": c, "result": icebergs(book, trades, c)} for c in DOM_CONFIGS],
        "absorption": [{"config": c, "result": absorption(trades, c)} for c in DOM_CONFIGS],
    }
    bars = make_session_bars()
    windows = session_windows()
    sessions = {
        "generator": "scripts/reference/orderflow_fixtures.py",
        "bars": bars,
        "windows": windows,
        "cases": [
            {"config": c, "result": session_analytics(bars, windows, c)} for c in SESSION_CONFIGS
        ],
    }
    tape = {
        "generator": "scripts/reference/orderflow_fixtures.py",
        "tick_size": float(TICK),
        "trades": trades,
        "book": book,
    }
    (OUT_DIR / "tape.json").write_text(json.dumps(tape) + "\n")
    (OUT_DIR / "expected.json").write_text(
        json.dumps(clean(expected), indent=1, allow_nan=False) + "\n"
    )
    (OUT_DIR / "sessions.json").write_text(
        json.dumps(clean(sessions), indent=1, allow_nan=False) + "\n"
    )
    fp = expected["footprint"][0]["result"]
    print(
        f"wrote {OUT_DIR}: {len(trades['ts_ms'])} trades, {len(book['ts_ms'])} book rows, "
        f"{len(fp['bars'])} bars, {len(fp['zones'])} zones, "
        f"{len(expected['icebergs'][0]['result'])} icebergs, "
        f"{len(expected['absorption'][0]['result'])} absorptions"
    )


if __name__ == "__main__":
    main()
