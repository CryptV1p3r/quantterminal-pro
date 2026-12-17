"""``quantterminal`` command line: bulk export and import against a lake file.

::

    quantterminal export LAKE KIND DEST [--format parquet|csv|arrow] [--partition-by venue,date]
        [--compression CODEC] [--symbol S]... [--venue V]... [--start T] [--end T]
        [--where SQL] [--overwrite]
    quantterminal import LAKE KIND SOURCE [--format parquet|csv|arrow]
        [--on-conflict replace|ignore|error] [--no-validate]

``KIND`` is a type name (``NormalizedBar``) or a table name (``normalized_bars``). ``--start`` and
``--end`` take epoch milliseconds or an ISO-8601 date or time (UTC unless it carries an offset).
Each command prints one JSON object describing what it did. Errors go to stderr with exit
status 1; usage errors exit with status 2.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import duckdb

from .interchange import FORMATS, ExportFormat, check_format
from .lake import DataLake, Filters, OnConflict
from .primitives import PrimitiveKind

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
    return parser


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


def main(argv: Sequence[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    try:
        summary = _export(args) if args.command == "export" else _import(args)
    except (ValueError, TypeError, OSError, duckdb.Error) as error:
        # ValueError covers CsvDecodeError and InvalidRowError.
        print(f"quantterminal {args.command}: {error}", file=sys.stderr)
        return 1
    print(json.dumps(summary))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
