//! The DDL rendered from the Rust Arrow schemas must match
//! `schemas/duckdb/001_canonical_primitives.sql` statement for statement.

use std::path::Path;

use quant_core::PrimitiveKind;
use quant_core::schema::{arrow_schema, create_table_sql, duckdb_type};

fn canonical_statements() -> Vec<String> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../schemas/duckdb/001_canonical_primitives.sql");
    let text = std::fs::read_to_string(&path).expect("canonical DDL is readable");
    let without_comments: String = text
        .lines()
        .map(|line| line.split("--").next().unwrap_or(""))
        .collect::<Vec<_>>()
        .join("\n");
    without_comments
        .split(';')
        .map(normalize)
        .filter(|s| !s.is_empty())
        .collect()
}

fn normalize(sql: &str) -> String {
    sql.trim_end_matches(';')
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

#[test]
fn rendered_ddl_matches_canonical_file() {
    let canonical = canonical_statements();
    assert_eq!(
        canonical.len(),
        PrimitiveKind::ALL.len(),
        "one CREATE TABLE per primitive"
    );
    for (kind, expected) in PrimitiveKind::ALL.iter().zip(&canonical) {
        let rendered = normalize(&create_table_sql(*kind));
        assert_eq!(
            &rendered,
            expected,
            "\n{} drifted from the canonical DDL.\nrendered:  {rendered}\ncanonical: {expected}",
            kind.table_name()
        );
    }
}

#[test]
fn every_arrow_type_has_a_duckdb_spelling() {
    for kind in PrimitiveKind::ALL {
        for field in arrow_schema(kind).fields() {
            assert!(
                duckdb_type(field.data_type()).is_some(),
                "{}.{} has unmapped type {}",
                kind.table_name(),
                field.name(),
                field.data_type()
            );
        }
    }
}
