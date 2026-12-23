"""Market reference data: index and crypto snapshots, company fundamentals, macro calendar.

These tables sit beside the five canonical primitives in the same DuckDB lake (DDL:
``schemas/duckdb/002_market_data.sql``) and feed the workstation's market heatmaps, the
fundamentals panel and the macro economic calendar. Each provider is a pure parser of a public
document plus a thin fetcher, so tests run on recorded payloads and users can load files they
downloaded themselves::

    from quantterminal import DataLake
    from quantterminal.market import MarketData, fetch_sec_companyfacts, parse_sec_companyfacts

    with DataLake("lake.duckdb") as lake:
        market = MarketData(lake)
        facts = fetch_sec_companyfacts("0000320193")  # needs QT_SEC_USER_AGENT
        market.upsert("fundamentals", parse_sec_companyfacts(facts, "AAPL"))
        market.export("fundamentals", "fundamentals.parquet")

Sources:

* **SEC EDGAR** ``companyfacts`` (XBRL facts of every 10-K and 10-Q) and ``company_tickers``.
  The SEC asks for a User-Agent that identifies the caller: set ``QT_SEC_USER_AGENT``.
* **FRED** release calendar and first-release values (ALFRED vintages); needs ``FRED_API_KEY``.
* **iShares** IVV holdings CSV for S&P 500 constituents, sectors and weights.
* **CoinGecko** ``/coins/markets`` for the crypto heatmap.
"""

from __future__ import annotations

import csv
import io
import json
import os
import re
import urllib.parse
import urllib.request
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

import pyarrow as pa
import pyarrow.parquet as pq

if TYPE_CHECKING:
    from .lake import DataLake

__all__ = [
    "MARKET_DATA_DDL",
    "MARKET_SCHEMAS",
    "SEC_METRICS",
    "MarketData",
    "MarketTable",
    "ReleaseSpec",
    "fetch_coingecko_markets",
    "fetch_fred_release_dates",
    "fetch_fred_vintages",
    "fetch_ishares_holdings",
    "fetch_sec_companyfacts",
    "fetch_sec_tickers",
    "first_releases",
    "ishares_holdings_date",
    "macro_events",
    "parse_coingecko_markets",
    "parse_fred_release_dates",
    "parse_ishares_holdings",
    "parse_sec_companyfacts",
    "parse_sec_tickers",
]

MarketTable = Literal["market_snapshot", "fundamentals", "macro_events"]

MARKET_DATA_DDL = """\
CREATE TABLE IF NOT EXISTS market_snapshot (
    universe   VARCHAR      NOT NULL,
    symbol     VARCHAR      NOT NULL,
    name       VARCHAR      NOT NULL,
    sector     VARCHAR      NOT NULL,
    industry   VARCHAR,
    weight     DOUBLE       NOT NULL CHECK (weight >= 0),
    price      DOUBLE,
    change_pct DOUBLE,
    volume     DOUBLE,
    as_of      TIMESTAMP_MS NOT NULL,
    source     VARCHAR      NOT NULL,
    PRIMARY KEY (universe, symbol, as_of)
);

CREATE TABLE IF NOT EXISTS fundamentals (
    symbol        VARCHAR NOT NULL,
    cik           VARCHAR,
    metric        VARCHAR NOT NULL,
    fiscal_year   INTEGER NOT NULL,
    fiscal_period VARCHAR NOT NULL CHECK (fiscal_period IN ('FY', 'Q')),
    period_end    DATE    NOT NULL,
    value         DOUBLE  NOT NULL,
    unit          VARCHAR NOT NULL,
    form          VARCHAR,
    filed         DATE,
    source        VARCHAR NOT NULL,
    PRIMARY KEY (symbol, metric, fiscal_period, period_end)
);

CREATE TABLE IF NOT EXISTS macro_events (
    event_id   VARCHAR      NOT NULL PRIMARY KEY,
    ts         TIMESTAMP_MS NOT NULL,
    country    VARCHAR      NOT NULL,
    name       VARCHAR      NOT NULL,
    importance TINYINT      NOT NULL CHECK (importance BETWEEN 1 AND 3),
    actual     DOUBLE,
    forecast   DOUBLE,
    previous   DOUBLE,
    unit       VARCHAR,
    source     VARCHAR      NOT NULL
);
"""

MARKET_SCHEMAS: dict[MarketTable, pa.Schema] = {
    "market_snapshot": pa.schema(
        [
            pa.field("universe", pa.string(), nullable=False),
            pa.field("symbol", pa.string(), nullable=False),
            pa.field("name", pa.string(), nullable=False),
            pa.field("sector", pa.string(), nullable=False),
            pa.field("industry", pa.string()),
            pa.field("weight", pa.float64(), nullable=False),
            pa.field("price", pa.float64()),
            pa.field("change_pct", pa.float64()),
            pa.field("volume", pa.float64()),
            pa.field("as_of", pa.timestamp("ms", tz="UTC"), nullable=False),
            pa.field("source", pa.string(), nullable=False),
        ]
    ),
    "fundamentals": pa.schema(
        [
            pa.field("symbol", pa.string(), nullable=False),
            pa.field("cik", pa.string()),
            pa.field("metric", pa.string(), nullable=False),
            pa.field("fiscal_year", pa.int32(), nullable=False),
            pa.field("fiscal_period", pa.string(), nullable=False),
            pa.field("period_end", pa.date32(), nullable=False),
            pa.field("value", pa.float64(), nullable=False),
            pa.field("unit", pa.string(), nullable=False),
            pa.field("form", pa.string()),
            pa.field("filed", pa.date32()),
            pa.field("source", pa.string(), nullable=False),
        ]
    ),
    "macro_events": pa.schema(
        [
            pa.field("event_id", pa.string(), nullable=False),
            pa.field("ts", pa.timestamp("ms", tz="UTC"), nullable=False),
            pa.field("country", pa.string(), nullable=False),
            pa.field("name", pa.string(), nullable=False),
            pa.field("importance", pa.int8(), nullable=False),
            pa.field("actual", pa.float64()),
            pa.field("forecast", pa.float64()),
            pa.field("previous", pa.float64()),
            pa.field("unit", pa.string()),
            pa.field("source", pa.string(), nullable=False),
        ]
    ),
}

_KEYS: dict[MarketTable, tuple[str, ...]] = {
    "market_snapshot": ("universe", "symbol", "as_of"),
    "fundamentals": ("symbol", "metric", "fiscal_period", "period_end"),
    "macro_events": ("event_id",),
}

Row = dict[str, Any]


# -- SEC EDGAR -------------------------------------------------------------------------------------

SEC_METRICS: dict[str, tuple[tuple[str, str], ...]] = {
    "revenue": (
        ("us-gaap", "Revenues"),
        ("us-gaap", "RevenueFromContractWithCustomerExcludingAssessedTax"),
        ("us-gaap", "SalesRevenueNet"),
    ),
    "gross_profit": (("us-gaap", "GrossProfit"),),
    "operating_income": (("us-gaap", "OperatingIncomeLoss"),),
    "net_income": (("us-gaap", "NetIncomeLoss"),),
    "eps_diluted": (("us-gaap", "EarningsPerShareDiluted"),),
    "total_assets": (("us-gaap", "Assets"),),
    "total_liabilities": (("us-gaap", "Liabilities"),),
    "equity": (("us-gaap", "StockholdersEquity"),),
    "cash": (("us-gaap", "CashAndCashEquivalentsAtCarryingValue"),),
    "long_term_debt": (("us-gaap", "LongTermDebtNoncurrent"), ("us-gaap", "LongTermDebt")),
    "operating_cash_flow": (("us-gaap", "NetCashProvidedByUsedInOperatingActivities"),),
    "capex": (("us-gaap", "PaymentsToAcquirePropertyPlantAndEquipment"),),
    "shares_outstanding": (("dei", "EntityCommonStockSharesOutstanding"),),
}
"""Canonical metric name -> XBRL concepts, first match per period wins."""

_ANNUAL_DAYS = range(350, 381)
_QUARTER_DAYS = range(80, 101)


def _date(text: str) -> date:
    return date.fromisoformat(text)


def parse_sec_tickers(payload: Mapping[str, Any]) -> dict[str, str]:
    """``company_tickers.json`` as ticker -> ten-digit CIK."""
    out: dict[str, str] = {}
    for entry in payload.values():
        out[str(entry["ticker"]).upper()] = f"{int(entry['cik_str']):010d}"
    return out


def parse_sec_companyfacts(payload: Mapping[str, Any], symbol: str) -> list[Row]:
    """Fundamentals rows from an EDGAR ``companyfacts`` document.

    Keeps facts reported in 10-K (annual, ``FY``) and 10-Q (quarterly, ``Q``) filings: flows
    whose duration is a year or a quarter, and balance-sheet instants. A period reported again
    in a later filing keeps the latest filing's value (restatements win). ``fiscal_year`` is the
    calendar year in which the period ends.
    """
    cik = f"{int(payload['cik']):010d}"
    facts = payload.get("facts", {})
    rows: dict[tuple[str, str, date], Row] = {}
    for metric, concepts in SEC_METRICS.items():
        claimed: set[tuple[str, date]] = set()
        for taxonomy, concept in concepts:
            units = facts.get(taxonomy, {}).get(concept, {}).get("units", {})
            found: dict[tuple[str, date], Row] = {}
            for unit, entries in units.items():
                for fact in entries:
                    form = str(fact.get("form", ""))
                    if form not in ("10-K", "10-Q", "10-K/A", "10-Q/A"):
                        continue
                    end = _date(fact["end"])
                    if "start" in fact:
                        days = (end - _date(fact["start"])).days
                        period = (
                            "FY" if days in _ANNUAL_DAYS else "Q" if days in _QUARTER_DAYS else None
                        )
                    else:
                        period = "FY" if form.startswith("10-K") else "Q"
                    if period is None or (period, end) in claimed:
                        continue
                    filed = _date(fact["filed"]) if "filed" in fact else None
                    previous = found.get((period, end))
                    if previous is not None and (previous["filed"] or date.min) > (
                        filed or date.min
                    ):
                        continue
                    found[(period, end)] = {
                        "symbol": symbol.upper(),
                        "cik": cik,
                        "metric": metric,
                        "fiscal_year": end.year,
                        "fiscal_period": period,
                        "period_end": end,
                        "value": float(fact["val"]),
                        "unit": unit,
                        "form": form,
                        "filed": filed,
                        "source": "sec-edgar",
                    }
            for (period, end), row in found.items():
                claimed.add((period, end))
                rows[(metric, period, end)] = row
    return sorted(rows.values(), key=lambda r: (r["metric"], r["fiscal_period"], r["period_end"]))


# -- FRED ------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class ReleaseSpec:
    """A FRED release on the calendar, with the series whose value it headlines."""

    release_id: int
    name: str
    importance: int
    series_id: str | None = None
    unit: str | None = None
    country: str = "US"


def parse_fred_release_dates(payload: Mapping[str, Any]) -> list[tuple[int, date]]:
    """``fred/releases/dates`` as ``(release_id, date)`` pairs."""
    return [(int(d["release_id"]), _date(d["date"])) for d in payload.get("release_dates", [])]


def first_releases(payload: Mapping[str, Any]) -> list[tuple[date, date, float]]:
    """First-published values from ``fred/series/observations`` with every vintage requested
    (``realtime_start=1776-07-04&realtime_end=9999-12-31``): ``(published, period, value)``
    for each observation period, oldest period first. Missing values (``"."``) are skipped."""
    first: dict[date, tuple[date, float]] = {}
    for obs in payload.get("observations", []):
        if obs.get("value") in (None, "."):
            continue
        period = _date(obs["date"])
        published = _date(obs["realtime_start"])
        known = first.get(period)
        if known is None or published < known[0]:
            first[period] = (published, float(obs["value"]))
    return [(pub, period, value) for period, (pub, value) in sorted(first.items())]


def macro_events(
    dates: Iterable[tuple[int, date]],
    releases: Sequence[ReleaseSpec],
    vintages: Mapping[str, Sequence[tuple[date, date, float]]] | None = None,
) -> list[Row]:
    """Calendar rows for the releases in ``releases``. Where the headline series' vintages are
    given, a past release carries the value it published (``actual``) and the value first
    published for the period before (``previous``). Times are the release date at 00:00 UTC:
    FRED publishes dates, not times. FRED has no consensus forecasts, so ``forecast`` is null."""
    by_id = {r.release_id: r for r in releases}
    rows: list[Row] = []
    for release_id, day in dates:
        spec = by_id.get(release_id)
        if spec is None:
            continue
        actual = previous = None
        history = (vintages or {}).get(spec.series_id or "", [])
        for i, (published, _period, value) in enumerate(history):
            if published == day:
                actual = value
                previous = history[i - 1][2] if i > 0 else None
        rows.append(
            {
                "event_id": f"fred:{release_id}:{day.isoformat()}",
                "ts": datetime(day.year, day.month, day.day, tzinfo=UTC),
                "country": spec.country,
                "name": spec.name,
                "importance": spec.importance,
                "actual": actual,
                "forecast": None,
                "previous": previous,
                "unit": spec.unit,
                "source": "fred",
            }
        )
    return rows


# -- iShares and CoinGecko -------------------------------------------------------------------------


def _number(text: str) -> float | None:
    cleaned = text.replace(",", "").replace("%", "").strip()
    if cleaned in ("", "-", "--"):
        return None
    return float(cleaned)


_MONTHS = ("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec")
_HOLDINGS_DATE = re.compile(r'^Fund Holdings as of,"?([A-Za-z]{3})[a-z]* (\d{1,2}), (\d{4})', re.M)


def ishares_holdings_date(text: str) -> datetime | None:
    """The ``Fund Holdings as of,"Dec 08, 2026"`` date of an iShares holdings file, UTC."""
    match = _HOLDINGS_DATE.search(text)
    if match is None or match.group(1).lower() not in _MONTHS:
        return None
    month = _MONTHS.index(match.group(1).lower()) + 1
    return datetime(int(match.group(3)), month, int(match.group(2)), tzinfo=UTC)


#: Names of the weight column; the S&P 500 fund's file says "Market Weight" since late 2026.
_WEIGHT_COLUMNS = ("Weight (%)", "Market Weight")


def parse_ishares_holdings(
    text: str, *, universe: str = "sp500", as_of: datetime | None = None
) -> list[Row]:
    """Equity holdings of an iShares fund CSV (for IVV: the S&P 500 with sectors and weights).
    The file starts with fund details and ends with disclaimers; only the holdings table is read.
    The snapshot time is the file's "Fund Holdings as of" date unless ``as_of`` is given."""
    lines = text.splitlines()
    start = next((i for i, line in enumerate(lines) if line.startswith("Ticker,")), None)
    if start is None:
        raise ValueError("not an iShares holdings file: no 'Ticker,' header")
    if as_of is None:
        as_of = ishares_holdings_date(text)
        if as_of is None:
            raise ValueError("no 'Fund Holdings as of' date in the file; pass as_of")
    reader = csv.DictReader(io.StringIO("\n".join(lines[start:])))
    names = reader.fieldnames or ()
    weight_column = next((name for name in _WEIGHT_COLUMNS if name in names), "")
    rows: list[Row] = []
    for record in reader:
        ticker = (record.get("Ticker") or "").strip()
        if record.get("Asset Class") != "Equity" or ticker in ("", "-"):
            continue
        weight = _number(record.get(weight_column) or "")
        if weight is None:
            continue
        rows.append(
            {
                "universe": universe,
                "symbol": ticker,
                "name": record["Name"].strip(),
                "sector": (record.get("Sector") or "Other").strip(),
                "industry": None,
                "weight": weight / 100,
                "price": _number(record.get("Price") or ""),
                "change_pct": None,
                "volume": None,
                "as_of": as_of,
                "source": "ishares",
            }
        )
    return rows


def parse_coingecko_markets(payload: Sequence[Mapping[str, Any]]) -> list[Row]:
    """``/coins/markets`` rows as the crypto universe, sized by market cap.

    The coins were priced seconds apart, but they are one snapshot, which has one time: the newest.
    Of two coins that share a ticker the larger one stays.
    """
    rows: dict[str, Row] = {}
    times: list[datetime] = []
    for coin in payload:
        cap = coin.get("market_cap")
        updated = coin.get("last_updated")
        if not cap or not updated:
            continue
        times.append(datetime.fromisoformat(str(updated).replace("Z", "+00:00")))
        symbol = str(coin["symbol"]).upper()
        if symbol in rows and rows[symbol]["weight"] >= float(cap):
            continue
        change = coin.get("price_change_percentage_24h")
        rows[symbol] = {
            "universe": "crypto",
            "symbol": symbol,
            "name": str(coin["name"]),
            "sector": "Crypto",
            "industry": None,
            "weight": float(cap),
            "price": coin.get("current_price"),
            "change_pct": None if change is None else float(change) / 100,
            "volume": coin.get("total_volume"),
            "source": "coingecko",
        }
    return [{**row, "as_of": max(times)} for row in rows.values()]


# -- fetching --------------------------------------------------------------------------------------


def _get(url: str, headers: Mapping[str, str], timeout: float = 30.0) -> bytes:
    request = urllib.request.Request(url, headers=dict(headers))
    with urllib.request.urlopen(request, timeout=timeout) as response:
        body: bytes = response.read()
        return body


def _sec_headers() -> dict[str, str]:
    agent = os.environ.get("QT_SEC_USER_AGENT", "").strip()
    if not agent:
        raise ValueError(
            "set QT_SEC_USER_AGENT to identify your requests to the SEC (for example"
            " 'Research client admin@your-domain.example'), as EDGAR's access policy requires"
        )
    return {"User-Agent": agent, "Accept": "application/json"}


def fetch_sec_tickers() -> dict[str, str]:
    url = "https://www.sec.gov/files/company_tickers.json"
    return parse_sec_tickers(json.loads(_get(url, _sec_headers())))


def fetch_sec_companyfacts(cik: str) -> dict[str, Any]:
    url = f"https://data.sec.gov/api/xbrl/companyfacts/CIK{int(cik):010d}.json"
    payload: dict[str, Any] = json.loads(_get(url, _sec_headers()))
    return payload


def _fred_key() -> str:
    key = os.environ.get("FRED_API_KEY", "").strip()
    if not key:
        raise ValueError("set FRED_API_KEY (free at fred.stlouisfed.org) to read the FRED calendar")
    return key


def _fred(path: str, **params: str) -> dict[str, Any]:
    query = urllib.parse.urlencode({**params, "api_key": _fred_key(), "file_type": "json"})
    payload: dict[str, Any] = json.loads(
        _get(f"https://api.stlouisfed.org/fred/{path}?{query}", {})
    )
    return payload


def fetch_fred_release_dates(start: date, end: date) -> list[tuple[int, date]]:
    payload = _fred(
        "releases/dates",
        realtime_start=start.isoformat(),
        realtime_end=end.isoformat(),
        include_release_dates_with_no_data="true",
        limit="1000",
    )
    return parse_fred_release_dates(payload)


def fetch_fred_vintages(series_id: str) -> list[tuple[date, date, float]]:
    payload = _fred(
        "series/observations",
        series_id=series_id,
        realtime_start="1776-07-04",
        realtime_end="9999-12-31",
        observation_start=(date.today() - timedelta(days=3 * 365)).isoformat(),
    )
    return first_releases(payload)


def fetch_ishares_holdings(url: str, as_of: datetime | None = None) -> list[Row]:
    return parse_ishares_holdings(
        _get(url, {"Accept": "text/csv"}).decode("utf-8-sig"), as_of=as_of
    )


def fetch_coingecko_markets(count: int = 100) -> list[Row]:
    query = urllib.parse.urlencode(
        {"vs_currency": "usd", "order": "market_cap_desc", "per_page": str(count), "page": "1"}
    )
    url = f"https://api.coingecko.com/api/v3/coins/markets?{query}"
    return parse_coingecko_markets(json.loads(_get(url, {"Accept": "application/json"})))


# -- storage ---------------------------------------------------------------------------------------


class MarketData:
    """The market reference tables of a :class:`~quantterminal.DataLake`."""

    def __init__(self, lake: DataLake) -> None:
        self.lake = lake
        if not lake.read_only:
            lake.con.execute(MARKET_DATA_DDL)

    def upsert(self, table: MarketTable, rows: Sequence[Row]) -> int:
        """Inserts rows, replacing those with the same key. Returns the number written."""
        if not rows:
            return 0
        schema = MARKET_SCHEMAS[table]
        arrow = pa.Table.from_pylist([dict(r) for r in rows], schema=schema)
        names = ", ".join(schema.names)
        self.lake.con.register("_market_rows", arrow)
        try:
            self.lake.con.execute(
                f"INSERT OR REPLACE INTO {table} ({names}) SELECT {names} FROM _market_rows"
            )
        finally:
            self.lake.con.unregister("_market_rows")
        return int(arrow.num_rows)

    def table(self, table: MarketTable) -> pa.Table:
        order = ", ".join(_KEYS[table])
        result = self.lake.con.sql(f"SELECT * FROM {table} ORDER BY {order}").to_arrow_table()
        return result.cast(MARKET_SCHEMAS[table])

    def export(self, table: MarketTable, path: str | Path) -> int:
        """Writes a table to Parquet (the file the web workstation imports)."""
        data = self.table(table)
        pq.write_table(data, Path(path))
        return int(data.num_rows)

    def fill_changes_from_bars(self, universe: str) -> int:
        """Sets ``change_pct`` of a universe's latest snapshot from the lake's daily bars (last
        close over the one before). Returns the number of symbols updated."""
        updated = self.lake.con.execute(
            """
            WITH latest AS (
                SELECT max(as_of) AS as_of FROM market_snapshot WHERE universe = ?
            ),
            daily AS (
                SELECT symbol, close,
                       row_number() OVER (PARTITION BY symbol ORDER BY ts_open DESC) AS rn
                FROM normalized_bars WHERE timeframe = '1d'
            ),
            changes AS (
                SELECT a.symbol, a.close / b.close - 1 AS change
                FROM daily a JOIN daily b ON a.symbol = b.symbol AND a.rn = 1 AND b.rn = 2
            )
            UPDATE market_snapshot SET change_pct = changes.change
            FROM changes, latest
            WHERE market_snapshot.universe = ? AND market_snapshot.as_of = latest.as_of
              AND market_snapshot.symbol = changes.symbol
            RETURNING 1
            """,
            [universe, universe],
        ).fetchall()
        return len(updated)
