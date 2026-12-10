//! Zero-copy column views over canonical record batches.
//!
//! Indicators and backtests read prices as plain `&[f64]` borrowed straight from Arrow buffers,
//! with no per-row allocation or conversion. A view only accepts the exact canonical types and
//! rejects nulls in required columns; pass foreign batches through
//! [`canonicalize`](super::canonicalize) first.

use arrow_array::cast::AsArray;
use arrow_array::types::{
    Float64Type, Int64Type, TimestampMillisecondType, TimestampNanosecondType,
};
use arrow_array::{Array, ArrowPrimitiveType, Float64Array, RecordBatch, StringArray};

use crate::error::{CoreError, Result};

fn exact<'a, T: ArrowPrimitiveType>(batch: &'a RecordBatch, name: &str) -> Result<&'a [T::Native]> {
    let array = batch
        .column_by_name(name)
        .ok_or_else(|| CoreError::MissingColumn {
            column: name.to_owned(),
        })?;
    let primitive = array
        .as_primitive_opt::<T>()
        .ok_or_else(|| CoreError::ColumnType {
            column: name.to_owned(),
            found: array.data_type().to_string(),
            reason: format!(
                "zero-copy view needs exactly {}; canonicalize first",
                T::DATA_TYPE
            ),
        })?;
    if let Some(row) = (0..primitive.len()).find(|&i| primitive.is_null(i)) {
        return Err(CoreError::NullValue {
            column: name.to_owned(),
            row,
        });
    }
    Ok(primitive.values())
}

fn exact_nullable_f64<'a>(batch: &'a RecordBatch, name: &str) -> Result<&'a Float64Array> {
    let array = batch
        .column_by_name(name)
        .ok_or_else(|| CoreError::MissingColumn {
            column: name.to_owned(),
        })?;
    array
        .as_primitive_opt::<Float64Type>()
        .ok_or_else(|| CoreError::ColumnType {
            column: name.to_owned(),
            found: array.data_type().to_string(),
            reason: "zero-copy view needs exactly Float64; canonicalize first".to_owned(),
        })
}

fn exact_strings<'a>(batch: &'a RecordBatch, name: &str) -> Result<&'a StringArray> {
    let array = batch
        .column_by_name(name)
        .ok_or_else(|| CoreError::MissingColumn {
            column: name.to_owned(),
        })?;
    let strings = array
        .as_string_opt::<i32>()
        .ok_or_else(|| CoreError::ColumnType {
            column: name.to_owned(),
            found: array.data_type().to_string(),
            reason: "zero-copy view needs exactly Utf8; canonicalize first".to_owned(),
        })?;
    if let Some(row) = (0..strings.len()).find(|&i| strings.is_null(i)) {
        return Err(CoreError::NullValue {
            column: name.to_owned(),
            row,
        });
    }
    Ok(strings)
}

/// Borrowed columns of a canonical `normalized_bars` batch.
#[derive(Debug, Clone, Copy)]
pub struct BarColumns<'a> {
    /// Symbols.
    pub symbol: &'a StringArray,
    /// Venues.
    pub venue: &'a StringArray,
    /// Timeframes.
    pub timeframe: &'a StringArray,
    /// Bar open times, epoch milliseconds.
    pub ts_open: &'a [i64],
    /// Opens.
    pub open: &'a [f64],
    /// Highs.
    pub high: &'a [f64],
    /// Lows.
    pub low: &'a [f64],
    /// Closes.
    pub close: &'a [f64],
    /// Base volumes.
    pub volume: &'a [f64],
    /// Quote volumes.
    pub quote_volume: &'a [f64],
    /// Trade counts.
    pub trades_count: &'a [i64],
    /// Funding rates (nullable).
    pub funding_rate: &'a Float64Array,
    /// Open interest (nullable).
    pub open_interest: &'a Float64Array,
}

impl<'a> BarColumns<'a> {
    /// Borrows the columns of a canonical bar batch without copying.
    pub fn try_new(batch: &'a RecordBatch) -> Result<Self> {
        Ok(BarColumns {
            symbol: exact_strings(batch, "symbol")?,
            venue: exact_strings(batch, "venue")?,
            timeframe: exact_strings(batch, "timeframe")?,
            ts_open: exact::<TimestampMillisecondType>(batch, "ts_open")?,
            open: exact::<Float64Type>(batch, "open")?,
            high: exact::<Float64Type>(batch, "high")?,
            low: exact::<Float64Type>(batch, "low")?,
            close: exact::<Float64Type>(batch, "close")?,
            volume: exact::<Float64Type>(batch, "volume")?,
            quote_volume: exact::<Float64Type>(batch, "quote_volume")?,
            trades_count: exact::<Int64Type>(batch, "trades_count")?,
            funding_rate: exact_nullable_f64(batch, "funding_rate")?,
            open_interest: exact_nullable_f64(batch, "open_interest")?,
        })
    }

    /// Number of bars.
    pub fn len(&self) -> usize {
        self.close.len()
    }

    /// True when the batch holds no bars.
    pub fn is_empty(&self) -> bool {
        self.close.is_empty()
    }
}

/// Borrowed columns of a canonical `normalized_ticks` batch.
#[derive(Debug, Clone, Copy)]
pub struct TickColumns<'a> {
    /// Symbols.
    pub symbol: &'a StringArray,
    /// Venues.
    pub venue: &'a StringArray,
    /// Trade times, epoch nanoseconds.
    pub ts_ns: &'a [i64],
    /// Prices.
    pub price: &'a [f64],
    /// Sizes.
    pub size: &'a [f64],
    /// Aggressor sides (`BUY` / `SELL`).
    pub aggressor_side: &'a StringArray,
    /// Venue trade ids.
    pub trade_id: &'a StringArray,
}

impl<'a> TickColumns<'a> {
    /// Borrows the columns of a canonical tick batch without copying.
    pub fn try_new(batch: &'a RecordBatch) -> Result<Self> {
        Ok(TickColumns {
            symbol: exact_strings(batch, "symbol")?,
            venue: exact_strings(batch, "venue")?,
            ts_ns: exact::<TimestampNanosecondType>(batch, "ts_ns")?,
            price: exact::<Float64Type>(batch, "price")?,
            size: exact::<Float64Type>(batch, "size")?,
            aggressor_side: exact_strings(batch, "aggressor_side")?,
            trade_id: exact_strings(batch, "trade_id")?,
        })
    }

    /// Number of ticks.
    pub fn len(&self) -> usize {
        self.price.len()
    }

    /// True when the batch holds no ticks.
    pub fn is_empty(&self) -> bool {
        self.price.is_empty()
    }

    /// Size signed by aggressor: `+size` for buys, `-size` for sells. This is the per-trade
    /// delta that footprint, CVD and absorption analytics accumulate. `None` when the side is
    /// not a canonical `BUY` / `SELL`.
    pub fn signed_size(&self, row: usize) -> Option<f64> {
        match self.aggressor_side.value(row) {
            "BUY" => Some(self.size[row]),
            "SELL" => Some(-self.size[row]),
            _ => None,
        }
    }
}
