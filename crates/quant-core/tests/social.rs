//! The social module against `fixtures/social/social.json`, written by the plain-Python
//! `scripts/reference/social_fixtures.py`.

use std::path::PathBuf;

use quant_core::social::{
    AnomalyConfig, PostInput, ReputationConfig, ResolvedCall, TrackPoint, Verdict, reputation,
    screen, sharpe_contributions, track_record,
};
use serde_json::Value;

fn fixture() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/social/social.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

/// A fixture number: JSON numbers, or the strings `inf`, `-inf` and `nan`.
fn num(v: &Value) -> f64 {
    match v {
        Value::Number(n) => n.as_f64().unwrap(),
        Value::String(s) if s == "inf" => f64::INFINITY,
        Value::String(s) if s == "-inf" => f64::NEG_INFINITY,
        Value::String(s) if s == "nan" => f64::NAN,
        other => panic!("not a number: {other}"),
    }
}

fn assert_num(what: &str, actual: f64, expected: &Value) {
    let e = num(expected);
    if e.is_nan() || e.is_infinite() {
        assert!(
            (e.is_nan() && actual.is_nan()) || actual == e,
            "{what}: {actual} vs {e}"
        );
        return;
    }
    let tol = 1e-12 * e.abs().max(1.0);
    assert!((actual - e).abs() <= tol, "{what}: {actual} vs {e}");
}

#[test]
fn reputation_matches_the_reference() {
    let doc = fixture();
    let cases = doc["reputation"].as_array().unwrap();
    assert!(cases.len() >= 8);
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let calls: Vec<ResolvedCall> = serde_json::from_value(case["calls"].clone()).unwrap();
        let config: ReputationConfig = serde_json::from_value(case["config"].clone()).unwrap();
        let rep = reputation(
            &calls,
            case["last_activity_ts"].as_i64().unwrap(),
            case["now_ts"].as_i64().unwrap(),
            &config,
        )
        .unwrap();
        let e = &case["expected"];
        assert_eq!(rep.calls as u64, e["calls"].as_u64().unwrap(), "{name}");
        for (field, value) in [
            ("score", rep.score),
            ("mean_r", rep.mean_r),
            ("total_r", rep.total_r),
            ("win_rate", rep.win_rate),
            ("sortino", rep.sortino),
            ("calmar", rep.calmar),
            ("max_drawdown_r", rep.max_drawdown_r),
            ("raw", rep.raw),
            ("confidence", rep.confidence),
            ("inactive_days", rep.inactive_days),
            ("decay", rep.decay),
        ] {
            assert_num(&format!("{name}.{field}"), value, &e[field]);
        }
        assert!((0.0..=100.0).contains(&rep.score), "{name}");
    }
}

#[test]
fn earned_reputation_decays_but_a_poor_record_does_not_heal() {
    let calls: Vec<ResolvedCall> = (0..20)
        .map(|k| ResolvedCall {
            entry_ts: k * 86_400_000,
            resolution_ts: k * 86_400_000 + 3_600_000,
            r_multiple: if k % 3 == 0 { -1.0 } else { 1.5 },
        })
        .collect();
    let losing: Vec<ResolvedCall> = calls
        .iter()
        .map(|c| ResolvedCall {
            r_multiple: -c.r_multiple.abs() / 2.0,
            ..*c
        })
        .collect();
    let cfg = ReputationConfig::default();
    let last = 20 * 86_400_000;
    let active = reputation(&calls, last, last, &cfg).unwrap();
    let idle = reputation(&calls, last, last + 120 * 86_400_000, &cfg).unwrap();
    assert!(active.score > 50.0 && idle.score < active.score && idle.score > 50.0);
    let bad_active = reputation(&losing, last, last, &cfg).unwrap();
    let bad_idle = reputation(&losing, last, last + 120 * 86_400_000, &cfg).unwrap();
    assert!(bad_active.score < 50.0);
    assert_eq!(bad_idle.score, bad_active.score);
    assert!(
        reputation(
            &calls,
            0,
            0,
            &ReputationConfig {
                weight_r: -1.0,
                ..cfg
            }
        )
        .is_err()
    );
}

#[test]
fn sharpe_contributions_match_the_reference() {
    let doc = fixture();
    let c = &doc["sharpe_contributions"];
    for (input, expected) in [
        ("r", "expected"),
        ("short", "short_expected"),
        ("flat", "flat_expected"),
    ] {
        let r: Vec<f64> = c[input].as_array().unwrap().iter().map(num).collect();
        let got = sharpe_contributions(&r);
        let want = c[expected].as_array().unwrap();
        assert_eq!(got.len(), want.len());
        for (k, (g, w)) in got.iter().zip(want).enumerate() {
            match (g, w) {
                (None, Value::Null) => {}
                (Some(g), w) if !w.is_null() => assert_num(&format!("{input}[{k}]"), *g, w),
                _ => panic!("{input}[{k}]: {g:?} vs {w}"),
            }
        }
    }
}

#[test]
fn the_screen_matches_the_reference() {
    let doc = fixture();
    let config: AnomalyConfig = serde_json::from_value(doc["screen"]["config"].clone()).unwrap();
    let cases = doc["screen"]["cases"].as_array().unwrap();
    let mut verdicts = std::collections::BTreeSet::new();
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let post: PostInput = serde_json::from_value(case["post"].clone()).unwrap();
        let report = screen(&post, &config).unwrap();
        let e = &case["expected"];
        assert_num(&format!("{name}.score"), report.score, &e["score"]);
        assert_num(
            &format!("{name}.max_similarity"),
            report.max_similarity,
            &e["max_similarity"],
        );
        let verdict = serde_json::to_value(report.verdict).unwrap();
        assert_eq!(verdict, e["verdict"], "{name}");
        verdicts.insert(verdict.as_str().unwrap().to_owned());
        let codes: Vec<&str> = report.findings.iter().map(|f| f.code).collect();
        let want: Vec<&str> = e["codes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert_eq!(codes, want, "{name}");
        let weights: Vec<f64> = report.findings.iter().map(|f| f.weight).collect();
        let want_w: Vec<f64> = e["weights"].as_array().unwrap().iter().map(num).collect();
        assert_eq!(weights, want_w, "{name}");
        let terms: Vec<String> = serde_json::from_value(e["hype_terms"].clone()).unwrap();
        assert_eq!(report.hype_terms, terms, "{name}");
    }
    assert_eq!(verdicts.len(), 3, "the cases cover publish, flag and block");
}

#[test]
fn the_screen_refuses_malformed_input() {
    let mut post = PostInput {
        text: "long the breakout".into(),
        direction: "UP".into(),
        entry_price: 1.0,
        stop_price: 0.9,
        target_price: 1.2,
        recent_texts: vec![],
        posts_last_hour: 0,
        posts_last_day: 0,
        symbol_authors_last_hour: 0,
        market: None,
    };
    assert!(screen(&post, &AnomalyConfig::default()).is_err());
    post.direction = "LONG".into();
    assert_eq!(
        screen(&post, &AnomalyConfig::default()).unwrap().verdict,
        Verdict::Publish
    );
    post.target_price = f64::NAN;
    assert!(screen(&post, &AnomalyConfig::default()).is_err());
}

#[test]
fn track_records_match_the_reference() {
    let doc = fixture();
    for case in doc["track_records"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let points: Vec<TrackPoint> = serde_json::from_value(case["points"].clone()).unwrap();
        let t = track_record(&points).unwrap();
        let e = &case["expected"];
        assert_eq!(t.points as u64, e["points"].as_u64().unwrap(), "{name}");
        assert_eq!(t.start_ts, e["start_ts"].as_i64().unwrap(), "{name}");
        assert_eq!(t.end_ts, e["end_ts"].as_i64().unwrap(), "{name}");
        assert_eq!(t.pnl_based, e["pnl_based"].as_bool().unwrap(), "{name}");
        for (field, value) in [
            ("periods_per_year", t.periods_per_year),
            ("total_return", t.total_return),
            ("cagr", t.cagr),
            ("volatility", t.volatility),
            ("sharpe", t.sharpe),
            ("sortino", t.sortino),
            ("max_drawdown", t.max_drawdown),
            ("calmar", t.calmar),
            ("positive_periods", t.positive_periods),
            ("best_period", t.best_period),
            ("worst_period", t.worst_period),
            ("pnl", t.pnl),
        ] {
            assert_num(&format!("{name}.{field}"), value, &e[field]);
        }
    }
    let few = [TrackPoint {
        ts: 0,
        equity: 1.0,
        pnl: None,
    }; 2];
    assert!(track_record(&few).is_err());
}
