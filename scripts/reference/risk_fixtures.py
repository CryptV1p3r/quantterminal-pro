# /// script
# requires-python = ">=3.12"
# dependencies = ["numpy==2.5.5", "scipy==1.17.1"]
# ///
"""Generates the reference fixture that pins quant-core's portfolio risk report.

An independent implementation of what ``crates/quant-core/src/risk`` documents, written with
NumPy and SciPy:

* value at risk and expected shortfall: delta-normal with ``scipy.stats.norm``, historical with
  ``numpy.quantile(method="linear")``, Monte Carlo with ``numpy.linalg.cholesky`` and the same
  xoshiro256** streams and Box-Muller draws written out in Python integers;
* component VaR;
* factor betas and the orthogonalized factor model with ``numpy.linalg.lstsq``;
* correlation clustering with ``scipy.cluster.hierarchy.linkage(method="average")``,
  ``leaves_list`` and ``fcluster``;
* rolling correlation, drawdown attribution and the four built-in stress scenarios
  (conditional factor shocks with ``numpy.linalg.solve``).

Output: ``fixtures/risk/risk.json`` (input, settings and expected report). Regenerate with:

    uv run scripts/reference/risk_fixtures.py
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
from scipy import stats
from scipy.cluster.hierarchy import fcluster, leaves_list, linkage
from scipy.spatial.distance import squareform

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "fixtures" / "risk" / "risk.json"
SCENARIOS = json.loads((ROOT / "crates/quant-core/src/risk/scenarios.json").read_text())
MASK = (1 << 64) - 1
DAY = 86_400_000
START = 1_704_067_200_000  # 2024-01-01
SEED = 20_260_101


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

    def unit(self) -> float:
        return (self.next() >> 11) * (1.0 / 9_007_199_254_740_992.0)


def make_input() -> dict[str, Any]:
    rng = np.random.default_rng(SEED)
    n = 420
    # Factor returns: SPY, QQQ (high beta to SPY), BTC (loosely linked).
    spy = rng.normal(0.0004, 0.011, n)
    qqq = 1.15 * spy + rng.normal(0.0002, 0.006, n)
    btc = 0.6 * spy + rng.normal(0.001, 0.03, n)
    coin = 1.4 * btc + 0.5 * spy + rng.normal(0.0, 0.02, n)
    nvda = 1.6 * qqq + rng.normal(0.0005, 0.018, n)
    tlt = -0.25 * spy + rng.normal(0.0, 0.009, n)
    eth = 1.1 * btc + rng.normal(0.0, 0.025, n)

    def prices(r: np.ndarray, p0: float) -> list[float]:
        return [round(float(v), 6) for v in p0 * np.cumprod(np.concatenate([[1.0], 1 + r[1:]]))]

    ts = [START + i * DAY for i in range(n)]

    def series(name: str, r: np.ndarray, p0: float, drop: tuple[int, ...] = ()) -> dict[str, Any]:
        px = prices(r, p0)
        keep = [i for i in range(n) if i not in drop]
        return {"name": name, "ts": [ts[i] for i in keep], "close": [px[i] for i in keep]}

    return {
        "holdings": [
            {"symbol": "BTCUSDT", "asset_class": "CRYPTO", "quantity": 0.8},
            {"symbol": "ETHUSDT", "asset_class": "CRYPTO", "quantity": 12.0},
            {"symbol": "COIN", "asset_class": "EQUITY", "quantity": 150.0},
            {"symbol": "NVDA", "asset_class": "EQUITY", "quantity": -60.0},
            {
                "symbol": "TLT",
                "asset_class": "BOND",
                "quantity": 300.0,
                "price": 91.5,
                "duration": 16.5,
                "convexity": 3.6,
            },
        ],
        "prices": [
            series("BTCUSDT", btc, 60_000.0),
            series("ETHUSDT", eth, 3_000.0, drop=(17, 18, 200)),
            series("COIN", coin, 180.0),
            series("NVDA", nvda, 120.0),
            series("TLT", tlt, 95.0, drop=(5,)),
        ],
        "factors": [
            series("SPY", spy, 470.0),
            series("QQQ", qqq, 400.0, drop=(300,)),
            series("BTC", btc, 60_000.0),
        ],
    }


CONFIG = {
    "confidence": [0.95, 0.99],
    "horizon_days": 10.0,
    "lookback": 380,
    "mc_paths": 4_000,
    "seed": 11,
    "periods_per_year": 252.0,
    "factors": ["SPY", "QQQ", "BTC"],
    "correlation_window": 40,
    "correlation_snapshots": 5,
    "cluster_distance": 0.5,
    "scenarios": [],
}


def finite(v: float) -> float | None:
    return float(v) if math.isfinite(v) else None


def main() -> None:
    data = make_input()
    cfg = CONFIG
    holdings = data["holdings"]
    series = [next(s for s in data["prices"] if s["name"] == h["symbol"]) for h in holdings]
    common = sorted(set.intersection(*(set(s["ts"]) for s in series)))
    close = np.array(
        [[dict(zip(s["ts"], s["close"], strict=True))[t] for t in common] for s in series]
    )
    n_all = len(common) - 1
    used = min(cfg["lookback"], n_all) if cfg["lookback"] else n_all
    first = n_all - used
    ts = common[first:]
    close = close[:, first:]
    rets = close[:, 1:] / close[:, :-1] - 1.0
    price = np.array([h.get("price") or close[i, -1] for i, h in enumerate(holdings)])
    qty = np.array([h["quantity"] for h in holdings])
    x = qty * price
    gross = float(np.abs(x).sum())
    cov = np.cov(rets, ddof=1)
    mu = rets.mean(axis=1)
    pnl = x @ rets
    h = cfg["horizon_days"]
    sigma_x = cov @ x
    sigma_p = math.sqrt(float(x @ sigma_x))
    mu_p = float(x @ mu)

    # Monte Carlo.
    chol = np.linalg.cholesky(cov)
    k = len(x)
    lt_x = chol.T @ x
    sims = []
    for p in range(cfg["mc_paths"]):
        g = Xoshiro.stream(cfg["seed"], p)
        z = []
        while len(z) < k:
            u1 = 1.0 - g.unit()
            u2 = g.unit()
            r = math.sqrt(-2.0 * math.log(u1))
            z += [r * math.cos(2 * math.pi * u2), r * math.sin(2 * math.pi * u2)]
        sims.append(mu_p * h + math.sqrt(h) * float(lt_x @ np.array(z[:k])))
    sims_a = np.array(sims)

    def empirical(v: np.ndarray, a: float) -> tuple[float, float]:
        q = float(np.quantile(v, 1 - a, method="linear"))
        return -q, -float(v[v <= q].mean())

    var = []
    for a in cfg["confidence"]:
        z = stats.norm.ppf(a)
        hv, hes = empirical(pnl, a)
        mv, mes = empirical(sims_a, a)
        total = z * sigma_p * math.sqrt(h)
        comp = z * math.sqrt(h) * x * sigma_x / sigma_p
        var.append(
            {
                "confidence": a,
                "parametric_var": total - mu_p * h,
                "parametric_es": sigma_p * math.sqrt(h) * stats.norm.pdf(z) / (1 - a) - mu_p * h,
                "historical_var": hv * math.sqrt(h),
                "historical_es": hes * math.sqrt(h),
                "monte_carlo_var": mv,
                "monte_carlo_es": mes,
                "components": [float(c) for c in comp],
                "shares": [float(c) for c in comp / total],
            }
        )

    # Factors: returns on the holdings' return dates, dates every factor covers.
    names, f_rets = [], []
    for name in cfg["factors"]:
        s = next(f for f in data["factors"] if f["name"] == name)
        m = dict(zip(s["ts"], s["close"], strict=True))
        r = [(m[b] / m[a] - 1.0) if a in m and b in m else None for a, b in itertools.pairwise(ts)]
        names.append(name)
        f_rets.append(r)
    keep = [t for t in range(used) if all(f[t] is not None for f in f_rets)]
    f = np.array([[fr[t] for t in keep] for fr in f_rets])
    g = [f[0]]
    gamma: list[list[float]] = [[]]
    for j in range(1, len(names)):
        design = np.column_stack([np.ones(len(keep)), *f[:j]])
        coef, *_ = np.linalg.lstsq(design, f[j], rcond=None)
        gamma.append([float(c) for c in coef[1:]])
        g.append(f[j] - design @ coef)
    g_design = np.column_stack([np.ones(len(keep)), *g])

    def loadings(y: np.ndarray) -> dict[str, Any]:
        coef, *_ = np.linalg.lstsq(g_design, y, rcond=None)
        resid = y - g_design @ coef
        return {
            "betas": [float(np.cov(y, fj, ddof=1)[0, 1] / np.var(fj, ddof=1)) for fj in f],
            "orthogonal": [float(c) for c in coef[1:]],
            "alpha": float(coef[0]),
            "r_squared": float(1 - np.var(resid, ddof=1) / np.var(y, ddof=1)),
        }

    hold_load = [loadings(rets[i, keep]) for i in range(k)]
    py = pnl[keep]
    port = loadings(py)
    shares = [
        port["orthogonal"][j] ** 2 * float(np.var(g[j], ddof=1)) / float(np.var(py, ddof=1))
        for j in range(len(names))
    ]
    fcov = np.cov(f, ddof=1)

    # Correlation and clusters.
    corr = np.corrcoef(rets)
    dist = np.sqrt(np.clip(0.5 * (1 - corr), 0, None))
    np.fill_diagonal(dist, 0.0)
    z_link = linkage(squareform(dist, checks=False), method="average")
    order = [int(i) for i in leaves_list(z_link)]
    raw = fcluster(z_link, cfg["cluster_distance"], criterion="distance")
    relabel: dict[int, int] = {}
    for leaf in order:
        relabel.setdefault(int(raw[leaf]), len(relabel) + 1)
    clusters = [relabel[int(c)] for c in raw]
    w = cfg["correlation_window"]
    rolling = []
    for t in range(used):
        if t + 1 < w:
            rolling.append(None)
            continue
        c = np.corrcoef(rets[:, t + 1 - w : t + 1])
        rolling.append(float(c[np.tril_indices(k, -1)].mean()))
    count = cfg["correlation_snapshots"]
    first_end, last_end = w - 1, used - 1
    ends = sorted(
        {last_end - (last_end - first_end) * (count - 1 - s) // (count - 1) for s in range(count)}
    )
    snapshots = [[ts[e + 1], np.corrcoef(rets[:, e + 1 - w : e + 1]).tolist()] for e in ends]

    # Drawdown attribution.
    value = qty @ close
    peak = np.maximum.accumulate(value)
    under = value - peak
    trough = int(np.argmin(under))
    peak_i = int(np.argmax(value[: trough + 1]))
    contributions = qty * (close[:, trough] - close[:, peak_i])

    # Stress.
    def is_factor(symbol: str, name: str) -> bool:
        s, n_ = symbol.upper(), name.upper()
        if s == n_:
            return True
        return s.startswith(n_) and s[len(n_) :].lstrip("-/_:") in {
            "USDT",
            "USD",
            "USDC",
            "PERP",
            "BUSD",
            "FDUSD",
        }

    stress = []
    for sc in SCENARIOS:
        given = [i for i, nm in enumerate(names) if nm in sc["shocks"]]
        shocks = {}
        if given:
            s_g = np.array([sc["shocks"][names[i]] for i in given])
            wts = np.linalg.solve(fcov[np.ix_(given, given)], s_g)
        for i, nm in enumerate(names):
            if nm in sc["shocks"]:
                shocks[nm] = sc["shocks"][nm]
            else:
                shocks[nm] = float(fcov[i, given] @ wts) if given else 0.0
        ortho = [
            shocks[names[j]] - sum(gm * shocks[names[m]] for m, gm in enumerate(gamma[j]))
            for j in range(len(names))
        ]
        dy = (sc["rates_bp"] or 0.0) / 10_000
        rows = []
        for i, hd in enumerate(holdings):
            direct = next((shocks[nm] for nm in shocks if is_factor(hd["symbol"], nm)), None)
            if direct is not None:
                method, r = "direct", direct
            else:
                method, r = "factor", float(np.dot(hold_load[i]["orthogonal"], ortho))
            r = max(r, -1.0)
            rr = (
                -hd.get("duration", 0.0) * dy + 0.5 * hd.get("convexity", 0.0) * dy * dy
                if "duration" in hd
                else 0.0
            )
            rows.append(
                {
                    "method": method,
                    "price_return": r,
                    "rates_return": rr,
                    "pnl": float(x[i] * (r + rr)),
                }
            )
        stress.append(
            {
                "id": sc["id"],
                "factor_shocks": [shocks[nm] for nm in names],
                "holdings": rows,
                "pnl": sum(r["pnl"] for r in rows),
            }
        )

    expected = {
        "ts_first": ts[0],
        "ts_last": ts[-1],
        "observations": used,
        "value": float(x.sum()),
        "gross": gross,
        "volatility": float(np.std(pnl, ddof=1) * math.sqrt(cfg["periods_per_year"]) / gross),
        "var": var,
        "factors": {
            "factors": names,
            "observations": len(keep),
            "gamma": gamma,
            "holdings": hold_load,
            "portfolio": port,
            "variance_share": shares,
        },
        "correlation": {
            "matrix": corr.tolist(),
            "linkage": [[int(a), int(b), float(d), int(c)] for a, b, d, c in z_link],
            "order": order,
            "clusters": clusters,
            "rolling_mean": rolling,
            "snapshots": snapshots,
        },
        "drawdown": {
            "peak_ts": ts[peak_i],
            "trough_ts": ts[trough],
            "drawdown": float(under[trough]),
            "contributions": [float(c) for c in contributions],
        },
        "stress": stress,
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(
        json.dumps(
            {
                "generator": "scripts/reference/risk_fixtures.py",
                "input": data,
                "config": cfg,
                "expected": expected,
            },
            indent=1,
            allow_nan=False,
        )
        + "\n"
    )
    print(f"wrote {OUT.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
