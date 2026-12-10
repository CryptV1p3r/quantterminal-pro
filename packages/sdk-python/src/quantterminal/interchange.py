"""File interchange for the data lake: Parquet, CSV and Arrow IPC.

Every format carries the canonical columns of one primitive, matched by name.

* **Parquet**: canonical Arrow types, ZSTD by default, with ``quantterminal.primitive`` and
  ``quantterminal.schema_version`` key-value metadata (the Rust writer stamps the same keys).
* **Arrow IPC**: the IPC file format (Feather v2) with the canonical schema and the same metadata
  on the schema. Uncompressed by default so any Arrow implementation can open it; ``zstd`` and
  ``lz4`` are available. Import also reads the IPC stream format.
* **CSV**: RFC 4180 with a header of canonical column names. Timestamps are ISO-8601 UTC
  (``2024-12-09T00:00:00.000Z`` for millisecond columns, nine fraction digits for ``ts_ns``),
  floats use the shortest text that round-trips, nested columns (``level2_delta``,
  ``take_profit_legs``, ``stop_loss_leg``) are compact JSON, NULL is an empty field and an empty
  string is ``""``. Import also accepts integer epochs (milliseconds; nanoseconds for ``ts_ns``),
  a space instead of ``T``, no fraction and no ``Z`` (times are always UTC), gzip or zstd files
  by suffix, and leaves out nullable columns that are absent.

Partitioned exports use the hive layout (``venue=binance/date=2024-12-09/data_0.parquet``) with
URL-encoded values. Partition keys are string or integer columns of the primitive, or the derived
calendar keys ``year``, ``month``, ``day`` and ``date`` taken from the primitive's time column in
UTC. Derived keys live only in directory names and are ignored on import.
"""

from __future__ import annotations

import os
import shutil
import uuid
from collections.abc import Collection, Iterable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Literal, get_args

import pyarrow as pa
import pyarrow.dataset as ds
import pyarrow.ipc as ipc

from .primitives import PrimitiveKind
from .schema import (
    ARROW_SCHEMAS,
    PRIMITIVE_METADATA_KEY,
    SCHEMA_VERSION,
    SCHEMA_VERSION_METADATA_KEY,
    duckdb_type,
)

ExportFormat = Literal["parquet", "csv", "arrow"]
FORMATS: tuple[ExportFormat, ...] = get_args(ExportFormat)

COMPRESSIONS: dict[ExportFormat, tuple[str, ...]] = {
    "parquet": ("zstd", "snappy", "gzip", "uncompressed"),
    "csv": ("uncompressed", "gzip", "zstd"),
    "arrow": ("uncompressed", "zstd", "lz4"),
}
_DEFAULT_COMPRESSION: dict[ExportFormat, str] = {
    "parquet": "zstd",
    "csv": "uncompressed",
    "arrow": "uncompressed",
}
_CSV_SUFFIXES = {".csv": "uncompressed", ".csv.gz": "gzip", ".csv.zst": "zstd"}
_ARROW_SUFFIXES = (".arrow", ".arrows", ".feather", ".ipc")
_PARQUET_SUFFIXES = (".parquet", ".pq")

TIME_COLUMNS: dict[PrimitiveKind, str] = {
    PrimitiveKind.BAR: "ts_open",
    PrimitiveKind.TICK: "ts_ns",
    PrimitiveKind.BRACKET_ORDER: "created_at",
    PrimitiveKind.VERIFIED_SIGNAL: "entry_ts",
}
"""Time column read by ``start_ms``/``end_ms`` filters and derived partition keys.

Positions have none."""

DERIVED_PARTITIONS: dict[str, str] = {
    "year": "%Y",
    "month": "%m",
    "day": "%d",
    "date": "%Y-%m-%d",
}
"""Calendar partition keys and their ``strftime`` patterns (UTC)."""

_CSV_TIME_FORMATS = [
    f"%Y-%m-%d{sep}%H:%M:%S{fraction}{zone}"
    for sep in ("T", " ")
    for fraction in (".%n", "")
    for zone in ("Z", "")
]
_INTEGER = "regexp_full_match(trim({raw}), '[+-]?[0-9]+')"


@dataclass(frozen=True, slots=True)
class ExportResult:
    """What an export wrote: a single file, or a hive-partitioned directory of files."""

    path: Path
    format: ExportFormat
    rows: int
    files: tuple[Path, ...]


class CsvDecodeError(ValueError):
    """A CSV field could not be decoded as its canonical column type.

    ``row`` counts data rows from 0 within ``path`` (the header is not a row). It is ``None`` when
    DuckDB only reports the failure for the file as a whole (an unknown key in a nested JSON value).
    """

    def __init__(
        self,
        path: str,
        row: int | None,
        column: str | None,
        value: str | None,
        expected: str,
    ) -> None:
        self.path = path
        self.row = row
        self.column = column
        self.value = value
        self.expected = expected
        if row is None:
            message = f"{path}: {expected}"
        else:
            message = f"{path}: row {row}, column {column}: expected {expected}, got {value!r}"
        super().__init__(message)


# -- formats and compression ----------------------------------------------------------------


def check_format(value: str) -> ExportFormat:
    for candidate in FORMATS:
        if value == candidate:
            return candidate
    raise ValueError(f"unknown format {value!r}; expected one of {list(FORMATS)}")


def _classify(path: Path) -> ExportFormat | None:
    name = path.name.lower()
    if name.endswith(_PARQUET_SUFFIXES):
        return "parquet"
    if any(name.endswith(suffix) for suffix in _CSV_SUFFIXES):
        return "csv"
    if name.endswith(_ARROW_SUFFIXES):
        return "arrow"
    return None


def _visible_files(directory: Path) -> list[Path]:
    """Files under ``directory``, skipping names that start with ``.`` or ``_`` (as Arrow does)."""
    return sorted(
        path
        for path in directory.rglob("*")
        if path.is_file()
        and not any(part.startswith((".", "_")) for part in path.relative_to(directory).parts)
    )


def detect_format(source: Path) -> ExportFormat:
    """The format of a file (by suffix) or of the data files in a directory."""
    if source.is_dir():
        found = {f for f in map(_classify, _visible_files(source)) if f is not None}
        if len(found) == 1:
            return found.pop()
        if not found:
            raise ValueError(f"{source}: no Parquet, CSV or Arrow files found")
        raise ValueError(f"{source}: mixes formats {sorted(found)}; pass format explicitly")
    detected = _classify(source)
    if detected is None:
        raise ValueError(f"{source}: cannot tell the format from the name; pass format explicitly")
    return detected


def resolve_compression(
    fmt: ExportFormat, compression: str | None, destination: Path, partitioned: bool
) -> str:
    """Checks the codec for a format. Single CSV files take it from the suffix when not given."""
    if fmt == "csv" and not partitioned:
        name = destination.name.lower()
        implied = next(
            (codec for suffix, codec in _CSV_SUFFIXES.items() if name.endswith(suffix)), None
        )
        if compression is None:
            return implied or "uncompressed"
        if implied is not None and implied != compression:
            raise ValueError(
                f"{destination.name} implies {implied} compression but {compression} was requested"
            )
    chosen = compression or _DEFAULT_COMPRESSION[fmt]
    if chosen not in COMPRESSIONS[fmt]:
        raise ValueError(
            f"{fmt} does not support compression {chosen!r}; expected one of {COMPRESSIONS[fmt]}"
        )
    return chosen


# -- partitioning ---------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class Partitioning:
    """Validated partition keys: ``keys`` in order, ``derived`` maps calendar keys to SQL."""

    keys: tuple[str, ...]
    derived: dict[str, str]

    def __bool__(self) -> bool:
        return bool(self.keys)


def partitioning(kind: PrimitiveKind, partition_by: Iterable[str]) -> Partitioning:
    schema = ARROW_SCHEMAS[kind]
    keys: list[str] = []
    derived: dict[str, str] = {}
    for key in partition_by:
        if key in keys:
            raise ValueError(f"partition key {key!r} is repeated")
        keys.append(key)
        if key in DERIVED_PARTITIONS:
            time_column = TIME_COLUMNS.get(kind)
            if time_column is None:
                raise ValueError(f"{kind.type_name} has no time column to derive {key!r} from")
            derived[key] = f"strftime({time_column}, '{DERIVED_PARTITIONS[key]}')"
            continue
        if key not in schema.names:
            raise ValueError(
                f"cannot partition {kind.table_name} by {key!r}: not a column "
                f"and not one of {list(DERIVED_PARTITIONS)}"
            )
        field_type = schema.field(key).type
        if not (pa.types.is_string(field_type) or pa.types.is_int64(field_type)):
            raise ValueError(
                f"cannot partition {kind.table_name} by {key!r}: only string and integer columns "
                f"(or {list(DERIVED_PARTITIONS)}) make partition keys"
            )
    return Partitioning(tuple(keys), derived)


def hive_keys(directory: Path, files: Iterable[Path]) -> list[str]:
    """Partition keys named by ``key=value`` directories between ``directory`` and its files."""
    keys: list[str] = []
    for path in files:
        for part in path.relative_to(directory).parts[:-1]:
            key, sep, _ = part.partition("=")
            if sep and key not in keys:
                keys.append(key)
    return keys


# -- staged output --------------------------------------------------------------------------


def _is_export_tree(directory: Path) -> Path | None:
    """The first file that is not data inside ``key=value`` directories, or None if all are."""
    for path in directory.rglob("*"):
        if path.is_dir():
            if "=" not in path.name:
                return path
            continue
        parents = path.relative_to(directory).parts[:-1]
        if not parents or _classify(path) is None or not all("=" in p for p in parents):
            return path
    return None


def _remove(path: Path) -> None:
    if path.is_dir():
        shutil.rmtree(path)
    elif path.exists():
        path.unlink()


@contextmanager
def staged_output(destination: Path, *, partitioned: bool, overwrite: bool) -> Iterator[Path]:
    """Yields a temporary sibling path to write to, then moves it onto ``destination``.

    A failed export leaves ``destination`` untouched. An existing file or non-empty directory is
    only replaced with ``overwrite=True``, and a directory only if it holds nothing but a previous
    partitioned export (hive directories of data files).
    """
    if destination.exists():
        if partitioned and not destination.is_dir():
            raise NotADirectoryError(f"{destination} is a file; a partitioned export writes a dir")
        if not partitioned and destination.is_dir():
            raise IsADirectoryError(f"{destination} is a directory; pass partition_by to write one")
        occupied = not partitioned or any(destination.iterdir())
        if occupied and not overwrite:
            raise FileExistsError(
                f"{destination} already exists; pass overwrite=True to replace it"
            )
        if occupied and partitioned:
            stray = _is_export_tree(destination)
            if stray is not None:
                raise FileExistsError(
                    f"refusing to replace {destination}: "
                    f"{stray} is not part of a partitioned export"
                )
    destination.parent.mkdir(parents=True, exist_ok=True)
    token = uuid.uuid4().hex[:12]
    staging = destination.parent / f".{destination.name}.qt-{token}.tmp"
    if partitioned:
        staging.mkdir()
    try:
        yield staging
    except BaseException:
        _remove(staging)
        raise
    if not partitioned:
        os.replace(staging, destination)
        return
    retired = destination.parent / f".{destination.name}.qt-{token}.old"
    if destination.exists():
        destination.rename(retired)
    staging.rename(destination)
    _remove(retired)


def output_files(destination: Path, partitioned: bool) -> tuple[Path, ...]:
    if not partitioned:
        return (destination,)
    return tuple(p for p in _visible_files(destination) if _classify(p) is not None)


# -- metadata -------------------------------------------------------------------------------


def primitive_metadata(kind: PrimitiveKind) -> dict[str, str]:
    return {PRIMITIVE_METADATA_KEY: kind.type_name, SCHEMA_VERSION_METADATA_KEY: SCHEMA_VERSION}


def check_metadata(kind: PrimitiveKind, origin: str, metadata: dict[str, str]) -> None:
    """Refuses a file stamped as another primitive or another schema version."""
    stored = metadata.get(PRIMITIVE_METADATA_KEY)
    if stored is not None and stored != kind.type_name:
        raise ValueError(f"{origin} holds {stored} rows, not {kind.type_name}")
    version = metadata.get(SCHEMA_VERSION_METADATA_KEY)
    if version is not None and version != SCHEMA_VERSION:
        raise ValueError(
            f"{origin} uses canonical schema version {version}; this SDK reads {SCHEMA_VERSION}"
        )


def _decoded(metadata: dict[bytes, bytes] | None) -> dict[str, str]:
    if not metadata:
        return {}
    return {k.decode(): v.decode() for k, v in metadata.items()}


# -- SQL projections ------------------------------------------------------------------------


def canonical_projection(kind: PrimitiveKind, available: Collection[str], origin: str) -> str:
    """Casts each canonical column to its DuckDB type; absent nullable columns become NULL."""
    parts: list[str] = []
    missing: list[str] = []
    for field in ARROW_SCHEMAS[kind]:
        sql_type = duckdb_type(field.type)
        if field.name in available:
            parts.append(f"CAST({field.name} AS {sql_type}) AS {field.name}")
        elif field.nullable:
            parts.append(f"CAST(NULL AS {sql_type}) AS {field.name}")
        else:
            missing.append(field.name)
    if missing:
        raise ValueError(f"{origin}: missing {kind.type_name} columns {missing}")
    return ", ".join(parts)


def csv_columns(kind: PrimitiveKind) -> list[str]:
    """Select-list that renders a canonical table in the CSV text conventions."""
    columns: list[str] = []
    for field in ARROW_SCHEMAS[kind]:
        name = field.name
        if pa.types.is_timestamp(field.type):
            pattern = (
                "%Y-%m-%dT%H:%M:%S.%nZ" if field.type.unit == "ns" else "%Y-%m-%dT%H:%M:%S.%gZ"
            )
            columns.append(f"strftime({name}, '{pattern}') AS {name}")
        elif pa.types.is_struct(field.type) or pa.types.is_list(field.type):
            columns.append(f"CAST(to_json({name}) AS VARCHAR) AS {name}")
        else:
            columns.append(name)
    return columns


@dataclass(frozen=True, slots=True)
class CsvCheck:
    """A SQL condition that is true on rows where ``column`` fails to decode."""

    column: str
    condition: str
    expected: str


def _timestamp_ns(raw: str, unit: str) -> str:
    integer = _INTEGER.format(raw=raw)
    formats = ", ".join(f"'{f}'" for f in _CSV_TIME_FORMATS)
    if unit == "ns":
        from_epoch = f"TRY(make_timestamp_ns(TRY_CAST(trim({raw}) AS BIGINT)))"
    else:
        from_epoch = (
            f"TRY(make_timestamp_ns(CAST(TRY_CAST(trim({raw}) AS HUGEINT) * 1000000 AS BIGINT)))"
        )
    return (
        f"(CASE WHEN {integer} THEN {from_epoch} ELSE TRY_STRPTIME(trim({raw}), [{formats}]) END)"
    )


def csv_decoders(
    kind: PrimitiveKind, available: Collection[str], origin: str
) -> tuple[str, list[CsvCheck]]:
    """Projection decoding all-VARCHAR CSV columns, and the checks that locate bad fields."""
    parts: list[str] = []
    checks: list[CsvCheck] = []
    missing: list[str] = []
    for field in ARROW_SCHEMAS[kind]:
        name = field.name
        sql_type = duckdb_type(field.type)
        if name not in available:
            if field.nullable:
                parts.append(f"CAST(NULL AS {sql_type}) AS {name}")
            else:
                missing.append(name)
            continue
        if not field.nullable:
            checks.append(CsvCheck(name, f"{name} IS NULL", "a value"))
        data_type = field.type
        if pa.types.is_string(data_type):
            parts.append(name)
        elif pa.types.is_float64(data_type):
            parsed = f"TRY_CAST({name} AS DOUBLE)"
            checks.append(CsvCheck(name, f"{name} IS NOT NULL AND {parsed} IS NULL", "a number"))
            parts.append(f"{parsed} AS {name}")
        elif pa.types.is_int64(data_type):
            parsed = (
                f"(CASE WHEN {_INTEGER.format(raw=name)} THEN TRY_CAST(trim({name}) AS BIGINT) END)"
            )
            checks.append(CsvCheck(name, f"{name} IS NOT NULL AND {parsed} IS NULL", "an integer"))
            parts.append(f"{parsed} AS {name}")
        elif pa.types.is_timestamp(data_type):
            parsed = _timestamp_ns(name, data_type.unit)
            epoch = "epoch nanoseconds" if data_type.unit == "ns" else "epoch milliseconds"
            checks.append(
                CsvCheck(
                    name,
                    f"{name} IS NOT NULL AND {parsed} IS NULL",
                    f"an ISO-8601 UTC timestamp or {epoch}",
                )
            )
            if data_type.unit == "ns":
                parts.append(f"{parsed} AS {name}")
            else:
                checks.append(
                    CsvCheck(
                        name,
                        f"{parsed} IS NOT NULL AND epoch_ns({parsed}) % 1000000 <> 0",
                        "millisecond precision",
                    )
                )
                parts.append(f"CAST({parsed} AS TIMESTAMP) AS {name}")
        elif pa.types.is_struct(data_type) or pa.types.is_list(data_type):
            attempt = f"TRY_CAST(TRY_CAST({name} AS JSON) AS {sql_type})"
            null_literal = f" AND trim({name}) <> 'null'" if field.nullable else ""
            checks.append(
                CsvCheck(
                    name,
                    f"{name} IS NOT NULL{null_literal} AND {attempt} IS NULL",
                    f"JSON matching {sql_type}",
                )
            )
            parts.append(f"CAST(CAST({name} AS JSON) AS {sql_type}) AS {name}")
        else:
            raise TypeError(f"no CSV decoder for {data_type}")
    if missing:
        raise ValueError(f"{origin}: missing {kind.type_name} columns {missing}")
    return ", ".join(parts), checks


# -- Arrow IPC ------------------------------------------------------------------------------


def arrow_schema(kind: PrimitiveKind, parts: Partitioning) -> pa.Schema:
    """Canonical schema plus derived partition columns, stamped with primitive metadata."""
    schema = ARROW_SCHEMAS[kind]
    for key in parts.keys:
        if key in parts.derived:
            schema = schema.append(pa.field(key, pa.string(), nullable=False))
    return schema.with_metadata(primitive_metadata(kind))


def _ipc_compression(compression: str) -> str | None:
    return None if compression == "uncompressed" else compression


def write_arrow(
    batches: Iterable[pa.RecordBatch],
    destination: Path,
    schema: pa.Schema,
    parts: Partitioning,
    compression: str,
) -> int:
    """Writes canonical batches as one IPC file or a hive-partitioned IPC dataset."""
    rows = 0

    def cast() -> Iterator[pa.RecordBatch]:
        nonlocal rows
        for batch in batches:
            rows += batch.num_rows
            yield batch.select(schema.names).cast(schema)

    if not parts:
        options = ipc.IpcWriteOptions(compression=_ipc_compression(compression))
        with (
            pa.OSFile(str(destination), "wb") as sink,
            ipc.new_file(sink, schema, options=options) as writer,
        ):
            for batch in cast():
                writer.write_batch(batch)
        return rows
    partition_schema = pa.schema([schema.field(key) for key in parts.keys])
    ds.write_dataset(
        cast(),
        str(destination),
        schema=schema,
        format="ipc",
        partitioning=ds.partitioning(partition_schema, flavor="hive"),
        basename_template="part-{i}.arrow",
        existing_data_behavior="overwrite_or_ignore",
        file_options=ds.IpcFileFormat().make_write_options(
            compression=_ipc_compression(compression)
        ),
        preserve_order=True,
    )
    return rows


def _read_ipc(path: Path) -> pa.Table:
    try:
        with pa.OSFile(str(path), "rb") as source:
            return ipc.open_file(source).read_all()
    except pa.ArrowInvalid:
        with pa.OSFile(str(path), "rb") as source:
            return ipc.open_stream(source).read_all()


def read_arrow(kind: PrimitiveKind, source: Path) -> pa.Table:
    """Reads an IPC file or stream, or a (hive-partitioned) directory of IPC files.

    Partition values are read as strings, so ``symbol=0700`` stays ``"0700"``.
    """
    if not source.is_dir():
        table = _read_ipc(source)
        check_metadata(kind, str(source), _decoded(table.schema.metadata))
        return table
    files = [p for p in _visible_files(source) if _classify(p) == "arrow"]
    if not files:
        raise ValueError(f"{source}: no Arrow files found")
    for path in files:
        with pa.OSFile(str(path), "rb") as handle:
            check_metadata(kind, str(path), _decoded(ipc.open_file(handle).schema.metadata))
    keys = hive_keys(source, files)
    hive = ds.partitioning(pa.schema([(key, pa.string()) for key in keys]), flavor="hive")
    dataset = ds.dataset(
        [str(p) for p in files], format="ipc", partitioning=hive, partition_base_dir=str(source)
    )
    return dataset.to_table()
