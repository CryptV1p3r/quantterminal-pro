//! Parquet storage for the five primitives (native targets).
//!
//! Writing is a storage boundary: every row is validated first and the whole write is refused
//! if any row breaks a rule, so the lake never contains data the SDKs would reject. Files carry
//! `quantterminal.primitive` and `quantterminal.schema_version` key-value metadata.
//! Reading accepts Parquet from any engine (DuckDB, Polars, PyArrow) through the tolerant
//! decoder in [`crate::columnar`].

use std::fs::File;
use std::path::Path;

use arrow_array::RecordBatch;
use parquet::arrow::ArrowWriter;
use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
use parquet::basic::{Compression, ZstdLevel};
use parquet::file::metadata::KeyValue;
use parquet::file::properties::WriterProperties;

use crate::columnar::Columnar;
use crate::error::Result;
use crate::schema::{PRIMITIVE_METADATA_KEY, SCHEMA_VERSION, SCHEMA_VERSION_METADATA_KEY};
use crate::validation::{Validate, ensure_all_valid};

/// Knobs for [`write_parquet`].
#[derive(Debug, Clone, Copy)]
pub struct ParquetWriteOptions {
    /// ZSTD level, 1..=22.
    pub zstd_level: i32,
    /// Maximum rows per row group.
    pub max_row_group_size: usize,
    /// Rows encoded per Arrow batch while writing.
    pub batch_size: usize,
}

impl Default for ParquetWriteOptions {
    fn default() -> Self {
        ParquetWriteOptions {
            zstd_level: 3,
            max_row_group_size: 1 << 20,
            batch_size: 64 * 1024,
        }
    }
}

/// Validates every row, then writes them to a ZSTD-compressed Parquet file at `path`.
pub fn write_parquet<T: Columnar + Validate>(
    path: &Path,
    rows: &[T],
    options: ParquetWriteOptions,
) -> Result<()> {
    ensure_all_valid(rows)?;
    let properties = WriterProperties::builder()
        .set_compression(Compression::ZSTD(ZstdLevel::try_new(options.zstd_level)?))
        .set_max_row_group_row_count(Some(options.max_row_group_size))
        .set_key_value_metadata(Some(vec![
            KeyValue::new(
                PRIMITIVE_METADATA_KEY.to_owned(),
                T::KIND.type_name().to_owned(),
            ),
            KeyValue::new(
                SCHEMA_VERSION_METADATA_KEY.to_owned(),
                SCHEMA_VERSION.to_owned(),
            ),
        ]))
        .build();
    let file = File::create(path)?;
    let mut writer = ArrowWriter::try_new(file, T::schema(), Some(properties))?;
    for chunk in rows.chunks(options.batch_size.max(1)) {
        writer.write(&T::to_record_batch(chunk)?)?;
    }
    writer.close()?;
    Ok(())
}

/// Reads every record batch of a Parquet file as stored.
pub fn read_parquet_batches(path: &Path) -> Result<Vec<RecordBatch>> {
    let reader = ParquetRecordBatchReaderBuilder::try_new(File::open(path)?)?.build()?;
    Ok(reader.collect::<std::result::Result<Vec<_>, _>>()?)
}

/// Reads and decodes a Parquet file of one primitive.
pub fn read_parquet<T: Columnar>(path: &Path) -> Result<Vec<T>> {
    let mut rows = Vec::new();
    for batch in read_parquet_batches(path)? {
        rows.extend(T::from_record_batch(&batch)?);
    }
    Ok(rows)
}

/// The `quantterminal.primitive` metadata of a file, if present.
pub fn stored_primitive(path: &Path) -> Result<Option<String>> {
    let builder = ParquetRecordBatchReaderBuilder::try_new(File::open(path)?)?;
    Ok(builder
        .metadata()
        .file_metadata()
        .key_value_metadata()
        .and_then(|kv| kv.iter().find(|e| e.key == PRIMITIVE_METADATA_KEY))
        .and_then(|e| e.value.clone()))
}
