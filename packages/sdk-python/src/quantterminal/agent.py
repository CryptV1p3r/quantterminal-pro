"""Chart-to-backtest: an English request becomes verifiable research artifacts.

The pipeline has six steps, the same in the browser, Node and here (the work of steps 2 to 6
is the Rust core's, so every number is bit-identical across them)::

    extract_chart_context -> detect_pattern -> compile_strategy -> run_backtest
        -> run_6_quant_checks -> emit_artifacts

::

    from quantterminal import DataLake, agent

    with DataLake("lake.duckdb", read_only=True) as lake:
        run = agent.chart_to_backtest(
            lake,
            "fetch BTC 1h data -> find bullish engulfing -> "
            "build a strategy with $1,000 capital -> backtest",
            "runs/btc-engulfing",
        )
    run.result["steps"], run.files["certificate.json"]

:func:`chart_to_backtest` resolves the request's symbol against the lake ("BTC" is the lake's
``BTCUSDT``), writes the bars to ``snapshot.parquet`` (canonical ``NormalizedBar`` Parquet,
importable by ``quantterminal import`` and the web app), runs steps 2 to 6 on exactly those
bars, and writes the run directory:

=====================  ==========================================================================
``snapshot.parquet``   the bars, as used
``strategy.json``      the strategy specification (canonical; hashes to ``strategy_hash``)
``strategy.py``        a typed script that re-runs the backtest and the six checks with the SDK
``backtest.json``      the backtest at the default parameters: metrics, trades, equity
``equity.csv``         equity and drawdown at every bar close
``equity.svg``         equity and drawdown curves
``validation.json``    the six-check report, byte for byte what ``report_sha256`` covers
``sensitivity.svg``    the parameter sensitivity heatmap (Sharpe over ``stop_atr`` by ``target_r``)
``certificate.json``   the certificate payload signed with Ed25519 (:mod:`.certificates`)
``pipeline.json``      plan, step records, detection, settings and a manifest of every file
=====================  ==========================================================================

The last three exist only when the six checks ran (``skip_checks=False``).
"""

from __future__ import annotations

import hashlib
import json
import math
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from html import escape
from pathlib import Path
from typing import Any, Final, TypedDict

import pyarrow as pa
import pyarrow.parquet as pq
import quantterminal_core as _core
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from . import certificates, quant
from .interchange import _decoded, check_metadata, primitive_metadata
from .lake import FIRST_MS, LAST_MS, DataLake
from .primitives import PrimitiveKind

__all__ = [
    "STEPS",
    "ChartContext",
    "Instrument",
    "PipelineRun",
    "chart_to_backtest",
    "compile_strategy",
    "data_source",
    "detect",
    "emit_artifacts",
    "equity_csv",
    "equity_svg",
    "instruments",
    "load_bars",
    "plan",
    "read_snapshot",
    "resolve",
    "run",
    "sensitivity_svg",
    "write_snapshot",
]

#: The pipeline steps, in order.
STEPS: Final = (
    "extract_chart_context",
    "detect_pattern",
    "compile_strategy",
    "run_backtest",
    "run_6_quant_checks",
    "emit_artifacts",
)

SNAPSHOT_FILE: Final = "snapshot.parquet"


class ChartContext(TypedDict, total=False):
    """What the chart shows when the request is made; fills what the request leaves out."""

    symbol: str
    venue: str
    timeframe: str
    asset_class: str
    start_ms: int
    end_ms: int
    indicators: list[str]


class Instrument(TypedDict):
    """One series family in the lake."""

    symbol: str
    venue: str
    asset_class: str
    timeframes: list[str]


def plan(request: str, context: ChartContext | Mapping[str, Any] | None = None) -> dict[str, Any]:
    """Parses a request into a plan: symbol, timeframe, range, pattern, side, capital, stop and
    target, the steps it named and where each setting came from (``explain``).

    Raises ``ValueError`` naming the part of the request it could not use, with its
    code-point span (``"... (at 16..21)"``).
    """
    parsed: dict[str, Any] = json.loads(
        _core.agent_plan(request, "" if context is None else json.dumps(dict(context)))
    )
    return parsed


def instruments(lake: DataLake) -> list[Instrument]:
    """The lake's bar series: symbol, venue, asset class and stored timeframes."""
    table = PrimitiveKind.BAR.table_name
    rows = lake.con.execute(
        f"SELECT symbol, venue, any_value(asset_class), list(DISTINCT timeframe ORDER BY timeframe)"
        f" FROM {table} GROUP BY symbol, venue ORDER BY symbol, venue"
    ).fetchall()
    return [
        Instrument(symbol=s, venue=v, asset_class=str(a), timeframes=list(t)) for s, v, a, t in rows
    ]


def resolve(plan: Mapping[str, Any], listed: Sequence[Instrument]) -> Instrument | None:
    """The instrument a plan's symbol stands for ("BTC" → ``BTCUSDT``), preferring one that
    stores the plan's timeframe and then the plan's venue; ``None`` when nothing matches."""
    found: Instrument | None = json.loads(
        _core.agent_resolve(
            str(plan["symbol"]),
            str(plan.get("venue") or ""),
            str(plan["timeframe"]),
            json.dumps(list(listed)),
        )
    )
    return found


def load_bars(lake: DataLake, plan: Mapping[str, Any], instrument: Instrument) -> pa.Table:
    """The plan's bars of ``instrument``: its range (``end_ms`` inclusive), then only the latest
    ``max_bars``. Raises ``LookupError`` when the lake has none."""
    timeframe = str(plan["timeframe"])
    if timeframe not in instrument["timeframes"]:
        stored = ", ".join(instrument["timeframes"]) or "none"
        raise LookupError(
            f"the lake has no {timeframe} bars of {instrument['symbol']} on "
            f"{instrument['venue']} (stored: {stored})"
        )
    start = plan.get("start_ms")
    end = plan.get("end_ms")
    bars = lake.bars(
        instrument["symbol"],
        instrument["venue"],
        timeframe,
        FIRST_MS if start is None else int(start),
        LAST_MS if end is None else int(end) + 1,
    )
    limit = plan.get("max_bars")
    if limit is not None and bars.num_rows > int(limit):
        bars = bars.slice(bars.num_rows - int(limit))
    if bars.num_rows == 0:
        raise LookupError(
            f"no {timeframe} bars of {instrument['symbol']} on {instrument['venue']} in that range"
        )
    return bars


def write_snapshot(bars: pa.Table, path: Path) -> str:
    """Writes bars as canonical ``NormalizedBar`` Parquet and returns the file's SHA-256."""
    table = bars.replace_schema_metadata(primitive_metadata(PrimitiveKind.BAR))
    path.parent.mkdir(parents=True, exist_ok=True)
    pq.write_table(table, path, compression="zstd")
    return hashlib.sha256(path.read_bytes()).hexdigest()


def read_snapshot(path: str | Path) -> pa.Table:
    """Reads a run's ``snapshot.parquet``; raises ``ValueError`` if it is not canonical
    ``NormalizedBar`` Parquet."""
    table = pq.read_table(path)
    check_metadata(PrimitiveKind.BAR, str(path), _decoded(table.schema.metadata))
    return table


def data_source(instrument: Instrument, timeframe: str, sha256: str) -> dict[str, str]:
    """The data source record of a snapshot: the instrument, timeframe and file SHA-256."""
    return {
        "symbol": instrument["symbol"],
        "venue": instrument["venue"],
        "asset_class": instrument["asset_class"],
        "timeframe": timeframe,
        "snapshot_sha256": sha256,
        "snapshot_file": SNAPSHOT_FILE,
    }


def detect(plan: Mapping[str, Any], bars: pa.Table) -> dict[str, Any]:
    """Step 2: every occurrence of the plan's pattern, the regime at each one and the forward
    returns after it, against the unconditional baseline."""
    open_, high, low, close, volume, ts_open = quant._bars(bars)
    found: dict[str, Any] = json.loads(
        _core.agent_detect(json.dumps(dict(plan)), open_, high, low, close, volume, ts_open)
    )
    return found


def compile_strategy(
    plan: Mapping[str, Any],
    source: Mapping[str, Any],
    costs: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Step 3: the strategy specification, its hash, backtest settings, rules and script."""
    options = {} if costs is None else {"costs": dict(costs)}
    compiled: dict[str, Any] = json.loads(
        _core.agent_compile(json.dumps(dict(plan)), json.dumps(dict(source)), json.dumps(options))
    )
    return compiled


def run(
    plan: Mapping[str, Any],
    bars: pa.Table,
    source: Mapping[str, Any],
    options: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Steps 2 to 6 on ``bars``. ``options``: ``costs``, ``validation`` (six-check settings),
    ``skip_checks`` and ``issued_at_ms`` (the certificate's time)."""
    open_, high, low, close, volume, ts_open = quant._bars(bars)
    result: dict[str, Any] = json.loads(
        _core.agent_run(
            json.dumps(dict(plan)),
            open_,
            high,
            low,
            close,
            volume,
            ts_open,
            json.dumps(dict(source)),
            json.dumps(dict(options or {})),
        )
    )
    return result


# -- charts ---------------------------------------------------------------------------------


def _fmt(value: float) -> str:
    return f"{value:.2f}".rstrip("0").rstrip(".") if math.isfinite(value) else "0"


def _ticks(lo: float, hi: float, count: int = 4) -> list[float]:
    if not (math.isfinite(lo) and math.isfinite(hi)) or hi <= lo:
        return [lo]
    raw = (hi - lo) / count
    magnitude = 10 ** math.floor(math.log10(raw))
    step = next(m * magnitude for m in (1, 2, 2.5, 5, 10) if m * magnitude >= raw)
    first = math.ceil(lo / step) * step
    return [first + k * step for k in range(int((hi - first) / step) + 1)]


def _label(value: float) -> str:
    magnitude = abs(value)
    if magnitude >= 1e6:
        return f"{value / 1e6:.1f}M"
    if magnitude >= 1e4:
        return f"{value / 1e3:.0f}k"
    return f"{value:,.0f}" if magnitude >= 100 else f"{value:.2f}"


def _date(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000, UTC).strftime("%Y-%m-%d")


def equity_svg(
    ts: Sequence[int], equity: Sequence[float], drawdown: Sequence[float], title: str
) -> str:
    """Equity (top) and drawdown (bottom) curves as a standalone SVG."""
    width, height, left, right = 960, 420, 72, 16
    top_h, gap, bottom_h, top = 250, 34, 90, 36
    plot_w = width - left - right
    n = len(equity)
    finite = [v for v in equity if math.isfinite(v)] or [0.0]
    lo, hi = min(finite), max(finite)
    pad = (hi - lo) * 0.05 or max(abs(hi), 1.0) * 0.05
    lo, hi = lo - pad, hi + pad
    dd_lo = min([d for d in drawdown if math.isfinite(d)] or [0.0])
    dd_lo = min(dd_lo, -0.01)

    def x(i: int) -> float:
        return left + (plot_w * i / max(n - 1, 1))

    def y_eq(v: float) -> float:
        return top + top_h * (hi - v) / (hi - lo)

    dd_top = top + top_h + gap

    def y_dd(v: float) -> float:
        return dd_top + bottom_h * (v / dd_lo)

    step = max(1, n // 1200)
    idx = list(range(0, n, step))
    if idx and idx[-1] != n - 1:
        idx.append(n - 1)
    eq_path = " ".join(
        f"{'M' if k == 0 else 'L'}{x(i):.1f},{y_eq(equity[i]):.1f}" for k, i in enumerate(idx)
    )
    dd_points = " ".join(f"L{x(i):.1f},{y_dd(drawdown[i]):.1f}" for i in idx)
    dd_path = f"M{x(0):.1f},{dd_top:.1f} {dd_points} L{x(n - 1):.1f},{dd_top:.1f} Z"
    parts = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" '
        f'viewBox="0 0 {width} {height}" font-family="Inter, Helvetica, Arial, sans-serif" '
        'font-size="11" role="img">',
        f"<title>{escape(title)}</title>",
        f'<rect width="{width}" height="{height}" fill="#ffffff"/>',
        f'<text x="{left}" y="20" font-size="13" font-weight="600" fill="#1f2937">'
        f"{escape(title)}</text>",
    ]
    for tick in _ticks(lo, hi):
        ty = y_eq(tick)
        parts.append(
            f'<line x1="{left}" x2="{width - right}" y1="{ty:.1f}" y2="{ty:.1f}" stroke="#e5e7eb"/>'
            f'<text x="{left - 6}" y="{ty + 4:.1f}" text-anchor="end" fill="#6b7280">'
            f"{_label(tick)}</text>"
        )
    for tick in _ticks(dd_lo, 0.0, 2):
        ty = y_dd(tick)
        parts.append(
            f'<line x1="{left}" x2="{width - right}" y1="{ty:.1f}" y2="{ty:.1f}" stroke="#e5e7eb"/>'
            f'<text x="{left - 6}" y="{ty + 4:.1f}" text-anchor="end" fill="#6b7280">'
            f"{tick * 100:.0f}%</text>"
        )
    if n:
        for frac in (0.0, 0.5, 1.0):
            i = round(frac * (n - 1))
            anchor = "start" if frac == 0 else "end" if frac == 1 else "middle"
            parts.append(
                f'<text x="{x(i):.1f}" y="{height - 6}" text-anchor="{anchor}" fill="#6b7280">'
                f"{_date(int(ts[i]))}</text>"
            )
        parts.append(
            f'<path d="{dd_path}" fill="#e4572e" fill-opacity="0.25" stroke="#e4572e" '
            'stroke-width="1"/>'
        )
        parts.append(f'<path d="{eq_path}" fill="none" stroke="#2563eb" stroke-width="1.6"/>')
    parts.append(
        f'<text x="{width - right}" y="{top - 8}" text-anchor="end" fill="#2563eb">equity</text>'
        f'<text x="{width - right}" y="{dd_top - 8}" text-anchor="end" fill="#e4572e">'
        "drawdown</text>"
        "</svg>"
    )
    return "".join(parts)


def _cell_color(value: float | None, scale: float) -> str:
    if value is None or not math.isfinite(value):
        return "#f3f4f6"
    t = max(-1.0, min(1.0, value / scale)) if scale > 0 else 0.0
    # Diverging orange (negative) - neutral - blue (positive), readable for colour-blind viewers.
    end = (37, 99, 235) if t >= 0 else (228, 87, 46)
    base = (247, 247, 247)
    mix = [round(b + (e - b) * abs(t)) for b, e in zip(base, end, strict=True)]
    return "#{:02x}{:02x}{:02x}".format(*mix)


def sensitivity_svg(heatmap: Mapping[str, Any], title: str) -> str:
    """The sensitivity heatmap: Sharpe at each ±10 %/±20 % move of the two parameters, the base
    run in the centre, cells whose drop from base exceeds the gate outlined."""
    ys, xs = heatmap["y_values"], heatmap["x_values"]
    sharpe: list[list[float | None]] = heatmap["sharpe"]
    drop: list[list[float | None]] = heatmap["drop"]
    cell, left, top = 72, 118, 64
    width = left + cell * len(xs) + 24
    height = top + cell * len(ys) + 56
    finite = [abs(v) for row in sharpe for v in row if v is not None and math.isfinite(v)]
    scale = max(finite) if finite else 1.0
    parts = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" '
        f'viewBox="0 0 {width} {height}" font-family="Inter, Helvetica, Arial, sans-serif" '
        'font-size="11" role="img">',
        f"<title>{escape(title)}</title>",
        f'<rect width="{width}" height="{height}" fill="#ffffff"/>',
        f'<text x="12" y="20" font-size="13" font-weight="600" fill="#1f2937">'
        f"{escape(title)}</text>",
        f'<text x="12" y="38" fill="#6b7280">Sharpe ratio; outlined: drop &gt; '
        f"{heatmap['max_drop'] * 100:.0f}% from base {_fmt(heatmap['base_sharpe'])}</text>",
        f'<text x="{left + cell * len(xs) / 2:.0f}" y="{height - 10}" text-anchor="middle" '
        f'fill="#374151">{escape(heatmap["x_param"])}</text>',
        f'<text x="14" y="{top + cell * len(ys) / 2:.0f}" fill="#374151">'
        f"{escape(heatmap['y_param'])}</text>",
    ]
    for j, xv in enumerate(xs):
        parts.append(
            f'<text x="{left + cell * j + cell / 2:.0f}" y="{top + cell * len(ys) + 16}" '
            f'text-anchor="middle" fill="#6b7280">{_fmt(xv)}</text>'
        )
    for i, yv in enumerate(ys):
        parts.append(
            f'<text x="{left - 8}" y="{top + cell * i + cell / 2 + 4:.0f}" text-anchor="end" '
            f'fill="#6b7280">{_fmt(yv)}</text>'
        )
        for j in range(len(xs)):
            value = sharpe[i][j]
            fall = drop[i][j]
            breach = fall is not None and fall > heatmap["max_drop"]
            stroke = ' stroke="#111827" stroke-width="2"' if breach else ' stroke="#ffffff"'
            cx, cy = left + cell * j, top + cell * i
            text = "n/a" if value is None else f"{value:.2f}"
            colour = "#ffffff" if value is not None and abs(value) > 0.6 * scale else "#111827"
            parts.append(
                f'<rect x="{cx}" y="{cy}" width="{cell}" height="{cell}" '
                f'fill="{_cell_color(value, scale)}"{stroke}/>'
                f'<text x="{cx + cell / 2:.0f}" y="{cy + cell / 2 + 4:.0f}" text-anchor="middle" '
                f'fill="{colour}">{text}</text>'
            )
    parts.append("</svg>")
    return "".join(parts)


# -- the whole pipeline ---------------------------------------------------------------------


@dataclass(frozen=True)
class PipelineRun:
    """A finished chart-to-backtest run."""

    directory: Path
    #: The pipeline result: plan, steps, data, detection, strategy, backtest, artifacts.
    result: dict[str, Any]
    #: The six-check report (``None`` when skipped).
    validation: dict[str, Any] | None
    #: Every file written, by name.
    files: dict[str, Path]
    #: The signed certificate (``None`` when the checks were skipped).
    certificate: dict[str, str] | None

    @property
    def passed(self) -> bool | None:
        """Whether all six checks passed (``None`` when they did not run)."""
        return None if self.validation is None else bool(self.validation["passed"])


def _write(directory: Path, name: str, text: str) -> Path:
    path = directory / name
    path.write_text(text, encoding="utf-8")
    return path


def equity_csv(ts: Sequence[int], equity: Sequence[float], drawdown: Sequence[float]) -> str:
    """``ts_open`` (ISO UTC), ``ts_open_ms``, ``equity`` and ``drawdown`` per bar close."""
    lines = ["ts_open,ts_open_ms,equity,drawdown"]
    for t, e, d in zip(ts, equity, drawdown, strict=True):
        stamp = datetime.fromtimestamp(t / 1000, UTC).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
        lines.append(f"{stamp},{t},{e!r},{d!r}")
    return "\n".join(lines) + "\n"


def chart_to_backtest(
    lake: DataLake,
    request: str,
    directory: str | Path,
    *,
    context: ChartContext | Mapping[str, Any] | None = None,
    plan_overrides: Mapping[str, Any] | None = None,
    costs: Mapping[str, Any] | None = None,
    validation: Mapping[str, Any] | None = None,
    skip_checks: bool = False,
    signing_key: Ed25519PrivateKey | None = None,
    issued_at_ms: int | None = None,
) -> PipelineRun:
    """Runs all six steps of a request on the lake and writes the run directory.

    ``plan_overrides`` replaces plan fields after parsing (``capital``, ``stop_atr``,
    ``target_r``, ``direction``...). ``validation`` are six-check settings (for example
    ``{"monte_carlo": {"paths": 20000}}``). ``signing_key`` defaults to
    :func:`certificates.load_signing_key`. Raises ``ValueError`` for a request it cannot parse
    and ``LookupError`` when the lake has no matching bars.
    """
    root = Path(directory)
    parsed = plan(request, context)
    if plan_overrides:
        parsed.update(plan_overrides)
    listed = instruments(lake)
    instrument = resolve(parsed, listed)
    if instrument is None:
        known = ", ".join(sorted({i["symbol"] for i in listed})) or "the lake is empty"
        raise LookupError(f"no instrument in the lake matches {parsed['symbol']!r} ({known})")
    bars = load_bars(lake, parsed, instrument)
    root.mkdir(parents=True, exist_ok=True)
    sha = write_snapshot(bars, root / SNAPSHOT_FILE)
    source = data_source(instrument, str(parsed["timeframe"]), sha)
    issued = int(time.time() * 1000) if issued_at_ms is None else issued_at_ms
    checks_config = quant.validation_config(validation)
    options: dict[str, Any] = {
        "validation": checks_config,
        "skip_checks": skip_checks,
        "issued_at_ms": issued,
    }
    if costs is not None:
        options["costs"] = dict(costs)
    result = run(parsed, bars, source, options)
    return emit_artifacts(root, result, checks_config, signing_key=signing_key)


def emit_artifacts(
    directory: Path,
    result: Mapping[str, Any],
    validation_config: Mapping[str, Any],
    *,
    signing_key: Ed25519PrivateKey | None = None,
) -> PipelineRun:
    """Step 6 on disk: writes every file of a pipeline result next to its snapshot and signs
    the certificate. ``validation_config`` is the full six-check settings the run used."""
    root = Path(directory)
    strategy = result["strategy"]
    artifacts = result["artifacts"]
    name = strategy["spec"]["name"]
    files: dict[str, Path] = {SNAPSHOT_FILE: root / SNAPSHOT_FILE}
    files["strategy.json"] = _write(root, "strategy.json", strategy["spec_json"])
    files["strategy.py"] = _write(root, "strategy.py", strategy["python"])
    files["backtest.json"] = _write(root, "backtest.json", json.dumps(result["backtest"]))
    ts, equity, drawdown = artifacts["ts"], artifacts["equity"], artifacts["drawdown"]
    files["equity.csv"] = _write(root, "equity.csv", equity_csv(ts, equity, drawdown))
    files["equity.svg"] = _write(root, "equity.svg", equity_svg(ts, equity, drawdown, name))

    report: dict[str, Any] | None = None
    certificate: dict[str, str] | None = None
    report_text = artifacts.get("validation_json")
    if report_text is not None:
        report = json.loads(report_text)
        files["validation.json"] = _write(root, "validation.json", report_text)
        if artifacts.get("heatmap") is not None:
            files["sensitivity.svg"] = _write(
                root,
                "sensitivity.svg",
                sensitivity_svg(artifacts["heatmap"], f"Parameter sensitivity: {name}"),
            )
        key = signing_key or certificates.load_signing_key()
        certificate = certificates.sign(artifacts["certificate_payload"], key)
        files["certificate.json"] = _write(
            root, "certificate.json", json.dumps(certificate, indent=2) + "\n"
        )

    backtest_config = dict(strategy["config"])
    manifest = [
        {"name": n, "bytes": p.stat().st_size, "sha256": hashlib.sha256(p.read_bytes()).hexdigest()}
        for n, p in files.items()
    ]
    pipeline = {
        "request": result["plan"]["request"],
        "plan": result["plan"],
        "steps": result["steps"],
        "data": result["data"],
        "detection": result["detection"],
        "strategy": {
            "name": name,
            "strategy_hash": strategy["strategy_hash"],
            "rules": strategy["rules"],
            "config": backtest_config,
        },
        "metrics": result["backtest"]["metrics"],
        "validation_config": {**validation_config, "backtest": backtest_config},
        "verdict": None
        if report is None
        else {"passed": report["passed"], "failed": report["failed"]},
        "heatmap": artifacts.get("heatmap"),
        "certificate": None
        if certificate is None
        else {"key_id": certificate["key_id"], "public_key": certificate["public_key"]},
        "files": manifest,
    }
    files["pipeline.json"] = _write(root, "pipeline.json", json.dumps(pipeline, indent=2) + "\n")
    return PipelineRun(root, dict(result), report, files, certificate)
