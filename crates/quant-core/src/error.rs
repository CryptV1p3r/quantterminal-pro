//! Error type shared by every module of the crate.

use arrow_schema::ArrowError;

use crate::validation::Issue;

/// Result alias used across the crate.
pub type Result<T, E = CoreError> = std::result::Result<T, E>;

/// Every failure the core can report.
#[derive(Debug, thiserror::Error)]
pub enum CoreError {
    /// JSON did not match the wire format (missing field, wrong type, unknown key or variant).
    #[error("decode error: {0}")]
    Decode(#[from] serde_json::Error),

    /// A string did not name a variant of a canonical enumeration.
    #[error("unknown {enum_name} variant {value:?}")]
    UnknownVariant {
        /// Rust name of the enumeration.
        enum_name: &'static str,
        /// The rejected text.
        value: String,
    },

    /// The name passed to a dynamic API is not one of the five primitives.
    #[error("unknown primitive {0:?}")]
    UnknownPrimitive(String),

    /// A record batch lacks a column the primitive requires.
    #[error("missing column {column:?}")]
    MissingColumn {
        /// Column path, e.g. `stop_loss_leg.status`.
        column: String,
    },

    /// A column could not be read as the type the primitive requires.
    #[error("column {column:?} has incompatible type {found}: {reason}")]
    ColumnType {
        /// Column path.
        column: String,
        /// Arrow type that was found.
        found: String,
        /// Why it was rejected.
        reason: String,
    },

    /// A required value was null.
    #[error("null in required column {column:?} at row {row}")]
    NullValue {
        /// Column path.
        column: String,
        /// Zero-based row index inside the batch.
        row: usize,
    },

    /// A row failed validation and was refused at a storage boundary.
    #[error("row {row} failed validation: {issues:?}")]
    Invalid {
        /// Zero-based row index in the input slice.
        row: usize,
        /// Every rule the row broke.
        issues: Vec<Issue>,
    },

    /// Arrow kernel failure.
    #[error("arrow: {0}")]
    Arrow(#[from] ArrowError),

    /// Parquet reader or writer failure.
    #[cfg(feature = "parquet")]
    #[error("parquet: {0}")]
    Parquet(#[from] parquet::errors::ParquetError),

    /// An indicator could not be computed.
    #[error("indicator: {0}")]
    Indicator(#[from] crate::indicators::IndicatorError),

    /// File system failure.
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
}
