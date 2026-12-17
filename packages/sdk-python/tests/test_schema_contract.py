"""The DDL rendered from the Python Arrow schemas must match the canonical SQL file, and DuckDB
must enforce its constraints."""

from __future__ import annotations

import re

import duckdb
import pytest

from quantterminal import PrimitiveKind, canonical_ddl, create_table_sql

from conftest import CANONICAL_DDL


def _normalize(sql: str) -> str:
    return " ".join(sql.strip().rstrip(";").split())


def _canonical_statements() -> list[str]:
    text = "\n".join(line.split("--", 1)[0] for line in CANONICAL_DDL.read_text().splitlines())
    return [_normalize(s) for s in text.split(";") if s.strip()]


def test_rendered_ddl_matches_canonical_file() -> None:
    canonical = _canonical_statements()
    assert len(canonical) == len(PrimitiveKind)
    for kind, expected in zip(PrimitiveKind, canonical, strict=True):
        assert _normalize(create_table_sql(kind)) == expected, kind.table_name


def _columns(con: duckdb.DuckDBPyConnection) -> list[tuple[str, str, str, str]]:
    return con.execute(
        "SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns "
        "ORDER BY table_name, ordinal_position"
    ).fetchall()


def test_duckdb_sees_identical_tables() -> None:
    from_file = duckdb.connect()
    from_file.execute(CANONICAL_DDL.read_text())
    rendered = duckdb.connect()
    rendered.execute(canonical_ddl())
    assert _columns(from_file) == _columns(rendered)
    assert len({row[0] for row in _columns(rendered)}) == 5


BAD_BAR_INSERTS = [
    # high below the body
    "('X','v','CRYPTO','1m', TIMESTAMP '2024-01-01', 10, 9, 8, 9.5, 1, 1, 1, NULL, NULL)",
    # unknown asset class
    "('X','v','STOCK','1m', TIMESTAMP '2024-01-01', 10, 11, 8, 9.5, 1, 1, 1, NULL, NULL)",
    # negative volume
    "('X','v','CRYPTO','1m', TIMESTAMP '2024-01-01', 10, 11, 8, 9.5, -1, 1, 1, NULL, NULL)",
    # null close
    "('X','v','CRYPTO','1m', TIMESTAMP '2024-01-01', 10, 11, 8, NULL, 1, 1, 1, NULL, NULL)",
]


@pytest.mark.parametrize("values", BAD_BAR_INSERTS)
def test_duckdb_constraints_reject_bad_bars(values: str) -> None:
    con = duckdb.connect()
    con.execute(canonical_ddl())
    with pytest.raises(duckdb.ConstraintException):
        con.execute(f"INSERT INTO normalized_bars VALUES {values}")


def test_duckdb_primary_key_rejects_duplicates() -> None:
    con = duckdb.connect()
    con.execute(canonical_ddl())
    row = "('X','v','CRYPTO','1m', TIMESTAMP '2024-01-01', 10, 11, 8, 9.5, 1, 1, 1, NULL, NULL)"
    con.execute(f"INSERT INTO normalized_bars VALUES {row}")
    with pytest.raises(duckdb.ConstraintException, match=re.compile("PRIMARY KEY|duplicate", re.I)):
        con.execute(f"INSERT INTO normalized_bars VALUES {row}")
