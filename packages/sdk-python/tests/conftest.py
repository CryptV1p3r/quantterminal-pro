from __future__ import annotations

import json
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
