"""Order flow from the Rust core: aggressor classification, order book replay, footprint bars
with imbalances and stacked zones, cumulative volume delta candles, icebergs and absorption.

The same code runs in the browser (WebAssembly) and in Node, and returns the same JSON. Trades
are columns ``ts_ms`` (epoch milliseconds, fractions keep sub-millisecond order), ``price``,
``size`` and ``side`` (``+1`` buyer-initiated, ``-1`` seller-initiated); book updates are
``ts_ms``, ``side`` (``+1`` bid, ``-1`` ask), ``price``, ``size`` (resting size after the update,
``0`` removes the level) and ``snapshot`` (``1`` for rows of a full snapshot). Either may be a
``pyarrow.Table`` or a mapping of sequences::

    from quantterminal import DataLake
    from quantterminal.orderflow import OrderFlow

    with DataLake("lake.duckdb") as lake:
        flow = OrderFlow(lake)
        flow.ingest_book(book_rows)  # level-2 updates beside the ticks
        fp = flow.footprint("BTC-USDT", "binance", tick_size=0.1, start_ms=t0, end_ms=t1)
        fp["bars"][0]["buy_imbalance"], fp["zones"]
        flow.materialize_footprint("BTC-USDT", "binance", "1m", tick_size=0.1)

Storage (DDL: ``schemas/duckdb/003_orderflow.sql``): ``book_updates`` holds the level-2 feed;
trades are the lake's ``normalized_ticks``; ``footprint_cells`` holds materialized footprints, one
row per bar and price row, so a chart can read every cell.
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

import pyarrow as pa
import pyarrow.parquet as pq
import quantterminal_core as _core

from .primitives import timeframe_duration_ms

if TYPE_CHECKING:
    from .lake import DataLake

__all__ = [
    "BOOK_SCHEMA",
    "FOOTPRINT_CELL_SCHEMA",
    "ORDERFLOW_DDL",
    "OrderFlow",
    "absorption",
    "book_snapshots",
    "classify_trades",
    "defaults",
    "delta_bars",
    "footprint",
    "icebergs",
    "prevailing_quotes",
    "trade_profile",
]

ORDERFLOW_DDL = """\
CREATE TABLE IF NOT EXISTS book_updates (
    symbol   VARCHAR      NOT NULL,
    venue    VARCHAR      NOT NULL,
    ts_ns    TIMESTAMP_NS NOT NULL,
    seq      BIGINT       NOT NULL,
    side     VARCHAR      NOT NULL CHECK (side IN ('BID', 'ASK')),
    price    DOUBLE       NOT NULL,
    size     DOUBLE       NOT NULL CHECK (size >= 0),
    snapshot BOOLEAN      NOT NULL
);

CREATE TABLE IF NOT EXISTS footprint_cells (
    symbol     VARCHAR      NOT NULL,
    venue      VARCHAR      NOT NULL,
    timeframe  VARCHAR      NOT NULL,
    row_size   DOUBLE       NOT NULL CHECK (row_size > 0),
    ts_open    TIMESTAMP_MS NOT NULL,
    price      DOUBLE       NOT NULL,
    bid_volume DOUBLE       NOT NULL CHECK (bid_volume >= 0),
    ask_volume DOUBLE       NOT NULL CHECK (ask_volume >= 0),
    PRIMARY KEY (symbol, venue, timeframe, row_size, ts_open, price)
);
"""

BOOK_SCHEMA = pa.schema(
    [
        pa.field("symbol", pa.string(), nullable=False),
        pa.field("venue", pa.string(), nullable=False),
        pa.field("ts_ns", pa.timestamp("ns"), nullable=False),
        pa.field("seq", pa.int64(), nullable=False),
        pa.field("side", pa.string(), nullable=False),
        pa.field("price", pa.float64(), nullable=False),
        pa.field("size", pa.float64(), nullable=False),
        pa.field("snapshot", pa.bool_(), nullable=False),
    ]
)

FOOTPRINT_CELL_SCHEMA = pa.schema(
    [
        pa.field("symbol", pa.string(), nullable=False),
        pa.field("venue", pa.string(), nullable=False),
        pa.field("timeframe", pa.string(), nullable=False),
        pa.field("row_size", pa.float64(), nullable=False),
        pa.field("ts_open", pa.timestamp("ms"), nullable=False),
        pa.field("price", pa.float64(), nullable=False),
        pa.field("bid_volume", pa.float64(), nullable=False),
        pa.field("ask_volume", pa.float64(), nullable=False),
    ]
)

type Columns = pa.Table | Mapping[str, Sequence[float]]
OrderFlowTable = Literal["book_updates", "footprint_cells"]

_TRADE_COLUMNS = ("ts_ms", "price", "size", "side")
_BOOK_COLUMNS = ("ts_ms", "side", "price", "size", "snapshot")
_VENUE = re.compile(r"[a-z0-9][a-z0-9_.-]*")
# Epoch ms with the sub-millisecond fraction; whole milliseconds stay exact (nanoseconds as a
# double would round past 2^53).
_TS_MS = "(epoch_ns(ts_ns) // 1000000)::DOUBLE + (epoch_ns(ts_ns) % 1000000) / 1e6"


def _floats(name: str, values: Any) -> pa.Array:
    if isinstance(values, pa.ChunkedArray):
        values = values.combine_chunks()
    if isinstance(values, pa.Array):
        if pa.types.is_floating(values.type) or pa.types.is_integer(values.type):
            return values.cast(pa.float64())
        raise TypeError(f"`{name}` must be numeric, not {values.type}")
    return pa.array([float(v) for v in values], type=pa.float64())


def _cols(data: Columns, names: Sequence[str], what: str) -> list[pa.Array]:
    available = data.column_names if isinstance(data, pa.Table) else list(data)
    missing = [n for n in names if n not in available]
    if missing:
        raise ValueError(f"{what} need columns {', '.join(names)}; missing {', '.join(missing)}")
    if isinstance(data, pa.Table):
        return [_floats(n, data.column(n)) for n in names]
    return [_floats(n, data[n]) for n in names]


def _config(settings: Mapping[str, Any] | None) -> str:
    return "" if settings is None else json.dumps(dict(settings))


def classify_trades(
    price: Sequence[float] | pa.Array,
    bid: Sequence[float] | pa.Array | None = None,
    ask: Sequence[float] | pa.Array | None = None,
) -> dict[str, Any]:
    """Lee-Ready signs: the quote midpoint rule against ``bid``/``ask`` (the quotes prevailing
    just before each trade), the tick test where no valid quote exists. Returns ``{"side":
    [+1/-1/0], "rule": ["quote" | "tick" | "none"]}``."""
    if (bid is None) != (ask is None):
        raise ValueError("pass both bid and ask, or neither")
    out: dict[str, Any] = json.loads(
        _core.classify_trades(
            _floats("price", price),
            None if bid is None else _floats("bid", bid),
            None if ask is None else _floats("ask", ask),
        )
    )
    return out


def prevailing_quotes(
    book: Columns, tick_size: float, trade_ts_ms: Sequence[float]
) -> dict[str, Any]:
    """Best bid and ask prevailing just before each trade time (``None`` for an empty side)."""
    out: dict[str, Any] = json.loads(
        _core.prevailing_quotes(
            _cols(book, _BOOK_COLUMNS, "book updates"), tick_size, _floats("ts", trade_ts_ms)
        )
    )
    return out


def book_snapshots(
    book: Columns, tick_size: float, at_ms: Sequence[float], depth: int = 10
) -> list[dict[str, Any]]:
    """The best ``depth`` levels per side at each time in ``at_ms`` (non-decreasing)."""
    out: list[dict[str, Any]] = json.loads(
        _core.book_snapshots(
            _cols(book, _BOOK_COLUMNS, "book updates"), tick_size, _floats("at_ms", at_ms), depth
        )
    )
    return out


def footprint(
    trades: Columns, tick_size: float, config: Mapping[str, Any] | None = None
) -> dict[str, Any]:
    """Footprint bars (bid/ask volume per price row, delta, POC and value area, imbalance flags)
    and stacked imbalance zones. ``config`` overrides :func:`defaults` ``["footprint"]``."""
    out: dict[str, Any] = json.loads(
        _core.footprint(_cols(trades, _TRADE_COLUMNS, "trades"), tick_size, _config(config))
    )
    return out


def trade_profile(
    trades: Columns, tick_size: float, row_ticks: int = 1, value_area: float = 0.7
) -> dict[str, Any]:
    """Volume profile of trades on the tick grid with the bid/ask split, POC and value area."""
    out: dict[str, Any] = json.loads(
        _core.trade_profile(
            _cols(trades, _TRADE_COLUMNS, "trades"), tick_size, row_ticks, value_area
        )
    )
    return out


def delta_bars(
    trades: Columns, timeframe_ms: int, reset_ms: Sequence[float] | None = None
) -> dict[str, Any]:
    """Cumulative volume delta candles; the running total restarts at each ``reset_ms``."""
    out: dict[str, Any] = json.loads(
        _core.delta_bars(
            _cols(trades, _TRADE_COLUMNS, "trades"),
            timeframe_ms,
            None if reset_ms is None else _floats("reset_ms", reset_ms),
        )
    )
    return out


def icebergs(
    book: Columns, trades: Columns, tick_size: float, config: Mapping[str, Any] | None = None
) -> list[dict[str, Any]]:
    """Levels that executed more than ``iceberg_ratio`` times what they ever displayed while
    refilling, by detection time."""
    out: list[dict[str, Any]] = json.loads(
        _core.icebergs(
            _cols(book, _BOOK_COLUMNS, "book updates"),
            _cols(trades, _TRADE_COLUMNS, "trades"),
            tick_size,
            _config(config),
        )
    )
    return out


def absorption(
    trades: Columns, tick_size: float, config: Mapping[str, Any] | None = None
) -> list[dict[str, Any]]:
    """Heavy aggressive volume at one price, within the window, that the passive side held."""
    out: list[dict[str, Any]] = json.loads(
        _core.absorption(_cols(trades, _TRADE_COLUMNS, "trades"), tick_size, _config(config))
    )
    return out


def defaults() -> dict[str, Any]:
    """Default ``footprint``, ``dom`` and ``session`` settings."""
    out: dict[str, Any] = json.loads(_core.orderflow_defaults())
    return out


def _check_book(table: pa.Table) -> None:
    """Refuses the whole batch on the first invalid row."""
    rows = table.to_pydict()
    for i in range(table.num_rows):
        venue, symbol = rows["venue"][i], rows["symbol"][i]
        problem = None
        if venue is None or not _VENUE.fullmatch(venue):
            problem = f"venue {venue!r} is not a lowercase slug"
        elif not symbol or any(c.isspace() for c in symbol):
            problem = f"symbol {symbol!r} is empty or contains whitespace"
        elif rows["ts_ns"][i] is None or rows["seq"][i] is None or rows["snapshot"][i] is None:
            problem = "ts_ns, seq and snapshot are required"
        elif rows["side"][i] not in ("BID", "ASK"):
            problem = f"side {rows['side'][i]!r} is not BID or ASK"
        elif rows["price"][i] is None or not math.isfinite(rows["price"][i]):
            problem = "price must be finite"
        elif rows["size"][i] is None or not (
            math.isfinite(rows["size"][i]) and rows["size"][i] >= 0
        ):
            problem = "size must be finite and zero or positive"
        if problem:
            raise ValueError(f"book update row {i}: {problem}; no rows were written")


class OrderFlow:
    """Order flow tables of a :class:`~quantterminal.DataLake` and computations over them."""

    def __init__(self, lake: DataLake) -> None:
        self.lake = lake
        if not lake.read_only:
            lake.con.execute(ORDERFLOW_DDL)

    # -- storage ----------------------------------------------------------------------------

    def ingest_book(self, rows: pa.Table | Sequence[Mapping[str, Any]]) -> int:
        """Validates then appends level-2 updates (whole batch refused on one bad row)."""
        if isinstance(rows, pa.Table):
            table = rows.select(BOOK_SCHEMA.names).cast(BOOK_SCHEMA)
        else:
            table = pa.Table.from_pylist([dict(r) for r in rows], schema=BOOK_SCHEMA)
        if table.num_rows == 0:
            return 0
        _check_book(table)
        names = ", ".join(BOOK_SCHEMA.names)
        self.lake.con.register("_qt_book_rows", table)
        try:
            self.lake.con.execute(
                f"INSERT INTO book_updates ({names}) SELECT {names} FROM _qt_book_rows"
            )
        finally:
            self.lake.con.unregister("_qt_book_rows")
        return int(table.num_rows)

    def _window(
        self, start_ms: int | None, end_ms: int | None, column: str
    ) -> tuple[str, list[Any]]:
        clauses, params = [], []
        if start_ms is not None:
            clauses.append(f"{column} >= make_timestamp(?::BIGINT * 1000)")
            params.append(start_ms)
        if end_ms is not None:
            clauses.append(f"{column} < make_timestamp(?::BIGINT * 1000)")
            params.append(end_ms)
        return "".join(f" AND {c}" for c in clauses), params

    def book(
        self, symbol: str, venue: str, start_ms: int | None = None, end_ms: int | None = None
    ) -> pa.Table:
        """Book updates of one market as ``ts_ms, side, price, size, snapshot`` columns (feed
        order), the input of :func:`book_snapshots`, :func:`prevailing_quotes` and
        :func:`icebergs`."""
        window, params = self._window(start_ms, end_ms, "ts_ns")
        return self.lake.con.sql(
            f"SELECT {_TS_MS} AS ts_ms, (CASE side WHEN 'BID' THEN 1 ELSE -1 END)::DOUBLE"
            " AS side, price, size, snapshot::INTEGER::DOUBLE AS snapshot"
            f" FROM book_updates WHERE symbol = ? AND venue = ?{window} ORDER BY ts_ns, seq",
            params=[symbol, venue, *params],
        ).to_arrow_table()

    def trades(
        self, symbol: str, venue: str, start_ms: int | None = None, end_ms: int | None = None
    ) -> pa.Table:
        """Ticks of one market as ``ts_ms, price, size, side`` columns, oldest first."""
        window, params = self._window(start_ms, end_ms, "ts_ns")
        return self.lake.con.sql(
            f"SELECT {_TS_MS} AS ts_ms, price, size,"
            " (CASE aggressor_side WHEN 'BUY' THEN 1 ELSE -1 END)::DOUBLE AS side"
            f" FROM normalized_ticks WHERE symbol = ? AND venue = ?{window}"
            " ORDER BY ts_ns, trade_id",
            params=[symbol, venue, *params],
        ).to_arrow_table()

    # -- computations -----------------------------------------------------------------------

    def footprint(
        self,
        symbol: str,
        venue: str,
        tick_size: float,
        start_ms: int | None = None,
        end_ms: int | None = None,
        config: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        """:func:`footprint` of the stored ticks."""
        return footprint(self.trades(symbol, venue, start_ms, end_ms), tick_size, config)

    def dom_events(
        self,
        symbol: str,
        venue: str,
        tick_size: float,
        start_ms: int | None = None,
        end_ms: int | None = None,
        config: Mapping[str, Any] | None = None,
    ) -> dict[str, list[dict[str, Any]]]:
        """Icebergs (book and ticks) and absorption (ticks) of one market."""
        trades = self.trades(symbol, venue, start_ms, end_ms)
        book = self.book(symbol, venue, start_ms, end_ms)
        return {
            "icebergs": icebergs(book, trades, tick_size, config),
            "absorption": absorption(trades, tick_size, config),
        }

    def materialize_footprint(
        self,
        symbol: str,
        venue: str,
        timeframe: str,
        tick_size: float,
        row_ticks: int = 1,
        start_ms: int | None = None,
        end_ms: int | None = None,
    ) -> int:
        """Computes the footprint of stored ticks and upserts every non-empty cell into
        ``footprint_cells``. Returns the number of cells written."""
        duration = timeframe_duration_ms(timeframe)
        if duration is None:
            raise ValueError(f"timeframe {timeframe!r} has no fixed duration")
        fp = self.footprint(
            symbol,
            venue,
            tick_size,
            start_ms,
            end_ms,
            {"timeframe_ms": duration, "row_ticks": row_ticks},
        )
        cells: dict[str, list[Any]] = {name: [] for name in FOOTPRINT_CELL_SCHEMA.names}
        for bar in fp["bars"]:
            for price, bid, ask in zip(bar["prices"], bar["bid"], bar["ask"], strict=True):
                if bid == 0 and ask == 0:
                    continue
                cells["symbol"].append(symbol)
                cells["venue"].append(venue)
                cells["timeframe"].append(timeframe)
                cells["row_size"].append(fp["row_size"])
                cells["ts_open"].append(bar["ts_open_ms"])
                cells["price"].append(price)
                cells["bid_volume"].append(bid)
                cells["ask_volume"].append(ask)
        table = (
            pa.table(
                {
                    **{k: v for k, v in cells.items() if k != "ts_open"},
                    "ts_open": pa.array(cells["ts_open"], type=pa.int64()).cast(pa.timestamp("ms")),
                }
            )
            .select(FOOTPRINT_CELL_SCHEMA.names)
            .cast(FOOTPRINT_CELL_SCHEMA)
        )
        if table.num_rows == 0:
            return 0
        names = ", ".join(FOOTPRINT_CELL_SCHEMA.names)
        self.lake.con.register("_qt_cells", table)
        try:
            self.lake.con.execute(
                f"INSERT OR REPLACE INTO footprint_cells ({names}) SELECT {names} FROM _qt_cells"
            )
        finally:
            self.lake.con.unregister("_qt_cells")
        return int(table.num_rows)

    def table(self, table: OrderFlowTable) -> pa.Table:
        schema = BOOK_SCHEMA if table == "book_updates" else FOOTPRINT_CELL_SCHEMA
        order = (
            "symbol, venue, ts_ns, seq"
            if table == "book_updates"
            else "symbol, venue, timeframe, row_size, ts_open, price"
        )
        result = self.lake.con.sql(f"SELECT * FROM {table} ORDER BY {order}").to_arrow_table()
        return result.select(schema.names).cast(schema)

    def export(self, table: OrderFlowTable, path: str | Path) -> int:
        """Writes ``book_updates`` or ``footprint_cells`` to Parquet."""
        data = self.table(table)
        pq.write_table(data, Path(path))
        return int(data.num_rows)
