//! Loader for `schemas/conformance/*.json`, shared by the integration tests and the
//! `parquet_fixtures` example.

#![allow(dead_code)]

use std::path::{Path, PathBuf};

use quant_core::PrimitiveKind;
use serde::Deserialize;
use serde_json::Value;

/// Default location of the conformance suite inside the monorepo.
pub fn default_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../schemas/conformance")
}

/// File name of a primitive's fixtures.
pub fn file_name(kind: PrimitiveKind) -> String {
    format!("{}.json", kind.table_name().replace("normalized_", ""))
}

/// One `invalid` case: the value and the exact issues it must produce.
#[derive(Debug, Deserialize)]
pub struct InvalidCase {
    pub name: String,
    pub value: Value,
    pub issues: Vec<ExpectedIssue>,
}

/// Expected `(code, field)` pair.
#[derive(Debug, Deserialize, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct ExpectedIssue {
    pub code: String,
    pub field: String,
}

/// A named fixture value.
#[derive(Debug, Deserialize)]
pub struct NamedCase {
    pub name: String,
    pub value: Value,
}

/// A whole conformance file.
#[derive(Debug, Deserialize)]
pub struct Suite {
    pub primitive: String,
    pub valid: Vec<NamedCase>,
    pub invalid: Vec<InvalidCase>,
    pub malformed: Vec<NamedCase>,
}

/// Loads the suite of one primitive.
pub fn load(dir: &Path, kind: PrimitiveKind) -> Suite {
    let path = dir.join(file_name(kind));
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("cannot read {}: {e}", path.display()));
    let suite: Suite = serde_json::from_str(&text)
        .unwrap_or_else(|e| panic!("cannot parse {}: {e}", path.display()));
    assert_eq!(
        suite.primitive,
        kind.type_name(),
        "{} names the wrong primitive",
        path.display()
    );
    suite
}
