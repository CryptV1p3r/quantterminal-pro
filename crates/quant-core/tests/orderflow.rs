//! Order flow and session analytics against `fixtures/orderflow/`, written by an independent
//! Python implementation (`scripts/reference/orderflow_fixtures.py`: decimal tick arithmetic,
//! last-different-price tick test, per-level iceberg episodes, closed-form delta sums, window
//! sums recomputed per trade).
//!
//! Every case runs through `quant_core::api`, the JSON layer the WASM, Node and Python bindings
//! wrap, so the comparison covers field names, `null` for `NaN` and absent values too. Trade
//! sizes are multiples of 1/8, so volumes must match exactly; prices and session statistics
//! may differ by rounding only.

use std::path::PathBuf;

use quant_core::api;
use quant_core::orderflow::Trades;
use quant_core::orderflow::book::BookUpdates;
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
struct TradeCols {
    ts_ms: Vec<f64>,
    price: Vec<f64>,
    size: Vec<f64>,
    side: Vec<f64>,
}

impl TradeCols {
    fn trades(&self) -> Trades<'_> {
        Trades {
            ts_ms: &self.ts_ms,
            price: &self.price,
            size: &self.size,
            side: &self.side,
        }
    }
}

#[derive(Deserialize)]
struct BookCols {
    ts_ms: Vec<f64>,
    side: Vec<f64>,
    price: Vec<f64>,
    size: Vec<f64>,
    snapshot: Vec<f64>,
}

impl BookCols {
    fn updates(&self) -> BookUpdates<'_> {
        BookUpdates {
            ts_ms: &self.ts_ms,
            side: &self.side,
            price: &self.price,
            size: &self.size,
            snapshot: &self.snapshot,
        }
    }
}

#[derive(Deserialize)]
struct Tape {
    tick_size: f64,
    trades: TradeCols,
    book: BookCols,
}

#[derive(Deserialize)]
struct SessionBarCols {
    ts_open_ms: Vec<i64>,
    high: Vec<f64>,
    low: Vec<f64>,
    close: Vec<f64>,
    volume: Vec<f64>,
}

#[derive(Deserialize)]
struct SessionFixture {
    bars: SessionBarCols,
    windows: Value,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Case {
    config: Value,
    result: Value,
}

fn load<T: for<'de> Deserialize<'de>>(name: &str) -> T {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../fixtures/orderflow")
        .join(name);
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{name}: {e}"));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("{name}: {e}"))
}

fn tape() -> Tape {
    load("tape.json")
}

fn expected() -> Value {
    load("expected.json")
}

/// Collects every difference between `actual` and `expected` (numbers within `rel`).
fn diff(path: &str, actual: &Value, expected: &Value, rel: f64, out: &mut Vec<String>) {
    if out.len() > 20 {
        return;
    }
    match (actual, expected) {
        (Value::Number(a), Value::Number(b)) => {
            let (a, b) = (a.as_f64().unwrap(), b.as_f64().unwrap());
            if (a - b).abs() > rel * b.abs().max(1.0) {
                out.push(format!("{path}: rust {a} vs reference {b}"));
            }
        }
        (Value::Array(a), Value::Array(b)) => {
            if a.len() != b.len() {
                out.push(format!("{path}: {} items vs {}", a.len(), b.len()));
                return;
            }
            for (k, (x, y)) in a.iter().zip(b).enumerate() {
                diff(&format!("{path}[{k}]"), x, y, rel, out);
            }
        }
        (Value::Object(a), Value::Object(b)) => {
            let mut keys: Vec<&String> = a.keys().chain(b.keys()).collect();
            keys.sort();
            keys.dedup();
            for k in keys {
                match (a.get(k), b.get(k)) {
                    (Some(x), Some(y)) => diff(&format!("{path}.{k}"), x, y, rel, out),
                    (Some(_), None) => out.push(format!("{path}.{k}: only in rust")),
                    (None, _) => out.push(format!("{path}.{k}: missing in rust")),
                }
            }
        }
        (a, b) if a == b => {}
        (a, b) => out.push(format!("{path}: rust {a} vs reference {b}")),
    }
}

fn assert_matches(what: &str, json: &str, expected: &Value, rel: f64) {
    let actual: Value = serde_json::from_str(json).unwrap();
    let mut out = Vec::new();
    diff(what, &actual, expected, rel, &mut out);
    assert!(
        out.is_empty(),
        "{} differences:\n{}",
        out.len(),
        out.join("\n")
    );
}

#[test]
fn classification_and_prevailing_quotes() {
    let t = tape();
    let e = expected();
    let quotes = api::prevailing_quotes(t.book.updates(), t.tick_size, &t.trades.ts_ms).unwrap();
    assert_matches("prevailing_quotes", &quotes, &e["prevailing_quotes"], 0.0);
    let q: Value = serde_json::from_str(&quotes).unwrap();
    let col = |k: &str| -> Vec<f64> {
        q[k].as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_f64().unwrap_or(f64::NAN))
            .collect()
    };
    let signed = api::classify_trades(&t.trades.price, &col("bid"), &col("ask")).unwrap();
    assert_matches("classify", &signed, &e["classify"], 0.0);
    // The tape reports the true aggressor: Lee-Ready recovers nearly all of it.
    let sides = e["classify"]["side"].as_array().unwrap();
    let agree = sides
        .iter()
        .zip(&t.trades.side)
        .filter(|(s, t)| s.as_f64() == Some(**t))
        .count();
    assert!(
        agree * 100 >= sides.len() * 99,
        "{agree} of {}",
        sides.len()
    );
}

#[test]
fn book_snapshots_replay_the_feed() {
    let t = tape();
    let e = &expected()["book_snapshots"];
    let at: Vec<f64> = serde_json::from_value(e["at_ms"].clone()).unwrap();
    let depth = e["depth"].as_u64().unwrap() as usize;
    let json = api::book_snapshots(t.book.updates(), t.tick_size, &at, depth).unwrap();
    assert_matches("book_snapshots", &json, &e["result"], 0.0);
}

#[test]
fn footprints_match_reference() {
    let t = tape();
    let cases: Vec<Case> = serde_json::from_value(expected()["footprint"].clone()).unwrap();
    for (k, case) in cases.iter().enumerate() {
        let json =
            api::footprint(&t.trades.trades(), t.tick_size, &case.config.to_string()).unwrap();
        assert_matches(&format!("footprint[{k}]"), &json, &case.result, 0.0);
    }
}

#[test]
fn trade_profiles_match_reference() {
    let t = tape();
    for (k, case) in expected()["trade_profile"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
    {
        let json = api::trade_profile(
            &t.trades.trades(),
            t.tick_size,
            case["row_ticks"].as_i64().unwrap(),
            case["value_area"].as_f64().unwrap(),
        )
        .unwrap();
        assert_matches(&format!("trade_profile[{k}]"), &json, &case["result"], 0.0);
    }
}

#[test]
fn delta_bars_match_reference() {
    let t = tape();
    for (k, case) in expected()["delta_bars"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
    {
        let resets: Vec<f64> = serde_json::from_value(case["reset_ms"].clone()).unwrap();
        let json = api::delta_bars(
            &t.trades.trades(),
            case["timeframe_ms"].as_i64().unwrap(),
            &resets,
        )
        .unwrap();
        assert_matches(&format!("delta_bars[{k}]"), &json, &case["result"], 0.0);
    }
}

#[test]
fn icebergs_and_absorption_match_reference() {
    let t = tape();
    let e = expected();
    let icebergs: Vec<Case> = serde_json::from_value(e["icebergs"].clone()).unwrap();
    for (k, case) in icebergs.iter().enumerate() {
        let json = api::icebergs(
            t.book.updates(),
            &t.trades.trades(),
            t.tick_size,
            &case.config.to_string(),
        )
        .unwrap();
        assert_matches(&format!("icebergs[{k}]"), &json, &case.result, 0.0);
        assert!(!case.result.as_array().unwrap().is_empty());
    }
    let absorption: Vec<Case> = serde_json::from_value(e["absorption"].clone()).unwrap();
    for (k, case) in absorption.iter().enumerate() {
        let json =
            api::absorption(&t.trades.trades(), t.tick_size, &case.config.to_string()).unwrap();
        assert_matches(&format!("absorption[{k}]"), &json, &case.result, 0.0);
        assert!(!case.result.as_array().unwrap().is_empty());
    }
}

#[test]
fn session_analytics_match_reference() {
    let f: SessionFixture = load("sessions.json");
    let windows = f.windows.to_string();
    for (k, case) in f.cases.iter().enumerate() {
        let json = api::session_analytics(
            &f.bars.ts_open_ms,
            &f.bars.high,
            &f.bars.low,
            &f.bars.close,
            &f.bars.volume,
            &windows,
            &case.config.to_string(),
        )
        .unwrap();
        // Same operations in the same order: only the volume profile's overlap shares can
        // differ by an ulp.
        assert_matches(&format!("sessions[{k}]"), &json, &case.result, 1e-12);
    }
}
