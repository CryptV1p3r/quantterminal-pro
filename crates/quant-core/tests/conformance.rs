//! Runs the shared conformance suite (`schemas/conformance/*.json`) against the Rust
//! implementation. The TypeScript and Python SDKs run the same files.

mod support;

use std::fmt::Debug;

use quant_core::{
    BracketOrder, NormalizedBar, NormalizedTick, PortfolioPosition, PrimitiveKind, Validate,
    VerifiedSignal,
};
use serde::Serialize;
use serde::de::DeserializeOwned;
use support::fixtures::{self, ExpectedIssue};

fn run<T>(kind: PrimitiveKind)
where
    T: DeserializeOwned + Serialize + Validate + PartialEq + Debug,
{
    let suite = fixtures::load(&fixtures::default_dir(), kind);
    assert!(!suite.valid.is_empty() && !suite.invalid.is_empty() && !suite.malformed.is_empty());

    for case in &suite.valid {
        let value: T = serde_json::from_value(case.value.clone())
            .unwrap_or_else(|e| panic!("valid {:?} failed to decode: {e}", case.name));
        assert_eq!(
            value.validate(),
            vec![],
            "valid {:?} produced issues",
            case.name
        );
        let wire = serde_json::to_string(&value).expect("serialize");
        let again: T = serde_json::from_str(&wire).expect("re-decode own wire format");
        assert_eq!(
            again, value,
            "valid {:?} does not survive a JSON round trip",
            case.name
        );
    }

    for case in &suite.invalid {
        let value: T = serde_json::from_value(case.value.clone())
            .unwrap_or_else(|e| panic!("invalid {:?} must decode, got: {e}", case.name));
        let mut actual: Vec<ExpectedIssue> = value
            .validate()
            .into_iter()
            .map(|issue| ExpectedIssue {
                code: serde_json::to_value(issue.code)
                    .ok()
                    .and_then(|v| v.as_str().map(str::to_owned))
                    .expect("issue codes serialize to strings"),
                field: issue.field,
            })
            .collect();
        let mut expected = case.issues.clone();
        actual.sort();
        expected.sort();
        assert_eq!(actual, expected, "invalid {:?}", case.name);
    }

    for case in &suite.malformed {
        let result = serde_json::from_value::<T>(case.value.clone());
        assert!(
            result.is_err(),
            "malformed {:?} decoded as {:?}",
            case.name,
            result.ok()
        );
    }
}

#[test]
fn normalized_bar() {
    run::<NormalizedBar>(PrimitiveKind::Bar);
}

#[test]
fn normalized_tick() {
    run::<NormalizedTick>(PrimitiveKind::Tick);
}

#[test]
fn bracket_order() {
    run::<BracketOrder>(PrimitiveKind::BracketOrder);
}

#[test]
fn portfolio_position() {
    run::<PortfolioPosition>(PrimitiveKind::PortfolioPosition);
}

#[test]
fn verified_signal() {
    run::<VerifiedSignal>(PrimitiveKind::VerifiedSignal);
}

#[test]
fn tick_nanoseconds_serialize_as_decimal_strings() {
    let tick: NormalizedTick = serde_json::from_value(serde_json::json!({
        "symbol": "BTC-USDT", "venue": "binance", "ts_ns": i64::MAX, "price": 1.0,
        "size": 1.0, "aggressor_side": "BUY", "trade_id": "1"
    }))
    .expect("i64::MAX as a JSON integer decodes");
    let wire = serde_json::to_value(&tick).expect("serialize");
    assert_eq!(wire["ts_ns"], serde_json::json!("9223372036854775807"));
    assert!(
        wire.get("level2_delta").is_none(),
        "absent optionals are omitted"
    );
}

#[test]
fn dynamic_validation_entry_point() {
    let issues = quant_core::validation::validate_json(
        PrimitiveKind::parse("normalized_bars").expect("table name resolves"),
        r#"{"symbol":"X","venue":"v","asset_class":"FX","timeframe":"1m","ts_open":0,
            "open":1,"high":0.5,"low":1,"close":1,"volume":0,"quote_volume":0,"trades_count":0}"#,
    )
    .expect("decodes");
    assert_eq!(issues.len(), 1);
    assert!(PrimitiveKind::parse("Candle").is_err());
}
