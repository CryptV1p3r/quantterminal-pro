"""Market reference data: parsers on payloads in the documented formats, storage, the CLI."""

from __future__ import annotations

import json
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

import pyarrow.parquet as pq
import pytest

from quantterminal import DataLake, NormalizedBar
from quantterminal.cli import main
from quantterminal.market import (
    MARKET_DATA_DDL,
    MarketData,
    ReleaseSpec,
    first_releases,
    ishares_holdings_date,
    macro_events,
    parse_coingecko_markets,
    parse_fred_release_dates,
    parse_ishares_holdings,
    parse_sec_companyfacts,
    parse_sec_tickers,
)

PAYLOADS = Path(__file__).parent / "market_payloads"
DDL = Path(__file__).resolve().parents[3] / "schemas" / "duckdb" / "002_market_data.sql"
AS_OF = datetime(2026, 12, 8, tzinfo=UTC)


def test_ddl_matches_the_canonical_file() -> None:
    canonical = DDL.read_text()
    assert MARKET_DATA_DDL.strip() in canonical
    assert canonical.count("CREATE TABLE") == MARKET_DATA_DDL.count("CREATE TABLE") == 3


def test_sec_companyfacts_keeps_annual_quarterly_and_latest_filings() -> None:
    payload = json.loads((PAYLOADS / "companyfacts_sample.json").read_text())
    rows = parse_sec_companyfacts(payload, "aapl")
    by = {(r["metric"], r["fiscal_period"], r["period_end"]): r for r in rows}
    # A restated period keeps the latest filing; 8-K and 6-month facts are ignored.
    assert by[("revenue", "FY", date(2023, 9, 30))]["value"] == 383_300_000_000
    assert by[("revenue", "FY", date(2024, 9, 28))]["value"] == 391_035_000_000
    assert by[("revenue", "Q", date(2024, 3, 30))]["value"] == 90_753_000_000
    assert by[("revenue", "Q", date(2024, 9, 28))]["value"] == 94_930_000_000
    # The first concept wins a period; later concepts fill periods it lacks.
    assert by[("revenue", "FY", date(2021, 9, 25))]["value"] == 365_817_000_000
    assert by[("eps_diluted", "FY", date(2024, 9, 28))]["unit"] == "USD/shares"
    assert by[("total_assets", "Q", date(2024, 3, 30))]["value"] == 337_411_000_000
    assert by[("shares_outstanding", "FY", date(2024, 10, 18))]["value"] == 15_115_823_000
    assert {r["symbol"] for r in rows} == {"AAPL"}
    assert {r["cik"] for r in rows} == {"0000320193"}
    assert all(r["fiscal_year"] == r["period_end"].year for r in rows)


def test_sec_tickers() -> None:
    payload = {"0": {"cik_str": 320193, "ticker": "AAPL", "title": "Apple Inc."}}
    assert parse_sec_tickers(payload) == {"AAPL": "0000320193"}


def test_fred_first_releases_build_actual_and_previous() -> None:
    payload = json.loads((PAYLOADS / "fred_observations_sample.json").read_text())
    vintages = first_releases(payload)
    assert vintages == [
        (date(2026, 9, 11), date(2026, 8, 1), 322.1),
        (date(2026, 10, 15), date(2026, 9, 1), 323.0),
        (date(2026, 11, 13), date(2026, 10, 1), 323.8),
    ]
    dates = parse_fred_release_dates(
        {
            "release_dates": [
                {"release_id": 10, "release_name": "Consumer Price Index", "date": "2026-11-13"},
                {"release_id": 10, "date": "2026-12-11"},
                {"release_id": 999, "date": "2026-11-13"},
            ]
        }
    )
    events = macro_events(
        dates, [ReleaseSpec(10, "CPI", 3, "CPIAUCSL", "index")], {"CPIAUCSL": vintages}
    )
    assert [(e["event_id"], e["actual"], e["previous"]) for e in events] == [
        ("fred:10:2026-11-13", 323.8, 323.0),
        ("fred:10:2026-12-11", None, None),
    ]
    assert events[0]["ts"] == datetime(2026, 11, 13, tzinfo=UTC)
    assert events[0]["forecast"] is None


def test_ishares_holdings_keep_equities() -> None:
    rows = parse_ishares_holdings((PAYLOADS / "IVV_holdings_sample.csv").read_text(), as_of=AS_OF)
    assert [(r["symbol"], r["sector"], r["weight"], r["price"]) for r in rows] == [
        ("NVDA", "Information Technology", pytest.approx(0.071), 180.0),
        ("MSFT", "Information Technology", pytest.approx(0.063), 500.0),
        ("JPM", "Financials", pytest.approx(0.0155), 300.0),
    ]
    with pytest.raises(ValueError, match="Ticker"):
        parse_ishares_holdings("nothing here", as_of=AS_OF)
    text = (PAYLOADS / "IVV_holdings_sample.csv").read_text()
    assert ishares_holdings_date(text) == AS_OF
    assert {r["as_of"] for r in parse_ishares_holdings(text)} == {AS_OF}
    with pytest.raises(ValueError, match="as of"):
        parse_ishares_holdings("Ticker,Name\n")


def test_ishares_holdings_in_the_layout_of_late_2026() -> None:
    """A "Type" column, weights at the end as "Market Weight", "-" for rights and escrow lines."""
    text = (PAYLOADS / "IVV_latest_holdings_sample.csv").read_text()
    rows = parse_ishares_holdings(text)
    assert [(r["symbol"], r["sector"], r["weight"], r["price"]) for r in rows] == [
        ("NVDA", "Information Technology", pytest.approx(0.071), 180.0),
        ("BRK B", "Financials", pytest.approx(0.0158), 500.0),
        ("BF B", "Consumer Staples", 0.0, 30.0),
    ]
    assert rows[0]["as_of"] == datetime(2026, 12, 18, tzinfo=UTC)


def test_coingecko_markets() -> None:
    payload: list[dict[str, Any]] = [
        {
            "id": "bitcoin",
            "symbol": "btc",
            "name": "Bitcoin",
            "current_price": 97000,
            "market_cap": 1.9e12,
            "total_volume": 4.1e10,
            "price_change_percentage_24h": -1.25,
            "last_updated": "2026-12-08T10:00:00.000Z",
        },
        {
            "id": "x",
            "symbol": "x",
            "name": "No cap",
            "market_cap": None,
            "last_updated": "2026-12-08T10:00:00.000Z",
        },
        {
            "id": "other-bitcoin",
            "symbol": "BTC",
            "name": "Same ticker",
            "market_cap": 5,
            "last_updated": "2026-12-08T09:59:00.000Z",
        },
        {
            "id": "ether",
            "symbol": "eth",
            "name": "Ether",
            "market_cap": 4e11,
            "last_updated": "2026-12-08T09:59:30.000Z",
        },
    ]
    rows = parse_coingecko_markets(payload)
    # One snapshot has one time, whatever each coin's last trade was.
    stamp = datetime(2026, 12, 8, 10, tzinfo=UTC)
    assert [(r["symbol"], r["as_of"]) for r in rows] == [("BTC", stamp), ("ETH", stamp)]
    assert rows[0]["symbol"] == "BTC"
    assert rows[0]["change_pct"] == pytest.approx(-0.0125)
    assert rows[0]["as_of"] == datetime(2026, 12, 8, 10, tzinfo=UTC)


def daily(symbol: str, closes: list[float]) -> list[NormalizedBar]:
    start = int(datetime(2026, 12, 1, tzinfo=UTC).timestamp() * 1000)
    return [
        NormalizedBar(
            symbol=symbol,
            venue="nasdaq",
            asset_class="EQUITY",
            timeframe="1d",
            ts_open=start + i * 86_400_000,
            open=c,
            high=c,
            low=c,
            close=c,
            volume=1.0,
            quote_volume=c,
            trades_count=1,
        )
        for i, c in enumerate(closes)
    ]


def test_store_upserts_exports_and_fills_changes(tmp_path: Path) -> None:
    with DataLake(tmp_path / "lake.duckdb") as lake:
        data = MarketData(lake)
        rows = parse_ishares_holdings(
            (PAYLOADS / "IVV_holdings_sample.csv").read_text(), as_of=AS_OF
        )
        assert data.upsert("market_snapshot", rows) == 3
        assert data.upsert("market_snapshot", rows) == 3
        lake.ingest(daily("NVDA", [100.0, 110.0]) + daily("MSFT", [200.0, 190.0]))
        assert data.fill_changes_from_bars("sp500") == 2
        table = data.table("market_snapshot").to_pylist()
        changes = {r["symbol"]: r["change_pct"] for r in table}
        assert changes["NVDA"] == pytest.approx(0.1)
        assert changes["MSFT"] == pytest.approx(-0.05)
        assert changes["JPM"] is None
        assert data.export("market_snapshot", tmp_path / "snapshot.parquet") == 3
    assert pq.read_table(tmp_path / "snapshot.parquet").num_rows == 3


def test_cli_loads_downloaded_payloads(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    lake = tmp_path / "lake.duckdb"
    out = tmp_path / "fundamentals.parquet"
    code = main(
        [
            "market",
            str(lake),
            "fundamentals",
            "AAPL",
            "--from-file",
            str(PAYLOADS / "companyfacts_sample.json"),
            "--export",
            str(out),
        ]
    )
    assert code == 0
    summary = json.loads(capsys.readouterr().out)
    assert summary["table"] == "fundamentals"
    assert summary["rows"] == pq.read_table(out).num_rows > 5
    assert (
        main(
            ["market", str(lake), "sp500", "--from-file", str(PAYLOADS / "IVV_holdings_sample.csv")]
        )
        == 0
    )
    assert json.loads(capsys.readouterr().out)["rows"] == 3
    assert main(["market", str(lake), "fundamentals"]) == 1
    assert "at least one ticker" in capsys.readouterr().err


def test_sec_requests_need_an_identifying_user_agent(monkeypatch: pytest.MonkeyPatch) -> None:
    from quantterminal import market

    monkeypatch.delenv("QT_SEC_USER_AGENT", raising=False)
    with pytest.raises(ValueError, match="QT_SEC_USER_AGENT"):
        market.fetch_sec_companyfacts("320193")
    monkeypatch.delenv("FRED_API_KEY", raising=False)
    with pytest.raises(ValueError, match="FRED_API_KEY"):
        market.fetch_fred_release_dates(date(2026, 1, 1), date(2026, 2, 1))
