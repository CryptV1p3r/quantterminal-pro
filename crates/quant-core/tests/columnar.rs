//! Arrow and Parquet behaviour of the five primitives.

mod support;

use std::fmt::Debug;
use std::sync::Arc;

use arrow_array::{
    ArrayRef, Float32Array, Float64Array, Int32Array, LargeStringArray, RecordBatch, StringArray,
    TimestampMicrosecondArray,
};
use arrow_schema::{DataType, Field, Schema, TimeUnit};
use quant_core::columnar::views::{BarColumns, TickColumns};
use quant_core::columnar::{Columnar, canonicalize};
use quant_core::parquet_io::{
    ParquetWriteOptions, read_parquet, read_parquet_batches, stored_primitive, write_parquet,
};
use quant_core::{
    BracketOrder, CoreError, NormalizedBar, NormalizedTick, PortfolioPosition, PrimitiveKind,
    Validate, VerifiedSignal,
};
use serde::de::DeserializeOwned;
use support::fixtures;

fn valid<T: DeserializeOwned>(kind: PrimitiveKind) -> Vec<T> {
    fixtures::load(&fixtures::default_dir(), kind)
        .valid
        .into_iter()
        .map(|c| serde_json::from_value(c.value).expect("valid fixture decodes"))
        .collect()
}

fn arrow_round_trip<T>(kind: PrimitiveKind)
where
    T: Columnar + DeserializeOwned + PartialEq + Debug + Clone,
{
    let rows: Vec<T> = valid(kind);
    let batch = T::to_record_batch(&rows).expect("encode");
    assert_eq!(
        batch.schema(),
        T::schema(),
        "encoder emits the canonical schema"
    );
    assert_eq!(batch.num_rows(), rows.len());
    assert_eq!(T::from_record_batch(&batch).expect("decode"), rows);
    let sliced = batch.slice(1, rows.len() - 1);
    assert_eq!(
        T::from_record_batch(&sliced).expect("decode slice"),
        rows[1..].to_vec()
    );
    let empty = T::to_record_batch(&[]).expect("encode empty");
    assert!(
        T::from_record_batch(&empty)
            .expect("decode empty")
            .is_empty()
    );
}

#[test]
fn arrow_round_trips() {
    arrow_round_trip::<NormalizedBar>(PrimitiveKind::Bar);
    arrow_round_trip::<NormalizedTick>(PrimitiveKind::Tick);
    arrow_round_trip::<BracketOrder>(PrimitiveKind::BracketOrder);
    arrow_round_trip::<PortfolioPosition>(PrimitiveKind::PortfolioPosition);
    arrow_round_trip::<VerifiedSignal>(PrimitiveKind::VerifiedSignal);
}

fn parquet_round_trip<T>(kind: PrimitiveKind)
where
    T: Columnar + Validate + DeserializeOwned + PartialEq + Debug,
{
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join(format!("{}.parquet", kind.table_name()));
    let rows: Vec<T> = valid(kind);
    let options = ParquetWriteOptions {
        batch_size: 2,
        max_row_group_size: 3,
        ..Default::default()
    };
    write_parquet(&path, &rows, options).expect("write");
    assert_eq!(read_parquet::<T>(&path).expect("read"), rows);
    assert_eq!(
        stored_primitive(&path).expect("metadata").as_deref(),
        Some(kind.type_name())
    );
}

#[test]
fn parquet_round_trips() {
    parquet_round_trip::<NormalizedBar>(PrimitiveKind::Bar);
    parquet_round_trip::<NormalizedTick>(PrimitiveKind::Tick);
    parquet_round_trip::<BracketOrder>(PrimitiveKind::BracketOrder);
    parquet_round_trip::<PortfolioPosition>(PrimitiveKind::PortfolioPosition);
    parquet_round_trip::<VerifiedSignal>(PrimitiveKind::VerifiedSignal);
}

#[test]
fn parquet_writer_refuses_invalid_rows() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("bars.parquet");
    let mut rows: Vec<NormalizedBar> = valid(PrimitiveKind::Bar);
    rows[2].high = rows[2].open.max(rows[2].close) - 1.0;
    match write_parquet(&path, &rows, ParquetWriteOptions::default()) {
        Err(CoreError::Invalid { row, issues }) => {
            assert_eq!(row, 2);
            assert_eq!(issues.len(), 1);
        }
        other => panic!("expected Invalid, got {other:?}"),
    }
    assert!(!path.exists(), "nothing is written when validation fails");
}

#[test]
fn bar_view_is_zero_copy() {
    let rows: Vec<NormalizedBar> = valid(PrimitiveKind::Bar);
    let batch = NormalizedBar::to_record_batch(&rows).expect("encode");
    let view = BarColumns::try_new(&batch).expect("canonical batch has a view");
    assert_eq!(view.len(), rows.len());
    assert_eq!(
        view.close,
        rows.iter().map(|r| r.close).collect::<Vec<_>>().as_slice()
    );
    assert_eq!(
        view.ts_open,
        rows.iter()
            .map(|r| r.ts_open)
            .collect::<Vec<_>>()
            .as_slice()
    );
    let close_buffer = batch
        .column_by_name("close")
        .and_then(|c| c.as_any().downcast_ref::<Float64Array>())
        .expect("close column");
    assert!(
        std::ptr::eq(view.close.as_ptr(), close_buffer.values().as_ptr()),
        "no copy"
    );
}

#[test]
fn tick_view_signs_size_by_aggressor() {
    let rows: Vec<NormalizedTick> = valid(PrimitiveKind::Tick);
    let batch = NormalizedTick::to_record_batch(&rows).expect("encode");
    let view = TickColumns::try_new(&batch).expect("view");
    let signed: Vec<f64> = (0..view.len())
        .map(|i| view.signed_size(i).expect("canonical side"))
        .collect();
    assert_eq!(signed, vec![0.015, -3.0, -1.25]);
}

#[test]
fn view_rejects_non_canonical_types() {
    let rows: Vec<NormalizedBar> = valid(PrimitiveKind::Bar);
    let batch = NormalizedBar::to_record_batch(&rows).expect("encode");
    let foreign = widen_bar_batch(&batch);
    assert!(matches!(
        BarColumns::try_new(&foreign),
        Err(CoreError::ColumnType { .. })
    ));
    let fixed = canonicalize::<NormalizedBar>(&foreign).expect("canonicalize");
    assert!(BarColumns::try_new(&fixed).is_ok());
}

/// Rewrites a canonical bar batch the way another engine might store it: LargeUtf8 strings,
/// microsecond UTC timestamps, Float32 volume, Int32 trade counts, reordered columns.
fn widen_bar_batch(batch: &RecordBatch) -> RecordBatch {
    let rows = NormalizedBar::from_record_batch(batch).expect("decode");
    let large = |f: fn(&NormalizedBar) -> &str| -> ArrayRef {
        Arc::new(LargeStringArray::from_iter_values(rows.iter().map(f)))
    };
    let f64s = |f: fn(&NormalizedBar) -> f64| -> ArrayRef {
        Arc::new(Float64Array::from_iter_values(rows.iter().map(f)))
    };
    let micros = TimestampMicrosecondArray::from_iter_values(rows.iter().map(|r| r.ts_open * 1000))
        .with_timezone("UTC");
    let fields = vec![
        Field::new("close", DataType::Float64, true),
        Field::new("symbol", DataType::LargeUtf8, true),
        Field::new("venue", DataType::LargeUtf8, true),
        Field::new("asset_class", DataType::LargeUtf8, true),
        Field::new("timeframe", DataType::LargeUtf8, true),
        Field::new(
            "ts_open",
            DataType::Timestamp(TimeUnit::Microsecond, Some("UTC".into())),
            true,
        ),
        Field::new("open", DataType::Float64, true),
        Field::new("high", DataType::Float64, true),
        Field::new("low", DataType::Float64, true),
        Field::new("volume", DataType::Float32, true),
        Field::new("quote_volume", DataType::Float64, true),
        Field::new("trades_count", DataType::Int32, true),
        Field::new("funding_rate", DataType::Float64, true),
        Field::new("open_interest", DataType::Float64, true),
    ];
    let columns: Vec<ArrayRef> = vec![
        f64s(|r| r.close),
        large(|r| r.symbol.as_str()),
        large(|r| r.venue.as_str()),
        large(|r| r.asset_class.as_str()),
        large(|r| r.timeframe.as_str()),
        Arc::new(micros),
        f64s(|r| r.open),
        f64s(|r| r.high),
        f64s(|r| r.low),
        Arc::new(Float32Array::from_iter_values(
            rows.iter().map(|r| r.volume as f32),
        )),
        f64s(|r| r.quote_volume),
        Arc::new(Int32Array::from_iter_values(
            rows.iter().map(|r| r.trades_count as i32),
        )),
        Arc::new(
            rows.iter()
                .map(|r| r.funding_rate)
                .collect::<Float64Array>(),
        ),
        Arc::new(
            rows.iter()
                .map(|r| r.open_interest)
                .collect::<Float64Array>(),
        ),
    ];
    RecordBatch::try_new(Arc::new(Schema::new(fields)), columns).expect("foreign batch")
}

#[test]
fn tolerant_decoder_reads_foreign_layouts() {
    let rows: Vec<NormalizedBar> = valid(PrimitiveKind::Bar);
    let foreign = widen_bar_batch(&NormalizedBar::to_record_batch(&rows).expect("encode"));
    let decoded = NormalizedBar::from_record_batch(&foreign).expect("decode foreign layout");
    for (got, want) in decoded.iter().zip(&rows) {
        assert_eq!(got.ts_open, want.ts_open);
        assert_eq!(got.symbol, want.symbol);
        assert_eq!(got.trades_count, want.trades_count);
        assert_eq!(got.volume, f64::from(want.volume as f32));
    }
}

#[test]
fn decoder_refuses_meaning_changing_conversions() {
    let schema = Schema::new(vec![Field::new("open", DataType::Utf8, false)]);
    let batch = RecordBatch::try_new(
        Arc::new(schema),
        vec![Arc::new(StringArray::from(vec!["100.5"])) as ArrayRef],
    )
    .expect("batch");
    let err = NormalizedBar::from_record_batch(&batch).expect_err("must refuse");
    assert!(
        matches!(
            &err,
            CoreError::MissingColumn { .. } | CoreError::ColumnType { .. }
        ),
        "{err:?}"
    );

    let rows: Vec<NormalizedBar> = valid(PrimitiveKind::Bar);
    let batch = NormalizedBar::to_record_batch(&rows).expect("encode");
    let mut columns = batch.columns().to_vec();
    let open_index = batch.schema().index_of("open").expect("open");
    columns[open_index] = Arc::new(StringArray::from_iter_values(rows.iter().map(|_| "1.0")));
    let mut fields: Vec<Field> = batch
        .schema()
        .fields()
        .iter()
        .map(|f| f.as_ref().clone())
        .collect();
    fields[open_index] = Field::new("open", DataType::Utf8, false);
    let bad = RecordBatch::try_new(Arc::new(Schema::new(fields)), columns).expect("batch");
    match NormalizedBar::from_record_batch(&bad) {
        Err(CoreError::ColumnType { column, .. }) => assert_eq!(column, "open"),
        other => panic!("expected ColumnType for open, got {other:?}"),
    }
}

#[test]
fn decoder_reports_nulls_in_required_columns() {
    let rows: Vec<NormalizedBar> = valid(PrimitiveKind::Bar);
    let batch = NormalizedBar::to_record_batch(&rows).expect("encode");
    let mut columns = batch.columns().to_vec();
    let mut fields: Vec<Field> = batch
        .schema()
        .fields()
        .iter()
        .map(|f| f.as_ref().clone())
        .collect();
    let i = batch.schema().index_of("close").expect("close");
    columns[i] = Arc::new(Float64Array::from(vec![
        Some(1.0),
        None,
        Some(1.0),
        Some(1.0),
    ]));
    fields[i] = Field::new("close", DataType::Float64, true);
    let bad = RecordBatch::try_new(Arc::new(Schema::new(fields)), columns).expect("batch");
    match NormalizedBar::from_record_batch(&bad) {
        Err(CoreError::NullValue { column, row }) => {
            assert_eq!((column.as_str(), row), ("close", 1))
        }
        other => panic!("expected NullValue, got {other:?}"),
    }
}

#[test]
fn parquet_batches_keep_canonical_schema() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("orders.parquet");
    let rows: Vec<BracketOrder> = valid(PrimitiveKind::BracketOrder);
    write_parquet(&path, &rows, ParquetWriteOptions::default()).expect("write");
    let batches = read_parquet_batches(&path).expect("read");
    let schema = batches[0].schema();
    assert_eq!(schema.fields(), BracketOrder::schema().fields());
}
