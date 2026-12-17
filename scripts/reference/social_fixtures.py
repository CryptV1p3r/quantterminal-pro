# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Generates the reference fixture that pins quant-core's social module.

A plain-Python, independent implementation of what ``crates/quant-core/src/social`` documents:

* reputation: the R series is walked with ``math.fsum``-free loops in a different order of
  operations (cumulative curve from prefix sums, drawdown from the running maximum), then
  squashed with ``math.tanh``;
* Sharpe contributions: the leave-one-out ratio is recomputed from scratch for every call;
* the spam and pump-and-dump screen: tokens with a small state machine, shingles as tuples,
  the market ATR with TA-Lib's seeding written out longhand;
* track records: returns, the compounded curve and the annualization from first principles.

Output: ``fixtures/social/social.json``. Non-finite numbers are written as the strings
``"inf"``, ``"-inf"`` and ``"nan"``. Regenerate with:

    uv run scripts/reference/social_fixtures.py
"""

from __future__ import annotations

import itertools
import json
import math
import random
from pathlib import Path

DAY_MS = 86_400_000
YEAR_MS = 365.25 * DAY_MS
OUT = Path(__file__).resolve().parents[2] / "fixtures" / "social" / "social.json"

# -- shared statistics ---------------------------------------------------------------------------


def mean(x: list[float]) -> float:
    total = 0.0
    for v in x:
        total += v
    return total / len(x) if x else math.nan


def std(x: list[float]) -> float:
    if len(x) < 2:
        return math.nan
    m = mean(x)
    ss = 0.0
    for v in x:
        ss += (v - m) * (v - m)
    return math.sqrt(ss / (len(x) - 1))


def sharpe(x: list[float]) -> float:
    s = std(x)
    if math.isnan(s) or s <= 0:
        return math.nan
    return mean(x) / s


def sortino(x: list[float]) -> float:
    if len(x) < 2:
        return math.nan
    dd = 0.0
    for v in x:
        dd += min(v, 0.0) ** 2
    downside = math.sqrt(dd / len(x))
    if math.isnan(downside) or downside <= 0:
        return math.nan
    return mean(x) / downside


def percentile(values: list[float], q: float) -> float:
    s = sorted(values)
    if not s:
        return math.nan
    rank = min(max(q / 100.0, 0.0), 1.0) * (len(s) - 1)
    lo, hi = math.floor(rank), math.ceil(rank)
    return s[lo] + (s[hi] - s[lo]) * (rank - lo)


# -- reputation ------------------------------------------------------------------------------------

DEFAULTS = {
    "weight_r": 0.4,
    "weight_sortino": 0.3,
    "weight_calmar": 0.3,
    "scale_r": 1.0,
    "scale_sortino": 2.0,
    "scale_calmar": 5.0,
    "prior_calls": 10.0,
    "grace_days": 7.0,
    "half_life_days": 30.0,
    "calmar_floor_days": 90.0,
}


def squash(x: float, scale: float) -> float:
    if math.isnan(x):
        return 0.0
    if math.isinf(x):
        return 1.0 if x > 0 else -1.0
    return math.tanh(x / scale)


def reputation(calls: list[dict], last_activity: int, now: int, cfg: dict) -> dict:
    ordered = sorted(calls, key=lambda c: (c["resolution_ts"], c["entry_ts"]))
    r = [c["r_multiple"] for c in ordered]
    inactive = max((now - last_activity) / DAY_MS, 0.0)
    decay = 0.5 ** (max(inactive - cfg["grace_days"], 0.0) / cfg["half_life_days"])
    if not r:
        return {
            "score": 50.0,
            "calls": 0,
            "mean_r": math.nan,
            "total_r": 0.0,
            "win_rate": math.nan,
            "sortino": math.nan,
            "calmar": math.nan,
            "max_drawdown_r": 0.0,
            "raw": 0.0,
            "confidence": 0.0,
            "inactive_days": inactive,
            "decay": decay,
        }
    n = len(r)
    prefix = [0.0]
    for v in r:
        prefix.append(prefix[-1] + v)
    total = prefix[-1]
    m = total / n
    down = 0.0
    for v in r:
        if v < 0:
            down += v * v
    downside = math.sqrt(down / n)
    if downside > 0:
        sort = m / downside
    elif m > 0:
        sort = math.inf
    else:
        sort = 0.0
    running_max = 0.0
    max_dd = 0.0
    for level in prefix[1:]:
        running_max = max(running_max, level)
        max_dd = max(max_dd, running_max - level)
    span = (max(c["resolution_ts"] for c in ordered) - min(c["entry_ts"] for c in ordered)) / DAY_MS
    years = max(span, cfg["calmar_floor_days"]) / 365.25
    annual = total / years
    if max_dd > 0:
        calmar = annual / max_dd
    elif annual > 0:
        calmar = math.inf
    else:
        calmar = 0.0
    weights = cfg["weight_r"] + cfg["weight_sortino"] + cfg["weight_calmar"]
    raw = (
        cfg["weight_r"] * squash(m, cfg["scale_r"])
        + cfg["weight_sortino"] * squash(sort, cfg["scale_sortino"])
        + cfg["weight_calmar"] * squash(calmar, cfg["scale_calmar"])
    ) / weights
    confidence = n / (n + cfg["prior_calls"])
    skill = raw * confidence
    score = 50 + 50 * skill * decay if skill > 0 else 50 + 50 * skill
    return {
        "score": score,
        "calls": n,
        "mean_r": m,
        "total_r": total,
        "win_rate": sum(1 for v in r if v > 0) / n,
        "sortino": sort,
        "calmar": calmar,
        "max_drawdown_r": max_dd,
        "raw": raw,
        "confidence": confidence,
        "inactive_days": inactive,
        "decay": decay,
    }


def contributions(r: list[float]) -> list[float | None]:
    out: list[float | None] = []
    whole = sharpe(r)
    for i in range(len(r)):
        rest = r[:i] + r[i + 1 :]
        d = whole - sharpe(rest)
        out.append(d if math.isfinite(d) else None)
    return out


# -- anomaly screen ------------------------------------------------------------------------------------

HYPE = [
    "guaranteed", "guarantee", "100x", "1000x", "10x", "moon", "mooning", "lambo", "can't lose",
    "cant lose", "cannot lose", "risk-free", "free money", "pump", "pumping", "next big thing",
    "gem", "don't miss", "dont miss", "last chance", "get in now", "easy money", "millionaire",
]  # fmt: skip
PROMO = [
    "http://", "https://", "www.", "t.me/", "discord.gg", "telegram", "whatsapp", "dm me",
    "join my", "my channel", "my group", "promo code", "use code", "referral", "ref=",
    "signup bonus",
]  # fmt: skip
ROCKET = "\U0001f680"


def tokens(text: str) -> list[str]:
    out: list[str] = []
    word = ""
    for ch in text:
        if ch.isalnum() or (ch == "'" and word):
            word += ch.lower()
        else:
            if word:
                out.append(word.rstrip("'"))
            word = ""
    if word:
        out.append(word.rstrip("'"))
    return out


def shingle_set(text: str) -> set:
    w = tokens(text)
    if len(w) < 3:
        return {(x,) for x in w}
    return {tuple(w[i : i + 3]) for i in range(len(w) - 2)}


def jaccard(a: str, b: str) -> float:
    x, y = shingle_set(a), shingle_set(b)
    # Single words compare as one-word tuples, three-word shingles as triples; a text of under
    # three words never shares a shingle with a longer one, as in the Rust string sets.
    union = x | y
    return len(x & y) / len(union) if union else 0.0


def hype(text: str) -> list[str]:
    joined = " " + " ".join(tokens(text)) + " "
    found = [t for t in HYPE if " " + " ".join(tokens(t)) + " " in joined]
    if ROCKET in text:
        found.append(ROCKET)
    return found


def is_emoji(ch: str) -> bool:
    c = ord(ch)
    return 0x1F300 <= c <= 0x1FAFF or 0x2600 <= c <= 0x27BF


def atr14(high: list[float], low: list[float], close: list[float]) -> float:
    tr = [math.nan]
    for t in range(1, len(close)):
        tr.append(max(high[t] - low[t], abs(high[t] - close[t - 1]), abs(low[t] - close[t - 1])))
    value = sum(tr[1:15]) / 14
    for t in range(15, len(close)):
        value = (value * 13 + tr[t]) / 14
    return value


def screen(post: dict, cfg: dict) -> dict:
    found: list[tuple[str, float]] = []
    text = post["text"]
    long = post["direction"] == "LONG"
    terms = hype(text)
    if len(terms) == 1:
        found.append(("SHILL_LANGUAGE", 0.15))
    elif len(terms) > 1:
        found.append(("SHILL_LANGUAGE", 0.35))
    letters = [c for c in text if c.isalpha()]
    upper = sum(1 for c in letters if c.isupper())
    if len(letters) >= 12 and upper / len(letters) > 0.6:
        found.append(("SHOUTING", 0.15))
    if text.count("!") >= 3 or sum(1 for c in text if is_emoji(c)) >= 4:
        found.append(("EXCESSIVE_PUNCTUATION", 0.10))
    if any(p in text.lower() for p in PROMO):
        found.append(("PROMOTION", 0.45))
    sim = max([jaccard(text, t) for t in post.get("recent_texts", [])], default=0.0)
    if sim >= 0.8:
        found.append(("DUPLICATE", 0.50))
    elif sim >= 0.6:
        found.append(("DUPLICATE", 0.25))
    hour, day = post.get("posts_last_hour", 0), post.get("posts_last_day", 0)
    if hour >= 10:
        found.append(("FLOODING", 0.50))
    elif day >= 50:
        found.append(("FLOODING", 0.40))
    elif hour >= 5:
        found.append(("FLOODING", 0.20))
    if len(tokens(text)) < 3:
        found.append(("NO_THESIS", 0.10))
    entry, stop, target = post["entry_price"], post["stop_price"], post["target_price"]
    risk, reward = abs(entry - stop), abs(target - entry)
    move = reward / abs(entry) if entry != 0 else math.inf
    if move >= 0.5:
        found.append(("EXTREME_TARGET", 0.30))
    elif risk > 0 and reward / risk > 15:
        found.append(("EXTREME_TARGET", 0.20))
    thin = run_up = spike = False
    market = post.get("market")
    if market is not None:
        close, volume = market["close"], market["volume"]
        n = len(close)
        if n >= 1 and percentile(market["quote_volume"][-30:], 50) < cfg["min_quote_volume"]:
            thin = True
            found.append(("THIN_LIQUIDITY", 0.25))
        if long and n >= 25 and close[n - 25] > 0 and close[-1] / close[n - 25] - 1 >= 0.3:
            run_up = True
            found.append(("PRIOR_RUN_UP", 0.25))
        if n >= 31:
            med = percentile(volume[n - 31 : n - 1], 50)
            if med > 0 and volume[-1] / med >= 5:
                spike = True
                found.append(("VOLUME_SPIKE", 0.20))
        if n >= 15:
            atr = atr14(market["high"], market["low"], close)
            if atr > 0 and reward / atr > 20:
                found.append(("TARGET_BEYOND_ATR", 0.20))
    others = post.get("symbol_authors_last_hour", 0)
    if others >= 5 and thin:
        found.append(("PILE_ON", 0.35))
    elif others >= 10:
        found.append(("PILE_ON", 0.20))
    if long and thin and (run_up or spike) and terms:
        found.append(("PUMP_PATTERN", 0.60))
    keep = 1.0
    for _, w in found:
        keep *= 1 - w
    score = 1 - keep
    verdict = "block" if score >= 0.7 else "flag" if score >= 0.4 else "publish"
    return {
        "score": score,
        "verdict": verdict,
        "codes": [c for c, _ in found],
        "weights": [w for _, w in found],
        "hype_terms": terms,
        "max_similarity": sim,
    }


# -- track records -------------------------------------------------------------------------------------


def track(points: list[dict]) -> dict:
    p = sorted(points, key=lambda x: x["ts"])
    pnl_based = all(x.get("pnl") is not None for x in p)
    rets = []
    for a, b in itertools.pairwise(p):
        if pnl_based:
            rets.append((b["pnl"] - a["pnl"]) / a["equity"])
        else:
            rets.append(b["equity"] / a["equity"] - 1)
    gaps = sorted(b["ts"] - a["ts"] for a, b in itertools.pairwise(p))
    ppy = YEAR_MS / percentile([float(g) for g in gaps], 50)
    growth = 1.0
    curve = [1.0]
    for r in rets:
        growth *= 1 + r
        curve.append(growth)
    years = (p[-1]["ts"] - p[0]["ts"]) / YEAR_MS
    cagr = growth ** (1 / years) - 1
    peak, mdd = -math.inf, 0.0
    for e in curve:
        peak = max(peak, e)
        mdd = max(mdd, 1 - e / peak)
    ann = math.sqrt(ppy)
    return {
        "points": len(p),
        "start_ts": p[0]["ts"],
        "end_ts": p[-1]["ts"],
        "pnl_based": pnl_based,
        "periods_per_year": ppy,
        "total_return": growth - 1,
        "cagr": cagr,
        "volatility": std(rets) * ann,
        "sharpe": sharpe(rets) * ann,
        "sortino": sortino(rets) * ann,
        "max_drawdown": mdd,
        "calmar": cagr / mdd if mdd > 0 else math.nan,
        "positive_periods": sum(1 for r in rets if r > 0) / len(rets),
        "best_period": max(rets),
        "worst_period": min(rets),
        "pnl": (p[-1]["pnl"] - p[0]["pnl"]) if pnl_based else p[-1]["equity"] - p[0]["equity"],
    }


# -- cases ---------------------------------------------------------------------------------------------


def encode(value: object) -> object:
    if isinstance(value, float):
        if math.isnan(value):
            return "nan"
        if math.isinf(value):
            return "inf" if value > 0 else "-inf"
        return value
    if isinstance(value, dict):
        return {k: encode(v) for k, v in value.items()}
    if isinstance(value, list):
        return [encode(v) for v in value]
    return value


def market(rng: random.Random, n: int, start: float, drift: float, qv: float, spike: float) -> dict:
    close, high, low, volume, quote = [], [], [], [], []
    price = start
    for t in range(n):
        price *= 1 + drift + rng.uniform(-0.01, 0.01)
        hi = price * (1 + rng.uniform(0.001, 0.02))
        lo = price * (1 - rng.uniform(0.001, 0.02))
        vol = rng.uniform(800, 1200) * (spike if t == n - 1 else 1.0)
        close.append(price)
        high.append(hi)
        low.append(lo)
        volume.append(vol)
        quote.append(vol * price * qv)
    return {"high": high, "low": low, "close": close, "volume": volume, "quote_volume": quote}


def main() -> None:
    rng = random.Random(20261216)
    t0 = 1_767_225_600_000  # 2026-01-01
    authors = []
    # A steady author, a reckless one, an inactive good one, a newcomer, a loser, a no-loss one.
    specs = [
        ("steady", [0.8, -1.0, 1.5, 2.0, -1.0, 0.5, 1.2, -0.4, 2.5, -1.0, 1.8, 0.9], 2, 1),
        ("reckless", [6.0, -1.0, -1.0, -1.0, -1.0, 9.0, -1.0, -1.0, -1.0, -1.0], 3, 0),
        ("inactive", [1.0, 2.0, -1.0, 1.5, 3.0, -0.5, 2.0], 2, 95),
        ("newcomer", [2.0], 1, 0),
        ("loser", [-1.0, -1.0, 0.5, -1.0, -0.8, -1.0, 0.3, -1.0], 2, 60),
        ("flawless", [1.0, 0.5, 2.0, 0.0, 1.5], 20, 3),
        ("empty", [], 1, 12),
    ]
    now = t0 + 200 * DAY_MS
    for name, rs, spacing_days, idle_days in specs:
        calls = []
        ts = t0
        for k, r in enumerate(rs):
            entry = ts + rng.randrange(0, 6 * 3_600_000)
            resolved = entry + rng.randrange(1, 4) * DAY_MS + rng.randrange(0, 3_600_000)
            calls.append({"entry_ts": entry, "resolution_ts": resolved, "r_multiple": r})
            ts += spacing_days * DAY_MS + k * 3_600_000
        last = max([c["resolution_ts"] for c in calls], default=t0)
        last_activity = max(last, now - idle_days * DAY_MS)
        rng.shuffle(calls)
        authors.append(
            {
                "name": name,
                "calls": calls,
                "last_activity_ts": last_activity,
                "now_ts": now,
                "config": DEFAULTS,
                "expected": reputation(calls, last_activity, now, DEFAULTS),
            }
        )
    custom = dict(DEFAULTS, weight_r=1.0, weight_sortino=0.0, weight_calmar=1.0, prior_calls=2.0,
                  grace_days=0.0, half_life_days=10.0, calmar_floor_days=30.0)  # fmt: skip
    steady = authors[0]
    authors.append(
        {
            "name": "steady-custom",
            "calls": steady["calls"],
            "last_activity_ts": steady["last_activity_ts"] - 5 * DAY_MS,
            "now_ts": now,
            "config": custom,
            "expected": reputation(
                steady["calls"], steady["last_activity_ts"] - 5 * DAY_MS, now, custom
            ),
        }
    )
    r_series = [0.8, -1.0, 1.5, 2.0, -1.0, 0.5, 1.2, -0.4, 2.5, -1.0]
    contrib = {
        "r": r_series,
        "expected": contributions(r_series),
        "short": [1.0, 2.0],
        "short_expected": contributions([1.0, 2.0]),
        "flat": [1.0, 1.0, 1.0],
        "flat_expected": contributions([1.0, 1.0, 1.0]),
    }

    calm = market(rng, 60, 100.0, 0.0, 1.0, 1.0)
    pumped = market(rng, 60, 0.002, 0.015, 0.0001, 8.0)
    posts = [
        ("clean", {"text": "BTC reclaimed the weekly VWAP and funding reset; long with a stop under the range low.",
                   "direction": "LONG", "entry_price": 100.0, "stop_price": 95.0, "target_price": 112.0,
                   "market": calm}),
        ("one hype word", {"text": "Breakout retest holding, this could moon if volume follows.",
                           "direction": "LONG", "entry_price": 100.0, "stop_price": 97.0, "target_price": 108.0}),
        ("shill", {"text": "GUARANTEED 100X GEM!!! Don't miss the next big thing \U0001f680\U0001f680\U0001f680\U0001f680",
                   "direction": "LONG", "entry_price": 1.0, "stop_price": 0.9, "target_price": 1.2}),
        ("promotion", {"text": "Full analysis in my channel, join my group at t.me/somegroup for entries",
                       "direction": "SHORT", "entry_price": 50.0, "stop_price": 52.0, "target_price": 45.0}),
        ("duplicate", {"text": "ETH holding the 200 day average, long toward the range high with a tight stop",
                       "direction": "LONG", "entry_price": 3000.0, "stop_price": 2900.0, "target_price": 3300.0,
                       "recent_texts": ["SOL breaking out", "ETH holding the 200 day average, long toward the range high with a stop",
                                        "nothing to see"]}),
        ("near duplicate", {"text": "ETH holding the 200 day average again, going long toward the range high with a tight stop here",
                            "direction": "LONG", "entry_price": 3000.0, "stop_price": 2900.0, "target_price": 3300.0,
                            "recent_texts": ["ETH holding the 200 day average, long toward the range high with a tight stop"]}),
        ("flooding", {"text": "Scalp long on the open, small size.", "direction": "LONG",
                      "entry_price": 10.0, "stop_price": 9.9, "target_price": 10.3,
                      "posts_last_hour": 11, "posts_last_day": 30}),
        ("busy day", {"text": "Another fade of the London high, same plan as before.", "direction": "SHORT",
                      "entry_price": 1.10, "stop_price": 1.102, "target_price": 1.095,
                      "posts_last_hour": 3, "posts_last_day": 55}),
        ("extreme target", {"text": "Accumulation range is complete, measured move is huge.", "direction": "LONG",
                            "entry_price": 2.0, "stop_price": 1.9, "target_price": 3.6}),
        ("lopsided", {"text": "Tight stop under the wick, target the gap fill above.", "direction": "LONG",
                      "entry_price": 100.0, "stop_price": 99.5, "target_price": 110.0, "market": calm}),
        ("pump", {"text": "This gem is about to pump, last chance to get in now \U0001f680",
                  "direction": "LONG", "entry_price": pumped["close"][-1], "stop_price": pumped["close"][-1] * 0.9,
                  "target_price": pumped["close"][-1] * 1.4, "market": pumped, "symbol_authors_last_hour": 6}),
        ("thin short", {"text": "Exhausted after a vertical move, fading the spike with a stop above the high.",
                        "direction": "SHORT", "entry_price": pumped["close"][-1],
                        "stop_price": pumped["close"][-1] * 1.08, "target_price": pumped["close"][-1] * 0.85,
                        "market": pumped, "symbol_authors_last_hour": 2}),
        ("crowd", {"text": "Everyone is watching this level, long the reclaim.", "direction": "LONG",
                   "entry_price": 100.0, "stop_price": 98.0, "target_price": 104.0, "market": calm,
                   "symbol_authors_last_hour": 12}),
        ("terse", {"text": "long here", "direction": "LONG", "entry_price": 5.0, "stop_price": 4.8,
                   "target_price": 5.4}),
    ]  # fmt: skip
    cfg = {"flag_at": 0.4, "block_at": 0.7, "min_quote_volume": 100_000.0}
    screens = [{"name": n, "post": p, "expected": screen(p, cfg)} for n, p in posts]

    day = DAY_MS
    deposits, with_pnl = [], []
    equity, pnl = 10_000.0, 0.0
    for k in range(120):
        change = equity * rng.gauss(0.0008, 0.012)
        pnl += change
        equity += change
        if k == 40:
            equity += 5_000.0  # a deposit: moves equity, not P&L
        with_pnl.append({"ts": t0 + k * day, "equity": equity, "pnl": pnl})
        deposits.append({"ts": t0 + k * day, "equity": equity})
    weekly = [
        {"ts": t0 + k * 7 * day, "equity": 50_000 * (1 + 0.004 * k + 0.02 * math.sin(k))}
        for k in range(40)
    ]
    rng.shuffle(weekly)
    records = [
        {"name": "daily with pnl", "points": with_pnl, "expected": track(with_pnl)},
        {"name": "daily equity with a deposit", "points": deposits, "expected": track(deposits)},
        {"name": "weekly equity, shuffled", "points": weekly, "expected": track(weekly)},
    ]

    OUT.parent.mkdir(parents=True, exist_ok=True)
    doc = {"reputation": authors, "sharpe_contributions": contrib, "screen": {"config": cfg, "cases": screens},
           "track_records": records}  # fmt: skip
    OUT.write_text(json.dumps(encode(doc), indent=1, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
