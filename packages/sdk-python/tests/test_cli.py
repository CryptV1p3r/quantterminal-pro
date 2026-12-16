"""``quantterminal export`` / ``quantterminal import``."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

from quantterminal import DataLake, PrimitiveKind
from quantterminal.cli import _time_ms, main

from conftest import valid_rows


def _run(capsys: pytest.CaptureFixture[str], *argv: str) -> tuple[int, dict[str, Any] | None, str]:
    code = main(list(argv))
    captured = capsys.readouterr()
    summary = json.loads(captured.out) if captured.out else None
    return code, summary, captured.err


@pytest.fixture
def lake_file(tmp_path: Path) -> Path:
    path = tmp_path / "lake.duckdb"
    with DataLake(path) as lake:
        for kind in PrimitiveKind:
            lake.ingest(valid_rows(kind))
    return path


def test_export_then_import(
    lake_file: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    out = tmp_path / "aapl.csv"
    code, summary, _ = _run(
        capsys,
        "export",
        str(lake_file),
        "normalized_bars",
        str(out),
        "--format",
        "csv",
        "--symbol",
        "AAPL",
        "--symbol",
        "CLK0",
        "--start",
        "2024-12-09",
        "--end",
        "2024-12-10T00:00:00Z",
    )
    assert code == 0
    assert summary == {
        "command": "export",
        "kind": "normalized_bars",
        "format": "csv",
        "rows": 1,
        "path": str(out),
        "files": [str(out)],
    }
    target = tmp_path / "copy.duckdb"
    code, summary, _ = _run(capsys, "import", str(target), "NormalizedBar", str(out))
    assert (code, summary) == (
        0,
        {"command": "import", "kind": "normalized_bars", "rows": 1, "source": str(out)},
    )
    with DataLake(target, read_only=True) as lake:
        assert [row.model_dump()["symbol"] for row in lake.fetch("normalized_bars")] == ["AAPL"]


def test_partitioned_arrow_export(
    lake_file: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    out = tmp_path / "orders"
    code, summary, _ = _run(
        capsys,
        "export",
        str(lake_file),
        "bracket_orders",
        str(out),
        "--format",
        "arrow",
        "--partition-by",
        "venue, date",
        "--where",
        "qty > 0",
    )
    assert code == 0
    assert summary is not None
    assert summary["rows"] == 5
    assert all(Path(f).suffix == ".arrow" for f in summary["files"])
    code, summary, _ = _run(
        capsys, "import", str(tmp_path / "copy.duckdb"), "bracket_orders", str(out), "--no-validate"
    )
    assert (code, summary and summary["rows"]) == (0, 5)


def test_errors_exit_with_status_1(
    lake_file: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    out = tmp_path / "bars.parquet"
    assert _run(capsys, "export", str(lake_file), "normalized_bars", str(out))[0] == 0
    code, summary, err = _run(capsys, "export", str(lake_file), "normalized_bars", str(out))
    assert (code, summary) == (1, None)
    assert "already exists" in err
    bad = tmp_path / "bad.csv"
    bad.write_text("symbol,venue\nAAPL,nasdaq\n")
    code, _, err = _run(capsys, "import", str(tmp_path / "x.duckdb"), "normalized_bars", str(bad))
    assert code == 1
    assert "missing NormalizedBar columns" in err
    code, _, err = _run(
        capsys, "export", str(tmp_path / "missing.duckdb"), "normalized_bars", str(out)
    )
    assert code == 1
    assert err.startswith("quantterminal export: ")


@pytest.mark.parametrize(
    "argv",
    [
        ["export", "lake.duckdb", "candles", "out.parquet"],
        ["export", "lake.duckdb", "normalized_bars", "out.x", "--format", "json"],
        ["export", "lake.duckdb", "normalized_bars", "out.x", "--start", "yesterday"],
        ["import", "lake.duckdb", "normalized_bars", "in.csv", "--on-conflict", "merge"],
    ],
)
def test_usage_errors_exit_with_status_2(argv: list[str]) -> None:
    with pytest.raises(SystemExit) as exit_info:
        main(argv)
    assert exit_info.value.code == 2


def test_time_arguments() -> None:
    assert _time_ms("1733702400000") == 1_733_702_400_000
    assert _time_ms("2024-12-09") == 1_733_702_400_000
    assert _time_ms("2024-12-09T01:00:00+01:00") == 1_733_702_400_000
    assert _time_ms("2024-12-09T00:00:00.250Z") == 1_733_702_400_250
    assert _time_ms("1969-12-31T23:59:59.999Z") == -1


def test_module_entry_point(lake_file: Path, tmp_path: Path) -> None:
    out = tmp_path / "signals.parquet"
    done = subprocess.run(
        [
            sys.executable,
            "-m",
            "quantterminal.cli",
            "export",
            str(lake_file),
            "VerifiedSignal",
            str(out),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert done.returncode == 0, done.stderr
    assert json.loads(done.stdout)["rows"] == 2


def test_agent_writes_a_run_that_verify_accepts(
    capsys: pytest.CaptureFixture[str],
    candle_lake_file: Path,
    tmp_path: Path,
    signing_env: Path,
) -> None:
    out = tmp_path / "run"
    code, summary, err = _run(
        capsys,
        "agent",
        str(candle_lake_file),
        "fetch BTC 1h data -> find bullish engulfing -> build a strategy with $1,000 capital",
        "--out",
        str(out),
    )
    assert code == 0, err
    assert summary is not None
    assert summary["bars"] == 3000
    assert "certificate.json" in summary["files"]
    certificate = json.loads((out / "certificate.json").read_text())

    code, checked, err = _run(
        capsys, "verify", str(out), "--trusted-key", certificate["public_key"], "--reproduce"
    )
    assert code == 0, err
    assert checked is not None
    assert checked["checks"] == [
        "signature",
        "snapshot_sha256",
        "report_sha256",
        "strategy_hash",
        "reproduced",
    ]
    assert checked["key_id"] == summary["key_id"]

    # A changed report, or a signer nobody trusts, fails with status 1.
    (out / "validation.json").write_text((out / "validation.json").read_text() + " ")
    code, _, err = _run(capsys, "verify", str(out))
    assert code == 1
    assert "validation.json is not the certified report" in err
    code, _, err = _run(capsys, "verify", str(out), "--trusted-key", "AAAA")
    assert code == 1
    assert "not a trusted key" in err

    code, _, err = _run(
        capsys,
        "agent",
        str(candle_lake_file),
        "fetch SOL 1h -> find hammer",
        "--out",
        str(tmp_path / "x"),
    )
    assert code == 1
    assert "no instrument in the lake matches 'SOL'" in err
