"""DataLake ingest, query and Parquet behaviour."""

from __future__ import annotations

from pathlib import Path

import pyarrow.parquet as pq
import pytest

from quantterminal import (
    ARROW_SCHEMAS,
    DataLake,
    InvalidRowError,
    IssueCode,
    NormalizedBar,
    PrimitiveKind,
    from_arrow,
    to_arrow,
)

from conftest import valid_rows


def _key(row: object) -> str:
    from pydantic import BaseModel

    assert isinstance(row, BaseModel)
    return row.model_dump_json()


def test_ingest_and_fetch_round_trip(kind: PrimitiveKind) -> None:
    rows = valid_rows(kind)
    with DataLake() as lake:
        assert lake.ingest(rows) == len(rows)
        assert lake.count(kind) == len(rows)
        fetched = lake.fetch(kind)
    assert sorted(map(_key, fetched)) == sorted(map(_key, rows))


def test_arrow_conversion_is_canonical(kind: PrimitiveKind) -> None:
    rows = valid_rows(kind)
    table = to_arrow(kind, rows)
    assert table.schema.equals(ARROW_SCHEMAS[kind])
    assert from_arrow(kind, table) == rows


def test_upsert_replaces_on_primary_key() -> None:
    bars = [r for r in valid_rows(PrimitiveKind.BAR) if isinstance(r, NormalizedBar)]
    corrected = bars[0].model_copy(
        update={"close": bars[0].close + 1.0, "high": bars[0].high + 1.0}
    )
    with DataLake() as lake:
        lake.ingest(bars)
        lake.ingest([corrected])
        assert lake.count(PrimitiveKind.BAR) == len(bars)
        stored = lake.fetch(PrimitiveKind.BAR, where="symbol = ?", params=[bars[0].symbol])
        assert stored == [corrected]
        lake.ingest([bars[0]], on_conflict="ignore")
        stored = lake.fetch(PrimitiveKind.BAR, where="symbol = ?", params=[bars[0].symbol])
        assert stored == [corrected]


def test_ingest_refuses_invalid_rows_atomically() -> None:
    bars = [r for r in valid_rows(PrimitiveKind.BAR) if isinstance(r, NormalizedBar)]
    broken = bars[1].model_copy(update={"high": min(bars[1].open, bars[1].close) - 1})
    with DataLake() as lake:
        with pytest.raises(InvalidRowError) as err:
            lake.ingest([bars[0], broken, bars[2]])
        assert err.value.row == 1
        assert IssueCode.HIGH_BELOW_BODY in {i.code for i in err.value.issues}
        assert lake.count(PrimitiveKind.BAR) == 0


def test_ingest_refuses_mixed_types() -> None:
    bars = valid_rows(PrimitiveKind.BAR)
    ticks = valid_rows(PrimitiveKind.TICK)
    with DataLake() as lake, pytest.raises(TypeError, match="expected NormalizedBar"):
        lake.ingest([bars[0], ticks[0]])


def test_bar_range_query() -> None:
    bars = valid_rows(PrimitiveKind.BAR)
    with DataLake() as lake:
        lake.ingest(bars)
        hit = lake.bars("BTC-USDT-PERP", "binance", "1m", 1733702400000, 1733702460000)
        miss = lake.bars("BTC-USDT-PERP", "binance", "1m", 1733702400001, 1733702460000)
    assert hit.num_rows == 1
    assert hit.column("close").to_pylist() == [97288.0]
    assert miss.num_rows == 0


def test_parquet_export_import_single_file(tmp_path: Path, kind: PrimitiveKind) -> None:
    rows = valid_rows(kind)
    target = tmp_path / f"{kind.table_name}.parquet"
    with DataLake() as source:
        source.ingest(rows)
        source.export_parquet(kind, target)
    assert pq.read_metadata(target).num_rows == len(rows)
    with DataLake(tmp_path / "lake.duckdb") as dest:
        assert dest.import_parquet(kind, target) == len(rows)
        assert sorted(map(_key, dest.fetch(kind))) == sorted(map(_key, rows))
    with DataLake(tmp_path / "lake.duckdb", read_only=True) as reopened:
        assert reopened.count(kind) == len(rows)


def test_partitioned_export_and_fast_import(tmp_path: Path) -> None:
    rows = valid_rows(PrimitiveKind.BAR)
    with DataLake() as source:
        source.ingest(rows)
        out = source.export_parquet(
            PrimitiveKind.BAR, tmp_path / "bars", partition_by=["venue", "asset_class"]
        )
    partitions = sorted(p.relative_to(out).parts[0] for p in out.rglob("*.parquet"))
    assert partitions == ["venue=binance", "venue=nasdaq", "venue=nymex", "venue=oanda"]
    with DataLake() as dest:
        assert dest.import_parquet(PrimitiveKind.BAR, out, validate=False) == len(rows)
        assert sorted(map(_key, dest.fetch(PrimitiveKind.BAR))) == sorted(map(_key, rows))


def test_validated_import_rejects_bad_parquet(tmp_path: Path) -> None:
    import pyarrow as pa

    rows = valid_rows(PrimitiveKind.BAR)
    table = to_arrow(PrimitiveKind.BAR, rows)
    venues = table.column("venue").to_pylist()
    venues[3] = "OANDA"
    bad = table.set_column(1, "venue", pa.array(venues, pa.string()))
    path = tmp_path / "bad.parquet"
    pq.write_table(bad, path)
    with DataLake() as lake:
        with pytest.raises(InvalidRowError) as err:
            lake.import_parquet(PrimitiveKind.BAR, path)
        assert err.value.row == 3
        assert lake.count(PrimitiveKind.BAR) == 0
