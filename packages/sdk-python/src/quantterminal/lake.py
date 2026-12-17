"""Local-first data lake: DuckDB tables in the canonical schema, files on disk.

``DataLake`` is a storage boundary. Every row is validated before it is written (``ingest`` and
the default import path), so the tables never hold data the Rust or TypeScript implementations
would reject. DuckDB CHECK constraints back this up for raw SQL writers. Exports and imports speak
Parquet, CSV and Arrow IPC (conventions in :mod:`quantterminal.interchange`), and subscribers hear
about every write.
"""

from __future__ import annotations

import itertools
from collections.abc import Callable, Iterable, Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from types import TracebackType
from typing import Any, Literal, TypedDict, Unpack

import duckdb
import pyarrow as pa

from .interchange import (
    TIME_COLUMNS,
    CsvCheck,
    CsvDecodeError,
    ExportFormat,
    ExportResult,
    Partitioning,
    arrow_schema,
    canonical_projection,
    check_format,
    check_metadata,
    csv_columns,
    csv_decoders,
    detect_format,
    output_files,
    partitioning,
    primitive_metadata,
    read_arrow,
    resolve_compression,
    staged_output,
    write_arrow,
)
from .primitives import Primitive, PrimitiveKind
from .schema import ARROW_SCHEMAS, PRIMARY_KEYS, canonical_ddl
from .validation import InvalidRowError

OnConflict = Literal["replace", "ignore", "error"]
_INSERT_VERB: dict[OnConflict, str] = {
    "replace": "INSERT OR REPLACE INTO",
    "ignore": "INSERT OR IGNORE INTO",
    "error": "INSERT INTO",
}
_counter = itertools.count()
_ARROW_BATCH_ROWS = 65_536

#: Earliest and latest times a "whole history" read asks for (1900-01-01 and 10000-01-01 UTC,
#: epoch ms): wide enough for any bar, narrow enough for every timestamp unit DuckDB converts.
FIRST_MS = -2_208_988_800_000
LAST_MS = 253_402_300_800_000
_CSV_FILE_COLUMN = "__qt_source_file"


def _timestamp_columns(schema: pa.Schema) -> list[str]:
    return [f.name for f in schema if pa.types.is_timestamp(f.type)]


def to_arrow(kind: PrimitiveKind | str, rows: Sequence[Primitive]) -> pa.Table:
    """Encodes models as a canonical Arrow table (timestamps typed, enums as strings)."""
    kind = PrimitiveKind.parse(kind)
    model = kind.model
    for i, row in enumerate(rows):
        if not isinstance(row, model):
            raise TypeError(f"row {i} is {type(row).__name__}, expected {model.__name__}")
    records = [row.model_dump(mode="python") for row in rows]
    return pa.Table.from_pylist(records, schema=ARROW_SCHEMAS[kind])


def from_arrow(kind: PrimitiveKind | str, table: pa.Table) -> list[Primitive]:
    """Decodes any compatible Arrow table (columns by name, timestamp units converted)."""
    kind = PrimitiveKind.parse(kind)
    schema = ARROW_SCHEMAS[kind]
    missing = [name for name in schema.names if name not in table.column_names]
    if missing:
        raise ValueError(f"{kind.table_name}: missing columns {missing}")
    table = table.select(schema.names).cast(schema)
    for name in _timestamp_columns(schema):
        index = table.schema.get_field_index(name)
        table = table.set_column(index, name, table.column(name).cast(pa.int64()))
    model = kind.model
    return [model.model_validate(record) for record in table.to_pylist()]


def _ensure_valid(rows: Sequence[Primitive], offset: int = 0) -> None:
    for i, row in enumerate(rows):
        issues = row.issues()
        if issues:
            raise InvalidRowError(offset + i, issues)


@dataclass(frozen=True, slots=True)
class Selection:
    """Row filter shared by reads, counts and exports. Conditions combine with AND.

    ``symbols``/``venues`` keep rows whose column is in the list (an empty list keeps none).
    ``start_ms <= time < end_ms`` applies to the primitive's time column (``ts_open``, ``ts_ns``,
    ``created_at`` or ``entry_ts``). ``where`` is a SQL predicate with ``?`` placeholders bound
    from ``params``.
    """

    symbols: Sequence[str] | None = None
    venues: Sequence[str] | None = None
    start_ms: int | None = None
    end_ms: int | None = None
    where: str | None = None
    params: Sequence[Any] | None = None

    def render(self, kind: PrimitiveKind) -> tuple[str, list[Any]]:
        """The SQL predicate (empty when unfiltered) and its parameters, in placeholder order."""
        names = ARROW_SCHEMAS[kind].names
        clauses: list[str] = []
        params: list[Any] = []
        for column, values in (("symbol", self.symbols), ("venue", self.venues)):
            if values is None:
                continue
            if isinstance(values, str):
                raise TypeError(f"{column}s must be a sequence of strings, not a single string")
            if column not in names:
                raise ValueError(f"{kind.type_name} has no {column} column to filter on")
            listed = list(values)
            if not listed:
                clauses.append("FALSE")
                continue
            clauses.append(f"{column} IN ({', '.join(['?'] * len(listed))})")
            params.extend(listed)
        if self.start_ms is not None or self.end_ms is not None:
            time_column = TIME_COLUMNS.get(kind)
            if time_column is None:
                raise ValueError(f"{kind.type_name} has no time column for start_ms/end_ms")
            for bound, op in ((self.start_ms, ">="), (self.end_ms, "<")):
                if bound is None:
                    continue
                if isinstance(bound, bool) or not isinstance(bound, int):
                    raise TypeError("start_ms and end_ms are integer epoch milliseconds")
                clauses.append(f"{time_column} {op} epoch_ms(?::BIGINT)")
                params.append(bound)
            if (
                self.start_ms is not None
                and self.end_ms is not None
                and self.start_ms > self.end_ms
            ):
                raise ValueError(f"start_ms {self.start_ms} is after end_ms {self.end_ms}")
        if self.where:
            clauses.append(f"({self.where})")
            params.extend(self.params or [])
        elif self.params:
            raise ValueError("params were given without a where clause")
        return " AND ".join(clauses), params


class Filters(TypedDict, total=False):
    """Keyword filters accepted by reads, counts and exports (see :class:`Selection`)."""

    symbols: Sequence[str]
    venues: Sequence[str]
    start_ms: int
    end_ms: int
    where: str
    params: Sequence[Any]


IngestSource = Literal["ingest", "parquet", "csv", "arrow"]


@dataclass(frozen=True, slots=True)
class IngestEvent:
    """Rows a write stored: inserted, or replaced on the primary key.

    With ``on_conflict="ignore"`` duplicates that were skipped are not in ``rows``.
    """

    kind: PrimitiveKind
    rows: pa.Table
    source: IngestSource
    on_conflict: OnConflict


IngestCallback = Callable[[IngestEvent], None]


class Subscription:
    """Handle returned by :meth:`DataLake.subscribe`; ``cancel()`` or leave a ``with`` block."""

    def __init__(self, lake: DataLake, token: int) -> None:
        self._lake = lake
        self._token = token

    @property
    def active(self) -> bool:
        return self._token in self._lake._subscribers

    def cancel(self) -> None:
        self._lake._subscribers.pop(self._token, None)

    def __enter__(self) -> Subscription:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        self.cancel()


class DataLake:
    """A DuckDB database holding the five canonical tables.

    ``database`` is a file path for a persistent lake or ``":memory:"``. The session time zone is
    UTC, so time-zone-aware timestamps from other tools land on the right instant.
    """

    def __init__(self, database: str | Path = ":memory:", *, read_only: bool = False) -> None:
        self.database = str(database)
        self.read_only = read_only
        self.con = duckdb.connect(self.database, read_only=read_only)
        self.con.execute("SET TimeZone = 'UTC'")
        if not read_only:
            self.con.execute(canonical_ddl())
        self._subscribers: dict[int, tuple[PrimitiveKind | None, IngestCallback]] = {}
        self._tokens = itertools.count()

    def close(self) -> None:
        self.con.close()

    def __enter__(self) -> DataLake:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        self.close()

    # -- subscriptions --------------------------------------------------------------------

    def subscribe(
        self, callback: IngestCallback, kind: PrimitiveKind | str | None = None
    ) -> Subscription:
        """Calls ``callback`` with an :class:`IngestEvent` after each write of ``kind`` (or all).

        Callbacks run after the rows are stored, in subscription order, and only when the write
        stored at least one row. If any raise, the rest still run and the write then raises an
        ``ExceptionGroup`` of their errors; the rows stay stored.
        """
        token = next(self._tokens)
        self._subscribers[token] = (None if kind is None else PrimitiveKind.parse(kind), callback)
        return Subscription(self, token)

    def _listeners(self, kind: PrimitiveKind) -> list[IngestCallback]:
        return [cb for wanted, cb in self._subscribers.values() if wanted in (None, kind)]

    def _notify(self, event: IngestEvent) -> None:
        errors: list[Exception] = []
        for callback in self._listeners(event.kind):
            try:
                callback(event)
            except Exception as error:
                errors.append(error)
        if errors:
            raise ExceptionGroup(
                f"{len(errors)} ingest subscriber(s) failed after {event.rows.num_rows} "
                f"{event.kind.table_name} rows were stored",
                errors,
            )

    # -- writes ---------------------------------------------------------------------------

    def _insert_select(
        self,
        kind: PrimitiveKind,
        select_sql: str,
        params: Sequence[Any],
        on_conflict: OnConflict,
    ) -> tuple[int, pa.Table | None]:
        """Runs ``INSERT ... <select_sql>``; returns the stored row count and, when anyone is
        subscribed to ``kind``, the stored rows."""
        schema = ARROW_SCHEMAS[kind]
        columns = ", ".join(schema.names)
        sql = f"{_INSERT_VERB[on_conflict]} {kind.table_name} ({columns}) {select_sql}"
        if self._listeners(kind):
            stored = self.con.sql(f"{sql} RETURNING {columns}", params=list(params))
            table = stored.to_arrow_table().select(schema.names).cast(schema)
            return int(table.num_rows), table
        rows = self.con.execute(sql, list(params)).fetchall()
        return int(rows[0][0]), None

    def _insert_arrow(
        self, kind: PrimitiveKind, table: pa.Table, on_conflict: OnConflict
    ) -> tuple[int, pa.Table | None]:
        view = f"_qt_ingest_{next(_counter)}"
        self.con.register(view, table)
        try:
            columns = ", ".join(ARROW_SCHEMAS[kind].names)
            return self._insert_select(kind, f"SELECT {columns} FROM {view}", [], on_conflict)
        finally:
            self.con.unregister(view)

    def ingest(self, rows: Iterable[Primitive], *, on_conflict: OnConflict = "replace") -> int:
        """Validates then writes rows of one primitive type in a single statement.

        ``replace`` upserts on the primary key (bar corrections, order state updates),
        ``ignore`` keeps existing rows (idempotent tick replay), ``error`` raises on duplicates.
        Returns the number of rows stored (with ``ignore``, skipped duplicates are not counted).
        """
        batch = list(rows)
        if not batch:
            return 0
        kind = PrimitiveKind.of(batch[0])
        _ensure_valid(batch)
        count, stored = self._insert_arrow(kind, to_arrow(kind, batch), on_conflict)
        if stored is not None and stored.num_rows:
            self._notify(IngestEvent(kind, stored, "ingest", on_conflict))
        return count

    # -- reads ----------------------------------------------------------------------------

    def _select_sql(self, kind: PrimitiveKind, predicate: str, columns: str = "*") -> str:
        order = ", ".join(PRIMARY_KEYS[kind])
        clause = f" WHERE {predicate}" if predicate else ""
        return f"SELECT {columns} FROM {kind.table_name}{clause} ORDER BY {order}"

    def to_arrow(self, kind: PrimitiveKind | str, **filters: Unpack[Filters]) -> pa.Table:
        """Rows of a table as a canonical Arrow table, ordered by primary key.

        Filters: ``symbols``, ``venues``, ``start_ms``, ``end_ms``, ``where`` and ``params``
        (see :class:`Selection`).
        """
        kind = PrimitiveKind.parse(kind)
        predicate, params = Selection(**filters).render(kind)
        result = self.con.sql(self._select_sql(kind, predicate), params=params).to_arrow_table()
        return result.select(ARROW_SCHEMAS[kind].names).cast(ARROW_SCHEMAS[kind])

    def fetch(self, kind: PrimitiveKind | str, **filters: Unpack[Filters]) -> list[Primitive]:
        """Rows of a table as models, ordered by primary key (same filters as ``to_arrow``)."""
        return from_arrow(kind, self.to_arrow(kind, **filters))

    def bars(self, symbol: str, venue: str, timeframe: str, start_ms: int, end_ms: int) -> pa.Table:
        """Bars of one series with ``start_ms <= ts_open < end_ms``, oldest first."""
        return self.to_arrow(
            PrimitiveKind.BAR,
            symbols=[symbol],
            venues=[venue],
            start_ms=start_ms,
            end_ms=end_ms,
            where="timeframe = ?",
            params=[timeframe],
        )

    def _scalar_int(self, sql: str, params: Sequence[Any] = ()) -> int:
        # fetchall() drains the result; DuckDB 2.x refuses new work on a connection whose
        # previous result is only partially fetched.
        rows = self.con.execute(sql, list(params)).fetchall()
        return int(rows[0][0])

    def count(self, kind: PrimitiveKind | str, **filters: Unpack[Filters]) -> int:
        """Number of rows in a primitive's table that pass the filters."""
        kind = PrimitiveKind.parse(kind)
        predicate, params = Selection(**filters).render(kind)
        clause = f" WHERE {predicate}" if predicate else ""
        return self._scalar_int(f"SELECT count(*) FROM {kind.table_name}{clause}", params)

    # -- export ---------------------------------------------------------------------------

    def export(
        self,
        kind: PrimitiveKind | str,
        destination: str | Path,
        *,
        format: ExportFormat = "parquet",
        partition_by: Sequence[str] | None = None,
        compression: str | None = None,
        overwrite: bool = False,
        **filters: Unpack[Filters],
    ) -> ExportResult:
        """Writes a table, optionally filtered, as Parquet, CSV or Arrow IPC (primary-key order).

        Without ``partition_by`` the destination is one file. With it, the destination is a
        hive-partitioned directory keyed by string/integer columns and/or ``year``, ``month``,
        ``day``, ``date`` of the time column (``venue=binance/date=2024-12-09/data_0.parquet``).
        ``compression`` defaults to zstd for Parquet, none for Arrow, and the file suffix for CSV
        (``.csv.gz``, ``.csv.zst``). Writes go to a temporary sibling first, so a failed export
        leaves the destination as it was; an existing destination is replaced only with
        ``overwrite=True``. See :mod:`quantterminal.interchange` for the exact file conventions.
        """
        kind = PrimitiveKind.parse(kind)
        fmt = check_format(format)
        destination = Path(destination)
        parts = partitioning(kind, partition_by or ())
        codec = resolve_compression(fmt, compression, destination, bool(parts))
        predicate, params = Selection(**filters).render(kind)
        columns = csv_columns(kind) if fmt == "csv" else list(ARROW_SCHEMAS[kind].names)
        columns += [f"{expr} AS {key}" for key, expr in parts.derived.items()]
        query = self._select_sql(kind, predicate, ", ".join(columns))
        with staged_output(destination, partitioned=bool(parts), overwrite=overwrite) as staging:
            if fmt == "arrow":
                reader = self.con.sql(query, params=params).to_arrow_reader(_ARROW_BATCH_ROWS)
                rows = write_arrow(reader, staging, arrow_schema(kind, parts), parts, codec)
            else:
                rows = self._copy(kind, query, params, staging, fmt, parts, codec)
        return ExportResult(destination, fmt, rows, output_files(destination, bool(parts)))

    def _copy(
        self,
        kind: PrimitiveKind,
        query: str,
        params: Sequence[Any],
        target: Path,
        fmt: ExportFormat,
        parts: Partitioning,
        codec: str,
    ) -> int:
        if fmt == "parquet":
            metadata = ", ".join(f"\"{k}\": '{v}'" for k, v in primitive_metadata(kind).items())
            options = [f"FORMAT parquet, COMPRESSION {codec}, KV_METADATA {{{metadata}}}"]
        else:
            codec_name = "none" if codec == "uncompressed" else codec
            options = [
                "FORMAT csv, HEADER true, DELIMITER ',', QUOTE '\"', ESCAPE '\"', NULLSTR ''",
                f"COMPRESSION {codec_name}",
            ]
        if parts:
            options.append(f"PARTITION_BY ({', '.join(parts.keys)})")
        literal = str(target).replace("'", "''")
        sql = f"COPY ({query}) TO '{literal}' ({', '.join(options)})"
        return self._scalar_int(sql, params)

    def export_parquet(
        self,
        kind: PrimitiveKind | str,
        destination: str | Path,
        *,
        partition_by: Sequence[str] | None = None,
        compression: Literal["zstd", "snappy", "gzip", "uncompressed"] = "zstd",
        overwrite: bool = False,
        **filters: Unpack[Filters],
    ) -> Path:
        """``export(..., format="parquet")``, returning the destination path."""
        return self.export(
            kind,
            destination,
            format="parquet",
            partition_by=partition_by,
            compression=compression,
            overwrite=overwrite,
            **filters,
        ).path

    # -- import ---------------------------------------------------------------------------

    @contextmanager
    def _source(
        self, kind: PrimitiveKind, source: Path, fmt: ExportFormat
    ) -> Iterator[tuple[str, list[Any]]]:
        """A query yielding the file's rows as canonical columns and DuckDB types."""
        if fmt == "parquet":
            yield self._parquet_source(kind, source)
        elif fmt == "csv":
            with self._csv_source(kind, source) as query:
                yield query
        else:
            table = read_arrow(kind, source)
            view = f"_qt_arrow_{next(_counter)}"
            self.con.register(view, table)
            try:
                projection = canonical_projection(kind, table.column_names, str(source))
                yield f"SELECT {projection} FROM {view}", []
            finally:
                self.con.unregister(view)

    def _parquet_source(self, kind: PrimitiveKind, source: Path) -> tuple[str, list[Any]]:
        is_dir = source.is_dir()
        pattern = str(source / "**" / "*.parquet") if is_dir else str(source)
        for file_name, key, value in self.con.execute(
            "SELECT file_name, decode(key), decode(value) FROM parquet_kv_metadata(?)", [pattern]
        ).fetchall():
            check_metadata(kind, str(file_name), {str(key): str(value)})
        scan = (
            "read_parquet(?, hive_partitioning = "
            f"{'true' if is_dir else 'false'}, hive_types_autocast = false, union_by_name = true)"
        )
        available = self.con.sql(f"SELECT * FROM {scan} LIMIT 0", params=[pattern]).columns
        projection = canonical_projection(kind, available, str(source))
        return f"SELECT {projection} FROM {scan}", [pattern]

    @contextmanager
    def _csv_source(self, kind: PrimitiveKind, source: Path) -> Iterator[tuple[str, list[Any]]]:
        is_dir = source.is_dir()
        pattern = str(source / "**" / "*.csv*") if is_dir else str(source)
        table = f"_qt_csv_{next(_counter)}"
        self.con.execute(
            f"CREATE TEMP TABLE {table} AS SELECT * FROM read_csv(?, header = true, "
            "all_varchar = true, allow_quoted_nulls = false, delim = ',', quote = '\"', "
            f"escape = '\"', hive_partitioning = {'true' if is_dir else 'false'}, "
            "hive_types_autocast = false, union_by_name = true, "
            f"filename = '{_CSV_FILE_COLUMN}')",
            [pattern],
        )
        try:
            available = set(self.con.sql(f"SELECT * FROM {table} LIMIT 0").columns)
            projection, checks = csv_decoders(kind, available - {_CSV_FILE_COLUMN}, str(source))
            self._raise_first_csv_error(table, checks)
            try:
                yield f"SELECT {projection} FROM {table} ORDER BY rowid", []
            except duckdb.ConversionException as error:
                raise CsvDecodeError(str(source), None, None, None, str(error)) from error
        finally:
            self.con.execute(f"DROP TABLE IF EXISTS {table}")

    def _raise_first_csv_error(self, table: str, checks: Sequence[CsvCheck]) -> None:
        if not checks:
            return
        probes = " UNION ALL ".join(
            f"SELECT rowid AS r, {order} AS o, '{check.column}' AS c, "
            f"CAST({check.column} AS VARCHAR) AS v, '{check.expected}' AS e, "
            f"{_CSV_FILE_COLUMN} AS f FROM {table} WHERE {check.condition}"
            for order, check in enumerate(checks)
        )
        hit = self.con.execute(f"SELECT r, c, v, e, f FROM ({probes}) ORDER BY r, o LIMIT 1")
        found = hit.fetchall()
        if not found:
            return
        rowid, column, value, expected, file_name = found[0]
        first = self._scalar_int(
            f"SELECT min(rowid) FROM {table} WHERE {_CSV_FILE_COLUMN} = ?", [file_name]
        )
        raise CsvDecodeError(str(file_name), int(rowid) - first, column, value, expected)

    def import_file(
        self,
        kind: PrimitiveKind | str,
        source: str | Path,
        *,
        format: ExportFormat | None = None,
        on_conflict: OnConflict = "replace",
        validate: bool = True,
        chunk_rows: int = 100_000,
    ) -> int:
        """Loads Parquet, CSV or Arrow IPC (a file or a hive-partitioned directory) written by any
        engine into the canonical table. ``format`` defaults to the file suffix.

        Columns are matched by name; extra columns are ignored and absent nullable columns are
        NULL. Files stamped as another primitive are refused. With ``validate=True`` (default)
        every row is decoded and checked against the full rule set before anything is written;
        ``validate=False`` streams through DuckDB and relies on the table's CHECK constraints only
        (faster, weaker). Returns the number of rows stored.
        """
        kind = PrimitiveKind.parse(kind)
        source = Path(source)
        fmt = check_format(format) if format is not None else detect_format(source)
        with self._source(kind, source, fmt) as (query, params):
            if validate:
                table = self.con.sql(query, params=params).to_arrow_table()
                rows: list[Primitive] = []
                for offset in range(0, table.num_rows, chunk_rows):
                    chunk = from_arrow(kind, table.slice(offset, chunk_rows))
                    _ensure_valid(chunk, offset)
                    rows.extend(chunk)
                if not rows:
                    return 0
                count, stored = self._insert_arrow(kind, to_arrow(kind, rows), on_conflict)
            else:
                columns = ", ".join(ARROW_SCHEMAS[kind].names)
                count, stored = self._insert_select(
                    kind, f"SELECT {columns} FROM ({query})", params, on_conflict
                )
        if stored is not None and stored.num_rows:
            self._notify(IngestEvent(kind, stored, fmt, on_conflict))
        return count

    def import_parquet(
        self,
        kind: PrimitiveKind | str,
        source: str | Path,
        *,
        on_conflict: OnConflict = "replace",
        validate: bool = True,
        chunk_rows: int = 100_000,
    ) -> int:
        """``import_file(..., format="parquet")``; ``source`` may also be a glob."""
        return self.import_file(
            kind,
            source,
            format="parquet",
            on_conflict=on_conflict,
            validate=validate,
            chunk_rows=chunk_rows,
        )

    def import_csv(
        self,
        kind: PrimitiveKind | str,
        source: str | Path,
        *,
        on_conflict: OnConflict = "replace",
        validate: bool = True,
    ) -> int:
        """``import_file(..., format="csv")``. Bad fields raise :class:`CsvDecodeError`."""
        return self.import_file(
            kind, source, format="csv", on_conflict=on_conflict, validate=validate
        )

    def import_arrow(
        self,
        kind: PrimitiveKind | str,
        source: str | Path,
        *,
        on_conflict: OnConflict = "replace",
        validate: bool = True,
    ) -> int:
        """``import_file(..., format="arrow")``: IPC file or stream, or a partitioned directory."""
        return self.import_file(
            kind, source, format="arrow", on_conflict=on_conflict, validate=validate
        )

    def read_file(
        self,
        kind: PrimitiveKind | str,
        source: str | Path,
        *,
        format: ExportFormat | None = None,
    ) -> list[Primitive]:
        """Decodes a Parquet, CSV or Arrow source as models without storing it."""
        kind = PrimitiveKind.parse(kind)
        source = Path(source)
        fmt = check_format(format) if format is not None else detect_format(source)
        with self._source(kind, source, fmt) as (query, params):
            return from_arrow(kind, self.con.sql(query, params=params).to_arrow_table())

    def read_parquet(self, kind: PrimitiveKind | str, source: str | Path) -> list[Primitive]:
        """Decodes Parquet (a file, a glob, or a hive-partitioned directory) without storing it."""
        return self.read_file(kind, source, format="parquet")
