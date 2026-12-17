from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

import pytest

from quantterminal import Primitive, PrimitiveKind, decode

REPO_ROOT = Path(__file__).resolve().parents[3]
CONFORMANCE_DIR = REPO_ROOT / "schemas" / "conformance"
CANONICAL_DDL = REPO_ROOT / "schemas" / "duckdb" / "001_canonical_primitives.sql"

FIXTURE_FILES = {
    PrimitiveKind.BAR: "bars.json",
    PrimitiveKind.TICK: "ticks.json",
    PrimitiveKind.BRACKET_ORDER: "bracket_orders.json",
    PrimitiveKind.PORTFOLIO_POSITION: "portfolio_positions.json",
    PrimitiveKind.VERIFIED_SIGNAL: "verified_signals.json",
}


def load_suite(kind: PrimitiveKind) -> dict[str, Any]:
    suite: dict[str, Any] = json.loads((CONFORMANCE_DIR / FIXTURE_FILES[kind]).read_text())
    assert suite["primitive"] == kind.type_name
    return suite


def valid_rows(kind: PrimitiveKind) -> list[Primitive]:
    return [decode(kind, case["value"]) for case in load_suite(kind)["valid"]]


@pytest.fixture(params=list(PrimitiveKind), ids=lambda k: k.type_name)
def kind(request: pytest.FixtureRequest) -> PrimitiveKind:
    value: PrimitiveKind = request.param
    return value


def json_diff(actual: Any, expected: Any, path: str = "") -> list[str]:
    """Differences between JSON values (numbers within 1e-12 relative)."""
    if isinstance(expected, bool) or expected is None or isinstance(expected, str):
        return [] if actual == expected else [f"{path}: {actual!r} != {expected!r}"]
    if isinstance(expected, int | float):
        ok = isinstance(actual, int | float) and not isinstance(actual, bool)
        ok = ok and math.isclose(actual, expected, rel_tol=1e-12, abs_tol=1e-12)
        return [] if ok else [f"{path}: {actual!r} != {expected!r}"]
    if isinstance(expected, list):
        if not isinstance(actual, list) or len(actual) != len(expected):
            return [f"{path}: length differs"]
        return [
            d
            for i, (a, e) in enumerate(zip(actual, expected, strict=True))
            for d in json_diff(a, e, f"{path}[{i}]")
        ]
    assert isinstance(expected, dict)
    if not isinstance(actual, dict) or set(actual) != set(expected):
        return [f"{path}: keys {sorted(actual)} != {sorted(expected)}"]
    return [d for k in expected for d in json_diff(actual[k], expected[k], f"{path}.{k}")]


def assert_same(actual: Any, expected: Any) -> None:
    diffs = json_diff(actual, expected)
    assert not diffs, "\n".join(diffs[:20])


CANDLES = REPO_ROOT / "fixtures" / "indicators" / "candles.json"


def candle_bars(symbol: str = "BTCUSDT", venue: str = "binance") -> list[Primitive]:
    """The 3,000 one-hour candles of ``fixtures/indicators/candles.json`` as canonical bars."""
    c = json.loads(CANDLES.read_text())
    return [
        decode(
            PrimitiveKind.BAR,
            {
                "symbol": symbol,
                "venue": venue,
                "asset_class": "CRYPTO",
                "timeframe": "1h",
                "ts_open": t,
                "open": o,
                "high": h,
                "low": low,
                "close": close,
                "volume": v,
                "quote_volume": v * close,
                "trades_count": 10,
            },
        )
        for t, o, h, low, close, v in zip(
            c["ts_open"], c["open"], c["high"], c["low"], c["close"], c["volume"], strict=True
        )
    ]


@pytest.fixture(scope="session")
def candle_lake_file(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """A lake file holding the candle fixture as BTCUSDT 1h bars on binance."""
    from quantterminal import DataLake

    path = tmp_path_factory.mktemp("candle-lake") / "lake.duckdb"
    with DataLake(path) as lake:
        lake.ingest(candle_bars())
    return path


@pytest.fixture
def signing_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """A private config directory, so tests never touch the user's certificate key."""
    monkeypatch.delenv("QT_CERTIFICATE_KEY", raising=False)
    monkeypatch.delenv("QT_CERTIFICATE_KEY_FILE", raising=False)
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "config"))
    return tmp_path / "config"
