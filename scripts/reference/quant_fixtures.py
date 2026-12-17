# /// script
# requires-python = ">=3.12"
# dependencies = ["TA-Lib==0.8.4", "numpy==2.5.5", "scipy==1.17.1"]
# ///
"""Generates the reference fixtures that pin quant-core's backtester and validation checks.

Everything here is an independent, deliberately plain implementation of what
``crates/quant-core/src/backtest`` and ``crates/quant-core/src/checks`` document:

* the bar runner (next-open fills, half-spread plus slippage, fees on notional, stops before
  targets, gap fills at the open), driven by the EMA-cross sample strategy with EMAs and ATR
  from TA-Lib 0.8.4;
* the parameter grid (cartesian product in parameter-name order, constraint filter, evenly
  spaced subset);
* walk-forward efficiency, CSCV PBO (rows concatenated and ``numpy.std(ddof=1)``, no block
  sums), the deflated Sharpe ratio (``scipy.stats.norm``, ``scipy.stats.skew/kurtosis``),
  cost stress, the sensitivity surface and Monte Carlo resampling with the same xoshiro256**
  streams written out in Python integers.

Output goes to ``fixtures/quant/``: ``bars.json`` (input), ``backtest.json`` (one run in
detail) and ``validation.json`` (the full six-check report). Regenerate with:

    uv run scripts/reference/quant_fixtures.py
"""

from __future__ import annotations

import itertools
import json
import math
import os
from pathlib import Path
from typing import Any

# OpenBLAS picks its kernels by CPU (AVX-512 here, AVX2 on most CI runners) and they round
# differently in the last bits. Pin the AVX2 (Haswell) kernels on one thread, before NumPy loads
# OpenBLAS, so every x86-64 machine writes the same bytes.
os.environ["OPENBLAS_CORETYPE"] = "Haswell"
os.environ["OPENBLAS_NUM_THREADS"] = "1"

import numpy as np
import talib
from scipy import stats

OUT_DIR = Path(__file__).resolve().parents[2] / "fixtures" / "quant"
SAMPLE = (
    Path(__file__).resolve().parents[2] / "crates/quant-core/src/backtest/samples/ema_cross.json"
)

SEED = 20261210
N_BARS = 1_500
START_MS = 1_704_067_200_000  # 2024-01-01T00:00:00Z, daily bars
STEP_MS = 86_400_000
EULER_GAMMA = 0.5772156649015329
MASK = (1 << 64) - 1

CONFIG: dict[str, Any] = {
    "backtest": {
        "initial_equity": 10_000.0,
        "periods_per_year": 365.0,
        "costs": {
            "fee_rate": 0.0005,
            "spread_bps": 2.0,
            "slippage_bps": 1.0,
            "latency_bars": 0,
            "latency_ms": 0,
        },
    },
    "max_trials": 60,
    "wfa": {"windows": 6, "in_sample_ratio": 4.0, "anchored": False, "min_efficiency": 0.6},
    "pbo": {"partitions": 10, "max_pbo": 0.25},
    "dsr": {"min_deflated_sharpe": 1.0, "max_p_value": 0.05},
    "stress": {
        "cost_multipliers": [1.0, 2.0, 3.0],
        "latency_bars": [0, 1, 2],
        "max_gated_latency_bars": 1,
    },
    "sensitivity": {"steps": [-0.2, -0.1, 0.1, 0.2], "max_drop": 0.4, "max_points": 3125},
    "monte_carlo": {
        "paths": 2_000,
        "seed": 0x5154_4D43,
        "ruin_drawdown": 0.5,
        "max_ruin_probability": 0.01,
        "max_drawdown_p99": 0.5,
        "min_trades": 10,
    },
}


# ---------------------------------------------------------------------------------------------
# Input


def make_bars() -> dict[str, list[Any]]:
    """Daily bars with alternating trending and choppy regimes."""
    rng = np.random.default_rng(SEED)
    price = 100.0
    out: dict[str, list[Any]] = {
        k: [] for k in ("ts_open", "open", "high", "low", "close", "volume")
    }
    for i in range(N_BARS):
        regime = (i // 150) % 4
        drift = {0: 0.0015, 1: 0.0, 2: -0.001, 3: 0.0}[regime]
        o = round(price * math.exp(rng.normal(0.0, 0.002)), 4)
        c = round(o * math.exp(drift + rng.normal(0.0, 0.015)), 4)
        h = round(max(o, c) * math.exp(abs(rng.normal(0.0, 0.008))), 4)
        lo = round(min(o, c) * math.exp(-abs(rng.normal(0.0, 0.008))), 4)
        out["ts_open"].append(START_MS + i * STEP_MS)
        out["open"].append(o)
        out["high"].append(max(h, o, c))
        out["low"].append(min(lo, o, c))
        out["close"].append(c)
        out["volume"].append(round(float(rng.lognormal(10.0, 0.4)), 2))
        price = c
    return out


# ---------------------------------------------------------------------------------------------
# Backtest


def fill_price(price: float, buy: bool, costs: dict[str, float]) -> float:
    adverse = (costs["spread_bps"] / 2.0 + costs["slippage_bps"]) / 10_000.0
    return price * (1.0 + adverse) if buy else price * (1.0 - adverse)


class Account:
    def __init__(self, equity: float, costs: dict[str, float]) -> None:
        self.costs = costs
        self.cash = equity
        self.qty = 0.0
        self.trades: list[dict[str, Any]] = []
        self.fees = 0.0
        self.entry: dict[str, Any] = {}
        self.stop: float | None = None
        self.target: float | None = None

    def equity(self, mark: float) -> float:
        return self.cash + self.qty * mark

    def open(self, long: bool, fraction: float, price: float, i: int, stop_d: float | None) -> None:
        equity = self.equity(price)
        fill = fill_price(price, long, self.costs)
        qty = fraction * equity / fill
        fee = qty * fill * self.costs["fee_rate"]
        self.cash += -qty * fill if long else qty * fill
        self.cash -= fee
        self.fees += fee
        self.qty = qty if long else -qty
        self.entry = {"index": i, "price": fill, "equity": equity, "fee": fee, "risk": stop_d}
        self.stop = None if stop_d is None else (fill - stop_d if long else fill + stop_d)
        self.target = None

    def close(self, price: float, limit: bool, i: int, reason: str) -> None:
        if self.qty == 0.0:
            return
        long = self.qty > 0
        fill = price if limit else fill_price(price, not long, self.costs)
        qty = abs(self.qty)
        fee = qty * fill * self.costs["fee_rate"]
        self.cash += self.qty * fill
        self.cash -= fee
        self.fees += fee
        per_unit = fill - self.entry["price"] if long else self.entry["price"] - fill
        pnl = per_unit * qty - self.entry["fee"] - fee
        risk = self.entry["risk"]
        self.trades.append(
            {
                "side": "LONG" if long else "SHORT",
                "entry_index": self.entry["index"],
                "exit_index": i,
                "entry_price": self.entry["price"],
                "exit_price": fill,
                "qty": qty,
                "pnl": pnl,
                "return_on_equity": pnl / self.entry["equity"],
                "r_multiple": None if risk is None else (pnl / qty) / risk,
                "exit_reason": reason,
            }
        )
        self.qty = 0.0
        self.stop = self.target = None

    def check_bar(self, o: float, h: float, lo: float, i: int) -> None:
        if self.qty == 0.0 or self.stop is None:
            return
        long = self.qty > 0
        if (lo <= self.stop) if long else (h >= self.stop):
            self.close(min(o, self.stop) if long else max(o, self.stop), False, i, "STOP")


def ema_cross_signals(bars: dict[str, list[float]], fast: int, slow: int, stop_atr: float):
    c = np.array(bars["close"], dtype=float)
    f = talib.EMA(c, timeperiod=fast)
    s = talib.EMA(c, timeperiod=slow)
    atr = talib.ATR(
        np.array(bars["high"], dtype=float), np.array(bars["low"], dtype=float), c, timeperiod=14
    )

    def finite(*xs: float) -> bool:
        return all(not math.isnan(x) for x in xs)

    def cross_above(i: int) -> bool:
        return (
            i > 0
            and finite(f[i - 1], s[i - 1], f[i], s[i])
            and f[i - 1] <= s[i - 1]
            and f[i] > s[i]
        )

    def cross_below(i: int) -> bool:
        return (
            i > 0
            and finite(f[i - 1], s[i - 1], f[i], s[i])
            and f[i - 1] >= s[i - 1]
            and f[i] < s[i]
        )

    def stop_distance(i: int) -> float | None:
        d = atr[i] * stop_atr
        return d if (not math.isnan(d) and d > 0) else None

    return cross_above, cross_below, stop_distance


def backtest(
    bars: dict[str, list[float]],
    params: dict[str, float],
    costs: dict[str, Any],
    cfg: dict[str, Any],
) -> dict[str, Any]:
    entry, exit_, stop_distance = ema_cross_signals(
        bars, int(params["fast"]), int(params["slow"]), params["stop_atr"]
    )
    o, h, lo, c = bars["open"], bars["high"], bars["low"], bars["close"]
    n = len(c)
    acct = Account(cfg["initial_equity"], costs)
    pending: list[tuple[int, str, float | None]] = []
    equity: list[float] = []
    position: list[float] = []
    for i in range(n):
        while pending and pending[0][0] <= i:
            _, kind, stop_d = pending.pop(0)
            if kind == "flat":
                acct.close(o[i], False, i, "SIGNAL")
            elif acct.qty <= 0:
                acct.close(o[i], False, i, "REVERSE")
                acct.open(True, 1.0, o[i], i, stop_d)
        acct.check_bar(o[i], h[i], lo[i], i)
        if i + 1 == n:
            acct.close(c[i], False, i, "END_OF_DATA")
        else:
            intent = None
            if acct.qty == 0.0:
                if entry(i) and stop_distance(i) is not None:
                    intent = ("long", stop_distance(i))
            elif acct.qty > 0 and exit_(i):
                intent = ("flat", None)
            if intent is not None:
                pending.append((i + 1 + costs["latency_bars"], intent[0], intent[1]))
        equity.append(acct.equity(c[i]))
        position.append(acct.qty)
    returns = [0.0] + [equity[k] / equity[k - 1] - 1.0 for k in range(1, n)]
    r = np.array(returns[1:])
    ppy = cfg["periods_per_year"]
    sd = np.std(r, ddof=1)
    return {
        "equity": equity,
        "returns": returns,
        "trades": acct.trades,
        "fees": acct.fees,
        "total_return": equity[-1] / equity[0] - 1.0,
        "sharpe": float(np.mean(r) / sd * math.sqrt(ppy)) if sd > 0 else math.nan,
        "max_drawdown": max_drawdown(equity),
    }


def max_drawdown(equity: list[float]) -> float:
    peak, worst = -math.inf, 0.0
    for e in equity:
        peak = max(peak, e)
        worst = max(worst, 1.0 - e / peak)
    return worst


# ---------------------------------------------------------------------------------------------
# Grid


def grid(spec: dict[str, Any], max_trials: int) -> list[dict[str, float]]:
    names = sorted(spec["params"])
    axes = []
    for name in names:
        p = spec["params"][name]
        count = math.floor((p["max"] - p["min"]) / p["step"] + 1e-9) + 1
        values = [p["min"] + k * p["step"] for k in range(count)]
        axes.append([float(round(v)) if p.get("integer") else v for v in values])
    combos = [dict(zip(names, vals, strict=True)) for vals in itertools.product(*axes)]
    combos = [p for p in combos if p["fast"] < p["slow"]]
    if len(combos) > max_trials:
        stride = len(combos) / max_trials
        combos = [combos[math.floor(k * stride)] for k in range(max_trials)]
    defaults = {k: float(v["default"]) for k, v in spec["params"].items()}
    if defaults not in combos:
        combos.append(defaults)
    return combos


# ---------------------------------------------------------------------------------------------
# Checks


def sharpe0(r: np.ndarray) -> float:
    if len(r) < 2:
        return 0.0
    sd = np.std(r, ddof=1)
    return float(np.mean(r) / sd) if sd > 0 else 0.0


def walk_forward(trials: list[np.ndarray], ppy: float, cfg: dict[str, Any]) -> dict[str, Any]:
    t = len(trials[0])
    k = cfg["windows"]
    oos = math.floor(t / (cfg["in_sample_ratio"] + k))
    is_len = math.floor(cfg["in_sample_ratio"] * oos)
    offset = t - (is_len + k * oos)
    windows = []
    for w in range(k):
        is_end = offset + is_len + w * oos
        is_start = offset if cfg["anchored"] else is_end - is_len
        best = max(range(len(trials)), key=lambda n: (sharpe0(trials[n][is_start:is_end]), -n))
        r = trials[best]
        windows.append(
            {
                "trial": best,
                "is_return": float(np.mean(r[is_start:is_end]) * ppy),
                "oos_return": float(np.mean(r[is_end : is_end + oos]) * ppy),
            }
        )
    is_sum = sum(w["is_return"] for w in windows)
    oos_sum = sum(w["oos_return"] for w in windows)
    return {"windows": windows, "efficiency": oos_sum / is_sum if is_sum > 0 else None}


def pbo(trials: list[np.ndarray], s: int) -> dict[str, Any]:
    n = len(trials)
    t = len(trials[0])
    block = t // s
    skip = t - block * s
    m = np.array([r[skip:] for r in trials]).T  # rows = bars, columns = trials

    def perf(blocks: list[int]) -> np.ndarray:
        rows = np.concatenate([m[b * block : (b + 1) * block] for b in blocks])
        out = []
        for j in range(n):
            sd = np.std(rows[:, j], ddof=1)
            out.append(float(np.mean(rows[:, j]) / sd) if sd > 1e-15 else 0.0)
        return np.array(out)

    logits = []
    for is_blocks in itertools.combinations(range(s), s // 2):
        oos_blocks = [b for b in range(s) if b not in is_blocks]
        best = int(np.argmax(perf(list(is_blocks))))
        oos = perf(oos_blocks)
        rank = stats.rankdata(oos)[best]
        omega = rank / (n + 1)
        logits.append(math.log(omega / (1 - omega)))
    return {
        "pbo": sum(1 for x in logits if x <= 0) / len(logits),
        "combinations": len(logits),
        "median_logit": float(np.median(logits)),
    }


def deflated_sharpe(
    returns: np.ndarray, trials: int, variance: float, ppy: float
) -> dict[str, float]:
    sr = float(np.mean(returns) / np.std(returns, ddof=1))
    g3 = float(stats.skew(returns))
    g4 = float(stats.kurtosis(returns, fisher=False))
    sr_star = math.sqrt(variance) * (
        (1 - EULER_GAMMA) * stats.norm.ppf(1 - 1 / trials)
        + EULER_GAMMA * stats.norm.ppf(1 - 1 / (trials * math.e))
    )
    t = len(returns)

    def psr(bench: float) -> float:
        return float(
            stats.norm.cdf(
                (sr - bench) * math.sqrt(t - 1) / math.sqrt(1 - g3 * sr + (g4 - 1) / 4 * sr * sr)
            )
        )

    dsr = psr(sr_star)
    return {
        "sharpe": sr,
        "skewness": g3,
        "kurtosis": g4,
        "expected_max_sharpe": float(sr_star),
        "dsr": dsr,
        "p_value": 1 - dsr,
        "psr": psr(0.0),
        "deflated_sharpe": (sr - sr_star) * math.sqrt(ppy),
    }


def splitmix(state: int) -> tuple[int, int]:
    state = (state + 0x9E3779B97F4A7C15) & MASK
    z = state
    z = ((z ^ (z >> 30)) * 0xBF58476D1CE4E5B9) & MASK
    z = ((z ^ (z >> 27)) * 0x94D049BB133111EB) & MASK
    return state, z ^ (z >> 31)


class Xoshiro:
    def __init__(self, seed: int) -> None:
        state = seed
        self.s = []
        for _ in range(4):
            state, out = splitmix(state)
            self.s.append(out)

    @classmethod
    def stream(cls, seed: int, index: int) -> Xoshiro:
        _, first = splitmix(seed ^ ((index * 0xD1B54A32D192ED03) & MASK))
        return cls(first)

    def next(self) -> int:
        s = self.s

        def rotl(x: int, k: int) -> int:
            return ((x << k) | (x >> (64 - k))) & MASK

        result = (rotl((s[1] * 5) & MASK, 7) * 9) & MASK
        t = (s[1] << 17) & MASK
        s[2] ^= s[0]
        s[3] ^= s[1]
        s[1] ^= s[2]
        s[0] ^= s[3]
        s[2] ^= t
        s[3] = rotl(s[3], 45)
        return result

    def below(self, n: int) -> int:
        return (self.next() * n) >> 64

    def shuffle(self, values: list[float]) -> None:
        for i in range(len(values) - 1, 0, -1):
            j = self.below(i + 1)
            values[i], values[j] = values[j], values[i]


def path_stats(returns: list[float]) -> tuple[float, float]:
    equity, peak, worst = 1.0, 1.0, 0.0
    for r in returns:
        equity *= 1 + r
        peak = max(peak, equity)
        worst = max(worst, 1 - equity / peak)
    return min(worst, 1.0), equity - 1


def monte_carlo(trades: list[float], cfg: dict[str, Any]) -> dict[str, Any]:
    n = len(trades)
    out: dict[str, Any] = {}
    for method in ("bootstrap", "reshuffle"):
        dd, fin = [], []
        for p in range(cfg["paths"]):
            rng = Xoshiro.stream(cfg["seed"], 2 * p + (0 if method == "bootstrap" else 1))
            if method == "bootstrap":
                seq = [trades[rng.below(n)] for _ in range(n)]
            else:
                seq = list(trades)
                rng.shuffle(seq)
            d, f = path_stats(seq)
            dd.append(d)
            fin.append(f)
        out[method] = {
            "max_drawdown_p50": float(np.percentile(dd, 50)),
            "max_drawdown_p95": float(np.percentile(dd, 95)),
            "max_drawdown_p99": float(np.percentile(dd, 99)),
            "ruin_probability": sum(1 for d in dd if d >= cfg["ruin_drawdown"]) / len(dd),
            "final_return_p5": float(np.percentile(fin, 5)),
            "final_return_p50": float(np.percentile(fin, 50)),
            "final_return_p95": float(np.percentile(fin, 95)),
        }
    return out


def neighbours(
    spec: dict[str, Any], base: dict[str, float], steps: list[float]
) -> list[dict[str, float]]:
    names = sorted(spec["params"])
    axes = []
    for name in names:
        integer = spec["params"][name].get("integer", False)
        seen: list[float] = []
        for st in [0.0, *steps]:
            v = base[name] * (1 + st)
            v = float(round(v)) if integer else v
            if v not in seen:
                seen.append(v)
        axes.append(seen)
    points = []
    for vals in itertools.product(*axes):
        p = dict(zip(names, vals, strict=True))
        if p == base or not p["fast"] < p["slow"]:
            continue
        points.append(p)
    return points


# ---------------------------------------------------------------------------------------------


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    bars = make_bars()
    spec = json.loads(SAMPLE.read_text())
    bt = CONFIG["backtest"]
    live = {k: float(v["default"]) for k, v in spec["params"].items()}
    base = backtest(bars, live, bt["costs"], bt)

    trial_params = grid(spec, CONFIG["max_trials"])
    trial_runs = [backtest(bars, p, bt["costs"], bt) for p in trial_params]
    trials = [np.array(r["returns"][1:]) for r in trial_runs]
    ppy = bt["periods_per_year"]
    trial_sharpes = [sharpe0(r) for r in trials]

    stress_rows = []
    for m in CONFIG["stress"]["cost_multipliers"]:
        for lat in CONFIG["stress"]["latency_bars"]:
            costs = dict(bt["costs"])
            costs.update(
                fee_rate=costs["fee_rate"] * m,
                spread_bps=costs["spread_bps"] * m,
                slippage_bps=costs["slippage_bps"] * m,
                latency_bars=costs["latency_bars"] + lat,
            )
            run = backtest(bars, live, costs, bt)
            stress_rows.append(
                {
                    "cost_multiplier": m,
                    "latency_bars": lat,
                    "total_return": run["total_return"],
                    "sharpe": run["sharpe"],
                }
            )

    sens = []
    for p in neighbours(spec, live, CONFIG["sensitivity"]["steps"]):
        run = backtest(bars, p, bt["costs"], bt)
        value = run["sharpe"] if not math.isnan(run["sharpe"]) else 0.0
        sens.append(
            {
                "params": p,
                "sharpe": run["sharpe"],
                "drop": (base["sharpe"] - value) / base["sharpe"] if base["sharpe"] > 0 else None,
            }
        )

    report = {
        "config": CONFIG,
        "params": live,
        "trials": len(trial_params),
        "trial_params": trial_params,
        "backtest": {k: base[k] for k in ("total_return", "sharpe", "max_drawdown", "fees")}
        | {"trade_count": len(base["trades"])},
        "walk_forward": walk_forward(trials, ppy, CONFIG["wfa"]),
        "pbo": pbo(trials, CONFIG["pbo"]["partitions"]),
        "deflated_sharpe": deflated_sharpe(
            np.array(base["returns"][1:]), len(trials), float(np.var(trial_sharpes, ddof=1)), ppy
        ),
        "cost_stress": stress_rows,
        "sensitivity": {
            "points": len(sens),
            "worst_drop": max(s["drop"] for s in sens if s["drop"] is not None),
        },
        "monte_carlo": monte_carlo(
            [t["return_on_equity"] for t in base["trades"]], CONFIG["monte_carlo"]
        ),
    }

    (OUT_DIR / "bars.json").write_text(
        json.dumps({"generator": "scripts/reference/quant_fixtures.py", **bars}) + "\n"
    )
    (OUT_DIR / "backtest.json").write_text(
        json.dumps(
            {
                "params": live,
                "config": bt,
                "equity": base["equity"],
                "trades": base["trades"],
                "fees": base["fees"],
            },
            indent=1,
        )
        + "\n"
    )
    (OUT_DIR / "validation.json").write_text(json.dumps(report, indent=1) + "\n")
    summary = f"{len(base['trades'])} trades, {len(trial_params)} trials"
    print(f"wrote {OUT_DIR}: {summary}, pbo {report['pbo']['pbo']:.3f}")


if __name__ == "__main__":
    main()
