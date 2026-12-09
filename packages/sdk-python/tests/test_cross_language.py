"""Parquet written by the Rust core loads into the canonical DuckDB tables, and Parquet exported
by DuckDB decodes in the Rust core. Requires cargo; set QT_REQUIRE_CROSS_LANGUAGE=1 to turn a
missing toolchain into a failure instead of a skip (the repo's verify script does)."""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest

from quantterminal import DataLake, PrimitiveKind

from conftest import CONFORMANCE_DIR, REPO_ROOT, valid_rows


def _cargo() -> str:
    cargo = shutil.which("cargo")
    if cargo is None:
        if os.environ.get("QT_REQUIRE_CROSS_LANGUAGE") == "1":
            pytest.fail("cargo is required for the cross-language Parquet test")
        pytest.skip("cargo not installed")
    return cargo


def _run_example(mode: str, directory: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [
            _cargo(),
            "run",
            "--quiet",
            "-p",
            "quant-core",
            "--example",
            "parquet_fixtures",
            "--",
            mode,
            str(CONFORMANCE_DIR),
            str(directory),
        ],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        timeout=900,
        check=False,
    )


def test_rust_parquet_round_trips_through_duckdb(tmp_path: Path) -> None:
    rust_out = tmp_path / "from_rust"
    written = _run_example("write", rust_out)
    assert written.returncode == 0, written.stderr

    duck_out = tmp_path / "from_duckdb"
    with DataLake() as lake:
        for kind in PrimitiveKind:
            source = rust_out / f"{kind.table_name}.parquet"
            assert lake.import_parquet(kind, source) == len(valid_rows(kind))
            stored = sorted(r.model_dump_json() for r in lake.fetch(kind))
            expected = sorted(r.model_dump_json() for r in valid_rows(kind))
            assert stored == expected, kind.table_name
            lake.export_parquet(kind, duck_out / f"{kind.table_name}.parquet")

    verified = _run_example("verify", duck_out)
    assert verified.returncode == 0, verified.stderr
    assert sum(line.startswith("verified ") for line in verified.stdout.splitlines()) == len(
        PrimitiveKind
    )
