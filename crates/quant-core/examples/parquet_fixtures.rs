//! Cross-language Parquet round-trip driver.
//!
//! ```text
//! cargo run -p quant-core --example parquet_fixtures -- write  <conformance_dir> <out_dir>
//! cargo run -p quant-core --example parquet_fixtures -- verify <conformance_dir> <in_dir>
//! ```
//!
//! `write` encodes every valid conformance fixture to `<out_dir>/<table>.parquet`.
//! `verify` decodes `<in_dir>/<table>.parquet` (written by any engine, e.g. DuckDB) and checks
//! that it holds exactly the valid fixtures. The Python test suite runs both directions.

#[path = "../tests/support/fixtures.rs"]
mod fixtures;

use std::path::{Path, PathBuf};
use std::process::ExitCode;

use quant_core::columnar::Columnar;
use quant_core::parquet_io::{ParquetWriteOptions, read_parquet, write_parquet};
use quant_core::{
    BracketOrder, NormalizedBar, NormalizedTick, PortfolioPosition, PrimitiveKind, Validate,
    VerifiedSignal,
};
use serde::Serialize;
use serde::de::DeserializeOwned;

fn valid_rows<T: DeserializeOwned>(dir: &Path, kind: PrimitiveKind) -> Vec<T> {
    fixtures::load(dir, kind)
        .valid
        .into_iter()
        .map(|case| {
            serde_json::from_value(case.value)
                .unwrap_or_else(|e| panic!("{} fixture {:?}: {e}", kind.type_name(), case.name))
        })
        .collect()
}

fn canonical_json<T: Serialize>(rows: &[T]) -> Vec<String> {
    let mut out: Vec<String> = rows
        .iter()
        .map(|r| serde_json::to_string(r).expect("primitives serialize"))
        .collect();
    out.sort();
    out
}

fn write_one<T>(fixtures: &Path, out: &Path) -> Result<String, String>
where
    T: Columnar + Validate + DeserializeOwned,
{
    let rows: Vec<T> = valid_rows(fixtures, T::KIND);
    let path = out.join(format!("{}.parquet", T::KIND.table_name()));
    write_parquet(&path, &rows, ParquetWriteOptions::default()).map_err(|e| e.to_string())?;
    Ok(format!("wrote {} rows to {}", rows.len(), path.display()))
}

fn verify_one<T>(fixtures: &Path, input: &Path) -> Result<String, String>
where
    T: Columnar + Validate + DeserializeOwned + Serialize,
{
    let expected: Vec<T> = valid_rows(fixtures, T::KIND);
    let path = input.join(format!("{}.parquet", T::KIND.table_name()));
    let actual: Vec<T> = read_parquet(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    if let Some((i, issues)) = actual
        .iter()
        .map(Validate::validate)
        .enumerate()
        .find(|(_, v)| !v.is_empty())
    {
        return Err(format!(
            "{}: row {i} invalid after round trip: {issues:?}",
            path.display()
        ));
    }
    let (want, got) = (canonical_json(&expected), canonical_json(&actual));
    if want != got {
        return Err(format!(
            "{}: contents differ\n  expected: {want:#?}\n  actual:   {got:#?}",
            path.display()
        ));
    }
    Ok(format!(
        "verified {} rows in {}",
        actual.len(),
        path.display()
    ))
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (mode, fixtures, dir) = match args.as_slice() {
        [mode, fixtures, dir] => (mode.as_str(), PathBuf::from(fixtures), PathBuf::from(dir)),
        _ => {
            eprintln!("usage: parquet_fixtures <write|verify> <conformance_dir> <parquet_dir>");
            return ExitCode::from(2);
        }
    };
    let results = match mode {
        "write" => {
            if let Err(e) = std::fs::create_dir_all(&dir) {
                eprintln!("cannot create {}: {e}", dir.display());
                return ExitCode::FAILURE;
            }
            vec![
                write_one::<NormalizedBar>(&fixtures, &dir),
                write_one::<NormalizedTick>(&fixtures, &dir),
                write_one::<BracketOrder>(&fixtures, &dir),
                write_one::<PortfolioPosition>(&fixtures, &dir),
                write_one::<VerifiedSignal>(&fixtures, &dir),
            ]
        }
        "verify" => vec![
            verify_one::<NormalizedBar>(&fixtures, &dir),
            verify_one::<NormalizedTick>(&fixtures, &dir),
            verify_one::<BracketOrder>(&fixtures, &dir),
            verify_one::<PortfolioPosition>(&fixtures, &dir),
            verify_one::<VerifiedSignal>(&fixtures, &dir),
        ],
        other => {
            eprintln!("unknown mode {other:?}; expected write or verify");
            return ExitCode::from(2);
        }
    };
    let mut ok = true;
    for result in results {
        match result {
            Ok(line) => println!("{line}"),
            Err(line) => {
                eprintln!("FAIL {line}");
                ok = false;
            }
        }
    }
    if ok {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}
