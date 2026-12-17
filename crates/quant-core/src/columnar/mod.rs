//! Arrow `RecordBatch` encoding and decoding for the five primitives.
//!
//! * [`Columnar::to_record_batch`] always produces the canonical layout of
//!   [`crate::schema::arrow_schema`].
//! * [`Columnar::from_record_batch`] is tolerant of what other engines write: columns are found
//!   by name, nested child nullability is ignored, and leaf types are converted when the
//!   conversion is lossless in meaning (string encodings, integer/float widening, timestamp units,
//!   UTC time zones). Anything else is an error, never a silent reinterpretation.
//! * [`views`] exposes zero-copy `&[f64]` / `&[i64]` slices of canonical batches for the
//!   indicator and backtest hot paths.

mod impls;
pub mod views;

use std::sync::Arc;

use arrow_array::cast::AsArray;
use arrow_array::types::{
    Float64Type, Int64Type, TimestampMillisecondType, TimestampNanosecondType,
};
use arrow_array::{
    Array, ArrayRef, Float64Array, RecordBatch, StringArray, StructArray, TimestampMillisecondArray,
};
use arrow_cast::cast;
use arrow_schema::{DataType, SchemaRef, TimeUnit};

use crate::error::{CoreError, Result};
use crate::primitives::PrimitiveKind;
use crate::schema::arrow_schema;

/// Arrow conversion implemented by every primitive.
pub trait Columnar: Sized {
    /// Which primitive this is.
    const KIND: PrimitiveKind;

    /// Canonical Arrow schema.
    fn schema() -> SchemaRef {
        arrow_schema(Self::KIND)
    }

    /// Encodes rows into one canonical record batch.
    fn to_record_batch(rows: &[Self]) -> Result<RecordBatch>;

    /// Decodes a batch written by any engine whose columns are compatible.
    fn from_record_batch(batch: &RecordBatch) -> Result<Vec<Self>>;
}

/// Re-encodes a compatible batch into the canonical layout (exact types, canonical column order).
pub fn canonicalize<T: Columnar>(batch: &RecordBatch) -> Result<RecordBatch> {
    T::to_record_batch(&T::from_record_batch(batch)?)
}

// ---------------------------------------------------------------------------------------------
// Encoding helpers
// ---------------------------------------------------------------------------------------------

pub(crate) fn strings<'a>(values: impl Iterator<Item = &'a str>) -> ArrayRef {
    Arc::new(StringArray::from_iter_values(values))
}

pub(crate) fn opt_strings<'a>(values: impl Iterator<Item = Option<&'a str>>) -> ArrayRef {
    Arc::new(values.collect::<StringArray>())
}

pub(crate) fn floats(values: impl Iterator<Item = f64>) -> ArrayRef {
    Arc::new(Float64Array::from_iter_values(values))
}

pub(crate) fn opt_floats(values: impl Iterator<Item = Option<f64>>) -> ArrayRef {
    Arc::new(values.collect::<Float64Array>())
}

pub(crate) fn millis(values: impl Iterator<Item = i64>) -> ArrayRef {
    Arc::new(TimestampMillisecondArray::from_iter_values(values))
}

pub(crate) fn opt_millis(values: impl Iterator<Item = Option<i64>>) -> ArrayRef {
    Arc::new(values.collect::<TimestampMillisecondArray>())
}

// ---------------------------------------------------------------------------------------------
// Decoding helpers
// ---------------------------------------------------------------------------------------------

/// Something columns can be looked up in by name: a record batch or a struct array.
pub(crate) trait ColumnSource {
    fn lookup(&self, name: &str) -> Option<&ArrayRef>;
    fn prefix(&self) -> &str;

    fn path(&self, name: &str) -> String {
        if self.prefix().is_empty() {
            name.to_owned()
        } else {
            format!("{}.{name}", self.prefix())
        }
    }

    fn require(&self, name: &str) -> Result<(&ArrayRef, String)> {
        let path = self.path(name);
        match self.lookup(name) {
            Some(array) => Ok((array, path)),
            None => Err(CoreError::MissingColumn { column: path }),
        }
    }
}

impl ColumnSource for RecordBatch {
    fn lookup(&self, name: &str) -> Option<&ArrayRef> {
        self.column_by_name(name)
    }

    fn prefix(&self) -> &str {
        ""
    }
}

/// Struct array viewed as a column source with a path prefix for error messages.
pub(crate) struct StructSource<'a> {
    pub(crate) array: &'a StructArray,
    pub(crate) prefix: String,
}

impl ColumnSource for StructSource<'_> {
    fn lookup(&self, name: &str) -> Option<&ArrayRef> {
        self.array.column_by_name(name)
    }

    fn prefix(&self) -> &str {
        &self.prefix
    }
}

fn is_utc(tz: &str) -> bool {
    matches!(
        tz,
        "UTC" | "utc" | "Etc/UTC" | "Z" | "+00:00" | "+0000" | "00:00"
    )
}

fn is_string_type(data_type: &DataType) -> bool {
    matches!(
        data_type,
        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View
    )
}

/// Conversions that preserve meaning. Everything else is refused.
fn lossless(from: &DataType, to: &DataType) -> bool {
    use DataType::*;
    match to {
        Utf8 => is_string_type(from) || matches!(from, Dictionary(_, v) if is_string_type(v)),
        Float64 => from.is_numeric(),
        Int64 => from.is_integer(),
        Timestamp(_, None) => match from {
            Timestamp(_, None) => true,
            Timestamp(_, Some(tz)) => is_utc(tz),
            _ => false,
        },
        _ => false,
    }
}

fn convert(array: &ArrayRef, to: &DataType, path: &str) -> Result<ArrayRef> {
    if array.data_type() == to {
        return Ok(Arc::clone(array));
    }
    let refuse = |reason: String| CoreError::ColumnType {
        column: path.to_owned(),
        found: array.data_type().to_string(),
        reason,
    };
    if !lossless(array.data_type(), to) {
        return Err(refuse(format!("cannot be read as {to}")));
    }
    let converted = cast(array, to).map_err(|e| refuse(e.to_string()))?;
    if converted.null_count() != array.null_count() {
        return Err(refuse(format!("values overflow {to}")));
    }
    Ok(converted)
}

pub(crate) fn read_strings(src: &impl ColumnSource, name: &str) -> Result<Vec<Option<String>>> {
    let (array, path) = src.require(name)?;
    let converted = convert(array, &DataType::Utf8, &path)?;
    Ok(converted
        .as_string::<i32>()
        .iter()
        .map(|v| v.map(str::to_owned))
        .collect())
}

pub(crate) fn read_f64(src: &impl ColumnSource, name: &str) -> Result<Vec<Option<f64>>> {
    let (array, path) = src.require(name)?;
    let converted = convert(array, &DataType::Float64, &path)?;
    Ok(converted.as_primitive::<Float64Type>().iter().collect())
}

pub(crate) fn read_i64(src: &impl ColumnSource, name: &str) -> Result<Vec<Option<i64>>> {
    let (array, path) = src.require(name)?;
    let converted = convert(array, &DataType::Int64, &path)?;
    Ok(converted.as_primitive::<Int64Type>().iter().collect())
}

pub(crate) fn read_millis(src: &impl ColumnSource, name: &str) -> Result<Vec<Option<i64>>> {
    let (array, path) = src.require(name)?;
    let converted = convert(
        array,
        &DataType::Timestamp(TimeUnit::Millisecond, None),
        &path,
    )?;
    Ok(converted
        .as_primitive::<TimestampMillisecondType>()
        .iter()
        .collect())
}

pub(crate) fn read_nanos(src: &impl ColumnSource, name: &str) -> Result<Vec<Option<i64>>> {
    let (array, path) = src.require(name)?;
    let converted = convert(
        array,
        &DataType::Timestamp(TimeUnit::Nanosecond, None),
        &path,
    )?;
    Ok(converted
        .as_primitive::<TimestampNanosecondType>()
        .iter()
        .collect())
}

pub(crate) fn read_struct<'a>(src: &'a impl ColumnSource, name: &str) -> Result<StructSource<'a>> {
    let (array, path) = src.require(name)?;
    match array.as_struct_opt() {
        Some(array) => Ok(StructSource {
            array,
            prefix: path,
        }),
        None => Err(CoreError::ColumnType {
            column: path,
            found: array.data_type().to_string(),
            reason: "expected a struct".to_owned(),
        }),
    }
}

/// Values array plus per-row `[start, end)` ranges of a `List` or `LargeList` column.
pub(crate) struct ListParts {
    pub(crate) values: ArrayRef,
    pub(crate) ranges: Vec<Option<(usize, usize)>>,
    pub(crate) path: String,
}

pub(crate) fn read_list(src: &impl ColumnSource, name: &str) -> Result<ListParts> {
    let (array, path) = src.require(name)?;
    fn parts<O: arrow_array::OffsetSizeTrait>(
        list: &arrow_array::GenericListArray<O>,
        path: String,
    ) -> ListParts {
        let offsets = list.value_offsets();
        let ranges = (0..list.len())
            .map(|i| (!list.is_null(i)).then(|| (offsets[i].as_usize(), offsets[i + 1].as_usize())))
            .collect();
        ListParts {
            values: Arc::clone(list.values()),
            ranges,
            path,
        }
    }
    if let Some(list) = array.as_list_opt::<i32>() {
        Ok(parts(list, path))
    } else if let Some(list) = array.as_list_opt::<i64>() {
        Ok(parts(list, path))
    } else {
        Err(CoreError::ColumnType {
            column: path,
            found: array.data_type().to_string(),
            reason: "expected a list".to_owned(),
        })
    }
}

/// Moves the value out of a decoded column, failing on null.
pub(crate) fn take<T>(column: &mut [Option<T>], row: usize, path: &str) -> Result<T> {
    column[row].take().ok_or_else(|| CoreError::NullValue {
        column: path.to_owned(),
        row,
    })
}

/// Moves a string out of a decoded column and parses it as an enumeration.
pub(crate) fn take_enum<T: std::str::FromStr<Err = CoreError>>(
    column: &mut [Option<String>],
    row: usize,
    path: &str,
) -> Result<T> {
    take(column, row, path)?.parse()
}
