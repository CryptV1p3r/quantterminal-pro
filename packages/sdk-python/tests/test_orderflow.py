"""Order flow through PyO3 against the independent reference fixtures, and the order flow store:
book updates and footprint cells in the lake, computations over stored ticks."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from quantterminal import DataLake, NormalizedTick
from quantterminal.orderflow import (
    ORDERFLOW_DDL,
    OrderFlow,
    absorption,
    book_snapshots,
    classify_trades,
    defaults,
    delta_bars,
    footprint,
    icebergs,
    prevailing_quotes,
    trade_profile,
)

from conftest import assert_same

REPO = Path(__file__).resolve().parents[3]
FIXTURES = REPO / "fixtures" / "orderflow"
TAPE: dict[str, Any] = json.loads((FIXTURES / "tape.json").read_text())
EXPECTED: dict[str, Any] = json.loads((FIXTURES / "expected.json").read_text())
TICK = TAPE["tick_size"]


def test_ddl_matches_the_canonical_file() -> None:
    canonical = (REPO / "schemas" / "duckdb" / "003_orderflow.sql").read_text()
    assert ORDERFLOW_DDL.strip() in canonical
    assert canonical.count("CREATE TABLE") == ORDERFLOW_DDL.count("CREATE TABLE") == 2


def test_quotes_and_classification_match_the_reference() -> None:
    trades, book = TAPE["trades"], TAPE["book"]
    quotes = prevailing_quotes(book, TICK, trades["ts_ms"])
    assert_same(quotes, EXPECTED["prevailing_quotes"])
    nan = float("nan")
    bid = [nan if b is None else b for b in quotes["bid"]]
    ask = [nan if a is None else a for a in quotes["ask"]]
    assert_same(classify_trades(trades["price"], bid, ask), EXPECTED["classify"])
    tick_only = classify_trades([1.0, 1.0, 1.5, 1.5, 1.25])
    assert tick_only == {"side": [0, 0, 1, 1, -1], "rule": ["none", "none", "tick", "tick", "tick"]}
    with pytest.raises(ValueError, match="both"):
        classify_trades([1.0], bid=[0.5])


def test_footprints_profiles_and_delta_bars_match_the_reference() -> None:
    trades = TAPE["trades"]
    for case in EXPECTED["footprint"]:
        assert_same(footprint(trades, TICK, case["config"]), case["result"])
    for case in EXPECTED["trade_profile"]:
        assert_same(
            trade_profile(trades, TICK, case["row_ticks"], case["value_area"]), case["result"]
        )
    for case in EXPECTED["delta_bars"]:
        assert_same(delta_bars(trades, case["timeframe_ms"], case["reset_ms"]), case["result"])


def test_book_and_dom_events_match_the_reference() -> None:
    trades, book = TAPE["trades"], TAPE["book"]
    snaps = EXPECTED["book_snapshots"]
    assert_same(book_snapshots(book, TICK, snaps["at_ms"], snaps["depth"]), snaps["result"])
    for case in EXPECTED["icebergs"]:
        assert_same(icebergs(book, trades, TICK, case["config"]), case["result"])
    for case in EXPECTED["absorption"]:
        assert_same(absorption(trades, TICK, case["config"]), case["result"])


def test_defaults_and_bad_settings() -> None:
    d = defaults()
    assert d["footprint"]["imbalance"] == "diagonal"
    assert d["footprint"]["imbalance_ratio"] == 3.0
    assert d["dom"]["absorption_volume"] is None
    assert d["session"]["bands"] == [1.0, 2.0, 3.0]
    trades = TAPE["trades"]
    with pytest.raises(ValueError, match="unknown field"):
        footprint(trades, TICK, {"ratio": 2})
    with pytest.raises(ValueError, match="stacked_rows"):
        footprint(trades, TICK, {"stacked_rows": 1})
    with pytest.raises(ValueError, match="missing side"):
        footprint({k: v for k, v in trades.items() if k != "side"}, TICK)
    with pytest.raises(ValueError, match="must not decrease"):
        footprint({**trades, "ts_ms": list(reversed(trades["ts_ms"]))}, TICK)


def _stored_lake() -> tuple[DataLake, OrderFlow]:
    lake = DataLake()
    trades, book = TAPE["trades"], TAPE["book"]
    lake.ingest(
        NormalizedTick(
            symbol="BTC-USDT",
            venue="binance",
            ts_ns=int(t) * 1_000_000,
            price=p,
            size=s,
            aggressor_side="BUY" if side > 0 else "SELL",
            trade_id=f"{i:06d}",
        )
        for i, (t, p, s, side) in enumerate(
            zip(trades["ts_ms"], trades["price"], trades["size"], trades["side"], strict=True)
        )
    )
    flow = OrderFlow(lake)
    rows = [
        {
            "symbol": "BTC-USDT",
            "venue": "binance",
            "ts_ns": int(t) * 1_000_000,
            "seq": i,
            "side": "BID" if side > 0 else "ASK",
            "price": price,
            "size": size,
            "snapshot": snapshot == 1,
        }
        for i, (t, side, price, size, snapshot) in enumerate(
            zip(
                book["ts_ms"],
                book["side"],
                book["price"],
                book["size"],
                book["snapshot"],
                strict=True,
            )
        )
    ]
    table = pa.Table.from_pylist(rows)
    table = table.set_column(
        table.schema.get_field_index("ts_ns"),
        "ts_ns",
        table.column("ts_ns").cast(pa.int64()).cast(pa.timestamp("ns")),
    )
    assert flow.ingest_book(table) == len(rows)
    return lake, flow


def test_store_reads_back_what_the_core_needs(tmp_path: Path) -> None:
    lake, flow = _stored_lake()
    with lake:
        trades = flow.trades("BTC-USDT", "binance")
        assert trades.column("ts_ms").to_pylist() == [float(t) for t in TAPE["trades"]["ts_ms"]]
        assert trades.column("side").to_pylist() == [float(s) for s in TAPE["trades"]["side"]]
        book = flow.book("BTC-USDT", "binance")
        assert book.column("snapshot").to_pylist() == [float(s) for s in TAPE["book"]["snapshot"]]
        # Computations over the stored data equal the reference.
        assert_same(
            flow.footprint("BTC-USDT", "binance", TICK, config=EXPECTED["footprint"][0]["config"]),
            EXPECTED["footprint"][0]["result"],
        )
        events = flow.dom_events(
            "BTC-USDT", "binance", TICK, config=EXPECTED["icebergs"][0]["config"]
        )
        assert_same(events["icebergs"], EXPECTED["icebergs"][0]["result"])
        assert_same(events["absorption"], EXPECTED["absorption"][0]["result"])
        # A time window keeps start <= t < end.
        start = TAPE["trades"]["ts_ms"][100]
        end = TAPE["trades"]["ts_ms"][200]
        window = flow.trades("BTC-USDT", "binance", int(start), int(end))
        assert all(start <= t < end for t in window.column("ts_ms").to_pylist())

        cells = flow.materialize_footprint("BTC-USDT", "binance", "1m", TICK)
        reference = EXPECTED["footprint"][0]["result"]["bars"]
        nonzero = sum(
            1 for bar in reference for b, a in zip(bar["bid"], bar["ask"], strict=True) if b or a
        )
        assert cells == nonzero
        # Recomputing replaces rather than duplicates.
        assert flow.materialize_footprint("BTC-USDT", "binance", "1m", TICK) == cells
        stored = flow.table("footprint_cells")
        assert stored.num_rows == cells
        assert sum(stored.column("bid_volume").to_pylist()) == sum(
            b["sell_volume"] for b in reference
        )
        assert sum(stored.column("ask_volume").to_pylist()) == sum(
            b["buy_volume"] for b in reference
        )
        path = tmp_path / "cells.parquet"
        assert flow.export("footprint_cells", path) == cells
        assert pq.read_table(path).schema.names == stored.schema.names
        assert flow.export("book_updates", tmp_path / "book.parquet") == len(TAPE["book"]["ts_ms"])
        with pytest.raises(ValueError, match="fixed duration"):
            flow.materialize_footprint("BTC-USDT", "binance", "1M", TICK)


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ({"side": "MID"}, "side"),
        ({"venue": "Binance"}, "venue"),
        ({"symbol": "BTC USDT"}, "symbol"),
        ({"size": -1.0}, "size"),
        ({"price": float("inf")}, "price"),
    ],
)
def test_book_ingest_refuses_the_whole_batch(change: dict[str, Any], message: str) -> None:
    with DataLake() as lake:
        flow = OrderFlow(lake)
        good = {
            "symbol": "ES",
            "venue": "cme",
            "ts_ns": 1_796_713_200_000_000_000,
            "seq": 0,
            "side": "BID",
            "price": 6000.25,
            "size": 3.0,
            "snapshot": True,
        }
        with pytest.raises(ValueError, match=message):
            flow.ingest_book([good, {**good, "seq": 1, **change}])
        assert flow.table("book_updates").num_rows == 0
        assert flow.ingest_book([good]) == 1
        assert flow.ingest_book([]) == 0
