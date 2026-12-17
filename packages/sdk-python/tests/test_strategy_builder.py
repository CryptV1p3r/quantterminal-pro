"""The Python strategy helpers spell exactly the bundled sample specifications."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from quantterminal import quant
from quantterminal.strategy import (
    all_of,
    atr,
    cross_above,
    cross_below,
    gt,
    indicator,
    lag,
    lt,
    not_,
    param,
    param_range,
    percent,
    r_multiple,
    strategy,
    to_json,
)

ROOT = Path(__file__).resolve().parents[3]
SAMPLES = ROOT / "crates" / "quant-core" / "src" / "backtest" / "samples"


def sample(name: str) -> dict[str, Any]:
    loaded: dict[str, Any] = json.loads((SAMPLES / f"{name}.json").read_text())
    return loaded


def test_helpers_build_the_ema_cross_sample() -> None:
    reference = sample("ema_cross")
    built = strategy(
        "EMA Cross",
        description=str(reference["description"]),
        params={
            "fast": param_range(12, 6, 30, 2, integer=True),
            "slow": param_range(26, 20, 80, 5, integer=True),
            "stop_atr": param_range(3, 2, 4, 0.5),
        },
        constraints=[lt("fast", "slow")],
        indicators={
            "fast_ema": indicator("ema", period=param("fast")),
            "slow_ema": indicator("ema", period=param("slow")),
        },
        entry_long=cross_above("fast_ema", "slow_ema"),
        exit_long=cross_below("fast_ema", "slow_ema"),
        stop=atr(14, param("stop_atr")),
    )
    assert built == reference
    assert quant.strategy_hash(to_json(built)) == quant.strategy_hash(reference)


def test_helpers_cover_every_condition_and_distance() -> None:
    built = strategy(
        "Combo",
        indicators={"dc": indicator("donchian")},
        entry_long=all_of(gt("close", lag("dc.upper", 1)), not_(lt("close", 0))),
        target=r_multiple(2),
        stop=percent(0.02),
        position_fraction=0.5,
    )
    assert built == {
        "name": "Combo",
        "indicators": {"dc": {"id": "donchian"}},
        "entry_long": {"all": [{"gt": ["close", "dc.upper[1]"]}, {"not": {"lt": ["close", 0]}}]},
        "stop": {"percent": 0.02},
        "target": {"r_multiple": 2},
        "position_fraction": 0.5,
    }
    info = quant.strategy_info(built)
    assert len(info["strategy_hash"]) == 64
    with pytest.raises(ValueError, match="lag"):
        lag("close", -1)
