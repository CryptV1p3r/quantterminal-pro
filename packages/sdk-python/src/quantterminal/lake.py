"""Local-first data lake: DuckDB tables in the canonical schema, Parquet on disk.

``DataLake`` is a storage boundary. Every row is validated before it is written (``ingest``
and the default ``import_parquet`` path), so the tables never hold data the Rust or TypeScript
implementations would reject. DuckDB CHECK constraints back this up for raw SQL writers.
"""

from __future__ import annotations

import itertools
from collections.abc import Iterable, Sequence
from pathlib import Path
from types import TracebackType
from typing import Any, Literal

import duckdb
import pyarrow as pa

from .primitives import Primitive, PrimitiveKind
from .schema import ARROW_SCHEMAS, PRIMARY_KEYS, canonical_ddl, duckdb_type
from .validation import InvalidRowError

OnConflict = Literal["replace", "ignore", "error"]
_INSERT_VERB: dict[OnConflict, str] = {
    "replace": "INSERT OR REPLACE INTO",
    "ignore": "INSERT OR IGNORE INTO",
    "error": "INSERT INTO",
}
_counter = itertools.count()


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


class DataLake:
    """A DuckDB database holding the five canonical tables.

    ``database`` is a file path for a persistent lake or ``":memory:"``.
    """

    def __init__(self, database: str | Path = ":memory:", *, read_only: bool = False) -> None:
        self.database = str(database)
        self.con = duckdb.connect(self.database, read_only=read_only)
        if not read_only:
            self.con.execute(canonical_ddl())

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

    # -- writes ---------------------------------------------------------------------------

    def _insert_arrow(self, kind: PrimitiveKind, table: pa.Table, on_conflict: OnConflict) -> int:
        view = f"_qt_ingest_{next(_counter)}"
        columns = ", ".join(ARROW_SCHEMAS[kind].names)
        self.con.register(view, table)
        try:
            self.con.execute(
                f"{_INSERT_VERB[on_conflict]} {kind.table_name} ({columns}) "
                f"SELECT {columns} FROM {view}"
            )
        finally:
            self.con.unregister(view)
        return int(table.num_rows)

    def ingest(self, rows: Iterable[Primitive], *, on_conflict: OnConflict = "replace") -> int:
        """Validates then writes rows of one primitive type in a single transaction.

        ``replace`` upserts on the primary key (bar corrections, order state updates),
        ``ignore`` keeps existing rows (idempotent tick replay), ``error`` raises on duplicates.
        Returns the number of rows written.
        """
        batch = list(rows)
        if not batch:
            return 0
        kind = PrimitiveKind.of(batch[0])
        _ensure_valid(batch)
        return self._insert_arrow(kind, to_arrow(kind, batch), on_conflict)

    # -- reads ----------------------------------------------------------------------------

    def _select_sql(self, kind: PrimitiveKind, where: str | None) -> str:
        order = ", ".join(PRIMARY_KEYS[kind])
        clause = f" WHERE {where}" if where else ""
        return f"SELECT * FROM {kind.table_name}{clause} ORDER BY {order}"

    def to_arrow(
        self,
        kind: PrimitiveKind | str,
        *,
        where: str | None = None,
        params: Sequence[Any] | None = None,
    ) -> pa.Table:
        """Rows of a table as a canonical Arrow table, ordered by primary key.

        ``where`` is a SQL predicate with ``?`` placeholders bound from ``params``.
        """
        kind = PrimitiveKind.parse(kind)
        result = self.con.sql(self._select_sql(kind, where), params=params).to_arrow_table()
        return result.select(ARROW_SCHEMAS[kind].names).cast(ARROW_SCHEMAS[kind])

    def fetch(
        self,
        kind: PrimitiveKind | str,
        *,
        where: str | None = None,
        params: Sequence[Any] | None = None,
    ) -> list[Primitive]:
        """Rows of a table as models, ordered by primary key."""
        return from_arrow(kind, self.to_arrow(kind, where=where, params=params))

    def bars(self, symbol: str, venue: str, timeframe: str, start_ms: int, end_ms: int) -> pa.Table:
        """Bars of one series with ``start_ms <= ts_open < end_ms``, oldest first."""
        return self.to_arrow(
            PrimitiveKind.BAR,
            where="symbol = ? AND venue = ? AND timeframe = ? "
            "AND ts_open >= epoch_ms(?::BIGINT) AND ts_open < epoch_ms(?::BIGINT)",
            params=[symbol, venue, timeframe, start_ms, end_ms],
        )

    def _scalar_int(self, sql: str) -> int:
        # fetchall() drains the result; DuckDB 2.x refuses new work on a connection whose
        # previous result is only partially fetched.
        rows = self.con.execute(sql).fetchall()
        return int(rows[0][0])

    def count(self, kind: PrimitiveKind | str) -> int:
        """Number of rows in a primitive's table."""
        kind = PrimitiveKind.parse(kind)
        return self._scalar_int(f"SELECT count(*) FROM {kind.table_name}")

    # -- Parquet --------------------------------------------------------------------------

    def export_parquet(
        self,
        kind: PrimitiveKind | str,
        destination: str | Path,
        *,
        partition_by: Sequence[str] | None = None,
        where: str | None = None,
        params: Sequence[Any] | None = None,
        compression: Literal["zstd", "snappy", "uncompressed"] = "zstd",
    ) -> Path:
        """Writes a table (optionally filtered) to Parquet, ordered by primary key.

        Without ``partition_by`` the destination is a single file. With it, the destination is a
        hive-partitioned directory (``venue=binance/symbol=BTC-USDT/data_0.parquet``).
        """
        kind = PrimitiveKind.parse(kind)
        destination = Path(destination)
        schema = ARROW_SCHEMAS[kind]
        options = [f"FORMAT parquet, COMPRESSION {compression}"]
        if partition_by:
            unknown = [c for c in partition_by if c not in schema.names]
            if unknown:
                raise ValueError(f"cannot partition {kind.table_name} by unknown columns {unknown}")
            options.append(f"PARTITION_BY ({', '.join(partition_by)}), OVERWRITE_OR_IGNORE true")
            destination.mkdir(parents=True, exist_ok=True)
        else:
            destination.parent.mkdir(parents=True, exist_ok=True)
        query = self._select_sql(kind, where)
        target = str(destination).replace("'", "''")
        self.con.execute(f"COPY ({query}) TO '{target}' ({', '.join(options)})", params or [])
        return destination

    def _parquet_relation(self, kind: PrimitiveKind, source: str | Path) -> duckdb.DuckDBPyRelation:
        path = Path(source)
        pattern = str(path / "**" / "*.parquet") if path.is_dir() else str(source)
        columns = ", ".join(
            f"CAST({f.name} AS {duckdb_type(f.type)}) AS {f.name}" for f in ARROW_SCHEMAS[kind]
        )
        return self.con.sql(
            f"SELECT {columns} FROM "
            "read_parquet(?, hive_partitioning = true, union_by_name = true)",
            params=[pattern],
        )

    def read_parquet(self, kind: PrimitiveKind | str, source: str | Path) -> list[Primitive]:
        """Decodes Parquet (a file, a glob, or a hive-partitioned directory) without storing it."""
        kind = PrimitiveKind.parse(kind)
        return from_arrow(kind, self._parquet_relation(kind, source).to_arrow_table())

    def import_parquet(
        self,
        kind: PrimitiveKind | str,
        source: str | Path,
        *,
        on_conflict: OnConflict = "replace",
        validate: bool = True,
        chunk_rows: int = 100_000,
    ) -> int:
        """Loads Parquet written by any engine into the canonical table.

        With ``validate=True`` (default) every row is decoded and checked against the full rule
        set before anything is written. ``validate=False`` streams straight through DuckDB and
        relies on the table's CHECK constraints only (faster, weaker).
        """
        kind = PrimitiveKind.parse(kind)
        relation = self._parquet_relation(kind, source)
        if not validate:
            view = f"_qt_parquet_{next(_counter)}"
            relation.create_view(view)
            try:
                columns = ", ".join(ARROW_SCHEMAS[kind].names)
                counted = self._scalar_int(f"SELECT count(*) FROM {view}")
                self.con.execute(
                    f"{_INSERT_VERB[on_conflict]} {kind.table_name} ({columns}) "
                    f"SELECT {columns} FROM {view}"
                )
                return counted
            finally:
                self.con.execute(f"DROP VIEW IF EXISTS {view}")
        table = relation.to_arrow_table()
        rows: list[Primitive] = []
        for offset in range(0, table.num_rows, chunk_rows):
            chunk = from_arrow(kind, table.slice(offset, chunk_rows))
            _ensure_valid(chunk, offset)
            rows.extend(chunk)
        if not rows:
            return 0
        self.con.execute("BEGIN TRANSACTION")
        try:
            written = self._insert_arrow(kind, to_arrow(kind, rows), on_conflict)
        except BaseException:
            self.con.execute("ROLLBACK")
            raise
        self.con.execute("COMMIT")
        return written
