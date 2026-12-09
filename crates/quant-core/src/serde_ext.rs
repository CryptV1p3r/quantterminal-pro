//! Wire-format helpers that serde derive cannot express on its own.

/// `ts_ns` is an i64 of epoch nanoseconds. Values exceed 2^53, so the canonical JSON form is a
/// decimal string matching `^-?[0-9]+$`; a JSON integer is also accepted on input.
pub(crate) mod i64_as_decimal_string {
    use std::fmt;

    use serde::de::{self, Visitor};
    use serde::{Deserializer, Serializer};

    pub(crate) fn serialize<S: Serializer>(value: &i64, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(value)
    }

    pub(crate) fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<i64, D::Error> {
        deserializer.deserialize_any(DecimalI64)
    }

    /// Parses the canonical decimal form. Shared with the WASM bridge and tests.
    pub(crate) fn parse(text: &str) -> Option<i64> {
        let digits = text.strip_prefix('-').unwrap_or(text);
        if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        text.parse::<i64>().ok()
    }

    struct DecimalI64;

    impl Visitor<'_> for DecimalI64 {
        type Value = i64;

        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("a signed 64-bit integer or its decimal string")
        }

        fn visit_i64<E: de::Error>(self, v: i64) -> Result<i64, E> {
            Ok(v)
        }

        fn visit_u64<E: de::Error>(self, v: u64) -> Result<i64, E> {
            i64::try_from(v).map_err(|_| E::custom(format!("{v} overflows int64")))
        }

        fn visit_str<E: de::Error>(self, v: &str) -> Result<i64, E> {
            parse(v).ok_or_else(|| E::custom(format!("{v:?} is not a decimal int64")))
        }
    }
}
