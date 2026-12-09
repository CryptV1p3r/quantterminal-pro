"""Arrow schemas for the five primitives and the DuckDB DDL rendered from them.

The Arrow schema is the single in-code definition. DuckDB column types are derived from it, and
``tests/test_schema_contract.py`` checks the rendered DDL against
``schemas/duckdb/001_canonical_primitives.sql``. The Rust core does the same, so all three
languages agree with one file.
"""

from __future__ import annotations

import pyarrow as pa

from .primitives import PrimitiveKind

SCHEMA_VERSION = "1"
PRIMITIVE_METADATA_KEY = "quantterminal.primitive"
SCHEMA_VERSION_METADATA_KEY = "quantterminal.schema_version"


def _utf8(name: str, nullable: bool = False) -> pa.Field:
    return pa.field(name, pa.string(), nullable=nullable)


def _f64(name: str, nullable: bool = False) -> pa.Field:
    return pa.field(name, pa.float64(), nullable=nullable)


def _ts_ms(name: str, nullable: bool = False) -> pa.Field:
    return pa.field(name, pa.timestamp("ms"), nullable=nullable)


# Nested struct members and list items are declared nullable because DuckDB (like most engines)
# marks every nested child nullable; casting its output to non-nullable children would fail.
# Presence of nested values is enforced by the strict models instead.
LEVEL2_DELTA = pa.struct(
    [_f64("bid_depth_change", nullable=True), _f64("ask_depth_change", nullable=True)]
)
TAKE_PROFIT_LEG = pa.struct(
    [
        _utf8("leg_id", nullable=True),
        _f64("target_price", nullable=True),
        _f64("qty_fraction", nullable=True),
        _utf8("status", nullable=True),
    ]
)
TRAILING_CONFIG = pa.struct(
    [
        _utf8("trail_type", nullable=True),
        _f64("trail_value", nullable=True),
        _f64("activation_price", nullable=True),
    ]
)
STOP_LOSS_LEG = pa.struct(
    [
        _f64("stop_price", nullable=True),
        _utf8("trigger_type", nullable=True),
        pa.field("trailing_config", TRAILING_CONFIG, nullable=True),
        _utf8("status", nullable=True),
    ]
)

ARROW_SCHEMAS: dict[PrimitiveKind, pa.Schema] = {
    PrimitiveKind.BAR: pa.schema(
        [
            _utf8("symbol"),
            _utf8("venue"),
            _utf8("asset_class"),
            _utf8("timeframe"),
            _ts_ms("ts_open"),
            _f64("open"),
            _f64("high"),
            _f64("low"),
            _f64("close"),
            _f64("volume"),
            _f64("quote_volume"),
            pa.field("trades_count", pa.int64(), nullable=False),
            _f64("funding_rate", nullable=True),
            _f64("open_interest", nullable=True),
        ]
    ),
    PrimitiveKind.TICK: pa.schema(
        [
            _utf8("symbol"),
            _utf8("venue"),
            pa.field("ts_ns", pa.timestamp("ns"), nullable=False),
            _f64("price"),
            _f64("size"),
            _utf8("aggressor_side"),
            _utf8("trade_id"),
            pa.field("level2_delta", LEVEL2_DELTA, nullable=True),
        ]
    ),
    PrimitiveKind.BRACKET_ORDER: pa.schema(
        [
            _utf8("order_id"),
            _utf8("parent_id", nullable=True),
            _utf8("oco_group_id"),
            _utf8("account_id"),
            _utf8("venue"),
            _utf8("symbol"),
            _utf8("side"),
            _utf8("entry_type"),
            _f64("entry_price"),
            _f64("qty"),
            pa.field(
                "take_profit_legs",
                pa.list_(pa.field("item", TAKE_PROFIT_LEG, nullable=True)),
                nullable=False,
            ),
            pa.field("stop_loss_leg", STOP_LOSS_LEG, nullable=False),
            _utf8("state_machine_status"),
            _f64("gas_estimate", nullable=True),
            _ts_ms("created_at"),
        ]
    ),
    PrimitiveKind.PORTFOLIO_POSITION: pa.schema(
        [
            _utf8("position_id"),
            _utf8("account_id"),
            _utf8("venue"),
            _utf8("asset_class"),
            _utf8("symbol"),
            _f64("net_qty"),
            _f64("avg_entry"),
            _f64("mark_price"),
            _f64("unrealized_pnl"),
            _f64("realized_pnl"),
            _f64("margin_used"),
            _f64("delta_exposure"),
            _f64("beta_benchmark"),
        ]
    ),
    PrimitiveKind.VERIFIED_SIGNAL: pa.schema(
        [
            _utf8("signal_id"),
            _utf8("author_id"),
            _utf8("strategy_hash"),
            _utf8("symbol"),
            _utf8("direction"),
            _ts_ms("entry_ts"),
            _f64("entry_price"),
            _f64("stop_price"),
            _f64("target_price"),
            _utf8("linked_execution_id", nullable=True),
            _ts_ms("resolution_ts", nullable=True),
            _f64("realized_r_multiple", nullable=True),
            _f64("sharpe_contribution", nullable=True),
            _f64("reputation_score"),
        ]
    ),
}

PRIMARY_KEYS: dict[PrimitiveKind, tuple[str, ...]] = {
    PrimitiveKind.BAR: ("symbol", "venue", "timeframe", "ts_open"),
    PrimitiveKind.TICK: ("symbol", "venue", "trade_id"),
    PrimitiveKind.BRACKET_ORDER: ("order_id",),
    PrimitiveKind.PORTFOLIO_POSITION: ("position_id",),
    PrimitiveKind.VERIFIED_SIGNAL: ("signal_id",),
}

_ASSET_CLASS_CHECK = "asset_class IN ('CRYPTO', 'EQUITY', 'FX', 'FUTURES', 'OPTIONS')"

CHECK_CONSTRAINTS: dict[PrimitiveKind, tuple[str, ...]] = {
    PrimitiveKind.BAR: (
        _ASSET_CLASS_CHECK,
        "high >= greatest(open, close) AND low <= least(open, close)",
        "volume >= 0 AND quote_volume >= 0 AND trades_count >= 0",
        "open_interest IS NULL OR open_interest >= 0",
    ),
    PrimitiveKind.TICK: ("aggressor_side IN ('BUY', 'SELL')", "size > 0"),
    PrimitiveKind.BRACKET_ORDER: (
        "side IN ('BUY', 'SELL')",
        "entry_type IN ('MARKET', 'LIMIT', 'STOP_LIMIT')",
        "state_machine_status IN ('IDLE', 'ENTRY_SUBMITTED', 'ENTRY_FILLED', "
        "'BRACKETS_ACTIVE', 'CLOSED', 'REJECTED')",
        "qty > 0",
        "gas_estimate IS NULL OR gas_estimate >= 0",
    ),
    PrimitiveKind.PORTFOLIO_POSITION: (_ASSET_CLASS_CHECK, "margin_used >= 0"),
    PrimitiveKind.VERIFIED_SIGNAL: (
        "direction IN ('LONG', 'SHORT')",
        "resolution_ts IS NULL OR resolution_ts >= entry_ts",
    ),
}


def duckdb_type(data_type: pa.DataType) -> str:
    """DuckDB spelling of an Arrow type used by the canonical schemas."""
    if pa.types.is_string(data_type):
        return "VARCHAR"
    if pa.types.is_float64(data_type):
        return "DOUBLE"
    if pa.types.is_int64(data_type):
        return "BIGINT"
    if pa.types.is_timestamp(data_type) and data_type.tz is None:
        return "TIMESTAMP_NS" if data_type.unit == "ns" else "TIMESTAMP"
    if pa.types.is_struct(data_type):
        members = ", ".join(
            f"{data_type.field(i).name} {duckdb_type(data_type.field(i).type)}"
            for i in range(data_type.num_fields)
        )
        return f"STRUCT({members})"
    if pa.types.is_list(data_type):
        return f"{duckdb_type(data_type.value_type)}[]"
    raise TypeError(f"no canonical DuckDB type for {data_type}")


def create_table_sql(kind: PrimitiveKind) -> str:
    """``CREATE TABLE IF NOT EXISTS`` statement rendered from the Arrow schema."""
    schema = ARROW_SCHEMAS[kind]
    lines = [
        f"    {f.name} {duckdb_type(f.type)}{'' if f.nullable else ' NOT NULL'}" for f in schema
    ]
    lines += [f"    CHECK ({check})" for check in CHECK_CONSTRAINTS[kind]]
    lines.append(f"    PRIMARY KEY ({', '.join(PRIMARY_KEYS[kind])})")
    body = ",\n".join(lines)
    return f"CREATE TABLE IF NOT EXISTS {kind.table_name} (\n{body}\n);"


def canonical_ddl() -> str:
    """All five ``CREATE TABLE`` statements in canonical order."""
    return "\n\n".join(create_table_sql(kind) for kind in PrimitiveKind)
