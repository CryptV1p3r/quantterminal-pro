//! Pins every indicator to an independent reference.
//!
//! * `fixtures/indicators/talib.json`: TA-Lib 0.8.4 output for the TA-Lib family.
//! * `fixtures/indicators/definitional.json`: a line-by-line Python implementation of the
//!   published formulas for the TradingView built-ins TA-Lib lacks, plus volume profiles.
//!
//! Both are produced by `scripts/reference/indicator_fixtures.py` from `ohlcv.json`. A value
//! matches when both sides are NaN (same warm-up) or `|a - b| <= 1e-9 * max(1, |b|)`.

use std::collections::BTreeSet;
use std::path::PathBuf;

use quant_core::indicators::registry::{self, Reference};
use quant_core::indicators::{
    self, BarInput, IndicatorError, MaType, PriceSource, VwapAnchor, auto_pivot_anchor, beta,
    correl, cumulative_volume_delta, volume_profile, williams_fractals,
};
use serde::Deserialize;
use serde_json::{Map, Value};

const TOLERANCE: f64 = 1e-9;

#[derive(Debug, Deserialize)]
struct Ohlcv {
    ts_open: Vec<i64>,
    open: Vec<f64>,
    high: Vec<f64>,
    low: Vec<f64>,
    close: Vec<f64>,
    volume: Vec<f64>,
    #[serde(default)]
    benchmark: Vec<f64>,
}

impl Ohlcv {
    fn bars(&self) -> BarInput<'_> {
        BarInput {
            open: &self.open,
            high: &self.high,
            low: &self.low,
            close: &self.close,
            volume: &self.volume,
            ts_open_ms: Some(&self.ts_open),
        }
    }
}

#[derive(Debug, Deserialize)]
struct Case {
    id: String,
    params: Map<String, Value>,
    reference: String,
    outputs: Map<String, Value>,
}

#[derive(Debug, Deserialize)]
struct CaseFile {
    cases: Vec<Case>,
    #[serde(default)]
    volume_profiles: Map<String, Value>,
}

fn fixture_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/indicators")
}

fn load<T: for<'de> Deserialize<'de>>(name: &str) -> T {
    let path = fixture_dir().join(name);
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("cannot read {}: {e}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("cannot parse {}: {e}", path.display()))
}

fn expected_series(value: &Value) -> Vec<f64> {
    value
        .as_array()
        .expect("output is an array")
        .iter()
        .map(|v| v.as_f64().unwrap_or(f64::NAN))
        .collect()
}

/// Describes every mismatch between `actual` and `expected` (empty when they agree).
fn compare(label: &str, actual: &[f64], expected: &[f64]) -> Vec<String> {
    if actual.len() != expected.len() {
        return vec![format!(
            "{label}: length {} != {}",
            actual.len(),
            expected.len()
        )];
    }
    let mut problems = Vec::new();
    for (i, (&a, &e)) in actual.iter().zip(expected).enumerate() {
        let ok = if e.is_nan() || a.is_nan() {
            e.is_nan() && a.is_nan()
        } else {
            (a - e).abs() <= TOLERANCE * e.abs().max(1.0)
        };
        if !ok {
            problems.push(format!("{label}[{i}]: got {a}, reference {e}"));
        }
    }
    problems
}

fn param_usize(params: &Map<String, Value>, name: &str) -> usize {
    usize::try_from(params[name].as_u64().expect("integer parameter")).expect("fits usize")
}

/// Runs one fixture case and returns every mismatch.
fn run_case(data: &Ohlcv, case: &Case) -> Vec<String> {
    let label = format!(
        "{} {} ({})",
        case.id,
        Value::Object(case.params.clone()),
        case.reference
    );
    let computed: Vec<(String, Vec<f64>)> = match case.id.as_str() {
        // Two-series statistics are library functions rather than chart indicators.
        "beta" => vec![(
            "value".into(),
            beta(
                &data.close,
                &data.benchmark,
                param_usize(&case.params, "period"),
            )
            .expect("beta"),
        )],
        "correl" => vec![(
            "value".into(),
            correl(
                &data.close,
                &data.benchmark,
                param_usize(&case.params, "period"),
            )
            .expect("correl"),
        )],
        id => match registry::compute(id, &case.params, &data.bars()) {
            Ok(outputs) => outputs
                .into_iter()
                .map(|o| (o.name.to_owned(), o.values))
                .collect(),
            Err(e) => return vec![format!("{label}: {e}")],
        },
    };
    let mut problems = Vec::new();
    let names: BTreeSet<&str> = computed.iter().map(|(n, _)| n.as_str()).collect();
    let expected_names: BTreeSet<&str> = case.outputs.keys().map(String::as_str).collect();
    if names != expected_names {
        problems.push(format!(
            "{label}: outputs {names:?} != reference {expected_names:?}"
        ));
    }
    for (name, values) in &computed {
        if let Some(reference) = case.outputs.get(name) {
            let mut found = compare(
                &format!("{label}.{name}"),
                values,
                &expected_series(reference),
            );
            found.truncate(3);
            problems.extend(found);
        }
    }
    problems
}

fn run_file(name: &str) -> (CaseFile, BTreeSet<String>) {
    let data: Ohlcv = load("ohlcv.json");
    let file: CaseFile = load(name);
    assert!(!file.cases.is_empty(), "{name} has no cases");
    let mut problems = Vec::new();
    let mut ids = BTreeSet::new();
    for case in &file.cases {
        problems.extend(run_case(&data, case));
        ids.insert(case.id.clone());
    }
    assert!(
        problems.is_empty(),
        "{} mismatches:\n{}",
        problems.len(),
        problems.join("\n")
    );
    (file, ids)
}

#[test]
fn candlestick_patterns_reproduce_talib_on_gappy_candles() {
    // `candles.json` carries its own bars: gaps and long bodies so every pattern fires.
    #[derive(Deserialize)]
    struct Candles {
        #[serde(flatten)]
        bars: Ohlcv,
        cases: Vec<Case>,
    }
    let file: Candles = load("candles.json");
    let mut problems = Vec::new();
    let mut ids = BTreeSet::new();
    for case in &file.cases {
        let hits = case.outputs["value"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|v| v.as_f64().is_some_and(|x| x != 0.0))
            .count();
        assert!(
            hits >= 3,
            "{} {:?} fires only {hits} times",
            case.id,
            case.params
        );
        problems.extend(run_case(&file.bars, case));
        ids.insert(case.id.clone());
    }
    assert!(problems.is_empty(), "{}", problems.join("\n"));
    for spec in registry::catalog()
        .iter()
        .filter(|s| s.category == registry::Category::Pattern)
    {
        assert!(
            ids.contains(spec.id),
            "pattern `{}` has no candle case",
            spec.id
        );
    }
}

#[test]
fn talib_family_reproduces_talib() {
    let (file, ids) = run_file("talib.json");
    assert!(
        file.cases.len() >= 70,
        "only {} TA-Lib cases",
        file.cases.len()
    );
    for spec in registry::catalog()
        .iter()
        .filter(|s| s.reference == Reference::Talib)
    {
        assert!(
            ids.contains(spec.id),
            "TA-Lib indicator `{}` has no reference case",
            spec.id
        );
    }
}

#[test]
fn definitional_family_matches_published_formulas() {
    let (_, ids) = run_file("definitional.json");
    for spec in registry::catalog()
        .iter()
        .filter(|s| s.reference == Reference::Definitional)
    {
        assert!(
            ids.contains(spec.id),
            "indicator `{}` has no reference case",
            spec.id
        );
    }
}

#[test]
fn volume_profile_matches_reference() {
    let data: Ohlcv = load("ohlcv.json");
    let file: CaseFile = load("definitional.json");
    assert_eq!(file.volume_profiles.len(), 2);
    for (name, reference) in &file.volume_profiles {
        let (rows, va) = match name.as_str() {
            "rows_24_va_70" => (24, 0.7),
            "rows_7_va_50" => (7, 0.5),
            other => panic!("unexpected profile {other}"),
        };
        let p = volume_profile(&data.high, &data.low, &data.volume, rows, va).expect("profile");
        let expected = expected_series(&reference["row_volumes"]);
        let problems = compare(name, &p.row_volumes, &expected);
        assert!(problems.is_empty(), "{problems:?}");
        assert_eq!(p.bottom, reference["bottom"].as_f64().expect("bottom"));
        assert_eq!(p.top, reference["top"].as_f64().expect("top"));
        let row = |key: &str| usize::try_from(reference[key].as_u64().expect(key)).expect(key);
        assert_eq!(p.poc_row, row("poc_row"), "{name} POC");
        assert_eq!(
            p.value_area_low_row,
            row("value_area_low_row"),
            "{name} VAL"
        );
        assert_eq!(
            p.value_area_high_row,
            row("value_area_high_row"),
            "{name} VAH"
        );
        let total: f64 = data.volume.iter().sum();
        assert!(
            (p.total_volume() - total).abs() <= 1e-6 * total,
            "volume is conserved"
        );
    }
}

#[test]
fn catalog_is_complete_and_consistent() {
    let catalog = registry::catalog();
    assert!(
        catalog.len() >= 59,
        "TradingView parity needs 59+ built-ins, have {}",
        catalog.len()
    );
    let ids: BTreeSet<&str> = catalog.iter().map(|s| s.id).collect();
    assert_eq!(ids.len(), catalog.len(), "duplicate ids");
    // 3,000 bars: more than the longest default warm-up (the volume indices' 255-bar signal).
    let data: Ohlcv = load("candles.json");
    for spec in catalog {
        // Defaults compute, and the outputs come back in catalog order.
        let outputs = registry::compute(spec.id, &Map::new(), &data.bars())
            .unwrap_or_else(|e| panic!("{} with defaults: {e}", spec.id));
        let names: Vec<&str> = outputs.iter().map(|o| o.name).collect();
        assert_eq!(names, spec.outputs, "{} output order", spec.id);
        for o in &outputs {
            assert_eq!(
                o.values.len(),
                data.close.len(),
                "{}.{} length",
                spec.id,
                o.name
            );
            assert!(
                o.values.iter().any(|v| v.is_finite()),
                "{}.{} all NaN",
                spec.id,
                o.name
            );
        }
        // Every catalog minimum is accepted by the function itself.
        let minimal: Map<String, Value> = spec
            .params
            .iter()
            .filter_map(|p| match p.kind {
                registry::ParamKind::Int { min, .. } => Some((p.name.to_owned(), min.into())),
                _ => None,
            })
            .collect();
        // Fast/slow pairs need fast < slow, so their minimum is checked one at a time.
        for (name, value) in &minimal {
            let one: Map<String, Value> = [(name.clone(), value.clone())].into_iter().collect();
            let result = registry::compute(spec.id, &one, &data.bars());
            let pair_violation = matches!(
                &result,
                Err(IndicatorError::InvalidParameter { name, .. })
                    if *name == "fast_period" || *name == "short_period"
                        || name.starts_with("period_")
            );
            assert!(
                result.is_ok() || pair_violation,
                "{} {name}={value}: {result:?}",
                spec.id
            );
        }
    }
    let json = serde_json::to_value(catalog).expect("catalog serializes");
    assert_eq!(json.as_array().map(Vec::len), Some(catalog.len()));
    assert_eq!(json[0]["params"][1]["type"], "int");
}

#[test]
fn registry_rejects_bad_requests() {
    let data: Ohlcv = load("ohlcv.json");
    let bars = data.bars();
    let params = |v: Value| v.as_object().cloned().expect("object");
    assert!(matches!(
        registry::compute("nope", &Map::new(), &bars),
        Err(IndicatorError::UnknownIndicator(_))
    ));
    assert!(matches!(
        registry::compute("rsi", &params(serde_json::json!({"length": 14})), &bars),
        Err(IndicatorError::BadParameters(_))
    ));
    assert!(matches!(
        registry::compute("rsi", &params(serde_json::json!({"period": 0})), &bars),
        Err(IndicatorError::InvalidParameter { name: "period", .. })
    ));
    assert!(matches!(
        registry::compute("rsi", &params(serde_json::json!({"period": 2.5})), &bars),
        Err(IndicatorError::InvalidParameter { name: "period", .. })
    ));
    assert!(matches!(
        registry::compute("sma", &params(serde_json::json!({"source": "vwap"})), &bars),
        Err(IndicatorError::InvalidParameter { name: "source", .. })
    ));
    assert!(matches!(
        registry::compute(
            "macd",
            &params(serde_json::json!({"fast_period": 30})),
            &bars
        ),
        Err(IndicatorError::InvalidParameter {
            name: "fast_period",
            ..
        })
    ));
    let no_ts = BarInput {
        ts_open_ms: None,
        ..bars
    };
    assert!(matches!(
        registry::compute("vwap", &Map::new(), &no_ts),
        Err(IndicatorError::MissingInput {
            input: "ts_open",
            ..
        })
    ));
    let short = BarInput {
        volume: &data.volume[1..],
        ..bars
    };
    assert!(matches!(
        registry::compute("obv", &Map::new(), &short),
        Err(IndicatorError::LengthMismatch {
            series: "volume",
            ..
        })
    ));
    let json = registry::compute_json("ema", r#"{"period": 3}"#, &bars).expect("json params");
    let direct = indicators::ema(&data.close, 3).expect("ema");
    assert!(compare("ema json", &json[0].values, &direct).is_empty());
    assert!(registry::compute_json("ema", "[1]", &bars).is_err());
}

#[test]
fn offsets_follow_parameters() {
    let data: Ohlcv = load("ohlcv.json");
    let ichimoku = registry::compute("ichimoku", &Map::new(), &data.bars()).expect("ichimoku");
    let offsets: Vec<(&str, i64)> = ichimoku.iter().map(|o| (o.name, o.offset)).collect();
    assert_eq!(
        offsets,
        [
            ("conversion", 0),
            ("base", 0),
            ("span_a", 25),
            ("span_b", 25),
            ("lagging", -25)
        ]
    );
    let alligator = registry::compute("alligator", &Map::new(), &data.bars()).expect("alligator");
    let offsets: Vec<i64> = alligator.iter().map(|o| o.offset).collect();
    assert_eq!(offsets, [8, 5, 3]);
}

#[test]
fn inputs_are_validated() {
    let mut x = vec![1.0, 2.0, 3.0, 4.0];
    assert_eq!(
        indicators::sma(&x, 0),
        Err(IndicatorError::InvalidParameter {
            name: "period",
            value: "0".into(),
            expected: "an integer >= 1".into()
        })
    );
    x[2] = f64::NAN;
    assert_eq!(
        indicators::ema(&x, 2),
        Err(IndicatorError::NonFiniteInput {
            series: "input",
            index: 2
        })
    );
    x[2] = f64::INFINITY;
    assert!(matches!(
        indicators::rsi(&x, 2),
        Err(IndicatorError::NonFiniteInput { .. })
    ));
    assert!(matches!(
        indicators::atr(&[1.0, 2.0], &[1.0], &[1.0, 2.0], 1),
        Err(IndicatorError::LengthMismatch {
            series: "low",
            len: 1,
            expected: 2,
            ..
        })
    ));
    assert!(matches!(
        indicators::t3(&[1.0; 10], 2, 1.5),
        Err(IndicatorError::InvalidParameter {
            name: "v_factor",
            ..
        })
    ));
    assert!(matches!(
        indicators::sar(&[2.0; 4], &[1.0; 4], 0.5, 0.2),
        Err(IndicatorError::InvalidParameter {
            name: "acceleration",
            ..
        })
    ));
}

#[test]
fn short_and_empty_series_are_all_warm_up() {
    let x = [10.0, 11.0, 12.0];
    for v in [
        indicators::sma(&x, 5).expect("sma"),
        indicators::ema(&x, 5).expect("ema"),
        indicators::wma(&x, 5).expect("wma"),
        indicators::kama(&x, 5).expect("kama"),
        indicators::rsi(&x, 5).expect("rsi"),
        indicators::t3(&x, 5, 0.7).expect("t3"),
        indicators::hma(&x, 5).expect("hma"),
        indicators::linearreg(&x, 5).expect("linearreg"),
    ] {
        assert_eq!(v.len(), 3);
        assert!(v.iter().all(|v| v.is_nan()));
    }
    let data: Ohlcv = load("ohlcv.json");
    let empty = BarInput {
        open: &[],
        high: &[],
        low: &[],
        close: &[],
        volume: &[],
        ts_open_ms: Some(&[]),
    };
    for spec in registry::catalog() {
        let out = registry::compute(spec.id, &Map::new(), &empty)
            .unwrap_or_else(|e| panic!("{} on empty input: {e}", spec.id));
        assert!(out.iter().all(|o| o.values.is_empty()), "{}", spec.id);
    }
    // One bar never panics either.
    let one = BarInput {
        open: &data.open[..1],
        high: &data.high[..1],
        low: &data.low[..1],
        close: &data.close[..1],
        volume: &data.volume[..1],
        ts_open_ms: Some(&data.ts_open[..1]),
    };
    for spec in registry::catalog() {
        registry::compute(spec.id, &Map::new(), &one)
            .unwrap_or_else(|e| panic!("{} on one bar: {e}", spec.id));
    }
}

#[test]
fn hand_checked_values() {
    // SMA / EMA / WMA on 1..=5 with period 3.
    let x = [1.0, 2.0, 3.0, 4.0, 5.0];
    assert_eq!(indicators::sma(&x, 3).expect("sma")[2..], [2.0, 3.0, 4.0]);
    assert_eq!(indicators::ema(&x, 3).expect("ema")[2..], [2.0, 3.0, 4.0]);
    let w = indicators::wma(&x, 3).expect("wma");
    assert!((w[2] - (1.0 + 4.0 + 9.0) / 6.0).abs() < 1e-12);
    // A straight line: regression reproduces it, slope 1, forecast one step ahead.
    assert!((indicators::linearreg(&x, 5).expect("lr")[4] - 5.0).abs() < 1e-12);
    assert!((indicators::linearreg_slope(&x, 5).expect("slope")[4] - 1.0).abs() < 1e-12);
    assert!((indicators::tsf(&x, 5).expect("tsf")[4] - 6.0).abs() < 1e-12);
    // Monotonic rises: RSI 100, Williams %R at the top, stochastic 100.
    assert_eq!(indicators::rsi(&x, 2).expect("rsi")[4], 100.0);
    let up: Vec<f64> = (0..10).map(f64::from).collect();
    let s = indicators::stoch(&up, &up, &up, 3, 1, 1).expect("stoch");
    assert_eq!(s.k[9], 100.0);
    // Constant series: zero dispersion, flat bands.
    let flat = [7.0; 30];
    assert!(indicators::stddev(&flat, 10, 2.0).expect("sd")[29] == 0.0);
    let b = indicators::bbands(&flat, 10, 2.0).expect("bb");
    assert_eq!((b.upper[29], b.middle[29], b.lower[29]), (7.0, 7.0, 7.0));
    assert!(indicators::bb_percent_b(&flat, 10, 2.0).expect("%b")[29].is_nan());
    // Price sources.
    let sel = PriceSource::Hlcc4
        .select(&[1.0], &[4.0], &[2.0], &[3.0])
        .expect("source");
    assert_eq!(sel[0], 3.0);
    assert_eq!(PriceSource::parse("ohlc4"), Some(PriceSource::Ohlc4));
    assert_eq!(MaType::parse("ema"), Some(MaType::Ema));
    // Cumulative volume delta.
    assert_eq!(
        cumulative_volume_delta(&[2.0, -1.5, 0.5, -3.0]).expect("cvd"),
        [2.0, 0.5, 1.0, -2.0]
    );
}

#[test]
fn rounding_is_no_movement() {
    // A market that never moved is neither oversold nor overbought.
    let still = [0.35; 40];
    assert_eq!(indicators::rsi(&still, 14).expect("rsi")[39], 50.0);
    assert_eq!(indicators::imi(&still, &still, 14).expect("imi")[39], 50.0);
    assert_eq!(indicators::correl(&still, &still, 20).expect("r")[39], 0.0);
    let s = indicators::stochrsi(&still, 14, 14, 3, 3).expect("stochrsi");
    assert_eq!((s.k[39], s.d[39]), (0.0, 0.0));
    // Two bars with the typical price 0.3505, whose sums round to different last bits.
    let of = |a: f64, b: f64| -> Vec<f64> { (0..120).map(|t| [a, b][t % 2]).collect() };
    let (h, l, c) = (of(0.3512, 0.3508), of(0.3498, 0.35), of(0.3505, 0.3507));
    let tp = indicators::typprice(&h, &l, &c).expect("typprice");
    assert_ne!(tp[0], tp[1]);
    // A last bar that moved for real: the only flow there is.
    let (mut h2, mut c2, v) = (h.clone(), c.clone(), vec![1.0; 120]);
    (h2[119], c2[119]) = (0.352, 0.352);
    let mfi = |h: &[f64], c: &[f64]| indicators::mfi(h, &l, c, &v, 14).expect("mfi")[119];
    assert_eq!((mfi(&h, &c), mfi(&h2, &c2)), (0.0, 100.0));
    assert_eq!(indicators::cci(&h, &l, &c, 20).expect("cci")[119], 0.0);
    // Every bar counts as volume without a fall, so both averages stand on it.
    let k = indicators::klinger(&h, &l, &c, &v, 34, 55, 13).expect("klinger");
    assert!(k.value[119].abs() < 1e-12);
}

#[test]
fn volume_profile_hand_checked() {
    // Two bars over [0, 4] with 4 rows of height 1.
    // Bar A spans [0, 4] with 8 units: 2 per row. Bar B is a trade at 2.5 with 3 units.
    let p = volume_profile(&[4.0, 2.5], &[0.0, 2.5], &[8.0, 3.0], 4, 0.7).expect("profile");
    assert_eq!(p.row_volumes, [2.0, 2.0, 5.0, 2.0]);
    assert_eq!(p.poc_row, 2);
    assert_eq!(p.row_bounds(2), (2.0, 3.0));
    // 70% of 11 = 7.7: POC (5) + a tie between rows 1 and 3 takes both (9).
    assert_eq!((p.value_area_low_row, p.value_area_high_row), (1, 3));
    assert!(
        volume_profile(&[1.0], &[2.0], &[1.0], 4, 0.7).is_err(),
        "high below low"
    );
}

/// Bars of one price each, a day apart, whose volume is 1.
fn daily(first_day: i64, prices: &[f64]) -> Ohlcv {
    Ohlcv {
        ts_open: (0..prices.len())
            .map(|i| (first_day + i64::try_from(i).expect("small")) * 86_400_000)
            .collect(),
        open: prices.to_vec(),
        high: prices.to_vec(),
        low: prices.to_vec(),
        close: prices.to_vec(),
        volume: vec![1.0; prices.len()],
        benchmark: Vec::new(),
    }
}

fn params(v: Value) -> Map<String, Value> {
    v.as_object().cloned().expect("object")
}

#[test]
fn anchors_reset_at_quarters_and_years() {
    // 2023-12-30 is day 19,721: two days of December, then January.
    let data = daily(19_721, &[10.0, 20.0, 60.0, 80.0]);
    for anchor in ["month", "quarter", "year"] {
        let out = registry::compute(
            "twap",
            &params(serde_json::json!({ "anchor": anchor })),
            &data.bars(),
        )
        .expect("twap");
        assert_eq!(out[0].values, [10.0, 15.0, 60.0, 70.0], "{anchor}");
    }
    // 2024-02-28 and the leap day, then March: a new month in the same quarter and year.
    let data = daily(19_781, &[10.0, 20.0, 60.0]);
    for (anchor, last) in [("month", 60.0), ("quarter", 30.0), ("year", 30.0)] {
        let out = registry::compute(
            "twap",
            &params(serde_json::json!({ "anchor": anchor })),
            &data.bars(),
        )
        .expect("twap");
        assert_eq!(out[0].values[2], last, "{anchor}");
    }
}

#[test]
fn pivot_points_wait_for_a_whole_period_and_pick_one_by_bar_length() {
    // Hourly bars from midnight: the first day is whole, so the second has levels.
    let hour = 3_600_000;
    let mut data = daily(20_000, &vec![100.0; 50]);
    data.ts_open = (0..50).map(|i| 20_000 * 86_400_000 + i * hour).collect();
    let day = params(serde_json::json!({ "anchor": "day" }));
    let pivot = |data: &Ohlcv, p: &Map<String, Value>| {
        registry::compute("pivot_points", p, &data.bars())
            .expect("pivots")
            .remove(0)
            .values
    };
    assert_eq!(
        pivot(&data, &day).iter().position(|v| v.is_finite()),
        Some(24)
    );
    // From one in the morning on, the first day is not whole.
    for ts in &mut data.ts_open {
        *ts += hour;
    }
    assert_eq!(
        pivot(&data, &day).iter().position(|v| v.is_finite()),
        Some(47)
    );
    for (step, expected) in [
        (60_000, VwapAnchor::Day),
        (15 * 60_000, VwapAnchor::Day),
        (30 * 60_000, VwapAnchor::Week),
        (4 * hour, VwapAnchor::Week),
        (24 * hour, VwapAnchor::Month),
        (7 * 24 * hour, VwapAnchor::Month),
    ] {
        assert_eq!(auto_pivot_anchor(&[0, step, 2 * step, 9 * step]), expected);
    }
}

#[test]
fn swing_points_look_back_not_ahead() {
    // What a bar says does not change when later bars arrive.
    let data: Ohlcv = load("candles.json");
    let n = 400;
    for (id, given) in [
        ("williams_fractals", serde_json::json!({})),
        (
            "pivots_high_low",
            serde_json::json!({ "left_bars": 5, "right_bars": 3 }),
        ),
        ("zigzag", serde_json::json!({ "deviation": 2.0 })),
        ("volatility_stop", serde_json::json!({})),
        ("pivot_points", serde_json::json!({ "anchor": "day" })),
        ("linreg_channel", serde_json::json!({})),
        ("technical_ratings", serde_json::json!({})),
    ] {
        let given = params(given);
        let all = registry::compute(id, &given, &data.bars()).expect(id);
        let cut = BarInput {
            open: &data.open[..n],
            high: &data.high[..n],
            low: &data.low[..n],
            close: &data.close[..n],
            volume: &data.volume[..n],
            ts_open_ms: Some(&data.ts_open[..n]),
        };
        for (whole, part) in all
            .iter()
            .zip(registry::compute(id, &given, &cut).expect(id))
        {
            let same = whole.values[..n]
                .iter()
                .zip(&part.values)
                .all(|(a, b)| a.to_bits() == b.to_bits() || (a.is_nan() && b.is_nan()));
            assert!(same, "{id}.{} repaints", part.name);
        }
    }
}

#[test]
fn fractals_allow_a_plateau_before_them() {
    let high = [1.0, 2.0, 5.0, 5.0, 3.0, 2.0, 1.0];
    let low = [0.0; 7];
    let f = williams_fractals(&high, &low, 2).expect("fractals");
    // The last of the two equal highs (bar 3), confirmed two bars later; flat lows have none.
    let marked: Vec<usize> = (0..7).filter(|&i| f.high[i].is_finite()).collect();
    assert_eq!(marked, [5]);
    assert!(f.low.iter().all(|v| v.is_nan()));
}
