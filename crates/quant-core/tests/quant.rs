//! The backtester and the six validation checks against `fixtures/quant/`, written by an
//! independent Python implementation (`scripts/reference/quant_fixtures.py`: TA-Lib for the
//! indicators, NumPy and SciPy for the statistics, the xoshiro256** streams in Python
//! integers, CSCV on concatenated rows instead of block sums).

use std::path::PathBuf;

use quant_core::backtest::{BacktestConfig, ExitReason, StrategySpec, run_bars};
use quant_core::checks::{ValidationConfig, validate};
use quant_core::indicators::BarInput;
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
struct Bars {
    ts_open: Vec<i64>,
    open: Vec<f64>,
    high: Vec<f64>,
    low: Vec<f64>,
    close: Vec<f64>,
    volume: Vec<f64>,
}

impl Bars {
    fn input(&self) -> BarInput<'_> {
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

fn dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/quant")
}

fn load<T: for<'de> Deserialize<'de>>(name: &str) -> T {
    let text = std::fs::read_to_string(dir().join(name)).unwrap_or_else(|e| panic!("{name}: {e}"));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("{name}: {e}"))
}

fn ema_cross() -> StrategySpec {
    let text = std::fs::read_to_string(
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src/backtest/samples/ema_cross.json"),
    )
    .unwrap();
    StrategySpec::from_json(&text).unwrap()
}

fn close(a: f64, b: f64, rel: f64) -> bool {
    (a - b).abs() <= rel * b.abs().max(1e-12)
}

fn assert_close(what: &str, a: f64, b: f64, rel: f64) {
    assert!(close(a, b, rel), "{what}: rust {a} vs reference {b}");
}

fn f(v: &Value, path: &[&str]) -> f64 {
    let mut cur = v;
    for key in path {
        cur = &cur[*key];
    }
    cur.as_f64()
        .unwrap_or_else(|| panic!("{path:?} is not a number: {cur}"))
}

#[test]
fn bar_runner_matches_the_reference_trade_for_trade() {
    let bars: Bars = load("bars.json");
    let reference: Value = load("backtest.json");
    let config: BacktestConfig = serde_json::from_value(reference["config"].clone()).unwrap();
    let spec = ema_cross();
    let mut strategy = spec.compile(&spec.defaults(), &bars.input()).unwrap();
    let result = run_bars(&bars.input(), &mut strategy, &config).unwrap();

    let equity: Vec<f64> = serde_json::from_value(reference["equity"].clone()).unwrap();
    assert_eq!(result.equity.len(), equity.len());
    for (i, (a, b)) in result.equity.iter().zip(&equity).enumerate() {
        assert_close(&format!("equity[{i}]"), *a, *b, 1e-11);
    }
    let trades = reference["trades"].as_array().unwrap();
    assert_eq!(result.trades.len(), trades.len());
    for (k, (t, r)) in result.trades.iter().zip(trades).enumerate() {
        assert_eq!(
            t.entry_index as u64,
            r["entry_index"].as_u64().unwrap(),
            "trade {k}"
        );
        assert_eq!(
            t.exit_index as u64,
            r["exit_index"].as_u64().unwrap(),
            "trade {k}"
        );
        let reason = serde_json::to_value(t.exit_reason).unwrap();
        assert_eq!(reason, r["exit_reason"], "trade {k}");
        assert_close("entry", t.entry_price, f(r, &["entry_price"]), 1e-13);
        assert_close("exit", t.exit_price, f(r, &["exit_price"]), 1e-13);
        assert_close("pnl", t.pnl, f(r, &["pnl"]), 1e-9);
        assert_close("roe", t.return_on_equity, f(r, &["return_on_equity"]), 1e-9);
        assert_close("r", t.r_multiple.unwrap(), f(r, &["r_multiple"]), 1e-9);
    }
    assert!(
        result
            .trades
            .iter()
            .any(|t| t.exit_reason == ExitReason::Stop)
    );
    assert!(
        result
            .trades
            .iter()
            .any(|t| t.exit_reason == ExitReason::Signal)
    );
    assert_close("fees", result.metrics.fees, f(&reference, &["fees"]), 1e-11);
}

#[test]
fn six_checks_match_the_reference() {
    let bars: Bars = load("bars.json");
    let reference: Value = load("validation.json");
    let config: ValidationConfig = serde_json::from_value(reference["config"].clone()).unwrap();
    let spec = ema_cross();
    let report = validate(&spec, &bars.input(), &config).unwrap();
    let json = serde_json::to_value(&report).unwrap();

    assert_eq!(report.trials as u64, reference["trials"].as_u64().unwrap());
    let ref_params: Vec<Value> = reference["trial_params"].as_array().unwrap().clone();
    let grid = spec.grid(config.max_trials).unwrap();
    for (p, r) in grid.iter().zip(&ref_params) {
        for (k, v) in p {
            assert_eq!(*v, r[k].as_f64().unwrap(), "trial parameter {k}");
        }
    }

    let bt = &reference["backtest"];
    assert_close(
        "total_return",
        report.backtest.total_return,
        f(bt, &["total_return"]),
        1e-9,
    );
    assert_close("sharpe", report.backtest.sharpe, f(bt, &["sharpe"]), 1e-9);
    assert_close(
        "max_drawdown",
        report.backtest.max_drawdown,
        f(bt, &["max_drawdown"]),
        1e-9,
    );
    assert_eq!(
        report.backtest.trade_count as u64,
        bt["trade_count"].as_u64().unwrap()
    );

    // Walk-forward: the same trial picked in every window, the same efficiency.
    let wf = &reference["walk_forward"];
    let windows = json["checks"]["walk_forward"]["windows"]
        .as_array()
        .unwrap();
    for (w, r) in windows.iter().zip(wf["windows"].as_array().unwrap()) {
        assert_eq!(w["trial"], r["trial"]);
        assert_close(
            "is_return",
            f(w, &["is_return"]),
            f(r, &["is_return"]),
            1e-9,
        );
        assert_close(
            "oos_return",
            f(w, &["oos_return"]),
            f(r, &["oos_return"]),
            1e-9,
        );
    }
    assert_close(
        "wfe",
        f(&json, &["checks", "walk_forward", "efficiency"]),
        f(wf, &["efficiency"]),
        1e-9,
    );

    // PBO: exact (a share of 252 splits) and the median logit.
    let pbo = &json["checks"]["pbo"];
    assert_eq!(f(pbo, &["pbo"]), f(&reference, &["pbo", "pbo"]));
    assert_eq!(pbo["combinations"], reference["pbo"]["combinations"]);
    assert_close(
        "median logit",
        f(pbo, &["median_logit"]),
        f(&reference, &["pbo", "median_logit"]),
        1e-9,
    );

    // Deflated Sharpe ratio.
    let dsr = &json["checks"]["deflated_sharpe"];
    for key in [
        "sharpe",
        "skewness",
        "kurtosis",
        "expected_max_sharpe",
        "dsr",
        "p_value",
        "psr",
        "deflated_sharpe",
    ] {
        assert_close(
            key,
            f(dsr, &[key]),
            f(&reference, &["deflated_sharpe", key]),
            1e-8,
        );
    }

    // Cost stress: every scenario's return.
    let scenarios = json["checks"]["cost_stress"]["scenarios"]
        .as_array()
        .unwrap();
    let ref_scenarios = reference["cost_stress"].as_array().unwrap();
    assert_eq!(scenarios.len(), ref_scenarios.len());
    for (s, r) in scenarios.iter().zip(ref_scenarios) {
        assert_eq!(s["cost_multiplier"], r["cost_multiplier"]);
        assert_eq!(s["latency_bars"], r["latency_bars"]);
        assert_close(
            "stress return",
            f(s, &["total_return"]),
            f(r, &["total_return"]),
            1e-9,
        );
    }

    // Sensitivity surface.
    let sens = &json["checks"]["sensitivity"];
    assert_eq!(
        sens["points"].as_array().unwrap().len() as u64,
        reference["sensitivity"]["points"].as_u64().unwrap()
    );
    assert_close(
        "worst drop",
        f(sens, &["worst_drop"]),
        f(&reference, &["sensitivity", "worst_drop"]),
        1e-8,
    );

    // Monte Carlo: same streams, same percentiles.
    for method in ["bootstrap", "reshuffle"] {
        let mc = &json["checks"]["monte_carlo"][method];
        let r = &reference["monte_carlo"][method];
        for key in [
            "max_drawdown_p50",
            "max_drawdown_p95",
            "max_drawdown_p99",
            "ruin_probability",
            "final_return_p5",
            "final_return_p50",
            "final_return_p95",
        ] {
            assert_close(
                &format!("{method}.{key}"),
                f(mc, &[key]),
                f(r, &[key]),
                1e-9,
            );
        }
    }

    // This strategy on these bars is a coin flip with costs: it must not graduate.
    assert!(!report.passed);
    assert!(report.failed.contains(&"walk_forward".to_owned()));
    assert!(report.failed.contains(&"deflated_sharpe".to_owned()));
}

#[test]
fn a_robust_edge_graduates() {
    // A market that trends steadily with mild noise: the EMA cross captures it whatever the
    // parameters, out of sample as well as in sample.
    let n = 1_500;
    let mut close = Vec::with_capacity(n);
    let mut rng = quant_core::rng::Xoshiro256::new(42);
    let mut price = 100.0_f64;
    for i in 0..n {
        let swing = if (i / 40) % 2 == 0 { 0.004 } else { -0.001 };
        price *= 1.0 + swing + (rng.unit() - 0.5) * 0.004;
        close.push(price);
    }
    let open: Vec<f64> = (0..n)
        .map(|i| if i == 0 { close[0] } else { close[i - 1] })
        .collect();
    let high: Vec<f64> = (0..n).map(|i| open[i].max(close[i]) * 1.002).collect();
    let low: Vec<f64> = (0..n).map(|i| open[i].min(close[i]) * 0.998).collect();
    let volume = vec![1.0; n];
    let bars = BarInput {
        open: &open,
        high: &high,
        low: &low,
        close: &close,
        volume: &volume,
        ts_open_ms: None,
    };
    // The search space is a neighbourhood of the live parameters, as after an optimisation:
    // the deflated Sharpe ratio measures the live set against what the best of these trials
    // would reach by luck, so a sprawling grid of very different strategies would (rightly)
    // deflate any single one of them.
    let mut spec = ema_cross();
    for (name, (min, max, step)) in [
        ("fast", (8.0, 16.0, 2.0)),
        ("slow", (20.0, 32.0, 4.0)),
        ("stop_atr", (2.5, 3.5, 0.5)),
    ] {
        let p = spec.params.get_mut(name).unwrap();
        (p.min, p.max, p.step) = (min, max, step);
    }
    let config = ValidationConfig {
        max_trials: 100,
        ..ValidationConfig::default()
    };
    let report = validate(&spec, &bars, &config).unwrap();
    let json = serde_json::to_value(&report.checks).unwrap();
    assert!(report.passed, "failed: {:?}\n{json:#}", report.failed);
}
