"""``quantterminal`` command line: bulk export and import against a lake file.

::

    quantterminal export LAKE KIND DEST [--format parquet|csv|arrow] [--partition-by venue,date]
        [--compression CODEC] [--symbol S]... [--venue V]... [--start T] [--end T]
        [--where SQL] [--overwrite]
    quantterminal import LAKE KIND SOURCE [--format parquet|csv|arrow]
        [--on-conflict replace|ignore|error] [--no-validate]
    quantterminal market LAKE fundamentals SYMBOL... [--from-file companyfacts.json]
    quantterminal market LAKE sp500 [--from-file IVV_holdings.csv | --holdings-url URL]
    quantterminal market LAKE crypto [--from-file coins_markets.json]
    quantterminal market LAKE calendar [--start DATE] [--end DATE]
    (each market command takes --export FILE.parquet to write the table for the web workstation)
    quantterminal screen LAKE "QUERY" [--timeframe 1d] [--intraday-timeframe 1m] [--explain]
    quantterminal agent LAKE "REQUEST" --out DIR [--symbol S] [--timeframe TF] [--skip-checks]
    quantterminal verify DIR [--trusted-key BASE64]... [--reproduce]
    quantterminal live LAKE [--binance SYMBOL:TF,TF]... [--hyperliquid COIN:TF]... [--seconds N]
        [--backfill N] [--binance-ws URL] [--binance-rest URL] [--hyperliquid-ws URL]
        [--hyperliquid-info URL]

``agent`` runs the chart-to-backtest pipeline ("fetch BTC 1h data -> find bullish engulfing ->
build a strategy with $1,000 capital -> backtest") and writes the run directory with its signed
certificate; ``verify`` checks a run directory (written here, by the MCP server or by the web
workstation) against its certificate, and with ``--reproduce`` re-runs the six checks.

``live`` streams closed bars from the keyless Binance spot and Hyperliquid market-data feeds into
the lake (``--binance BTCUSDT:1m,5m --hyperliquid BTC:1m``): it backfills up to ``--backfill``
bars per series, then upserts every bar as it closes, reconnecting and filling gaps on its own.
It runs for ``--seconds`` or until interrupted, reporting each batch on stderr.

``KIND`` is a type name (``NormalizedBar``) or a table name (``normalized_bars``). ``--start`` and
``--end`` take epoch milliseconds or an ISO-8601 date or time (UTC unless it carries an offset).
Each command prints one JSON object describing what it did. Errors go to stderr with exit
status 1; usage errors exit with status 2.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import re
import signal
import sys
from collections.abc import Sequence
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

import duckdb

from . import agent, certificates, live, market, screener
from .interchange import FORMATS, ExportFormat, check_format
from .lake import DataLake, Filters, OnConflict
from .primitives import NormalizedBar, PrimitiveKind

_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
_ON_CONFLICT: tuple[OnConflict, ...] = ("replace", "ignore", "error")


def _kind(text: str) -> PrimitiveKind:
    try:
        return PrimitiveKind.parse(text)
    except ValueError:
        names = ", ".join(k.table_name for k in PrimitiveKind)
        raise argparse.ArgumentTypeError(f"unknown primitive {text!r} (one of {names})") from None


def _format(text: str) -> ExportFormat:
    try:
        return check_format(text)
    except ValueError as error:
        raise argparse.ArgumentTypeError(str(error)) from None


def _time_ms(text: str) -> int:
    if re.fullmatch(r"[+-]?\d+", text):
        return int(text)
    try:
        moment = datetime.fromisoformat(text)
    except ValueError:
        raise argparse.ArgumentTypeError(
            f"{text!r} is neither epoch milliseconds nor an ISO-8601 date/time"
        ) from None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=UTC)
    return (moment - _EPOCH) // timedelta(milliseconds=1)


def _keys(text: str) -> list[str]:
    keys = [key.strip() for key in text.split(",") if key.strip()]
    if not keys:
        raise argparse.ArgumentTypeError("--partition-by needs at least one key")
    return keys


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="quantterminal",
        description="Bulk export and import for the QuantTerminal Pro data lake.",
    )
    commands = parser.add_subparsers(dest="command", required=True)

    export = commands.add_parser("export", help="write a table to Parquet, CSV or Arrow IPC")
    export.add_argument("lake", type=Path, help="DuckDB lake file")
    export.add_argument("kind", type=_kind, help="primitive, e.g. normalized_bars")
    export.add_argument("destination", type=Path, help="output file, or directory if partitioned")
    export.add_argument("--format", type=_format, default="parquet", help=f"one of {FORMATS}")
    export.add_argument(
        "--partition-by",
        type=_keys,
        default=None,
        help="comma-separated columns and/or year, month, day, date",
    )
    export.add_argument("--compression", default=None, help="codec (default depends on format)")
    export.add_argument("--symbol", action="append", dest="symbols", help="repeatable")
    export.add_argument("--venue", action="append", dest="venues", help="repeatable")
    export.add_argument("--start", type=_time_ms, help="inclusive lower time bound")
    export.add_argument("--end", type=_time_ms, help="exclusive upper time bound")
    export.add_argument("--where", help="extra SQL predicate")
    export.add_argument("--overwrite", action="store_true", help="replace an existing output")

    load = commands.add_parser("import", help="load Parquet, CSV or Arrow IPC into the lake")
    load.add_argument("lake", type=Path, help="DuckDB lake file (created if missing)")
    load.add_argument("kind", type=_kind, help="primitive, e.g. normalized_bars")
    load.add_argument("source", type=Path, help="file or hive-partitioned directory")
    load.add_argument("--format", type=_format, default=None, help="default: from the suffix")
    load.add_argument("--on-conflict", choices=_ON_CONFLICT, default="replace")
    load.add_argument(
        "--no-validate",
        dest="validate",
        action="store_false",
        help="skip model validation (CHECK constraints still apply)",
    )
    data = commands.add_parser("market", help="load market reference data into the lake")
    data.add_argument("lake", type=Path, help="DuckDB lake file (created if missing)")
    data.add_argument("dataset", choices=["fundamentals", "sp500", "crypto", "calendar"])
    data.add_argument("symbols", nargs="*", help="tickers, for fundamentals")
    data.add_argument("--from-file", type=Path, help="a downloaded payload instead of fetching")
    data.add_argument("--holdings-url", default=IVV_HOLDINGS_URL, help="iShares holdings CSV")
    data.add_argument(
        "--start", type=_date, default=None, help="calendar start (default: today-30d)"
    )
    data.add_argument("--end", type=_date, default=None, help="calendar end (default: today+60d)")
    data.add_argument("--export", type=Path, help="also write the table to this Parquet file")
    screen = commands.add_parser("screen", help="run a plain-English screen over the lake")
    screen.add_argument("lake", type=Path, help="DuckDB lake file")
    screen.add_argument("query", help='e.g. "coins with RSI < 30 and positive funding"')
    screen.add_argument("--timeframe", default="1d", help="bars to judge (default: 1d)")
    screen.add_argument("--intraday-timeframe", default="1m", help="pre-market bars (1m)")
    screen.add_argument("--explain", action="store_true", help="include the SQL and definitions")

    run = commands.add_parser("agent", help="run the chart-to-backtest pipeline on the lake")
    run.add_argument("lake", type=Path, help="DuckDB lake file")
    run.add_argument(
        "request", help='e.g. "fetch BTC 1h data -> find bullish engulfing -> backtest"'
    )
    run.add_argument("--out", type=Path, required=True, help="run directory to write")
    run.add_argument("--symbol", help="chart symbol when the request names none")
    run.add_argument("--timeframe", help="chart timeframe when the request names none")
    run.add_argument("--skip-checks", action="store_true", help="backtest only, no certificate")

    check = commands.add_parser("verify", help="verify a run directory against its certificate")
    check.add_argument("directory", type=Path, help="run directory")
    check.add_argument(
        "--trusted-key",
        dest="trusted_keys",
        action="append",
        default=None,
        help="base64 public key whose signatures count (repeatable; any signer when absent)",
    )
    check.add_argument("--reproduce", action="store_true", help="re-run the six checks too")

    feed = commands.add_parser("live", help="stream closed live bars into the lake")
    feed.add_argument("lake", type=Path, help="DuckDB lake file (created if missing)")
    feed.add_argument(
        "--binance", action="append", default=[], help="SYMBOL:TF[,TF...], e.g. BTCUSDT:1m,5m"
    )
    feed.add_argument(
        "--hyperliquid",
        action="append",
        default=[],
        help="COIN:TF[,TF...], e.g. BTC:1m or xyz:SP500:5m (builder-dex perps keep their prefix)",
    )
    feed.add_argument("--seconds", type=float, default=None, help="stop after N seconds")
    feed.add_argument(
        "--backfill", type=int, default=live.BINANCE_KLINES_LIMIT, help="bars per series (1000)"
    )
    feed.add_argument("--binance-ws", default=live.BINANCE_WS_BASE, help=argparse.SUPPRESS)
    feed.add_argument("--binance-rest", default=live.BINANCE_REST_BASE, help=argparse.SUPPRESS)
    feed.add_argument("--hyperliquid-ws", default=live.HYPERLIQUID_WS_URL, help=argparse.SUPPRESS)
    feed.add_argument(
        "--hyperliquid-info", default=live.HYPERLIQUID_INFO_URL, help=argparse.SUPPRESS
    )
    return parser


IVV_HOLDINGS_URL = (
    "https://www.ishares.com/us/products/239726/ishares-core-sp-500-etf/1467271812596.ajax"
    "?fileType=csv&fileName=IVV_holdings&dataType=fund"
)

#: Releases on the macro calendar: FRED release id, name, importance, headline series, unit.
CALENDAR_RELEASES = (
    market.ReleaseSpec(10, "CPI", 3, "CPIAUCSL", "index"),
    market.ReleaseSpec(50, "Employment Situation (nonfarm payrolls)", 3, "PAYEMS", "thousands"),
    market.ReleaseSpec(53, "GDP", 3, "GDP", "USD bn"),
    market.ReleaseSpec(54, "Personal Income and Outlays (PCE)", 3, "PCEPI", "index"),
    market.ReleaseSpec(46, "Producer Price Index", 2, "PPIFIS", "index"),
    market.ReleaseSpec(9, "Retail Sales", 2, "RSAFS", "USD mn"),
    market.ReleaseSpec(13, "Industrial Production", 2, "INDPRO", "index"),
    market.ReleaseSpec(180, "Jobless Claims", 2, "ICSA", "claims"),
    market.ReleaseSpec(27, "Housing Starts", 1, "HOUST", "thousands"),
    market.ReleaseSpec(101, "FOMC Press Release (fed funds target)", 3, "DFEDTARU", "%"),
)


def _date(text: str) -> date:
    try:
        return date.fromisoformat(text)
    except ValueError:
        raise argparse.ArgumentTypeError(f"{text!r} is not a YYYY-MM-DD date") from None


def _market(args: argparse.Namespace) -> dict[str, Any]:
    now = datetime.now(UTC)
    table: market.MarketTable
    with DataLake(args.lake) as lake:
        data = market.MarketData(lake)
        if args.dataset == "fundamentals":
            if not args.symbols:
                raise ValueError("fundamentals needs at least one ticker")
            table = "fundamentals"
            rows: list[dict[str, Any]] = []
            if args.from_file is not None:
                payload = json.loads(args.from_file.read_text())
                rows = market.parse_sec_companyfacts(payload, args.symbols[0])
            else:
                ciks = market.fetch_sec_tickers()
                for symbol in args.symbols:
                    cik = ciks.get(symbol.upper())
                    if cik is None:
                        raise ValueError(f"{symbol} is not in the SEC ticker list")
                    rows += market.parse_sec_companyfacts(
                        market.fetch_sec_companyfacts(cik), symbol
                    )
        elif args.dataset == "sp500":
            table = "market_snapshot"
            if args.from_file is not None:
                text = args.from_file.read_text(encoding="utf-8-sig")
                rows = market.parse_ishares_holdings(
                    text, as_of=None if market.ishares_holdings_date(text) else now
                )
            else:
                rows = market.fetch_ishares_holdings(args.holdings_url)
        elif args.dataset == "crypto":
            table = "market_snapshot"
            if args.from_file is not None:
                rows = market.parse_coingecko_markets(json.loads(args.from_file.read_text()))
            else:
                rows = market.fetch_coingecko_markets()
        else:
            table = "macro_events"
            start = args.start or (now.date() - timedelta(days=30))
            end = args.end or (now.date() + timedelta(days=60))
            dates = market.fetch_fred_release_dates(start, end)
            vintages = {
                spec.series_id: market.fetch_fred_vintages(spec.series_id)
                for spec in CALENDAR_RELEASES
                if spec.series_id is not None
            }
            rows = market.macro_events(dates, CALENDAR_RELEASES, vintages)
        written = data.upsert(table, rows)
        changes = data.fill_changes_from_bars("sp500") if args.dataset == "sp500" else 0
        exported = None
        if args.export is not None:
            data.export(table, args.export)
            exported = str(args.export)
    return {
        "command": "market",
        "dataset": args.dataset,
        "table": table,
        "rows": written,
        "changes_from_bars": changes,
        "export": exported,
    }


def _export(args: argparse.Namespace) -> dict[str, Any]:
    filters: Filters = {}
    if args.symbols:
        filters["symbols"] = args.symbols
    if args.venues:
        filters["venues"] = args.venues
    if args.start is not None:
        filters["start_ms"] = args.start
    if args.end is not None:
        filters["end_ms"] = args.end
    if args.where:
        filters["where"] = args.where
    with DataLake(args.lake, read_only=True) as lake:
        result = lake.export(
            args.kind,
            args.destination,
            format=args.format,
            partition_by=args.partition_by,
            compression=args.compression,
            overwrite=args.overwrite,
            **filters,
        )
    return {
        "command": "export",
        "kind": args.kind.table_name,
        "format": result.format,
        "rows": result.rows,
        "path": str(result.path),
        "files": [str(p) for p in result.files],
    }


def _import(args: argparse.Namespace) -> dict[str, Any]:
    with DataLake(args.lake) as lake:
        rows = lake.import_file(
            args.kind,
            args.source,
            format=args.format,
            on_conflict=args.on_conflict,
            validate=args.validate,
        )
    return {
        "command": "import",
        "kind": args.kind.table_name,
        "rows": rows,
        "source": str(args.source),
    }


def _screen(args: argparse.Namespace) -> dict[str, Any]:
    options = {"timeframe": args.timeframe, "intraday_timeframe": args.intraday_timeframe}
    with DataLake(args.lake, read_only=args.lake.exists()) as lake:
        result = screener.run(lake, args.query, options=options)
    summary: dict[str, Any] = {
        "command": "screen",
        "query": args.query,
        "rows": result.table.num_rows,
        "elapsed_ms": round(result.elapsed_ms, 3),
        "columns": result.plan["columns"],
        "matches": result.table.to_pylist(),
    }
    if args.explain:
        summary["explain"] = result.plan["explain"]
        summary["sql"] = result.plan["sql"]
        summary["params"] = result.params
    return summary


def _agent(args: argparse.Namespace) -> dict[str, Any]:
    context: agent.ChartContext = {}
    if args.symbol:
        context["symbol"] = args.symbol
    if args.timeframe:
        context["timeframe"] = args.timeframe
    with DataLake(args.lake, read_only=True) as lake:
        run = agent.chart_to_backtest(
            lake, args.request, args.out, context=context, skip_checks=args.skip_checks
        )
    metrics = run.result["backtest"]["metrics"]
    return {
        "command": "agent",
        "directory": str(run.directory),
        "strategy_hash": run.result["strategy"]["strategy_hash"],
        "bars": run.result["data"]["bars"],
        "trades": metrics["trade_count"],
        "total_return": metrics["total_return"],
        "passed": run.passed,
        "failed": None if run.validation is None else run.validation["failed"],
        "key_id": None if run.certificate is None else run.certificate["key_id"],
        "files": sorted(run.files),
    }


def _verify(args: argparse.Namespace) -> dict[str, Any]:
    checked = certificates.verify_run(
        args.directory, trusted_keys=args.trusted_keys, reproduce=args.reproduce
    )
    return {
        "command": "verify",
        "directory": str(args.directory),
        "key_id": checked.key_id,
        "checks": checked.checks,
        "reproduced": checked.reproduced,
        "passed": checked.passed,
        "failed": checked.payload["failed"],
    }


async def _stream(feed: live.LiveBarFeed, seconds: float | None) -> None:
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        with contextlib.suppress(NotImplementedError, RuntimeError):
            loop.add_signal_handler(sig, stop.set)
    if seconds is not None:
        loop.call_later(seconds, stop.set)
    await feed.run(stop)


def _live(args: argparse.Namespace) -> dict[str, Any]:
    markets = [live.LiveMarket.parse("binance", text) for text in args.binance]
    markets += [live.LiveMarket.parse("hyperliquid", text) for text in args.hyperliquid]
    if not markets:
        raise ValueError("name at least one market: --binance SYMBOL:TF or --hyperliquid COIN:TF")
    if args.seconds is not None and args.seconds <= 0:
        raise ValueError("--seconds must be positive")
    written: dict[str, int] = {}
    with DataLake(args.lake) as lake:

        def store(bars: list[NormalizedBar]) -> None:
            lake.ingest(bars, on_conflict="replace")
            last = bars[-1]
            key = f"{last.venue}:{last.symbol}:{last.timeframe}"
            written[key] = written.get(key, 0) + len(bars)
            when = datetime.fromtimestamp(last.ts_open / 1000, tz=UTC).isoformat()
            print(f"{key}: {len(bars)} closed bar(s), newest {when}", file=sys.stderr)

        feed = live.LiveBarFeed(
            markets,
            store,
            backfill_bars=args.backfill,
            binance_ws=args.binance_ws,
            binance_rest=args.binance_rest,
            hyperliquid_ws=args.hyperliquid_ws,
            hyperliquid_info=args.hyperliquid_info,
        )
        asyncio.run(_stream(feed, args.seconds))
    return {
        "command": "live",
        "lake": str(args.lake),
        "markets": [
            {"venue": m.venue, "symbol": m.symbol, "timeframes": list(m.timeframes)}
            for m in feed.markets
        ],
        "bars_written": written,
        "status": feed.status(),
    }


def main(argv: Sequence[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    try:
        if args.command == "market":
            summary = _market(args)
        elif args.command == "screen":
            summary = _screen(args)
        elif args.command == "agent":
            summary = _agent(args)
        elif args.command == "verify":
            summary = _verify(args)
        elif args.command == "live":
            summary = _live(args)
        else:
            summary = _export(args) if args.command == "export" else _import(args)
    except (ValueError, TypeError, LookupError, OSError, duckdb.Error) as error:
        # ValueError covers CsvDecodeError, InvalidRowError and CertificateError.
        print(f"quantterminal {args.command}: {error}", file=sys.stderr)
        return 1
    print(json.dumps(summary))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
