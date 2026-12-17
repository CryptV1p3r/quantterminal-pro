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
