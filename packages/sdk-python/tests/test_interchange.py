"""Exports and imports in Parquet, CSV and Arrow IPC: conventions, filters, partitioning,
staging, metadata guards and ingest subscriptions."""

from __future__ import annotations

import gzip
from collections.abc import Iterator
from pathlib import Path

import duckdb
import pyarrow as pa
import pyarrow.ipc as ipc
import pyarrow.parquet as pq
import pytest

from quantterminal import (
    ARROW_SCHEMAS,
    FORMATS,
    CsvDecodeError,
    DataLake,
    ExportFormat,
    IngestEvent,
    InvalidRowError,
    IssueCode,
    NormalizedBar,
    Primitive,
    PrimitiveKind,
    detect_format,
    from_arrow,
    to_arrow,
)
from quantterminal.schema import PRIMITIVE_METADATA_KEY, SCHEMA_VERSION_METADATA_KEY

from conftest import valid_rows

SUFFIX: dict[ExportFormat, str] = {"parquet": ".parquet", "csv": ".csv", "arrow": ".arrow"}
BAR = PrimitiveKind.BAR
DEC_09_MS = 1_733_702_400_000  # 2024-12-09T00:00:00Z


def _keys(rows: list[Primitive]) -> list[str]:
    return sorted(row.model_dump_json() for row in rows)


def _bars() -> list[NormalizedBar]:
    return [r for r in valid_rows(BAR) if isinstance(r, NormalizedBar)]


@pytest.fixture(params=FORMATS)
def fmt(request: pytest.FixtureRequest) -> ExportFormat:
    value: ExportFormat = request.param
    return value


@pytest.fixture
def full_lake() -> Iterator[DataLake]:
    with DataLake() as lake:
        for kind in PrimitiveKind:
            lake.ingest(valid_rows(kind))
        yield lake


# -- round trips ----------------------------------------------------------------------------


def test_every_primitive_round_trips_in_every_format(
    full_lake: DataLake, kind: PrimitiveKind, fmt: ExportFormat, tmp_path: Path
) -> None:
    rows = valid_rows(kind)
    target = tmp_path / f"{kind.table_name}{SUFFIX[fmt]}"
    result = full_lake.export(kind, target, format=fmt)
    assert (result.path, result.format, result.rows, result.files) == (
        target,
        fmt,
        len(rows),
        (target,),
    )
    assert detect_format(target) == fmt
    with DataLake() as dest:
        assert _keys(dest.read_file(kind, target)) == _keys(rows)
        assert dest.import_file(kind, target) == len(rows)
        assert _keys(dest.fetch(kind)) == _keys(rows)
    with DataLake() as dest:
        assert dest.import_file(kind, target, validate=False) == len(rows)
        assert _keys(dest.fetch(kind)) == _keys(rows)


def _tricky_bars() -> list[NormalizedBar]:
    base = _bars()[0]
    extra = [
        base.model_copy(update={"symbol": symbol, "venue": "hkex", "asset_class": "EQUITY"})
        for symbol in ("BTC/USDT", "0700", "X%2FY", "A=B,C")
    ]
    return [*_bars(), *extra]


def _relative_dirs(root: Path) -> set[str]:
    return {f.parent.relative_to(root).as_posix() for f in root.rglob("*") if f.is_file()}


def _file_columns(path: Path, fmt: ExportFormat) -> list[str]:
    if fmt == "parquet":
        return list(pq.read_schema(path).names)
    if fmt == "arrow":
        with pa.OSFile(str(path), "rb") as handle:
            return list(ipc.open_file(handle).schema.names)
    return path.read_text().splitlines()[0].split(",")


def test_partitioned_export_layout_and_round_trip(fmt: ExportFormat, tmp_path: Path) -> None:
    rows = _tricky_bars()
    with DataLake() as lake:
        lake.ingest(rows)
        result = lake.export(BAR, tmp_path / "bars", format=fmt, partition_by=["venue", "date"])
    assert result.rows == len(rows)
    assert _relative_dirs(result.path) == {
        "venue=binance/date=2024-12-09",
        "venue=hkex/date=2024-12-09",
        "venue=nasdaq/date=2024-12-09",
        "venue=nymex/date=2020-04-20",
        "venue=oanda/date=1970-01-01",
    }
    assert len(result.files) == 5
    for file in result.files:
        columns = _file_columns(file, fmt)
        assert "venue" not in columns
        assert "date" not in columns
        assert set(columns) == set(ARROW_SCHEMAS[BAR].names) - {"venue"}
    assert detect_format(result.path) == fmt
    with DataLake() as dest:
        assert dest.import_file(BAR, result.path) == len(rows)
        assert _keys(dest.fetch(BAR)) == _keys(list(rows))


def test_partition_values_are_url_encoded_and_stay_strings(
    fmt: ExportFormat, tmp_path: Path
) -> None:
    rows = _tricky_bars()
    with DataLake() as lake:
        lake.ingest(rows)
        result = lake.export(BAR, tmp_path / "by_symbol", format=fmt, partition_by=["symbol"])
    dirs = _relative_dirs(result.path)
    assert {"symbol=BTC%2FUSDT", "symbol=0700", "symbol=X%252FY", "symbol=A%3DB%2CC"} <= dirs
    with DataLake() as dest:
        dest.import_file(BAR, result.path)
        symbols = {row.symbol for row in dest.fetch(BAR, venues=["hkex"])}
    assert symbols == {"BTC/USDT", "0700", "X%2FY", "A=B,C"}
    # Every partition value numeric-looking: still read back as text, leading zero kept.
    with DataLake() as lake:
        lake.ingest(rows)
        only = lake.export(
            BAR, tmp_path / "numeric", format=fmt, partition_by=["symbol"], symbols=["0700"]
        )
    with DataLake() as dest:
        dest.import_file(BAR, only.path)
        assert [row.symbol for row in dest.fetch(BAR)] == ["0700"]


def test_calendar_partitions(tmp_path: Path) -> None:
    with DataLake() as lake:
        lake.ingest(valid_rows(PrimitiveKind.TICK))
        result = lake.export(
            PrimitiveKind.TICK, tmp_path / "ticks", partition_by=["year", "month", "day"]
        )
    assert _relative_dirs(result.path) == {"year=2024/month=12/day=09", "year=1970/month=01/day=01"}


@pytest.mark.parametrize(
    ("kind", "keys", "message"),
    [
        (BAR, ["close"], "only string and integer columns"),
        (BAR, ["ts_open"], "only string and integer columns"),
        (BAR, ["exchange"], "not a column"),
        (BAR, ["venue", "venue"], "repeated"),
        (PrimitiveKind.PORTFOLIO_POSITION, ["date"], "no time column"),
        (PrimitiveKind.BRACKET_ORDER, ["stop_loss_leg"], "only string and integer columns"),
    ],
)
def test_partition_keys_are_checked(
    full_lake: DataLake, kind: PrimitiveKind, keys: list[str], message: str, tmp_path: Path
) -> None:
    with pytest.raises(ValueError, match=message):
        full_lake.export(kind, tmp_path / "out", partition_by=keys)
    assert not (tmp_path / "out").exists()


# -- filters --------------------------------------------------------------------------------


def test_filters_select_rows(full_lake: DataLake, tmp_path: Path) -> None:
    assert full_lake.count(BAR) == 4
    assert full_lake.count(BAR, symbols=["AAPL", "EURUSD"]) == 2
    assert full_lake.count(BAR, venues=["binance"]) == 1
    assert full_lake.count(BAR, symbols=[]) == 0
    assert full_lake.count(BAR, start_ms=DEC_09_MS) == 2
    assert full_lake.count(BAR, end_ms=DEC_09_MS) == 2
    assert full_lake.count(BAR, start_ms=DEC_09_MS, end_ms=DEC_09_MS) == 0
    assert full_lake.count(BAR, venues=["binance", "nasdaq"], where="close > ?", params=[1000]) == 1
    assert full_lake.count(PrimitiveKind.TICK, start_ms=DEC_09_MS) == 2
    assert full_lake.count(PrimitiveKind.BRACKET_ORDER, start_ms=DEC_09_MS + 120_000) == 3
    assert full_lake.count(PrimitiveKind.VERIFIED_SIGNAL, symbols=["ETH-USDC"]) == 1
    fetched = full_lake.fetch(BAR, start_ms=0, end_ms=DEC_09_MS)
    assert [row.symbol for row in fetched if isinstance(row, NormalizedBar)] == ["CLK0", "EURUSD"]

    result = full_lake.export(BAR, tmp_path / "crude.csv", format="csv", symbols=["CLK0"])
    assert result.rows == 1
    lines = result.path.read_text().splitlines()
    assert len(lines) == 2
    assert lines[1].startswith("CLK0,nymex,FUTURES,1d,2020-04-20T00:00:00.000Z,")


@pytest.mark.parametrize(
    ("kind", "filters", "error", "message"),
    [
        (PrimitiveKind.VERIFIED_SIGNAL, {"venues": ["binance"]}, ValueError, "no venue column"),
        (PrimitiveKind.PORTFOLIO_POSITION, {"start_ms": 0}, ValueError, "no time column"),
        (BAR, {"symbols": "AAPL"}, TypeError, "not a single string"),
        (BAR, {"start_ms": 2, "end_ms": 1}, ValueError, "after end_ms"),
        (BAR, {"start_ms": 1.5}, TypeError, "integer epoch milliseconds"),
        (BAR, {"params": [1]}, ValueError, "without a where clause"),
    ],
)
def test_bad_filters_are_refused(
    full_lake: DataLake,
    kind: PrimitiveKind,
    filters: dict[str, object],
    error: type[Exception],
    message: str,
) -> None:
    with pytest.raises(error, match=message):
        full_lake.count(kind, **filters)  # type: ignore[arg-type]


# -- CSV conventions ------------------------------------------------------------------------


def test_csv_text_conventions(full_lake: DataLake, tmp_path: Path) -> None:
    bars = full_lake.export(BAR, tmp_path / "bars.csv", format="csv").path.read_text()
    assert bars.splitlines()[:3] == [
        "symbol,venue,asset_class,timeframe,ts_open,open,high,low,close,volume,quote_volume,"
        "trades_count,funding_rate,open_interest",
        "AAPL,nasdaq,EQUITY,1d,2024-12-09T00:00:00.000Z,242.91,247.24,241.75,246.75,44649232.0,"
        "10978512000.5,612345,,",
        "BTC-USDT-PERP,binance,CRYPTO,1m,2024-12-09T00:00:00.000Z,97250.5,97310.0,97201.25,"
        "97288.0,152.341,14817234.55,4821,0.0001,81234.5",
    ]
    ticks = full_lake.export(
        PrimitiveKind.TICK, tmp_path / "ticks.csv", format="csv"
    ).path.read_text()
    assert ticks.splitlines()[1:3] == [
        "BTC-USDT-PERP,binance,2024-12-09T00:00:00.123456789Z,97251.0,0.015,BUY,4382910021,",
        'ESZ6,cme,2024-12-09T00:00:00.987654321Z,6051.25,3.0,SELL,cme-77120931,"{""bid_depth_'
        'change"":-12.0,""ask_depth_change"":3.0}"',
    ]
    orders = full_lake.export(
        PrimitiveKind.BRACKET_ORDER, tmp_path / "orders.csv", format="csv"
    ).path.read_text()
    first = orders.splitlines()[1]
    assert first.startswith("ord-0001,,oco-0001,acct-binance-main,binance,BTC-USDT-PERP,BUY,")
    assert '"[{""leg_id"":""tp-1"",""target_price"":99000.0,' in first
    assert first.endswith(",BRACKETS_ACTIVE,,2024-12-09T00:00:00.000Z")


def test_csv_floats_round_trip_exactly(tmp_path: Path) -> None:
    base = _bars()[1]
    awkward = base.model_copy(
        update={"volume": 0.1 + 0.2, "quote_volume": 1e-7, "funding_rate": -1.0000000000000002e-5}
    )
    with DataLake() as lake:
        lake.ingest([awkward])
        path = lake.export(BAR, tmp_path / "awkward.csv", format="csv").path
        assert lake.read_file(BAR, path) == [awkward]
    assert "0.30000000000000004" in path.read_text()


def test_csv_import_accepts_other_writers(tmp_path: Path) -> None:
    # Columns reordered, an unknown column, nullable columns absent, mixed time spellings.
    text = (
        "ts_open,symbol,venue,note,asset_class,timeframe,open,high,low,close,volume,"
        "quote_volume,trades_count\n"
        "1733702400000,BTC-USDT,binance,from api,CRYPTO,1m,1,2,0.5,1.5,10,15,3\n"
        "2024-12-09 00:01:00,BTC-USDT,binance,,CRYPTO,1m,1.5,2,1,1,4,6,1\n"
        "2024-12-09T00:02:00Z,BTC-USDT,binance,,CRYPTO,1m,1,1,1,1,0,0,0\n"
        "2024-12-09T00:03:00.250,BTC-USDT,binance,,CRYPTO,1m,1,1,1,1,0,0,0\n"
    )
    plain = tmp_path / "binance.csv"
    plain.write_text(text)
    packed = tmp_path / "binance.csv.gz"
    packed.write_bytes(gzip.compress(text.encode()))
    expected = [DEC_09_MS, DEC_09_MS + 60_000, DEC_09_MS + 120_000, DEC_09_MS + 180_250]
    for source in (plain, packed):
        with DataLake() as lake:
            assert lake.import_csv(BAR, source) == 4
            bars = [r for r in lake.fetch(BAR) if isinstance(r, NormalizedBar)]
        assert [b.ts_open for b in bars] == expected
        assert all(b.funding_rate is None and b.open_interest is None for b in bars)
        assert bars[0].trades_count == 3
    ticks = tmp_path / "ticks.csv"
    ticks.write_text(
        "symbol,venue,ts_ns,price,size,aggressor_side,trade_id\n"
        "ESZ6,cme,1733702400123456789,6051.25,1,BUY,a\n"
        "ESZ6,cme,2024-12-09T00:00:00.987654321Z,6051.5,2,SELL,b\n"
    )
    with DataLake() as lake:
        lake.import_csv(PrimitiveKind.TICK, ticks)
        table = lake.to_arrow(PrimitiveKind.TICK)
    assert table.column("ts_ns").cast(pa.int64()).to_pylist() == [
        1_733_702_400_123_456_789,
        1_733_702_400_987_654_321,
    ]
    assert table.column("level2_delta").to_pylist() == [None, None]


def _replace_field(path: Path, row: int, column: str, value: str | None) -> None:
    """Rewrites one field of a CSV without quoted fields (``None`` drops the column)."""
    lines = path.read_text().splitlines()
    header = lines[0].split(",")
    index = header.index(column)
    table = [line.split(",") for line in lines]
    if value is None:
        table = [[cell for i, cell in enumerate(cells) if i != index] for cells in table]
    else:
        table[row + 1][index] = value
    path.write_text("\n".join(",".join(cells) for cells in table) + "\n")


@pytest.mark.parametrize(
    ("column", "value", "expected"),
    [
        ("close", "abc", "a number"),
        ("trades_count", "1.5", "an integer"),
        ("ts_open", "2024-13-45T00:00:00Z", "an ISO-8601 UTC timestamp or epoch milliseconds"),
        ("ts_open", "2024-12-09T00:00:00.0005Z", "millisecond precision"),
        ("symbol", "", "a value"),
    ],
)
def test_csv_decode_errors_name_row_and_column(
    full_lake: DataLake, column: str, value: str, expected: str, tmp_path: Path
) -> None:
    path = full_lake.export(BAR, tmp_path / "bars.csv", format="csv").path
    _replace_field(path, 2, column, value)
    with DataLake() as lake:
        with pytest.raises(CsvDecodeError) as err:
            lake.import_csv(BAR, path)
        assert lake.count(BAR) == 0
    assert (err.value.row, err.value.column, err.value.expected) == (2, column, expected)
    assert err.value.value == (value or None)
    assert err.value.path == str(path)


def test_csv_missing_required_column(full_lake: DataLake, tmp_path: Path) -> None:
    path = full_lake.export(BAR, tmp_path / "bars.csv", format="csv").path
    _replace_field(path, 0, "close", None)
    with (
        DataLake() as lake,
        pytest.raises(ValueError, match=r"missing NormalizedBar columns \['close'\]"),
    ):
        lake.import_csv(BAR, path)


def test_csv_nested_json_errors(full_lake: DataLake, tmp_path: Path) -> None:
    path = full_lake.export(PrimitiveKind.BRACKET_ORDER, tmp_path / "orders.csv", format="csv").path
    original = path.read_text()
    broken = original.replace('""trigger_type"":""MARKET""', '""trigger_type"":', 1)
    path.write_text(broken)
    with DataLake() as lake, pytest.raises(CsvDecodeError) as err:
        lake.import_csv(PrimitiveKind.BRACKET_ORDER, path)
    assert (err.value.row, err.value.column) == (0, "stop_loss_leg")
    assert err.value.expected.startswith("JSON matching STRUCT(stop_price DOUBLE")

    path.write_text(
        original.replace('""status"":""PENDING""}"', '""status"":""PENDING"",""x"":1}"')
    )
    with DataLake() as lake, pytest.raises(CsvDecodeError, match="unknown key") as err:
        lake.import_csv(PrimitiveKind.BRACKET_ORDER, path)
    assert err.value.row is None


def test_csv_quoted_empty_string_is_not_null(full_lake: DataLake, tmp_path: Path) -> None:
    path = full_lake.export(BAR, tmp_path / "bars.csv", format="csv").path
    _replace_field(path, 1, "symbol", '""')
    with DataLake() as lake, pytest.raises(InvalidRowError) as err:
        lake.import_csv(BAR, path)
    assert err.value.row == 1
    assert [i.code for i in err.value.issues] == [IssueCode.EMPTY_STRING]


def test_csv_import_validates_rules(full_lake: DataLake, tmp_path: Path) -> None:
    path = full_lake.export(BAR, tmp_path / "bars.csv", format="csv").path
    _replace_field(path, 3, "high", "0.5")
    with DataLake() as lake:
        with pytest.raises(InvalidRowError) as err:
            lake.import_csv(BAR, path)
        assert err.value.row == 3
        assert IssueCode.HIGH_BELOW_BODY in {i.code for i in err.value.issues}
        assert lake.count(BAR) == 0
        with pytest.raises(duckdb.ConstraintException):
            lake.import_csv(BAR, path, validate=False)
        assert lake.count(BAR) == 0


def test_csv_compression(full_lake: DataLake, tmp_path: Path) -> None:
    for name, magic in (("bars.csv.gz", b"\x1f\x8b"), ("bars.csv.zst", b"\x28\xb5\x2f\xfd")):
        path = full_lake.export(BAR, tmp_path / name, format="csv").path
        assert path.read_bytes()[:4].startswith(magic)
        with DataLake() as lake:
            assert lake.import_file(BAR, path) == 4
    result = full_lake.export(
        BAR, tmp_path / "parts", format="csv", partition_by=["venue"], compression="gzip"
    )
    assert all(f.name.endswith(".csv.gz") for f in result.files)
    with DataLake() as lake:
        assert lake.import_file(BAR, result.path) == 4
    with pytest.raises(ValueError, match="implies gzip"):
        full_lake.export(BAR, tmp_path / "x.csv.gz", format="csv", compression="zstd")
    with pytest.raises(ValueError, match="does not support compression 'gzip'"):
        full_lake.export(BAR, tmp_path / "x.arrow", format="arrow", compression="gzip")


# -- Arrow and Parquet specifics ------------------------------------------------------------


def test_arrow_file_schema_metadata_and_codecs(full_lake: DataLake, tmp_path: Path) -> None:
    path = full_lake.export(PrimitiveKind.TICK, tmp_path / "ticks.arrow", format="arrow").path
    with pa.OSFile(str(path), "rb") as handle:
        schema = ipc.open_file(handle).schema
    assert schema.equals(ARROW_SCHEMAS[PrimitiveKind.TICK])
    assert schema.metadata == {
        PRIMITIVE_METADATA_KEY.encode(): b"NormalizedTick",
        SCHEMA_VERSION_METADATA_KEY.encode(): b"1",
    }
    for codec in ("zstd", "lz4"):
        packed = full_lake.export(
            PrimitiveKind.TICK, tmp_path / f"ticks-{codec}.arrow", format="arrow", compression=codec
        ).path
        with DataLake() as lake:
            assert lake.import_arrow(PrimitiveKind.TICK, packed) == 3


def test_arrow_stream_and_time_zone_aware_input(tmp_path: Path) -> None:
    bars = _bars()
    table = to_arrow(BAR, bars)
    index = table.schema.get_field_index("ts_open")
    zoned = table.set_column(
        index, "ts_open", table.column("ts_open").cast(pa.timestamp("ms", tz="America/New_York"))
    )
    path = tmp_path / "zoned.arrows"
    with pa.OSFile(str(path), "wb") as sink, ipc.new_stream(sink, zoned.schema) as writer:
        writer.write_table(zoned)
    with DataLake() as lake:
        assert lake.import_file(BAR, path) == len(bars)
        assert _keys(lake.fetch(BAR)) == _keys(list(bars))


@pytest.mark.parametrize("fmt", ["parquet", "arrow"])  # CSV carries no metadata
def test_files_of_another_primitive_are_refused(
    full_lake: DataLake, fmt: ExportFormat, tmp_path: Path
) -> None:
    single = full_lake.export(BAR, tmp_path / f"bars{SUFFIX[fmt]}", format=fmt).path
    parted = full_lake.export(BAR, tmp_path / "parts", format=fmt, partition_by=["venue"]).path
    for source in (single, parted):
        with DataLake() as lake, pytest.raises(ValueError, match="holds NormalizedBar rows"):
            lake.import_file(PrimitiveKind.TICK, source)


def test_other_schema_versions_are_refused(tmp_path: Path) -> None:
    table = to_arrow(BAR, _bars())
    path = tmp_path / "future.parquet"
    pq.write_table(table.replace_schema_metadata({SCHEMA_VERSION_METADATA_KEY: "999"}), path)
    with DataLake() as lake, pytest.raises(ValueError, match="schema version 999"):
        lake.import_parquet(BAR, path)


def test_parquet_from_other_writers_may_omit_nullable_columns(tmp_path: Path) -> None:
    table = to_arrow(BAR, _bars()).drop_columns(["funding_rate", "open_interest"])
    path = tmp_path / "lean.parquet"
    pq.write_table(table, path)
    with DataLake() as lake:
        assert lake.import_parquet(BAR, path) == 4
        stored = [r for r in lake.fetch(BAR) if isinstance(r, NormalizedBar)]
    assert all(b.funding_rate is None and b.open_interest is None for b in stored)
    pq.write_table(table.drop_columns(["close"]), path)
    with DataLake() as lake, pytest.raises(ValueError, match=r"missing NormalizedBar columns"):
        lake.import_parquet(BAR, path)


def test_parquet_export_carries_metadata(full_lake: DataLake, tmp_path: Path) -> None:
    path = full_lake.export_parquet(BAR, tmp_path / "bars.parquet")
    metadata = pq.read_metadata(path).metadata
    assert metadata[PRIMITIVE_METADATA_KEY.encode()] == b"NormalizedBar"
    assert metadata[SCHEMA_VERSION_METADATA_KEY.encode()] == b"1"


# -- staging and overwrite ------------------------------------------------------------------


def _leftovers(directory: Path) -> list[str]:
    return [p.name for p in directory.iterdir() if ".qt-" in p.name]


def test_exports_do_not_clobber_without_overwrite(full_lake: DataLake, tmp_path: Path) -> None:
    single = tmp_path / "bars.parquet"
    full_lake.export(BAR, single)
    with pytest.raises(FileExistsError):
        full_lake.export(BAR, single)
    assert full_lake.export(BAR, single, overwrite=True, symbols=["AAPL"]).rows == 1
    assert pq.read_metadata(single).num_rows == 1

    parted = tmp_path / "parts"
    full_lake.export(BAR, parted, partition_by=["venue"])
    with pytest.raises(FileExistsError):
        full_lake.export(BAR, parted, partition_by=["venue"])
    full_lake.export(BAR, parted, partition_by=["venue"], overwrite=True, symbols=["AAPL"])
    assert _relative_dirs(parted) == {"venue=nasdaq"}

    with pytest.raises(IsADirectoryError):
        full_lake.export(BAR, parted, overwrite=True)
    with pytest.raises(NotADirectoryError):
        full_lake.export(BAR, single, partition_by=["venue"], overwrite=True)
    assert _leftovers(tmp_path) == []


def test_overwrite_refuses_directories_that_are_not_exports(
    full_lake: DataLake, tmp_path: Path
) -> None:
    target = tmp_path / "mixed"
    full_lake.export(BAR, target, partition_by=["venue"])
    notes = target / "notes.txt"
    notes.write_text("keep me")
    with pytest.raises(FileExistsError, match="not part of a partitioned export"):
        full_lake.export(BAR, target, partition_by=["venue"], overwrite=True)
    assert notes.read_text() == "keep me"
    empty = tmp_path / "empty"
    empty.mkdir()
    assert full_lake.export(BAR, empty, partition_by=["venue"]).rows == 4


def test_failed_export_leaves_nothing_behind(
    full_lake: DataLake, fmt: ExportFormat, tmp_path: Path
) -> None:
    for target, keys in ((tmp_path / f"x{SUFFIX[fmt]}", None), (tmp_path / "dir", ["venue"])):
        with pytest.raises(duckdb.BinderException):
            full_lake.export(BAR, target, format=fmt, partition_by=keys, where="no_such = 1")
        assert not target.exists()
    assert list(tmp_path.iterdir()) == []


def test_empty_selection_exports(full_lake: DataLake, fmt: ExportFormat, tmp_path: Path) -> None:
    single = full_lake.export(BAR, tmp_path / f"none{SUFFIX[fmt]}", format=fmt, symbols=[])
    parted = full_lake.export(
        BAR, tmp_path / "none", format=fmt, symbols=[], partition_by=["venue"]
    )
    assert (single.rows, parted.rows, parted.files) == (0, 0, ())
    with DataLake() as lake:
        assert lake.import_file(BAR, single.path) == 0


def test_detect_format(tmp_path: Path) -> None:
    for name, expected in (
        ("a.parquet", "parquet"),
        ("a.CSV", "csv"),
        ("a.csv.gz", "csv"),
        ("a.csv.zst", "csv"),
        ("a.arrow", "arrow"),
        ("a.feather", "arrow"),
        ("a.arrows", "arrow"),
    ):
        assert detect_format(tmp_path / name) == expected
    with pytest.raises(ValueError, match="cannot tell the format"):
        detect_format(tmp_path / "a.json")
    folder = tmp_path / "folder"
    folder.mkdir()
    with pytest.raises(ValueError, match="no Parquet, CSV or Arrow files"):
        detect_format(folder)
    (folder / "a.csv").write_text("x\n")
    (folder / "b.parquet").write_bytes(b"")
    with pytest.raises(ValueError, match="mixes formats"):
        detect_format(folder)


def test_read_only_lake_exports_and_reads_csv(tmp_path: Path) -> None:
    database = tmp_path / "lake.duckdb"
    with DataLake(database) as lake:
        lake.ingest(_bars())
    with DataLake(database, read_only=True) as lake:
        path = lake.export(BAR, tmp_path / "bars.csv", format="csv").path
        assert _keys(lake.read_file(BAR, path)) == _keys(list(_bars()))


# -- ingest results and subscriptions -------------------------------------------------------


def test_ingest_counts_rows_stored() -> None:
    bars = _bars()
    with DataLake() as lake:
        assert lake.ingest(bars) == 4
        assert lake.ingest(bars, on_conflict="ignore") == 0
        assert lake.ingest(bars) == 4


def test_subscribers_hear_stored_rows(tmp_path: Path) -> None:
    bars = _bars()
    events: list[IngestEvent] = []
    with DataLake() as lake:
        lake.subscribe(events.append)
        lake.ingest(bars[:2])
        lake.ingest(bars[:3], on_conflict="ignore")
        lake.ingest(bars[:3], on_conflict="ignore")
    assert [(e.kind, e.source, e.on_conflict, e.rows.num_rows) for e in events] == [
        (BAR, "ingest", "replace", 2),
        (BAR, "ingest", "ignore", 1),
    ]
    assert events[1].rows.schema.equals(ARROW_SCHEMAS[BAR])
    assert from_arrow(BAR, events[1].rows) == [bars[2]]


def test_subscriptions_filter_by_kind_and_cancel(full_lake: DataLake, tmp_path: Path) -> None:
    ticks: list[IngestEvent] = []
    everything: list[IngestEvent] = []
    tick_sub = full_lake.subscribe(ticks.append, kind="normalized_ticks")
    with full_lake.subscribe(everything.append) as scoped:
        assert scoped.active
        full_lake.ingest(_bars())
        full_lake.ingest(valid_rows(PrimitiveKind.TICK))
    assert not scoped.active
    full_lake.ingest(valid_rows(PrimitiveKind.TICK))
    tick_sub.cancel()
    full_lake.ingest(valid_rows(PrimitiveKind.TICK))
    assert [e.kind for e in everything] == [BAR, PrimitiveKind.TICK]
    assert [e.rows.num_rows for e in ticks] == [3, 3]


def test_imports_notify_with_their_format(fmt: ExportFormat, tmp_path: Path) -> None:
    with DataLake() as source:
        source.ingest(_bars())
        path = source.export(BAR, tmp_path / f"bars{SUFFIX[fmt]}", format=fmt).path
    for validate in (True, False):
        events: list[IngestEvent] = []
        with DataLake() as lake:
            lake.subscribe(events.append, kind=BAR)
            lake.import_file(BAR, path, validate=validate)
        assert [(e.source, e.rows.num_rows) for e in events] == [(fmt, 4)]
        assert _keys(from_arrow(BAR, events[0].rows)) == _keys(list(_bars()))


def test_subscriber_errors_are_grouped_after_every_callback() -> None:
    calls: list[str] = []

    def broken(event: IngestEvent) -> None:
        calls.append("broken")
        raise RuntimeError(f"cannot handle {event.rows.num_rows} rows")

    def healthy(event: IngestEvent) -> None:
        calls.append("healthy")

    with DataLake() as lake:

        def once(event: IngestEvent) -> None:
            calls.append("once")
            subscription.cancel()

        lake.subscribe(broken)
        subscription = lake.subscribe(once)
        lake.subscribe(healthy)
        lake.subscribe(broken)
        with pytest.raises(ExceptionGroup) as group:
            lake.ingest(_bars())
        assert lake.count(BAR) == 4
        lake.ingest(_bars(), on_conflict="ignore")
    assert calls == ["broken", "once", "healthy", "broken"]
    assert [str(e) for e in group.value.exceptions] == ["cannot handle 4 rows"] * 2
    assert "after 4 normalized_bars rows were stored" in str(group.value)
