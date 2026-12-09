//! wasm-bindgen exports for the browser and mobile build.
//!
//! Values cross the boundary as JSON text in the canonical wire format, so the browser runs the
//! exact validation code that the native conformance tests exercise.

use wasm_bindgen::prelude::*;

use crate::primitives::PrimitiveKind;
use crate::schema;
use crate::validation::validate_json;

/// Validates one primitive given as JSON. `primitive` is a type name (`NormalizedBar`) or a
/// table name (`normalized_bars`). Returns the issues as a JSON array; throws on decode errors.
#[wasm_bindgen(js_name = validatePrimitiveJson)]
pub fn validate_primitive_json(primitive: &str, json: &str) -> Result<String, JsError> {
    let kind = PrimitiveKind::parse(primitive).map_err(|e| JsError::new(&e.to_string()))?;
    let issues = validate_json(kind, json).map_err(|e| JsError::new(&e.to_string()))?;
    serde_json::to_string(&issues).map_err(|e| JsError::new(&e.to_string()))
}

/// The canonical DuckDB DDL, for DuckDB-WASM in the browser.
#[wasm_bindgen(js_name = canonicalDdl)]
pub fn canonical_ddl() -> String {
    schema::canonical_ddl()
}
