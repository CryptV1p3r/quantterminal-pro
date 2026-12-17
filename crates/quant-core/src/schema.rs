//! Arrow schemas for the five primitives and the DuckDB DDL rendered from them.
//!
//! The Arrow schema is the single in-code definition: the DuckDB column types are derived from
//! it, so the two cannot drift, and `tests/ddl_contract.rs` checks the rendered DDL against
//! `schemas/duckdb/001_canonical_primitives.sql`.

use std::sync::Arc;

use arrow_schema::{DataType, Field, Fields, Schema, SchemaRef, TimeUnit};

use crate::primitives::PrimitiveKind;

/// Version stamped into Parquet metadata; bump on any breaking schema change.
pub const SCHEMA_VERSION: &str = "1";

/// Parquet key-value metadata key naming the primitive stored in a file.
pub const PRIMITIVE_METADATA_KEY: &str = "quantterminal.primitive";

/// Parquet key-value metadata key holding [`SCHEMA_VERSION`].
pub const SCHEMA_VERSION_METADATA_KEY: &str = "quantterminal.schema_version";

fn utf8(name: &str, nullable: bool) -> Field {
    Field::new(name, DataType::Utf8, nullable)
}

fn f64(name: &str, nullable: bool) -> Field {
    Field::new(name, DataType::Float64, nullable)
}

fn ts_ms(name: &str, nullable: bool) -> Field {
    Field::new(
        name,
        DataType::Timestamp(TimeUnit::Millisecond, None),
        nullable,
    )
}

/// Fields of the `level2_delta` struct.
pub fn level2_delta_fields() -> Fields {
    Fields::from(vec![
        f64("bid_depth_change", false),
        f64("ask_depth_change", false),
    ])
}

/// Fields of one take-profit leg struct.
pub fn take_profit_leg_fields() -> Fields {
    Fields::from(vec![
        utf8("leg_id", false),
        f64("target_price", false),
        f64("qty_fraction", false),
        utf8("status", false),
    ])
}

/// Fields of the `trailing_config` struct.
pub fn trailing_config_fields() -> Fields {
    Fields::from(vec![
        utf8("trail_type", false),
        f64("trail_value", false),
        f64("activation_price", true),
    ])
}

/// Fields of the `stop_loss_leg` struct.
pub fn stop_loss_leg_fields() -> Fields {
    Fields::from(vec![
        f64("stop_price", false),
        utf8("trigger_type", false),
        Field::new(
            "trailing_config",
            DataType::Struct(trailing_config_fields()),
            true,
        ),
        utf8("status", false),
    ])
}

/// Item field of the `take_profit_legs` list.
pub fn take_profit_item_field() -> Arc<Field> {
    Arc::new(Field::new(
        "item",
        DataType::Struct(take_profit_leg_fields()),
        false,
    ))
}

/// Canonical Arrow schema of a primitive.
pub fn arrow_schema(kind: PrimitiveKind) -> SchemaRef {
    let fields = match kind {
        PrimitiveKind::Bar => vec![
            utf8("symbol", false),
            utf8("venue", false),
            utf8("asset_class", false),
            utf8("timeframe", false),
            ts_ms("ts_open", false),
            f64("open", false),
            f64("high", false),
            f64("low", false),
            f64("close", false),
            f64("volume", false),
            f64("quote_volume", false),
            Field::new("trades_count", DataType::Int64, false),
            f64("funding_rate", true),
            f64("open_interest", true),
        ],
        PrimitiveKind::Tick => vec![
            utf8("symbol", false),
            utf8("venue", false),
            Field::new(
                "ts_ns",
                DataType::Timestamp(TimeUnit::Nanosecond, None),
                false,
            ),
            f64("price", false),
            f64("size", false),
            utf8("aggressor_side", false),
            utf8("trade_id", false),
            Field::new(
                "level2_delta",
                DataType::Struct(level2_delta_fields()),
                true,
            ),
        ],
        PrimitiveKind::BracketOrder => vec![
            utf8("order_id", false),
            utf8("parent_id", true),
            utf8("oco_group_id", false),
            utf8("account_id", false),
            utf8("venue", false),
            utf8("symbol", false),
            utf8("side", false),
            utf8("entry_type", false),
            f64("entry_price", false),
            f64("qty", false),
            Field::new(
                "take_profit_legs",
                DataType::List(take_profit_item_field()),
                false,
            ),
            Field::new(
                "stop_loss_leg",
                DataType::Struct(stop_loss_leg_fields()),
                false,
            ),
            utf8("state_machine_status", false),
            f64("gas_estimate", true),
            ts_ms("created_at", false),
        ],
        PrimitiveKind::PortfolioPosition => vec![
            utf8("position_id", false),
            utf8("account_id", false),
            utf8("venue", false),
            utf8("asset_class", false),
            utf8("symbol", false),
            f64("net_qty", false),
            f64("avg_entry", false),
            f64("mark_price", false),
            f64("unrealized_pnl", false),
            f64("realized_pnl", false),
            f64("margin_used", false),
            f64("delta_exposure", false),
            f64("beta_benchmark", false),
        ],
        PrimitiveKind::VerifiedSignal => vec![
            utf8("signal_id", false),
            utf8("author_id", false),
            utf8("strategy_hash", false),
            utf8("symbol", false),
            utf8("direction", false),
            ts_ms("entry_ts", false),
            f64("entry_price", false),
            f64("stop_price", false),
            f64("target_price", false),
            utf8("linked_execution_id", true),
            ts_ms("resolution_ts", true),
            f64("realized_r_multiple", true),
            f64("sharpe_contribution", true),
            f64("reputation_score", false),
        ],
    };
    Arc::new(Schema::new(fields))
}

/// Primary key columns of a primitive's table.
pub const fn primary_key(kind: PrimitiveKind) -> &'static [&'static str] {
    match kind {
        PrimitiveKind::Bar => &["symbol", "venue", "timeframe", "ts_open"],
        PrimitiveKind::Tick => &["symbol", "venue", "trade_id"],
        PrimitiveKind::BracketOrder => &["order_id"],
        PrimitiveKind::PortfolioPosition => &["position_id"],
        PrimitiveKind::VerifiedSignal => &["signal_id"],
    }
}

const ASSET_CLASS_CHECK: &str = "asset_class IN ('CRYPTO', 'EQUITY', 'FX', 'FUTURES', 'OPTIONS')";

/// Table-level CHECK constraints, in canonical order.
pub const fn check_constraints(kind: PrimitiveKind) -> &'static [&'static str] {
    match kind {
        PrimitiveKind::Bar => &[
            ASSET_CLASS_CHECK,
            "high >= greatest(open, close) AND low <= least(open, close)",
            "volume >= 0 AND quote_volume >= 0 AND trades_count >= 0",
            "open_interest IS NULL OR open_interest >= 0",
        ],
        PrimitiveKind::Tick => &["aggressor_side IN ('BUY', 'SELL')", "size > 0"],
        PrimitiveKind::BracketOrder => &[
            "side IN ('BUY', 'SELL')",
            "entry_type IN ('MARKET', 'LIMIT', 'STOP_LIMIT')",
            "state_machine_status IN ('IDLE', 'ENTRY_SUBMITTED', 'ENTRY_FILLED', 'BRACKETS_ACTIVE', 'CLOSED', 'REJECTED')",
            "qty > 0",
            "gas_estimate IS NULL OR gas_estimate >= 0",
        ],
        PrimitiveKind::PortfolioPosition => &[ASSET_CLASS_CHECK, "margin_used >= 0"],
        PrimitiveKind::VerifiedSignal => &[
            "direction IN ('LONG', 'SHORT')",
            "resolution_ts IS NULL OR resolution_ts >= entry_ts",
        ],
    }
}

/// DuckDB spelling of an Arrow type used by the canonical schemas.
///
/// Returns `None` for types the canonical schema never uses.
pub fn duckdb_type(data_type: &DataType) -> Option<String> {
    Some(match data_type {
        DataType::Utf8 => "VARCHAR".to_owned(),
        DataType::Float64 => "DOUBLE".to_owned(),
        DataType::Int64 => "BIGINT".to_owned(),
        DataType::Timestamp(TimeUnit::Millisecond | TimeUnit::Microsecond, None) => {
            "TIMESTAMP".to_owned()
        }
        DataType::Timestamp(TimeUnit::Nanosecond, None) => "TIMESTAMP_NS".to_owned(),
        DataType::Struct(fields) => {
            let members = fields
                .iter()
                .map(|f| duckdb_type(f.data_type()).map(|t| format!("{} {t}", f.name())))
                .collect::<Option<Vec<_>>>()?;
            format!("STRUCT({})", members.join(", "))
        }
        DataType::List(item) => format!("{}[]", duckdb_type(item.data_type())?),
        _ => return None,
    })
}

/// `CREATE TABLE IF NOT EXISTS` statement for a primitive, rendered from its Arrow schema.
pub fn create_table_sql(kind: PrimitiveKind) -> String {
    let schema = arrow_schema(kind);
    let mut lines: Vec<String> = schema
        .fields()
        .iter()
        .map(|field| {
            let ty = duckdb_type(field.data_type())
                .unwrap_or_else(|| unreachable!("canonical schema uses only mapped types"));
            let null = if field.is_nullable() { "" } else { " NOT NULL" };
            format!("    {} {ty}{null}", field.name())
        })
        .collect();
    lines.extend(
        check_constraints(kind)
            .iter()
            .map(|c| format!("    CHECK ({c})")),
    );
    lines.push(format!(
        "    PRIMARY KEY ({})",
        primary_key(kind).join(", ")
    ));
    format!(
        "CREATE TABLE IF NOT EXISTS {} (\n{}\n);",
        kind.table_name(),
        lines.join(",\n")
    )
}

/// All five `CREATE TABLE` statements in canonical order.
pub fn canonical_ddl() -> String {
    PrimitiveKind::ALL
        .iter()
        .map(|k| create_table_sql(*k))
        .collect::<Vec<_>>()
        .join("\n\n")
}
