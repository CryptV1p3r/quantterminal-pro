"""The chart-to-backtest pipeline end to end: plan, snapshot, the six steps, every artifact, the
signed certificate and the generated script."""

from __future__ import annotations

import csv
import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

import pyarrow.parquet as pq
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from quantterminal import DataLake, agent, certificates, quant
from quantterminal.schema import PRIMITIVE_METADATA_KEY

REQUEST = (
    "fetch BTC 1h data -> find bullish engulfing -> build a strategy with $1,000 capital "
    "-> backtest"
)
FILES = [
    "snapshot.parquet",
    "strategy.json",
    "strategy.py",
    "backtest.json",
    "equity.csv",
    "equity.svg",
    "validation.json",
    "sensitivity.svg",
    "certificate.json",
    "pipeline.json",
]


@pytest.fixture(scope="module")
def key() -> Ed25519PrivateKey:
    return Ed25519PrivateKey.generate()


@pytest.fixture(scope="module")
def run(
    candle_lake_file: Path, tmp_path_factory: pytest.TempPathFactory, key: Ed25519PrivateKey
) -> agent.PipelineRun:
    directory = tmp_path_factory.mktemp("run") / "btc-engulfing"
    with DataLake(candle_lake_file, read_only=True) as lake:
        return agent.chart_to_backtest(
            lake, REQUEST, directory, signing_key=key, issued_at_ms=1_765_000_000_000
        )


def test_plan_decomposes_the_request() -> None:
    plan = agent.plan(REQUEST)
    assert (plan["symbol"], plan["timeframe"], plan["pattern"]) == ("BTC", "1h", "cdl_engulfing")
    assert plan["direction"] == "long"
    assert plan["capital"] == 1000
    assert plan["requested"] == [
        "extract_chart_context",
        "detect_pattern",
        "compile_strategy",
        "run_backtest",
    ]
    with pytest.raises(ValueError, match=r"\(at \d+\.\.\d+\)"):
        agent.plan("fetch BTC 1h -> dance")


def test_resolves_symbols_against_the_lake(candle_lake_file: Path) -> None:
    with DataLake(candle_lake_file, read_only=True) as lake:
        listed = agent.instruments(lake)
    assert listed == [
        {"symbol": "BTCUSDT", "venue": "binance", "asset_class": "CRYPTO", "timeframes": ["1h"]}
    ]
    resolved = agent.resolve(agent.plan(REQUEST), listed)
    assert resolved is not None
    assert resolved["symbol"] == "BTCUSDT"
    assert agent.resolve(agent.plan("fetch ETH 1h -> find hammer"), listed) is None


def test_every_step_runs_and_every_file_is_written(run: agent.PipelineRun) -> None:
    assert [s["name"] for s in run.result["steps"]] == list(agent.STEPS)
    assert list(run.files) == FILES
    assert all(p.exists() and p.stat().st_size > 0 for p in run.files.values())
    data = run.result["data"]
    assert data["bars"] == 3000
    assert data["symbol"] == "BTCUSDT"
    metrics = run.result["backtest"]["metrics"]
    assert run.result["backtest"]["equity"][0] == 1000.0
    assert metrics["trade_count"] == len(run.result["backtest"]["trades"]) > 0
    assert run.validation is not None
    assert run.passed is run.validation["passed"]


def test_snapshot_is_canonical_parquet_of_the_bars(
    run: agent.PipelineRun, candle_lake_file: Path, tmp_path: Path
) -> None:
    snapshot = run.files["snapshot.parquet"]
    table = pq.read_table(snapshot)
    assert table.num_rows == 3000
    assert table.schema.metadata[PRIMITIVE_METADATA_KEY.encode()] == b"NormalizedBar"
    with DataLake(tmp_path / "other.duckdb") as other:
        assert other.import_parquet("NormalizedBar", snapshot) == 3000
    sha = hashlib.sha256(snapshot.read_bytes()).hexdigest()
    assert run.result["data"]["snapshot_sha256"] == sha


def test_results_match_the_sdk_backtest_and_checks(run: agent.PipelineRun) -> None:
    spec = run.files["strategy.json"].read_text()
    bars = pq.read_table(run.files["snapshot.parquet"])
    config = run.result["strategy"]["config"]
    direct = quant.backtest(spec, bars, config=config)
    assert direct["strategy_hash"] == run.result["strategy"]["strategy_hash"]
    assert direct["metrics"] == run.result["backtest"]["metrics"]
    pipeline = json.loads(run.files["pipeline.json"].read_text())
    report = quant.validate(spec, bars, pipeline["validation_config"])
    assert report == run.validation


def test_equity_csv_and_charts(run: agent.PipelineRun) -> None:
    with run.files["equity.csv"].open() as handle:
        rows = list(csv.DictReader(handle))
    assert len(rows) == 3000
    assert float(rows[0]["equity"]) == 1000.0
    assert rows[0]["ts_open"].endswith("Z")
    assert all(float(r["drawdown"]) <= 0 for r in rows)
    equity_svg = run.files["equity.svg"].read_text()
    assert equity_svg.startswith("<svg")
    assert "drawdown" in equity_svg
    heat = run.files["sensitivity.svg"].read_text()
    assert heat.count("<rect x=") == 25  # 5 x 5 cells
    assert "stop_atr" in heat
    assert "target_r" in heat


def test_pipeline_manifest_hashes_every_file(run: agent.PipelineRun) -> None:
    pipeline = json.loads(run.files["pipeline.json"].read_text())
    listed = {f["name"]: f for f in pipeline["files"]}
    assert list(listed) == FILES[:-1]
    for name, entry in listed.items():
        data = run.files[name].read_bytes()
        assert entry["sha256"] == hashlib.sha256(data).hexdigest()
        assert entry["bytes"] == len(data)
    assert pipeline["verdict"]["passed"] is run.passed


def test_certificate_verifies_and_reproduces(
    run: agent.PipelineRun, key: Ed25519PrivateKey
) -> None:
    trusted = [certificates.public_key_text(key)]
    checked = certificates.verify_run(run.directory, trusted_keys=trusted, reproduce=True)
    assert checked.checks == [
        "signature",
        "snapshot_sha256",
        "report_sha256",
        "strategy_hash",
        "reproduced",
    ]
    payload = checked.payload
    assert payload["issued_at"] == 1_765_000_000_000
    assert payload["request"] == REQUEST
    assert payload["strategy"]["initial_equity"] == 1000
    assert payload["passed"] is run.passed
    assert set(payload["checks"]) == set(quant.CHECK_NAMES)
    report_text = run.files["validation.json"].read_text()
    assert payload["report_sha256"] == hashlib.sha256(report_text.encode()).hexdigest()


def _tampered(run: agent.PipelineRun, tmp_path: Path) -> Path:
    copy = tmp_path / "copy"
    shutil.copytree(run.directory, copy)
    return copy


def test_tampering_is_detected(run: agent.PipelineRun, tmp_path: Path) -> None:
    copy = _tampered(run, tmp_path)
    report = json.loads((copy / "validation.json").read_text())
    report["passed"] = True
    (copy / "validation.json").write_text(json.dumps(report))
    with pytest.raises(certificates.CertificateError, match=r"validation\.json"):
        certificates.verify_run(copy)

    copy = _tampered(run, tmp_path / "b")
    cert = json.loads((copy / "certificate.json").read_text())
    payload = json.loads(cert["payload"])
    payload["passed"] = True
    cert["payload"] = json.dumps(payload, separators=(",", ":"))
    (copy / "certificate.json").write_text(json.dumps(cert))
    with pytest.raises(certificates.CertificateError, match="signature"):
        certificates.verify_run(copy)

    copy = _tampered(run, tmp_path / "c")
    table = pq.read_table(copy / "snapshot.parquet").slice(1)
    pq.write_table(table, copy / "snapshot.parquet")
    with pytest.raises(certificates.CertificateError, match="snapshot"):
        certificates.verify_run(copy)

    with pytest.raises(certificates.CertificateError, match="trusted"):
        certificates.verify_run(
            run.directory,
            trusted_keys=[certificates.public_key_text(Ed25519PrivateKey.generate())],
        )


def test_generated_script_reruns_the_certified_run(run: agent.PipelineRun) -> None:
    done = subprocess.run(
        [sys.executable, "strategy.py"],
        cwd=run.directory,
        capture_output=True,
        text=True,
        check=False,
    )
    assert done.returncode == (0 if run.passed else 1), done.stderr
    summary: dict[str, Any] = json.loads(done.stdout)
    assert summary["strategy_hash"] == run.result["strategy"]["strategy_hash"]
    assert summary["metrics"] == run.result["backtest"]["metrics"]
    assert summary["passed"] is run.passed
    assert done.stderr == ""


def test_generated_script_type_checks(run: agent.PipelineRun) -> None:
    done = subprocess.run(
        [sys.executable, "-m", "mypy", "--strict", "--no-incremental", "strategy.py"],
        cwd=run.directory,
        capture_output=True,
        text=True,
        check=False,
    )
    assert done.returncode == 0, done.stdout


def test_overrides_costs_and_skipped_checks(
    candle_lake_file: Path, tmp_path: Path, signing_env: Path
) -> None:
    with DataLake(candle_lake_file, read_only=True) as lake:
        quick = agent.chart_to_backtest(
            lake,
            "fetch BTC 1h data, find hammer, short, stop 2 atr, target 3r, capital 5000",
            tmp_path / "quick",
            costs={"fee_rate": 0.001},
            skip_checks=True,
        )
    assert quick.validation is None
    assert quick.certificate is None
    assert quick.passed is None
    assert "certificate.json" not in quick.files
    plan = quick.result["plan"]
    assert (plan["direction"], plan["stop_atr"], plan["target_r"]) == ("short", 2, 3)
    assert quick.result["strategy"]["config"]["costs"]["fee_rate"] == 0.001
    assert quick.result["steps"][4]["summary"] == "skipped"
    assert not signing_env.exists()  # no key was needed, so none was created


def test_missing_data_is_reported(candle_lake_file: Path, tmp_path: Path) -> None:
    with DataLake(candle_lake_file, read_only=True) as lake:
        with pytest.raises(LookupError, match="no instrument in the lake matches 'ETH'"):
            agent.chart_to_backtest(lake, "fetch ETH 1h -> find hammer", tmp_path / "a")
        with pytest.raises(LookupError, match="no 4h bars"):
            agent.chart_to_backtest(lake, "fetch BTC 4h -> find hammer", tmp_path / "b")
