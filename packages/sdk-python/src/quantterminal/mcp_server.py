"""The QuantTerminal research MCP server: the lake, pattern detector, strategy compiler, Rust
backtester, six-check validator, alert compiler and risk engine as tools for Claude Code.

Run it over stdio (``.mcp.json`` at the repository root registers it)::

    uv run quantterminal-mcp --lake lake.duckdb --runs quantterminal-runs

The chart-to-backtest steps are tools of the same names, so an agent can run them one at a
time and look at each result before the next, or all at once with ``chart_to_backtest``:

1. ``extract_chart_context`` parses the request, resolves the symbol against the lake and writes
   the bars to ``<runs>/<run_id>/snapshot.parquet``. Later steps take the ``run_id``.
2. ``detect_pattern``: occurrences, regimes and forward returns.
3. ``compile_strategy``: the strategy (capital, stop, target and costs can be changed here),
   its hash and the typed script ``strategy.py``.
4. ``run_backtest``: metrics and trades; writes the equity and drawdown curves.
5. ``run_6_quant_checks``: WFA, PBO, DSR, cost stress, sensitivity and Monte Carlo.
6. ``emit_artifacts``: every file of the run and the Ed25519-signed certificate.

The server opens the lake read-only for each call and writes nothing but run directories. It
never places orders; execution tools live in the OMS's own server (``quantterminal-oms-mcp``).
"""

from __future__ import annotations

import argparse
import functools
import json
import re
import secrets
import time
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Final, ParamSpec, TypeVar

import pyarrow.compute as pc
import pyarrow.parquet as pq
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations

from . import agent, alerts, certificates, indicators, quant, risk
from .lake import FIRST_MS, LAST_MS, DataLake
from .mcp_http import http_token, serve

__all__ = ["build_server", "main"]

_RUN_ID: Final = re.compile(r"^[a-z0-9][a-z0-9_.-]{0,95}$")
_READ: Final = ToolAnnotations(read_only_hint=True, open_world_hint=False)
_WRITE_RUN: Final = ToolAnnotations(
    read_only_hint=False, destructive_hint=False, idempotent_hint=False, open_world_hint=False
)
_RESULT_FILE: Final = "result.json"
#: Failures the caller can act on: their message goes back to the model as the tool's error.
_ANTICIPATED: Final = (ValueError, LookupError, OSError)

_P = ParamSpec("_P")
_R = TypeVar("_R")
_TRADES_SHOWN: Final = 10

INSTRUCTIONS: Final = """\
QuantTerminal Pro research tools over the user's local DuckDB/Parquet lake.

For a request such as "fetch BTC 1h data -> find bullish engulfing -> build a strategy with
$1,000 capital -> backtest", call extract_chart_context with the request, then detect_pattern,
compile_strategy, run_backtest, run_6_quant_checks and emit_artifacts with the run_id it
returns (or chart_to_backtest for all six at once). Report each step's figures as returned;
never invent numbers. A strategy is fit for live trading only when all six checks pass. Files
are written under the run directory each tool reports.
"""


def _parse_time(value: str | int | None, name: str) -> int | None:
    if value is None or value == "":
        return None
    if isinstance(value, int):
        return value
    text = value.strip()
    if text.lstrip("-").isdigit():
        return int(text)
    try:
        moment = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError(f"`{name}` must be epoch ms or an ISO date, not {value!r}") from exc
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=UTC)
    return int(moment.timestamp() * 1000)


def _context(
    symbol: str | None,
    venue: str | None,
    timeframe: str | None,
    asset_class: str | None,
    start: str | int | None,
    end: str | int | None,
) -> dict[str, Any]:
    context: dict[str, Any] = {}
    for key, value in (
        ("symbol", symbol),
        ("venue", venue),
        ("timeframe", timeframe),
        ("asset_class", asset_class),
    ):
        if value:
            context[key] = value
    for key, moment in (("start_ms", start), ("end_ms", end)):
        parsed = _parse_time(moment, key)
        if parsed is not None:
            context[key] = parsed
    return context


def _iso(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000, UTC).isoformat().replace("+00:00", "Z")


def _step(result: Mapping[str, Any], name: str) -> str:
    return str(next(s["summary"] for s in result["steps"] if s["name"] == name))


def _check_rows(report: Mapping[str, Any]) -> list[dict[str, Any]]:
    rows = []
    for name in quant.CHECK_NAMES:
        check = report["checks"][name]
        row: dict[str, Any] = {"check": name, "passed": check["passed"]}
        if check.get("error"):
            row["error"] = check["error"]
        rows.append(row)
    return rows


def build_server(
    lake_path: str | Path,
    runs_dir: str | Path,
    *,
    signing_key: Ed25519PrivateKey | None = None,
) -> MCPServer:
    """The research server over ``lake_path``, writing run directories under ``runs_dir``.
    ``signing_key`` defaults to :func:`certificates.load_signing_key` at the first signature."""
    lake_file = Path(lake_path)
    runs = Path(runs_dir)
    server = MCPServer(
        "quantterminal",
        title="QuantTerminal Pro research",
        instructions=INSTRUCTIONS,
        version="0.1.0",
    )

    def tool(annotations: ToolAnnotations) -> Callable[[Callable[_P, _R]], Callable[_P, _R]]:
        def register(fn: Callable[_P, _R]) -> Callable[_P, _R]:
            @functools.wraps(fn)
            def guarded(*args: _P.args, **kwargs: _P.kwargs) -> _R:
                try:
                    return fn(*args, **kwargs)
                except _ANTICIPATED as exc:
                    raise ToolError(str(exc)) from exc

            server.add_tool(guarded, annotations=annotations)
            return fn

        return register

    @contextmanager
    def open_lake() -> Iterator[DataLake]:
        if not lake_file.exists():
            raise FileNotFoundError(f"no lake at {lake_file}")
        lake = DataLake(lake_file, read_only=True)
        try:
            yield lake
        finally:
            lake.close()

    def run_dir(run_id: str) -> Path:
        if not _RUN_ID.fullmatch(run_id):
            raise ValueError(f"invalid run id {run_id!r}")
        path = runs / run_id
        if not (path / "plan.json").exists():
            raise LookupError(f"no run {run_id!r} (start one with extract_chart_context)")
        return path

    def read_json(path: Path) -> dict[str, Any]:
        loaded: dict[str, Any] = json.loads(path.read_text(encoding="utf-8"))
        return loaded

    def write_json(path: Path, value: Any) -> None:
        path.write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")

    def pipeline(
        path: Path, *, checks: bool, monte_carlo_paths: int | None = None
    ) -> dict[str, Any]:
        state = read_json(path / "plan.json")
        bars = pq.read_table(path / agent.SNAPSHOT_FILE)
        validation: dict[str, Any] = dict(state.get("validation") or {})
        if monte_carlo_paths is not None:
            validation["monte_carlo"] = {
                **validation.get("monte_carlo", {}),
                "paths": monte_carlo_paths,
            }
            state["validation"] = validation
            write_json(path / "plan.json", state)
        options: dict[str, Any] = {
            "validation": quant.validation_config(validation),
            "skip_checks": not checks,
            "issued_at_ms": int(time.time() * 1000),
        }
        if state.get("costs"):
            options["costs"] = state["costs"]
        result = agent.run(state["plan"], bars, state["source"], options)
        result["validation_config"] = options["validation"]
        write_json(path / _RESULT_FILE, result)
        return result

    @tool(_READ)
    def lake_instruments() -> dict[str, Any]:
        """Lists the bar series in the lake: symbol, venue, asset class and, per timeframe,
        the number of bars and the first and last bar times (UTC)."""
        with open_lake() as lake:
            rows = lake.con.execute(
                "SELECT symbol, venue, any_value(asset_class), timeframe, count(*),"
                " epoch_ms(min(ts_open)::TIMESTAMP), epoch_ms(max(ts_open)::TIMESTAMP)"
                " FROM normalized_bars GROUP BY symbol, venue, timeframe"
                " ORDER BY symbol, venue, timeframe"
            ).fetchall()
        return {
            "instruments": [
                {
                    "symbol": s,
                    "venue": v,
                    "asset_class": a,
                    "timeframe": tf,
                    "bars": n,
                    "first": _iso(first),
                    "last": _iso(last),
                }
                for s, v, a, tf, n, first, last in rows
            ]
        }

    @tool(_READ)
    def list_patterns() -> dict[str, Any]:
        """The candlestick patterns the detector knows (catalog id and name)."""
        return {
            "patterns": [
                {"id": spec["id"], "name": spec["name"]}
                for spec in indicators.catalog()
                if spec["category"] == "pattern"
            ]
        }

    @tool(_WRITE_RUN)
    def extract_chart_context(
        request: str,
        symbol: str | None = None,
        venue: str | None = None,
        timeframe: str | None = None,
        asset_class: str | None = None,
        start: str | None = None,
        end: str | None = None,
    ) -> dict[str, Any]:
        """Step 1. Parses a chart-to-backtest request ("fetch BTC 1h data -> find bullish
        engulfing -> build a strategy with $1,000 capital -> backtest"), resolves its symbol
        against the lake and writes the bars to a Parquet snapshot in a new run directory.
        symbol/venue/timeframe/start/end describe the chart the user is looking at and fill
        what the request leaves out (start and end: ISO dates or epoch ms). Returns the run_id
        for the next steps, the plan and where each setting came from."""
        context = _context(symbol, venue, timeframe, asset_class, start, end)
        parsed = agent.plan(request, context)
        with open_lake() as lake:
            listed = agent.instruments(lake)
            instrument = agent.resolve(parsed, listed)
            if instrument is None:
                known = ", ".join(sorted({i["symbol"] for i in listed})) or "the lake is empty"
                raise LookupError(
                    f"no instrument in the lake matches {parsed['symbol']!r} ({known})"
                )
            bars = agent.load_bars(lake, parsed, instrument)
        stamp = datetime.now(UTC).strftime("%Y%m%d-%H%M%S")
        slug = re.sub(r"[^a-z0-9]+", "-", f"{parsed['pattern']}-{instrument['symbol']}".lower())
        run_id = f"{stamp}-{slug.strip('-')}-{secrets.token_hex(2)}"
        path = runs / run_id
        path.mkdir(parents=True)
        sha = agent.write_snapshot(bars, path / agent.SNAPSHOT_FILE)
        source = agent.data_source(instrument, str(parsed["timeframe"]), sha)
        write_json(path / "plan.json", {"plan": parsed, "source": source})
        ts = pc.cast(bars.column("ts_open"), "int64").to_pylist()
        return {
            "run_id": run_id,
            "directory": str(path.resolve()),
            "plan": parsed,
            "data": {
                **source,
                "bars": bars.num_rows,
                "first": _iso(ts[0]),
                "last": _iso(ts[-1]),
            },
        }

    @tool(_READ)
    def detect_pattern(run_id: str, occurrences_shown: int = 20) -> dict[str, Any]:
        """Step 2. Finds every occurrence of the run's candlestick pattern, the market regime at
        each (trend, range, squeeze) and the forward returns 1, 5 and 10 bars later against
        the unconditional baseline. Lists the latest `occurrences_shown` occurrences."""
        path = run_dir(run_id)
        state = read_json(path / "plan.json")
        bars = pq.read_table(path / agent.SNAPSHOT_FILE)
        found = agent.detect(state["plan"], bars)
        write_json(path / "detection.json", found)
        shown = found["occurrences"][-max(0, occurrences_shown) :] if occurrences_shown else []
        return {**found, "occurrences": shown, "occurrence_count": len(found["occurrences"])}

    @tool(_WRITE_RUN)
    def compile_strategy(
        run_id: str,
        capital: float | None = None,
        stop_atr: float | None = None,
        target_r: float | None = None,
        direction: str | None = None,
        fee_rate: float | None = None,
        spread: float | None = None,
        slippage: float | None = None,
    ) -> dict[str, Any]:
        """Step 3. Compiles the run's pattern into a strategy specification (entry on the
        pattern, ATR(14) stop, R-multiple target), its canonical SHA-256 hash and a typed
        Python script that re-runs it. Optional overrides: capital, stop_atr (ATR multiples),
        target_r (multiples of the stop), direction (long, short or both) and costs as
        fractions (fee_rate 0.0005 = 5 bp per side)."""
        path = run_dir(run_id)
        state = read_json(path / "plan.json")
        changes = {
            k: v
            for k, v in (
                ("capital", capital),
                ("stop_atr", stop_atr),
                ("target_r", target_r),
                ("direction", direction),
            )
            if v is not None
        }
        state["plan"].update(changes)
        costs = dict(state.get("costs") or {})
        costs.update(
            {
                k: v
                for k, v in (("fee_rate", fee_rate), ("spread", spread), ("slippage", slippage))
                if v is not None
            }
        )
        if costs:
            state["costs"] = costs
        compiled = agent.compile_strategy(state["plan"], state["source"], costs or None)
        write_json(path / "plan.json", state)
        (path / "strategy.json").write_text(compiled["spec_json"], encoding="utf-8")
        (path / "strategy.py").write_text(compiled["python"], encoding="utf-8")
        (path / _RESULT_FILE).unlink(missing_ok=True)
        return {
            "name": compiled["spec"]["name"],
            "strategy_hash": compiled["strategy_hash"],
            "rules": compiled["rules"],
            "params": compiled["spec"]["params"],
            "config": compiled["config"],
            "files": [str(path / "strategy.json"), str(path / "strategy.py")],
        }

    @tool(_WRITE_RUN)
    def run_backtest(run_id: str) -> dict[str, Any]:
        """Step 4. Backtests the run's strategy with the event-driven bar runner (fills at the
        next open, stops before targets, costs applied) and writes equity.csv and equity.svg.
        Returns the metrics and the latest trades."""
        path = run_dir(run_id)
        result = pipeline(path, checks=False)
        artifacts = result["artifacts"]
        name = result["strategy"]["spec"]["name"]
        (path / "backtest.json").write_text(json.dumps(result["backtest"]), encoding="utf-8")
        (path / "equity.csv").write_text(
            agent.equity_csv(artifacts["ts"], artifacts["equity"], artifacts["drawdown"]),
            encoding="utf-8",
        )
        (path / "equity.svg").write_text(
            agent.equity_svg(artifacts["ts"], artifacts["equity"], artifacts["drawdown"], name),
            encoding="utf-8",
        )
        trades = result["backtest"]["trades"]
        return {
            "summary": _step(result, "run_backtest"),
            "strategy_hash": result["strategy"]["strategy_hash"],
            "metrics": result["backtest"]["metrics"],
            "trade_count": len(trades),
            "latest_trades": trades[-_TRADES_SHOWN:],
            "files": [str(path / n) for n in ("backtest.json", "equity.csv", "equity.svg")],
        }

    @tool(_WRITE_RUN)
    def run_6_quant_checks(run_id: str, monte_carlo_paths: int | None = None) -> dict[str, Any]:
        """Step 5. Runs the six graduation checks on the run's strategy: walk-forward
        efficiency > 0.60, PBO (CSCV) < 0.25, deflated Sharpe (annualized > 1.0, p < 0.05),
        cost and latency stress at 1x/2x/3x costs, the ±10 %/±20 % sensitivity surface (no
        drop > 40 %) and Monte Carlo resampling (10,000 paths by default: ruin ≤ 1 %, p99
        drawdown ≤ 50 %). Returns each verdict and its figures."""
        path = run_dir(run_id)
        result = pipeline(path, checks=True, monte_carlo_paths=monte_carlo_paths)
        report = json.loads(result["artifacts"]["validation_json"])
        return {
            "summary": _step(result, "run_6_quant_checks"),
            "passed": report["passed"],
            "failed": report["failed"],
            "verdicts": _check_rows(report),
            "checks": report["checks"],
            "heatmap": result["artifacts"]["heatmap"],
        }

    @tool(_WRITE_RUN)
    def emit_artifacts(run_id: str) -> dict[str, Any]:
        """Step 6. Writes every artifact of the run (snapshot, strategy.json, strategy.py,
        backtest.json, equity.csv/svg, validation.json, sensitivity.svg, pipeline.json) and
        signs the six-check certificate with Ed25519. Runs the checks first if needed."""
        path = run_dir(run_id)
        cached = path / _RESULT_FILE
        result = read_json(cached) if cached.exists() else None
        if result is None or result["artifacts"].get("validation_json") is None:
            result = pipeline(path, checks=True)
        validation_config = result.pop("validation_config")
        done = agent.emit_artifacts(path, result, validation_config, signing_key=signing_key)
        cached.unlink(missing_ok=True)
        return {
            "directory": str(path.resolve()),
            "files": {name: str(p.resolve()) for name, p in done.files.items()},
            "passed": done.passed,
            "certificate_key_id": None if done.certificate is None else done.certificate["key_id"],
            "steps": result["steps"],
        }

    @tool(_WRITE_RUN)
    def chart_to_backtest(
        request: str,
        symbol: str | None = None,
        venue: str | None = None,
        timeframe: str | None = None,
        start: str | None = None,
        end: str | None = None,
        monte_carlo_paths: int | None = None,
    ) -> dict[str, Any]:
        """All six steps at once: extract_chart_context -> detect_pattern -> compile_strategy
        -> run_backtest -> run_6_quant_checks -> emit_artifacts. Returns every step's summary,
        the metrics, the six verdicts and the files written."""
        started = extract_chart_context(request, symbol, venue, timeframe, None, start, end)
        run_id = started["run_id"]
        path = runs / run_id
        result = pipeline(path, checks=True, monte_carlo_paths=monte_carlo_paths)
        validation_config = result.pop("validation_config")
        done = agent.emit_artifacts(path, result, validation_config, signing_key=signing_key)
        (path / _RESULT_FILE).unlink(missing_ok=True)
        report = done.validation or {}
        return {
            "run_id": run_id,
            "directory": str(path.resolve()),
            "steps": result["steps"],
            "plan": result["plan"],
            "metrics": result["backtest"]["metrics"],
            "detection": {
                k: result["detection"][k]
                for k in ("pattern", "name", "bullish", "bearish", "horizons", "hypothesis")
            },
            "passed": done.passed,
            "verdicts": _check_rows(report) if report else [],
            "files": {name: str(p.resolve()) for name, p in done.files.items()},
        }

    @tool(_READ)
    def verify_certificate(run_id: str, reproduce: bool = True) -> dict[str, Any]:
        """Verifies a run's signed certificate: the Ed25519 signature, the snapshot and report
        hashes and the strategy hash; with reproduce=true it re-runs the six checks on the
        snapshot and requires the identical report."""
        path = run_dir(run_id)
        try:
            checked = certificates.verify_run(path, reproduce=reproduce)
        except certificates.CertificateError as exc:
            return {"valid": False, "reason": str(exc)}
        return {
            "valid": True,
            "checks_held": checked.checks,
            "key_id": checked.key_id,
            "passed": checked.passed,
            "payload": checked.payload,
        }

    @tool(_READ)
    def backtest_strategy(
        spec: dict[str, Any],
        symbol: str,
        venue: str,
        timeframe: str,
        start: str | None = None,
        end: str | None = None,
        validate: bool = False,
        initial_equity: float | None = None,
    ) -> dict[str, Any]:
        """Backtests any strategy specification (the Strategy Tester's JSON format) on one lake
        series, and with validate=true runs the six checks on it too. Returns the hash,
        metrics, latest trades and, when validated, each verdict."""
        start_ms, end_ms = _parse_time(start, "start"), _parse_time(end, "end")
        with open_lake() as lake:
            bars = lake.bars(
                symbol,
                venue,
                timeframe,
                FIRST_MS if start_ms is None else start_ms,
                LAST_MS if end_ms is None else end_ms + 1,
            )
        if bars.num_rows == 0:
            raise LookupError(f"no {timeframe} bars of {symbol} on {venue} in that range")
        config = None if initial_equity is None else {"initial_equity": initial_equity}
        result = quant.backtest(spec, bars, config=config)
        reply: dict[str, Any] = {
            "strategy_hash": result["strategy_hash"],
            "bars": bars.num_rows,
            "metrics": result["metrics"],
            "trade_count": len(result["trades"]),
            "latest_trades": result["trades"][-_TRADES_SHOWN:],
        }
        if validate:
            report = quant.validate(spec, bars, None if config is None else {"backtest": config})
            reply.update(
                passed=report["passed"], failed=report["failed"], verdicts=_check_rows(report)
            )
        return reply

    @tool(_READ)
    def compile_alert(text: str, timeframe: str = "1h") -> dict[str, Any]:
        """Compiles a plain-English alert ("alert me if BTC reclaims 68k with volume > 2x
        20-bar average and funding is positive") into its AND/OR/NOT/SEQUENCE expression tree,
        with a canonical explanation and the bars it needs."""
        return alerts.compile(text, timeframe)

    @tool(_READ)
    def evaluate_alert(
        text: str, symbol: str, venue: str, timeframe: str, trigger: str = "edge"
    ) -> dict[str, Any]:
        """Evaluates an English alert on the latest lake bars of one series: whether it fires
        on the last bar, when it fired before, and each node's state on the last bar."""
        if trigger not in ("edge", "every_bar"):
            raise ValueError("trigger must be edge or every_bar")
        rule = alerts.compile(text, timeframe)
        with open_lake() as lake:
            bars = lake.bars(symbol, venue, timeframe, FIRST_MS, LAST_MS)
        bars = bars.slice(max(0, bars.num_rows - alerts.history_bars(rule)))
        result = alerts.evaluate(rule, bars, "edge" if trigger == "edge" else "every_bar")
        return {
            "explain": rule["explain"],
            "bars": result["bars"],
            "fires_now": result["fires_now"],
            "fired_ts": [_iso(t) for t in result["fired_ts"][-20:]],
            "last": result["last"],
            "missing": result["missing"],
        }

    @tool(_READ)
    def stress_scenarios() -> dict[str, Any]:
        """The built-in stress scenarios (2008 GFC / Lehman, March 2020 COVID, +100 bp rates,
        -60 % crypto winter) with their factor shocks and sources."""
        return {"scenarios": risk.scenarios()}

    @tool(_READ)
    def portfolio_risk(
        holdings: list[dict[str, Any]],
        timeframe: str = "1d",
        factors: dict[str, dict[str, str]] | None = None,
        horizon_days: float = 1.0,
        lookback: int = 0,
        monte_carlo_paths: int = 10_000,
        scenarios: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        """Portfolio risk on lake prices. holdings: [{"symbol", "venue", "quantity",
        "asset_class"?, "duration"?, "convexity"?}] (negative quantity = short). factors maps
        factor names (SPY, QQQ, BTC) to {"symbol", "venue"} lake series. Returns parametric,
        historical and Monte Carlo VaR and expected shortfall at 95/99 %, factor
        decomposition, correlation clusters, drawdown attribution and every stress scenario
        (custom ones in `scenarios`)."""
        prices = []
        cleaned: list[dict[str, Any]] = []
        with open_lake() as lake:
            for holding in holdings:
                venue = holding.get("venue")
                if not venue:
                    raise ValueError(f"holding {holding.get('symbol')!r} needs a venue")
                prices.append(risk.lake_series(lake, holding["symbol"], venue, timeframe))
                cleaned.append({k: v for k, v in holding.items() if k != "venue"})
            factor_series = [
                risk.lake_series(lake, f["symbol"], f["venue"], timeframe, name=name)
                for name, f in (factors or {}).items()
            ]
        config: dict[str, Any] = {
            "horizon_days": horizon_days,
            "lookback": lookback,
            "mc_paths": monte_carlo_paths,
        }
        if factor_series:
            config["factors"] = [s["name"] for s in factor_series]
        if scenarios:
            config["scenarios"] = scenarios
        report = risk.report(cleaned, prices, factor_series, config)
        correlation = report.get("correlation") or {}
        return {
            "observations": report["observations"],
            "value": report["value"],
            "gross": report["gross"],
            "volatility": report["volatility"],
            "var": report["var"],
            "exposures": report["exposures"],
            "factors": report["factors"],
            "correlation": {
                k: correlation.get(k) for k in ("symbols", "matrix", "order", "clusters")
            },
            "drawdown": report["drawdown"],
            "stress": report["stress"],
        }

    return server


def main(argv: list[str] | None = None) -> None:
    """``quantterminal-mcp``: serve the research tools over stdio, or over streamable HTTP on a
    loopback port with ``--http PORT`` (``http://127.0.0.1:PORT/mcp``), which asks its callers for
    the token in ``QT_MCP_TOKEN`` or ``QT_MCP_TOKEN_FILE``."""
    parser = argparse.ArgumentParser(prog="quantterminal-mcp", description=__doc__.split("\n")[0])
    parser.add_argument("--lake", required=True, help="the DuckDB lake file (opened read-only)")
    parser.add_argument("--runs", default="quantterminal-runs", help="directory for run artifacts")
    parser.add_argument(
        "--http",
        type=int,
        metavar="PORT",
        help="serve streamable HTTP on 127.0.0.1:PORT/mcp instead of stdio, for callers with"
        " the bearer token of QT_MCP_TOKEN or QT_MCP_TOKEN_FILE",
    )
    args = parser.parse_args(argv)
    if args.http is None:
        build_server(args.lake, args.runs).run("stdio")
        return
    try:
        token = http_token()
    except (OSError, ValueError) as error:
        parser.error(str(error))
    serve(build_server(args.lake, args.runs), args.http, token)
