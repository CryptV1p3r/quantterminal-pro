"""The natural-language screener end to end: English to SQL to matches, checked against values
computed independently (quant-core's TA-Lib-pinned indicators, plain Python), the pre-market
session resolved in New York time, and the scan time on 2,000 symbols x 500 bars."""

from __future__ import annotations

import json
import os
import random
import statistics
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

import pyarrow as pa
import pytest

from quantterminal import DataLake, indicators, screener
from quantterminal.cli import main
from quantterminal.market import MarketData

DAY = 86_400_000
LAST_DAY = datetime(2026, 12, 8, tzinfo=UTC)


def ms(t: datetime) -> int:
    return int(t.timestamp() * 1000)


def bars_table(rows: list[dict[str, Any]]) -> pa.Table:
    table = pa.Table.from_pylist(rows)
    return table.set_column(
        table.schema.get_field_index("ts_open"),
        "ts_open",
        table.column("ts_open").cast(pa.int64()).cast(pa.timestamp("ms")),
    )


def insert_bars(lake: DataLake, rows: list[dict[str, Any]]) -> None:
    defaults = {"quote_volume": 0.0, "trades_count": 1, "funding_rate": None, "open_interest": None}
    table = bars_table([{**defaults, **r} for r in rows])
    lake.con.register("_bars", table)
    try:
        lake.con.execute(
            "INSERT INTO normalized_bars SELECT symbol, venue, asset_class, timeframe, ts_open,"
            " open, high, low, close, volume, quote_volume, trades_count, funding_rate,"
            " open_interest FROM _bars"
        )
    finally:
        lake.con.unregister("_bars")


def crypto_lake() -> tuple[DataLake, dict[str, dict[str, list[float]]]]:
    """40 daily series: crashes with a volume spike and positive funding (the matches), the
    same with negative funding, crashes without a spike, random walks, and young listings."""
    lake = DataLake()
    series: dict[str, dict[str, list[float]]] = {}
    rows = []
    for s in range(40):
        rng = random.Random(s)
        n = 12 if s >= 36 else 120
        close, volume = [], []
        price = 100.0
        for k in range(n):
            crash = s % 4 in (0, 1, 2) and k >= n - 20
            price *= 0.975 if crash else (1 + rng.gauss(0, 0.02))
            close.append(round(price, 6))
            volume.append(round(1000 + rng.random() * 500, 3))
        if s % 4 in (0, 1):
            volume[-1] *= 6
        funding = 0.0002 if s % 4 == 0 else -0.0001
        symbol = f"C{s:02d}USDT"
        series[symbol] = {"close": close, "volume": volume, "funding": [funding] * n}
        start = ms(LAST_DAY) - (n - 1) * DAY
        for k in range(n):
            c = close[k]
            rows.append(
                {
                    "symbol": symbol,
                    "venue": "binance",
                    "asset_class": "CRYPTO",
                    "timeframe": "1d",
                    "ts_open": start + k * DAY,
                    "open": c,
                    "high": c * 1.01,
                    "low": c * 0.99,
                    "close": c,
                    "volume": volume[k],
                    "funding_rate": funding,
                }
            )
    # An equity that would match must stay out of a crypto screen.
    for k in range(120):
        rows.append({**rows[k], "symbol": "EQ", "venue": "nasdaq", "asset_class": "EQUITY"})
    insert_bars(lake, rows)
    return lake, series


def test_crypto_example_matches_an_independent_evaluation() -> None:
    lake, series = crypto_lake()
    with lake:
        query = "coins with volume spike > 3x 30-day average, RSI < 30, and positive funding"
        result = screener.run(lake, query)
        expected = {}
        for symbol, s in series.items():
            n = len(s["close"])
            bars = pa.table(
                {
                    "open": s["close"],
                    "high": [c * 1.01 for c in s["close"]],
                    "low": [c * 0.99 for c in s["close"]],
                    "close": s["close"],
                    "volume": s["volume"],
                }
            )
            rsi = indicators.compute("rsi", bars, period=14)[0].values[-1].as_py()
            rel = s["volume"][-1] / statistics.fmean(s["volume"][-31:-1]) if n >= 31 else None
            if (
                rel is not None
                and rel > 3
                and rsi is not None
                and rsi < 30
                and s["funding"][-1] > 0
            ):
                expected[symbol] = (rsi, rel)
        rows = {r["symbol"]: r for r in result.table.to_pylist()}
        assert set(rows) == set(expected)
        assert len(expected) == 9  # s % 4 == 0 among the 36 full series
        for symbol, (rsi, rel) in expected.items():
            assert rows[symbol]["rsi_14"] == pytest.approx(rsi, rel=1e-9)
            assert rows[symbol]["rel_volume_30"] == pytest.approx(rel, rel=1e-12)
            assert rows[symbol]["funding_rate"] == 0.0002
        # Ordered by dollar volume, largest first.
        dollar = [r["dollar_volume"] for r in result.table.to_pylist()]
        assert dollar == sorted(dollar, reverse=True)
        assert [c["name"] for c in result.plan["columns"]][-3:] == [
            "rel_volume_30",
            "rsi_14",
            "funding_rate",
        ]
        assert result.elapsed_ms > 0


def test_a_coin_that_never_moved_is_not_oversold() -> None:
    """Without a gain or a loss RSI is the neutral 50, as TA-Lib and quant-core give it."""
    n = 60
    start = ms(LAST_DAY) - (n - 1) * DAY
    prices = {"STILLUSDT": [0.35] * n, "FALLUSDT": [100 * 0.99**k for k in range(n)]}
    with DataLake() as lake:
        insert_bars(
            lake,
            [
                {
                    "symbol": symbol,
                    "venue": "binance",
                    "asset_class": "CRYPTO",
                    "timeframe": "1d",
                    "ts_open": start + k * DAY,
                    **dict.fromkeys(("open", "high", "low", "close"), price),
                    "volume": 1000.0,
                }
                for symbol, closes in prices.items()
                for k, price in enumerate(closes)
            ],
        )
        oversold = screener.run(lake, "coins with RSI < 30").table.to_pylist()
        assert [row["symbol"] for row in oversold] == ["FALLUSDT"]
        neutral = screener.run(lake, "coins with RSI > 49").table.to_pylist()
        assert [(row["symbol"], row["rsi_14"]) for row in neutral] == [("STILLUSDT", 50.0)]


def test_small_cap_premarket_gappers() -> None:
    """Pre-market metrics use 04:00-09:30 New York time on the latest intraday date and the
    close before 16:00 on the previous weekday; market cap = close x SEC shares outstanding."""
    lake = DataLake()
    with lake:
        cases = {
            # symbol: (venue, shares, prev close, last pre-market price, pre-market volume)
            "AAA": ("nasdaq", 50e6, 20.0, 21.0, 600_000),  # +5 %, 600k, $1.0B: match
            "BBB": ("nasdaq", 50e6, 20.0, 20.2, 900_000),  # +1 %
            "CCC": ("nyse", 50e6, 20.0, 21.0, 300_000),  # too little volume
            "DDD": ("nasdaq", 250e6, 20.0, 21.0, 900_000),  # $5B: mid cap
            "EEE": ("nasdaq", 4e6, 20.0, 21.0, 900_000),  # $80M: micro cap
            "FFF": ("lse", 50e6, 20.0, 21.0, 900_000),  # not a US venue
        }
        rows: list[dict[str, Any]] = []
        prev_close = datetime(2026, 12, 7, 20, 59, tzinfo=UTC)  # 15:59 New York, Monday
        premarket = datetime(2026, 12, 8, 9, 0, tzinfo=UTC)  # 04:00 New York, Tuesday
        for symbol, (venue, _, p0, p1, volume) in cases.items():
            base = {"symbol": symbol, "venue": venue, "asset_class": "EQUITY"}
            for d, c in ((date(2026, 12, 4), p0 * 0.98), (date(2026, 12, 7), p0)):
                t = ms(datetime(d.year, d.month, d.day, tzinfo=UTC))
                rows.append(
                    {
                        **base,
                        "timeframe": "1d",
                        "ts_open": t,
                        "open": c,
                        "high": c,
                        "low": c,
                        "close": c,
                        "volume": 1e6,
                    }
                )

            def minute(t: datetime, price: float, v: float, b: dict[str, Any] = base) -> None:
                rows.append(
                    {
                        **b,
                        "timeframe": "1m",
                        "ts_open": ms(t),
                        "open": price,
                        "high": price,
                        "low": price,
                        "close": price,
                        "volume": v,
                    }
                )

            minute(prev_close, p0, 5_000)
            minute(prev_close + timedelta(minutes=31), p0 * 1.5, 5_000)  # after hours: ignored
            minute(premarket - timedelta(minutes=1), p1, 10_000_000)  # 03:59: before the session
            minute(premarket, (p0 + p1) / 2, volume / 2)
            minute(premarket + timedelta(hours=5, minutes=29), p1, volume / 2)  # 09:29
            minute(premarket + timedelta(hours=5, minutes=30), p0, 10_000_000)  # 09:30: regular
        insert_bars(lake, rows)
        MarketData(lake).upsert(
            "fundamentals",
            [
                {
                    "symbol": symbol,
                    "cik": None,
                    "metric": "shares_outstanding",
                    "fiscal_year": 2026,
                    "fiscal_period": "Q",
                    "period_end": date(2026, 9, 30),
                    "value": shares,
                    "unit": "shares",
                    "form": "10-Q",
                    "filed": date(2026, 10, 30),
                    "source": "sec",
                }
                for symbol, (_, shares, *_) in cases.items()
            ],
        )
        result = screener.run(lake, "US small-caps gapping up > 2% with pre-market volume > 500k")
        session = result.plan["sessions"][0]
        times = screener.session_times(session, ms(premarket + timedelta(hours=5, minutes=30)))
        assert times == {
            "start_ms": ms(premarket),
            "end_ms": ms(premarket + timedelta(hours=5, minutes=30)),
            "previous_close_ms": ms(prev_close + timedelta(minutes=1)),
        }
        assert result.params[2:] == [times["start_ms"], times["end_ms"], times["previous_close_ms"]]
        matched = result.table.to_pylist()
        assert [r["symbol"] for r in matched] == ["AAA"]
        assert matched[0]["premarket_change_pct"] == pytest.approx(5.0)
        assert matched[0]["premarket_volume"] == 600_000
        assert matched[0]["market_cap"] == pytest.approx(1e9)


def test_compile_errors_point_at_the_words() -> None:
    query = "coins with rsi < banana"
    with pytest.raises(screener.ScreenerError) as caught:
        screener.compile(query)
    assert query[caught.value.start : caught.value.end] == "banana"
    plan = screener.compile("stocks with rsi 14 below 30", timeframe="1h")
    assert plan["timeframe"] == "1h"
    assert plan["params"][0] == {"kind": "text", "name": "timeframe", "value": "1h"}
    assert "Filter: RSI(14) < 30." in screener.describe(plan)


def test_scan_of_2000_symbols_is_under_50_ms() -> None:
    """The documented budget: < 50 ms on a 4-core machine for 2,000 symbols x 500 daily bars
    (the budget scales with fewer cores; CI's 2-core runners get 100 ms)."""
    with DataLake() as lake:
        lake.con.execute("SELECT setseed(0.42)")
        lake.con.execute(
            """
            INSERT INTO normalized_bars
            SELECT 'S' || s, CASE WHEN s % 2 = 1 THEN 'binance' ELSE 'nasdaq' END,
                   CASE WHEN s % 2 = 1 THEN 'CRYPTO' ELSE 'EQUITY' END, '1d',
                   TIMESTAMP '2026-12-08' - INTERVAL 1 DAY * (499 - k),
                   c * 0.999, c * 1.01, c * 0.99, c, v, v * c, 10,
                   CASE WHEN s % 2 = 1 THEN f END, NULL
            FROM (
                SELECT s, k, 100 * exp(sum(r) OVER (PARTITION BY s ORDER BY k)) AS c,
                       1000 + random() * 100000 AS v, (random() - 0.4) * 0.0004 AS f
                FROM (SELECT a.range AS s, b.range AS k, (random() - 0.5) * 0.04 AS r
                      FROM range(2000) a, range(500) b)
            )
            """
        )
        assert lake.count("NormalizedBar") == 1_000_000
        query = "coins with volume spike > 3x 30-day average, RSI < 30, and positive funding"
        plan = screener.compile(query)
        screener.run(lake, plan)  # warm-up
        times = [screener.run(lake, plan).elapsed_ms for _ in range(9)]
        median = statistics.median(times)
        cores = os.cpu_count() or 1
        budget = 50.0 * max(1.0, 4 / cores)
        print(f"screener scan: median {median:.1f} ms on {cores} cores (budget {budget:.0f} ms)")
        assert median < budget


def test_cli_screen(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    lake, _ = crypto_lake()
    path = tmp_path / "lake.duckdb"
    with lake:
        lake.con.execute(f"ATTACH '{path}' AS disk")
        lake.con.execute("CREATE TABLE disk.normalized_bars AS SELECT * FROM normalized_bars")
        lake.con.execute("DETACH disk")
    query = "coins with volume spike > 3x 30-day average, RSI < 30, and positive funding"
    assert main(["screen", str(path), query, "--explain"]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["rows"] == 9
    assert {m["symbol"] for m in out["matches"]} == {f"C{s:02d}USDT" for s in range(0, 36, 4)}
    assert out["sql"].startswith("WITH g AS")
    assert main(["screen", str(path), "coins with rsi < banana"]) == 1
    assert "(at 17..23)" in capsys.readouterr().err
    # A read-only lake without the market tables screens against empty temporary ones and is
    # left unchanged.
    assert main(["screen", str(path), "US small-caps gapping up > 2%"]) == 0
    assert json.loads(capsys.readouterr().out)["rows"] == 0
    with DataLake(path, read_only=True) as stored:
        tables = {
            r[0] for r in stored.con.execute("SELECT table_name FROM duckdb_tables()").fetchall()
        }
        assert "fundamentals" not in tables
