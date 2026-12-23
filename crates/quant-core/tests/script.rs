//! Holds the functions of the script language to the pinned references of the indicators.
//!
//! `fixtures/indicators/*.json` come from TA-Lib and from plain Python formulas (see
//! `tests/indicators.rs`). Scripts written with `ta.*` have to give the same values. Where the
//! language is defined with another start than TA-Lib (Wilder averages seeded one bar earlier,
//! the first direction of a stop), the values are compared once the start no longer matters.

use std::path::PathBuf;

use quant_core::script::{RunOptions, ScriptBars, compile};
use serde_json::Value;

const TOLERANCE: f64 = 1e-9;

fn load(name: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../fixtures/indicators")
        .join(name);
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("cannot read {}: {e}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("cannot parse {}: {e}", path.display()))
}

fn series(value: &Value) -> Vec<f64> {
    value
        .as_array()
        .expect("a list")
        .iter()
        .map(|v| v.as_f64().unwrap_or(f64::NAN))
        .collect()
}

struct Bars {
    ts: Vec<i64>,
    columns: [Vec<f64>; 5],
}

impl Bars {
    fn load() -> Self {
        let bars = load("ohlcv.json");
        Self {
            ts: bars["ts_open"]
                .as_array()
                .expect("a list")
                .iter()
                .map(|v| v.as_i64().expect("a time"))
                .collect(),
            columns: ["open", "high", "low", "close", "volume"].map(|name| series(&bars[name])),
        }
    }

    /// The values of the only plot of a script.
    fn plot(&self, body: &str) -> Vec<f64> {
        let source = format!("//@version=6\nindicator(\"t\")\n{body}\n");
        let script = compile(&source);
        assert!(script.is_ok(), "{source}{:?}", script.diagnostics());
        let [open, high, low, close, volume] = &self.columns;
        let bars = ScriptBars {
            ts: &self.ts,
            open,
            high,
            low,
            close,
            volume,
        };
        let mut output = script.run(&bars, &RunOptions::default());
        assert!(output.error.is_none(), "{source}{:?}", output.error);
        output.plots.swap_remove(0).numbers.swap_remove(0)
    }
}

/// The reference of an indicator: the case whose parameters include `params`.
fn reference(id: &str, params: &Value, output: &str) -> Vec<f64> {
    let wanted = params.as_object().expect("parameters");
    for file in ["talib.json", "definitional.json"] {
        let cases = load(file);
        let case = cases["cases"]
            .as_array()
            .expect("cases")
            .iter()
            .find(|c| c["id"] == id && wanted.iter().all(|(k, v)| c["params"][k] == *v))
            .cloned();
        if let Some(case) = case {
            return series(&case["outputs"][output]);
        }
    }
    panic!("no reference for {id} {params}");
}

/// Compares from bar `from` on. Before it, both only have to agree on where values start when
/// `from` is 0.
fn compare(what: &str, got: &[f64], wanted: &[f64], from: usize, tolerance: f64) {
    assert_eq!(got.len(), wanted.len(), "{what}");
    let mut seen = 0;
    for (i, (a, b)) in got.iter().zip(wanted).enumerate().skip(from) {
        assert_eq!(a.is_nan(), b.is_nan(), "{what} at bar {i}: {a} against {b}");
        assert!(
            a.is_nan() || (a - b).abs() <= tolerance * b.abs().max(1.0),
            "{what} at bar {i}: {a} against {b}"
        );
        seen += usize::from(!a.is_nan());
    }
    assert!(seen > 5, "{what}: only {seen} values compared");
}

#[test]
fn functions_match_the_references_bar_for_bar() {
    let bars = Bars::load();
    let cases = [
        ("ta.sma(close, 20)", "sma", r#"{"period": 20}"#, "value"),
        ("ta.sma(hl2, 7)", "sma", r#"{"period": 7}"#, "value"),
        ("ta.ema(close, 20)", "ema", r#"{"period": 20}"#, "value"),
        ("ta.ema(hlc3, 9)", "ema", r#"{"period": 9}"#, "value"),
        ("ta.wma(close, 20)", "wma", r#"{"period": 20}"#, "value"),
        ("ta.rma(close, 14)", "rma", r#"{"period": 14}"#, "value"),
        ("ta.hma(close, 20)", "hma", r#"{"period": 20}"#, "value"),
        ("ta.hma(close, 9)", "hma", r#"{"period": 9}"#, "value"),
        ("ta.vwma(close, 20)", "vwma", r#"{"period": 20}"#, "value"),
        (
            "ta.alma(close, 9, 0.85, 6)",
            "alma",
            r#"{"period": 9}"#,
            "value",
        ),
        (
            "ta.linreg(close, 14, 0)",
            "linearreg",
            r#"{"period": 14}"#,
            "value",
        ),
        (
            "ta.linreg(close, 14, -1)",
            "tsf",
            r#"{"period": 14}"#,
            "value",
        ),
        ("ta.rsi(close, 14)", "rsi", r#"{"period": 14}"#, "value"),
        ("ta.rsi(close, 2)", "rsi", r#"{"period": 2}"#, "value"),
        ("ta.cci(hlc3, 20)", "cci", r#"{"period": 20}"#, "value"),
        ("ta.mfi(hlc3, 14)", "mfi", r#"{"period": 14}"#, "value"),
        ("ta.mom(close, 10)", "mom", r#"{"period": 10}"#, "value"),
        ("ta.roc(close, 10)", "roc", r#"{"period": 10}"#, "value"),
        ("ta.wpr(14)", "willr", r#"{"period": 14}"#, "value"),
        (
            "ta.sma(ta.stoch(close, high, low, 14), 1)",
            "willr",
            r#"{"period": 14}"#,
            "value",
        ),
        (
            "ta.stdev(close, 20)",
            "stddev",
            r#"{"period": 20}"#,
            "value",
        ),
        (
            "ta.variance(close, 20)",
            "var",
            r#"{"period": 20}"#,
            "value",
        ),
        ("ta.dev(close, 20)", "avgdev", r#"{"period": 20}"#, "value"),
        ("ta.tr", "trange", "{}", "value"),
        ("ta.rma(ta.tr, 14)", "atr", r#"{"period": 14}"#, "value"),
        ("ta.highest(14)", "highest", r#"{"period": 14}"#, "value"),
        ("ta.lowest(low, 14)", "lowest", r#"{"period": 14}"#, "value"),
        ("ta.median(close, 9)", "median", r#"{"period": 9}"#, "value"),
        ("ta.median(close, 4)", "median", r#"{"period": 4}"#, "value"),
        ("ta.accdist", "ad", "{}", "value"),
        ("ta.pvt", "pvt", "{}", "value"),
        ("ta.vwap", "vwap", r#"{"anchor": "day"}"#, "vwap"),
        (
            "ta.vwap(hlc3, timeframe.change(\"1W\"))",
            "vwap",
            r#"{"anchor": "week"}"#,
            "vwap",
        ),
        (
            "ta.vwap(hlc3, timeframe.change(\"1M\"))",
            "vwap",
            r#"{"anchor": "month"}"#,
            "vwap",
        ),
        (
            "ta.pivothigh(10, 10)",
            "pivots_high_low",
            r#"{"left_bars": 10}"#,
            "high",
        ),
        (
            "ta.pivotlow(4, 2)",
            "pivots_high_low",
            r#"{"left_bars": 4}"#,
            "low",
        ),
        (
            "ta.sma(close, 12) - ta.sma(close, 26)",
            "apo",
            r#"{"ma_type": "sma"}"#,
            "value",
        ),
        (
            "ta.ema(close, 12) - ta.ema(close, 26)",
            "apo",
            r#"{"ma_type": "ema"}"#,
            "value",
        ),
    ];
    for (code, id, params, output) in cases {
        let mut got = bars.plot(&format!("plot({code})"));
        if code.contains("stoch") {
            // The same figure counted from the other end.
            got.iter_mut().for_each(|x| *x -= 100.0);
        }
        compare(
            code,
            &got,
            &reference(
                id,
                &serde_json::from_str(params).expect("parameters"),
                output,
            ),
            0,
            TOLERANCE,
        );
    }
}

/// A market that never moved, and one whose typical price differs from bar to bar only in how
/// its sum is rounded.
#[test]
fn rounding_is_no_movement() {
    let market = |bars: [[f64; 4]; 2]| Bars {
        ts: Bars::load().ts[..60].to_vec(),
        columns: [0, 1, 2, 3, 4].map(|i| {
            (0..60)
                .map(|t| bars[t % 2].get(i).copied().unwrap_or(1.0))
                .collect()
        }),
    };
    let last = |bars: &Bars, code: &str| *bars.plot(&format!("plot({code})")).last().expect("bar");
    let still = market([[0.35; 4]; 2]);
    assert_eq!(last(&still, "ta.rsi(close, 14)"), 50.0);
    assert_eq!(last(&still, "ta.cci(hlc3, 20)"), 0.0);
    assert!(last(&still, "ta.correlation(close, hlc3, 20)").is_nan());
    let wobbling = market([
        [0.3505, 0.3512, 0.3498, 0.3505],
        [0.3505, 0.3508, 0.35, 0.3507],
    ]);
    assert_ne!(last(&wobbling, "ta.change(hlc3)"), 0.0);
    assert_eq!(last(&wobbling, "ta.cci(hlc3, 20)"), 0.0);
    assert!(last(&wobbling, "ta.mfi(hlc3, 14)").is_nan());
    assert!(last(&wobbling, "ta.stoch(hlc3, hlc3, hlc3, 14)").is_nan());
}

#[test]
fn functions_with_several_values_match_the_references() {
    let bars = Bars::load();
    let cases = [
        (
            "[m, u, l] = ta.bb(close, 20, 2)\nplot(u)",
            "bbands",
            r#"{"period": 20}"#,
            "upper",
        ),
        (
            "[m, u, l] = ta.bb(close, 20, 2)\nplot(l)",
            "bbands",
            r#"{"period": 20}"#,
            "lower",
        ),
        (
            "[m, u, l] = ta.kc(close, 20, 2)\nplot(m)",
            "keltner",
            r#"{"period": 20}"#,
            "middle",
        ),
        (
            "[line, signal, histogram] = ta.macd(close, 12, 26, 9)\nplot(line)",
            "apo",
            r#"{"ma_type": "ema"}"#,
            "value",
        ),
        (
            "[v, u, l] = ta.vwap(hlc3, timeframe.change(\"1W\"), 2)\nplot(u)",
            "vwap",
            r#"{"anchor": "week"}"#,
            "upper",
        ),
        (
            "[v, u, l] = ta.vwap(hlc3, timeframe.change(\"1D\"), 1)\nplot(l)",
            "vwap",
            r#"{"anchor": "day"}"#,
            "lower",
        ),
    ];
    for (code, id, params, output) in cases {
        compare(
            code,
            &bars.plot(code),
            &reference(
                id,
                &serde_json::from_str(params).expect("parameters"),
                output,
            ),
            0,
            TOLERANCE,
        );
    }
    // Three smoothed figures of the library against the same made step by step.
    for (code, steps) in [
        (
            "[line, signal, histogram] = ta.macd(close, 12, 26, 9)\nplot(signal)",
            "plot(ta.ema(ta.ema(close, 12) - ta.ema(close, 26), 9))",
        ),
        ("plot(ta.atr(14))", "plot(ta.rma(ta.tr(true), 14))"),
        (
            "plot(ta.tsi(close, 13, 25) * 100)",
            "c = ta.change(close)\nplot(100 * ta.ema(ta.ema(c, 25), 13) / ta.ema(ta.ema(math.abs(c), 25), 13))",
        ),
        (
            "plot(ta.bbw(close, 20, 2))",
            "plot(400 * ta.stdev(close, 20) / ta.sma(close, 20))",
        ),
        (
            "plot(ta.cog(close, 10))",
            "s = 0.0\nw = 0.0\nfor i = 0 to 9\n    s += close[i]\n    w += close[i] * (i + 1)\nplot(-w / s)",
        ),
        (
            "plot(ta.swma(close))",
            "plot((close[3] + 2 * close[2] + 2 * close[1] + close) / 6)",
        ),
        (
            "plot(ta.correlation(close, volume, 20))",
            "a = close - ta.sma(close, 20)\nm = ta.sma(close * volume, 20) - ta.sma(close, 20) * ta.sma(volume, 20)\nplot(m / (ta.stdev(close, 20) * ta.stdev(volume, 20)))",
        ),
    ] {
        compare(code, &bars.plot(code), &bars.plot(steps), 0, 1e-7);
    }
}

#[test]
fn functions_that_start_differently_come_to_the_same() {
    let bars = Bars::load();
    let settled = |code: &str,
                   id: &str,
                   params: &str,
                   output: &str,
                   sign: f64,
                   from: usize,
                   tolerance: f64| {
        let got: Vec<f64> = bars.plot(code).iter().map(|x| x * sign).collect();
        compare(
            code,
            &got,
            &reference(
                id,
                &serde_json::from_str(params).expect("parameters"),
                output,
            ),
            from,
            tolerance,
        );
    };
    let dmi = "[plus, minus, adx] = ta.dmi(14, 14)\n";
    settled(
        &format!("{dmi}plot(plus)"),
        "dmi",
        r#"{"period": 14}"#,
        "plus_di",
        1.0,
        200,
        1e-5,
    );
    settled(
        &format!("{dmi}plot(minus)"),
        "dmi",
        r#"{"period": 14}"#,
        "minus_di",
        1.0,
        200,
        1e-5,
    );
    settled(
        &format!("{dmi}plot(adx)"),
        "dmi",
        r#"{"period": 14}"#,
        "adx",
        1.0,
        230,
        1e-3,
    );
    settled(
        "plot(ta.sar(0.02, 0.02, 0.2))",
        "sar",
        r#"{"maximum": 0.2}"#,
        "value",
        1.0,
        60,
        TOLERANCE,
    );
    let trend = "[line, direction] = ta.supertrend(3, 10)\n";
    settled(
        &format!("{trend}plot(line)"),
        "supertrend",
        r#"{"factor": 3.0}"#,
        "value",
        1.0,
        150,
        1e-6,
    );
    // The language counts a rise as -1.
    settled(
        &format!("{trend}plot(direction)"),
        "supertrend",
        r#"{"factor": 3.0}"#,
        "direction",
        -1.0,
        60,
        TOLERANCE,
    );
}
