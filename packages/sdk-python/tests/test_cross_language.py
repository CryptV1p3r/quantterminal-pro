"""Files cross language boundaries intact.

* Parquet written by the Rust core loads into the canonical DuckDB tables, and Parquet exported by
  DuckDB decodes in the Rust core (needs cargo).
* Parquet, CSV and Arrow IPC exported by the TypeScript lake load here and match the Python export
  byte for byte where the format is text, and Python's exports decode in the TypeScript lake
  (needs node and an installed pnpm workspace).

Set QT_REQUIRE_CROSS_LANGUAGE=1 to turn a missing toolchain into a failure instead of a skip (the
repo's verify script does)."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from datetime import UTC, datetime
from pathlib import Path

import pytest

from quantterminal import FORMATS, DataLake, PrimitiveKind, decode, sessions

from conftest import CONFORMANCE_DIR, REPO_ROOT, valid_rows


def _require(available: bool, what: str) -> None:
    if not available:
        if os.environ.get("QT_REQUIRE_CROSS_LANGUAGE") == "1":
            pytest.fail(f"{what} is required for the cross-language tests")
        pytest.skip(f"{what} not available")


def _cargo() -> str:
    cargo = shutil.which("cargo")
    _require(cargo is not None, "cargo")
    assert cargo is not None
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


SDK_TS = REPO_ROOT / "packages" / "sdk-ts"
SUFFIX = {"parquet": ".parquet", "csv": ".csv", "arrow": ".arrow"}


def _run_ts(*args: str, script: str = "scripts/interchange.ts") -> subprocess.CompletedProcess[str]:
    node = shutil.which("node")
    _require(node is not None, "node")
    _require((SDK_TS / "node_modules" / "@duckdb" / "node-api").exists(), "pnpm install")
    assert node is not None
    return subprocess.run(
        [node, "--experimental-transform-types", "--no-warnings", script, *args],
        cwd=SDK_TS,
        capture_output=True,
        text=True,
        timeout=300,
        check=False,
    )


def _wire_keys(kind: PrimitiveKind, rows: list[object]) -> list[str]:
    return sorted(decode(kind, row).model_dump_json() for row in rows)


def test_typescript_exports_load_in_python(tmp_path: Path) -> None:
    ts_out = tmp_path / "from_ts"
    ts_out.mkdir()
    written = _run_ts("export", str(CONFORMANCE_DIR), str(ts_out))
    assert written.returncode == 0, written.stderr
    with DataLake() as lake:
        for kind in PrimitiveKind:
            expected = sorted(r.model_dump_json() for r in valid_rows(kind))
            lake.ingest(valid_rows(kind))
            python_csv = lake.export(kind, tmp_path / f"py-{kind.table_name}.csv", format="csv")
            for fmt in FORMATS:
                source = ts_out / f"{kind.table_name}{SUFFIX[fmt]}"
                decoded = sorted(r.model_dump_json() for r in lake.read_file(kind, source))
                assert decoded == expected, f"{kind.table_name} {fmt}"
            ts_csv = (ts_out / f"{kind.table_name}.csv").read_bytes()
            assert ts_csv == python_csv.path.read_bytes(), kind.table_name


def test_python_exports_load_in_typescript(tmp_path: Path) -> None:
    with DataLake() as lake:
        for kind in PrimitiveKind:
            lake.ingest(valid_rows(kind))
            for fmt in FORMATS:
                lake.export(kind, tmp_path / f"{kind.table_name}{SUFFIX[fmt]}", format=fmt)
    read = _run_ts("read", str(tmp_path))
    assert read.returncode == 0, read.stderr
    decoded = json.loads(read.stdout)
    for kind in PrimitiveKind:
        expected = sorted(r.model_dump_json() for r in valid_rows(kind))
        for fmt in FORMATS:
            assert _wire_keys(kind, decoded[kind.type_name][fmt]) == expected, (kind, fmt)


def test_session_templates_expand_identically_in_typescript() -> None:
    """Every built-in template over all of 2026 (both daylight saving changes on three
    continents): the TypeScript SDK (Intl) and Python (zoneinfo) give the same UTC windows."""
    start = int(datetime(2026, 1, 1, tzinfo=UTC).timestamp() * 1000)
    end = int(datetime(2027, 1, 1, tzinfo=UTC).timestamp() * 1000)
    result = _run_ts(str(start), str(end), script="scripts/sessions.ts")
    assert result.returncode == 0, result.stderr
    typescript = json.loads(result.stdout)
    assert set(typescript) == {t.id for t in sessions.TEMPLATES}
    for template in sessions.TEMPLATES:
        python = template.windows(start, end)
        assert len(python) > 50
        assert typescript[template.id] == python, template.id
