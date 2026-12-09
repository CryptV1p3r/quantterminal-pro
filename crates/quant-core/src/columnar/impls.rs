//! `Columnar` implementations for the five primitives.

use std::sync::Arc;

use arrow_array::cast::AsArray;
use arrow_array::{
    Array, ArrayRef, Int64Array, ListArray, RecordBatch, StructArray, TimestampNanosecondArray,
};
use arrow_buffer::{NullBuffer, OffsetBuffer};

use super::{
    Columnar, ListParts, StructSource, floats, millis, opt_floats, opt_millis, opt_strings,
    read_f64, read_i64, read_list, read_millis, read_nanos, read_strings, read_struct, strings,
    take, take_enum,
};
use crate::error::{CoreError, Result};
use crate::primitives::{
    BracketOrder, Level2Delta, NormalizedBar, NormalizedTick, PortfolioPosition, PrimitiveKind,
    StopLossLeg, TakeProfitLeg, TrailingConfig, VerifiedSignal,
};
use crate::schema::{
    level2_delta_fields, stop_loss_leg_fields, take_profit_item_field, take_profit_leg_fields,
    trailing_config_fields,
};

fn batch(kind: PrimitiveKind, columns: Vec<ArrayRef>) -> Result<RecordBatch> {
    Ok(RecordBatch::try_new(
        crate::schema::arrow_schema(kind),
        columns,
    )?)
}

fn validity(valid: impl Iterator<Item = bool>) -> Option<NullBuffer> {
    let buffer = NullBuffer::from_iter(valid);
    (buffer.null_count() > 0).then_some(buffer)
}

// ---------------------------------------------------------------------------------------------
// NormalizedBar
// ---------------------------------------------------------------------------------------------

impl Columnar for NormalizedBar {
    const KIND: PrimitiveKind = PrimitiveKind::Bar;

    fn to_record_batch(rows: &[Self]) -> Result<RecordBatch> {
        batch(
            Self::KIND,
            vec![
                strings(rows.iter().map(|r| r.symbol.as_str())),
                strings(rows.iter().map(|r| r.venue.as_str())),
                strings(rows.iter().map(|r| r.asset_class.as_str())),
                strings(rows.iter().map(|r| r.timeframe.as_str())),
                millis(rows.iter().map(|r| r.ts_open)),
                floats(rows.iter().map(|r| r.open)),
                floats(rows.iter().map(|r| r.high)),
                floats(rows.iter().map(|r| r.low)),
                floats(rows.iter().map(|r| r.close)),
                floats(rows.iter().map(|r| r.volume)),
                floats(rows.iter().map(|r| r.quote_volume)),
                Arc::new(Int64Array::from_iter_values(
                    rows.iter().map(|r| r.trades_count),
                )),
                opt_floats(rows.iter().map(|r| r.funding_rate)),
                opt_floats(rows.iter().map(|r| r.open_interest)),
            ],
        )
    }

    fn from_record_batch(b: &RecordBatch) -> Result<Vec<Self>> {
        let mut symbol = read_strings(b, "symbol")?;
        let mut venue = read_strings(b, "venue")?;
        let mut asset_class = read_strings(b, "asset_class")?;
        let mut timeframe = read_strings(b, "timeframe")?;
        let mut ts_open = read_millis(b, "ts_open")?;
        let mut open = read_f64(b, "open")?;
        let mut high = read_f64(b, "high")?;
        let mut low = read_f64(b, "low")?;
        let mut close = read_f64(b, "close")?;
        let mut volume = read_f64(b, "volume")?;
        let mut quote_volume = read_f64(b, "quote_volume")?;
        let mut trades_count = read_i64(b, "trades_count")?;
        let funding_rate = read_f64(b, "funding_rate")?;
        let open_interest = read_f64(b, "open_interest")?;
        (0..b.num_rows())
            .map(|i| {
                Ok(NormalizedBar {
                    symbol: take(&mut symbol, i, "symbol")?,
                    venue: take(&mut venue, i, "venue")?,
                    asset_class: take_enum(&mut asset_class, i, "asset_class")?,
                    timeframe: take(&mut timeframe, i, "timeframe")?,
                    ts_open: take(&mut ts_open, i, "ts_open")?,
                    open: take(&mut open, i, "open")?,
                    high: take(&mut high, i, "high")?,
                    low: take(&mut low, i, "low")?,
                    close: take(&mut close, i, "close")?,
                    volume: take(&mut volume, i, "volume")?,
                    quote_volume: take(&mut quote_volume, i, "quote_volume")?,
                    trades_count: take(&mut trades_count, i, "trades_count")?,
                    funding_rate: funding_rate[i],
                    open_interest: open_interest[i],
                })
            })
            .collect()
    }
}

// ---------------------------------------------------------------------------------------------
// NormalizedTick
// ---------------------------------------------------------------------------------------------

impl Columnar for NormalizedTick {
    const KIND: PrimitiveKind = PrimitiveKind::Tick;

    fn to_record_batch(rows: &[Self]) -> Result<RecordBatch> {
        let delta = |f: fn(&Level2Delta) -> f64| {
            floats(
                rows.iter()
                    .map(move |r| r.level2_delta.as_ref().map_or(0.0, f)),
            )
        };
        let level2 = StructArray::try_new(
            level2_delta_fields(),
            vec![delta(|d| d.bid_depth_change), delta(|d| d.ask_depth_change)],
            validity(rows.iter().map(|r| r.level2_delta.is_some())),
        )?;
        batch(
            Self::KIND,
            vec![
                strings(rows.iter().map(|r| r.symbol.as_str())),
                strings(rows.iter().map(|r| r.venue.as_str())),
                Arc::new(TimestampNanosecondArray::from_iter_values(
                    rows.iter().map(|r| r.ts_ns),
                )),
                floats(rows.iter().map(|r| r.price)),
                floats(rows.iter().map(|r| r.size)),
                strings(rows.iter().map(|r| r.aggressor_side.as_str())),
                strings(rows.iter().map(|r| r.trade_id.as_str())),
                Arc::new(level2),
            ],
        )
    }

    fn from_record_batch(b: &RecordBatch) -> Result<Vec<Self>> {
        let mut symbol = read_strings(b, "symbol")?;
        let mut venue = read_strings(b, "venue")?;
        let mut ts_ns = read_nanos(b, "ts_ns")?;
        let mut price = read_f64(b, "price")?;
        let mut size = read_f64(b, "size")?;
        let mut side = read_strings(b, "aggressor_side")?;
        let mut trade_id = read_strings(b, "trade_id")?;
        let level2 = read_struct(b, "level2_delta")?;
        let mut bid = read_f64(&level2, "bid_depth_change")?;
        let mut ask = read_f64(&level2, "ask_depth_change")?;
        (0..b.num_rows())
            .map(|i| {
                let level2_delta = if level2.array.is_null(i) {
                    None
                } else {
                    Some(Level2Delta {
                        bid_depth_change: take(&mut bid, i, "level2_delta.bid_depth_change")?,
                        ask_depth_change: take(&mut ask, i, "level2_delta.ask_depth_change")?,
                    })
                };
                Ok(NormalizedTick {
                    symbol: take(&mut symbol, i, "symbol")?,
                    venue: take(&mut venue, i, "venue")?,
                    ts_ns: take(&mut ts_ns, i, "ts_ns")?,
                    price: take(&mut price, i, "price")?,
                    size: take(&mut size, i, "size")?,
                    aggressor_side: take_enum(&mut side, i, "aggressor_side")?,
                    trade_id: take(&mut trade_id, i, "trade_id")?,
                    level2_delta,
                })
            })
            .collect()
    }
}

// ---------------------------------------------------------------------------------------------
// BracketOrder
// ---------------------------------------------------------------------------------------------

fn encode_take_profit_legs(rows: &[BracketOrder]) -> Result<ListArray> {
    let legs: Vec<&TakeProfitLeg> = rows
        .iter()
        .flat_map(|r| r.take_profit_legs.iter())
        .collect();
    let items = StructArray::try_new(
        take_profit_leg_fields(),
        vec![
            strings(legs.iter().map(|l| l.leg_id.as_str())),
            floats(legs.iter().map(|l| l.target_price)),
            floats(legs.iter().map(|l| l.qty_fraction)),
            strings(legs.iter().map(|l| l.status.as_str())),
        ],
        None,
    )?;
    let offsets = OffsetBuffer::<i32>::from_lengths(rows.iter().map(|r| r.take_profit_legs.len()));
    Ok(ListArray::try_new(
        take_profit_item_field(),
        offsets,
        Arc::new(items),
        None,
    )?)
}

fn encode_stop_loss_legs(rows: &[BracketOrder]) -> Result<StructArray> {
    fn trailing(r: &BracketOrder) -> Option<&TrailingConfig> {
        r.stop_loss_leg.trailing_config.as_ref()
    }
    let trailing_array = StructArray::try_new(
        trailing_config_fields(),
        vec![
            strings(
                rows.iter()
                    .map(|r| trailing(r).map_or("ABSOLUTE", |t| t.trail_type.as_str())),
            ),
            floats(
                rows.iter()
                    .map(|r| trailing(r).map_or(0.0, |t| t.trail_value)),
            ),
            opt_floats(
                rows.iter()
                    .map(|r| trailing(r).and_then(|t| t.activation_price)),
            ),
        ],
        validity(rows.iter().map(|r| trailing(r).is_some())),
    )?;
    Ok(StructArray::try_new(
        stop_loss_leg_fields(),
        vec![
            floats(rows.iter().map(|r| r.stop_loss_leg.stop_price)),
            strings(rows.iter().map(|r| r.stop_loss_leg.trigger_type.as_str())),
            Arc::new(trailing_array),
            strings(rows.iter().map(|r| r.stop_loss_leg.status.as_str())),
        ],
        None,
    )?)
}

fn decode_take_profit_legs(parts: ListParts) -> Result<Vec<Option<Vec<TakeProfitLeg>>>> {
    let items = parts
        .values
        .as_struct_opt()
        .ok_or_else(|| CoreError::ColumnType {
            column: parts.path.clone(),
            found: parts.values.data_type().to_string(),
            reason: "expected a list of structs".to_owned(),
        })?;
    let src = StructSource {
        array: items,
        prefix: parts.path.clone(),
    };
    let mut leg_id = read_strings(&src, "leg_id")?;
    let mut target = read_f64(&src, "target_price")?;
    let mut fraction = read_f64(&src, "qty_fraction")?;
    let mut status = read_strings(&src, "status")?;
    let path = |field: &str| format!("{}.{field}", parts.path);
    parts
        .ranges
        .iter()
        .map(|range| {
            range
                .map(|(start, end)| {
                    (start..end)
                        .map(|j| {
                            if items.is_null(j) {
                                return Err(CoreError::NullValue {
                                    column: parts.path.clone(),
                                    row: j,
                                });
                            }
                            Ok(TakeProfitLeg {
                                leg_id: take(&mut leg_id, j, &path("leg_id"))?,
                                target_price: take(&mut target, j, &path("target_price"))?,
                                qty_fraction: take(&mut fraction, j, &path("qty_fraction"))?,
                                status: take_enum(&mut status, j, &path("status"))?,
                            })
                        })
                        .collect::<Result<Vec<_>>>()
                })
                .transpose()
        })
        .collect()
}

impl Columnar for BracketOrder {
    const KIND: PrimitiveKind = PrimitiveKind::BracketOrder;

    fn to_record_batch(rows: &[Self]) -> Result<RecordBatch> {
        batch(
            Self::KIND,
            vec![
                strings(rows.iter().map(|r| r.order_id.as_str())),
                opt_strings(rows.iter().map(|r| r.parent_id.as_deref())),
                strings(rows.iter().map(|r| r.oco_group_id.as_str())),
                strings(rows.iter().map(|r| r.account_id.as_str())),
                strings(rows.iter().map(|r| r.venue.as_str())),
                strings(rows.iter().map(|r| r.symbol.as_str())),
                strings(rows.iter().map(|r| r.side.as_str())),
                strings(rows.iter().map(|r| r.entry_type.as_str())),
                floats(rows.iter().map(|r| r.entry_price)),
                floats(rows.iter().map(|r| r.qty)),
                Arc::new(encode_take_profit_legs(rows)?),
                Arc::new(encode_stop_loss_legs(rows)?),
                strings(rows.iter().map(|r| r.state_machine_status.as_str())),
                opt_floats(rows.iter().map(|r| r.gas_estimate)),
                millis(rows.iter().map(|r| r.created_at)),
            ],
        )
    }

    fn from_record_batch(b: &RecordBatch) -> Result<Vec<Self>> {
        let mut order_id = read_strings(b, "order_id")?;
        let mut parent_id = read_strings(b, "parent_id")?;
        let mut oco_group_id = read_strings(b, "oco_group_id")?;
        let mut account_id = read_strings(b, "account_id")?;
        let mut venue = read_strings(b, "venue")?;
        let mut symbol = read_strings(b, "symbol")?;
        let mut side = read_strings(b, "side")?;
        let mut entry_type = read_strings(b, "entry_type")?;
        let mut entry_price = read_f64(b, "entry_price")?;
        let mut qty = read_f64(b, "qty")?;
        let mut legs = decode_take_profit_legs(read_list(b, "take_profit_legs")?)?;
        let sl = read_struct(b, "stop_loss_leg")?;
        let mut stop_price = read_f64(&sl, "stop_price")?;
        let mut trigger_type = read_strings(&sl, "trigger_type")?;
        let mut sl_status = read_strings(&sl, "status")?;
        let trailing = read_struct(&sl, "trailing_config")?;
        let mut trail_type = read_strings(&trailing, "trail_type")?;
        let mut trail_value = read_f64(&trailing, "trail_value")?;
        let activation = read_f64(&trailing, "activation_price")?;
        let mut state = read_strings(b, "state_machine_status")?;
        let gas_estimate = read_f64(b, "gas_estimate")?;
        let mut created_at = read_millis(b, "created_at")?;
        (0..b.num_rows())
            .map(|i| {
                if sl.array.is_null(i) {
                    return Err(CoreError::NullValue {
                        column: "stop_loss_leg".to_owned(),
                        row: i,
                    });
                }
                let trailing_config = if trailing.array.is_null(i) {
                    None
                } else {
                    Some(TrailingConfig {
                        trail_type: take_enum(
                            &mut trail_type,
                            i,
                            "stop_loss_leg.trailing_config.trail_type",
                        )?,
                        trail_value: take(
                            &mut trail_value,
                            i,
                            "stop_loss_leg.trailing_config.trail_value",
                        )?,
                        activation_price: activation[i],
                    })
                };
                Ok(BracketOrder {
                    order_id: take(&mut order_id, i, "order_id")?,
                    parent_id: parent_id[i].take(),
                    oco_group_id: take(&mut oco_group_id, i, "oco_group_id")?,
                    account_id: take(&mut account_id, i, "account_id")?,
                    venue: take(&mut venue, i, "venue")?,
                    symbol: take(&mut symbol, i, "symbol")?,
                    side: take_enum(&mut side, i, "side")?,
                    entry_type: take_enum(&mut entry_type, i, "entry_type")?,
                    entry_price: take(&mut entry_price, i, "entry_price")?,
                    qty: take(&mut qty, i, "qty")?,
                    take_profit_legs: take(&mut legs, i, "take_profit_legs")?,
                    stop_loss_leg: StopLossLeg {
                        stop_price: take(&mut stop_price, i, "stop_loss_leg.stop_price")?,
                        trigger_type: take_enum(
                            &mut trigger_type,
                            i,
                            "stop_loss_leg.trigger_type",
                        )?,
                        trailing_config,
                        status: take_enum(&mut sl_status, i, "stop_loss_leg.status")?,
                    },
                    state_machine_status: take_enum(&mut state, i, "state_machine_status")?,
                    gas_estimate: gas_estimate[i],
                    created_at: take(&mut created_at, i, "created_at")?,
                })
            })
            .collect()
    }
}

// ---------------------------------------------------------------------------------------------
// PortfolioPosition
// ---------------------------------------------------------------------------------------------

impl Columnar for PortfolioPosition {
    const KIND: PrimitiveKind = PrimitiveKind::PortfolioPosition;

    fn to_record_batch(rows: &[Self]) -> Result<RecordBatch> {
        batch(
            Self::KIND,
            vec![
                strings(rows.iter().map(|r| r.position_id.as_str())),
                strings(rows.iter().map(|r| r.account_id.as_str())),
                strings(rows.iter().map(|r| r.venue.as_str())),
                strings(rows.iter().map(|r| r.asset_class.as_str())),
                strings(rows.iter().map(|r| r.symbol.as_str())),
                floats(rows.iter().map(|r| r.net_qty)),
                floats(rows.iter().map(|r| r.avg_entry)),
                floats(rows.iter().map(|r| r.mark_price)),
                floats(rows.iter().map(|r| r.unrealized_pnl)),
                floats(rows.iter().map(|r| r.realized_pnl)),
                floats(rows.iter().map(|r| r.margin_used)),
                floats(rows.iter().map(|r| r.delta_exposure)),
                floats(rows.iter().map(|r| r.beta_benchmark)),
            ],
        )
    }

    fn from_record_batch(b: &RecordBatch) -> Result<Vec<Self>> {
        let mut position_id = read_strings(b, "position_id")?;
        let mut account_id = read_strings(b, "account_id")?;
        let mut venue = read_strings(b, "venue")?;
        let mut asset_class = read_strings(b, "asset_class")?;
        let mut symbol = read_strings(b, "symbol")?;
        let mut net_qty = read_f64(b, "net_qty")?;
        let mut avg_entry = read_f64(b, "avg_entry")?;
        let mut mark_price = read_f64(b, "mark_price")?;
        let mut unrealized = read_f64(b, "unrealized_pnl")?;
        let mut realized = read_f64(b, "realized_pnl")?;
        let mut margin = read_f64(b, "margin_used")?;
        let mut delta = read_f64(b, "delta_exposure")?;
        let mut beta = read_f64(b, "beta_benchmark")?;
        (0..b.num_rows())
            .map(|i| {
                Ok(PortfolioPosition {
                    position_id: take(&mut position_id, i, "position_id")?,
                    account_id: take(&mut account_id, i, "account_id")?,
                    venue: take(&mut venue, i, "venue")?,
                    asset_class: take_enum(&mut asset_class, i, "asset_class")?,
                    symbol: take(&mut symbol, i, "symbol")?,
                    net_qty: take(&mut net_qty, i, "net_qty")?,
                    avg_entry: take(&mut avg_entry, i, "avg_entry")?,
                    mark_price: take(&mut mark_price, i, "mark_price")?,
                    unrealized_pnl: take(&mut unrealized, i, "unrealized_pnl")?,
                    realized_pnl: take(&mut realized, i, "realized_pnl")?,
                    margin_used: take(&mut margin, i, "margin_used")?,
                    delta_exposure: take(&mut delta, i, "delta_exposure")?,
                    beta_benchmark: take(&mut beta, i, "beta_benchmark")?,
                })
            })
            .collect()
    }
}

// ---------------------------------------------------------------------------------------------
// VerifiedSignal
// ---------------------------------------------------------------------------------------------

impl Columnar for VerifiedSignal {
    const KIND: PrimitiveKind = PrimitiveKind::VerifiedSignal;

    fn to_record_batch(rows: &[Self]) -> Result<RecordBatch> {
        batch(
            Self::KIND,
            vec![
                strings(rows.iter().map(|r| r.signal_id.as_str())),
                strings(rows.iter().map(|r| r.author_id.as_str())),
                strings(rows.iter().map(|r| r.strategy_hash.as_str())),
                strings(rows.iter().map(|r| r.symbol.as_str())),
                strings(rows.iter().map(|r| r.direction.as_str())),
                millis(rows.iter().map(|r| r.entry_ts)),
                floats(rows.iter().map(|r| r.entry_price)),
                floats(rows.iter().map(|r| r.stop_price)),
                floats(rows.iter().map(|r| r.target_price)),
                opt_strings(rows.iter().map(|r| r.linked_execution_id.as_deref())),
                opt_millis(rows.iter().map(|r| r.resolution_ts)),
                opt_floats(rows.iter().map(|r| r.realized_r_multiple)),
                opt_floats(rows.iter().map(|r| r.sharpe_contribution)),
                floats(rows.iter().map(|r| r.reputation_score)),
            ],
        )
    }

    fn from_record_batch(b: &RecordBatch) -> Result<Vec<Self>> {
        let mut signal_id = read_strings(b, "signal_id")?;
        let mut author_id = read_strings(b, "author_id")?;
        let mut strategy_hash = read_strings(b, "strategy_hash")?;
        let mut symbol = read_strings(b, "symbol")?;
        let mut direction = read_strings(b, "direction")?;
        let mut entry_ts = read_millis(b, "entry_ts")?;
        let mut entry_price = read_f64(b, "entry_price")?;
        let mut stop_price = read_f64(b, "stop_price")?;
        let mut target_price = read_f64(b, "target_price")?;
        let mut linked = read_strings(b, "linked_execution_id")?;
        let resolution_ts = read_millis(b, "resolution_ts")?;
        let r_multiple = read_f64(b, "realized_r_multiple")?;
        let sharpe = read_f64(b, "sharpe_contribution")?;
        let mut reputation = read_f64(b, "reputation_score")?;
        (0..b.num_rows())
            .map(|i| {
                Ok(VerifiedSignal {
                    signal_id: take(&mut signal_id, i, "signal_id")?,
                    author_id: take(&mut author_id, i, "author_id")?,
                    strategy_hash: take(&mut strategy_hash, i, "strategy_hash")?,
                    symbol: take(&mut symbol, i, "symbol")?,
                    direction: take_enum(&mut direction, i, "direction")?,
                    entry_ts: take(&mut entry_ts, i, "entry_ts")?,
                    entry_price: take(&mut entry_price, i, "entry_price")?,
                    stop_price: take(&mut stop_price, i, "stop_price")?,
                    target_price: take(&mut target_price, i, "target_price")?,
                    linked_execution_id: linked[i].take(),
                    resolution_ts: resolution_ts[i],
                    realized_r_multiple: r_multiple[i],
                    sharpe_contribution: sharpe[i],
                    reputation_score: take(&mut reputation, i, "reputation_score")?,
                })
            })
            .collect()
    }
}
