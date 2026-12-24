//! The marketplace sandbox: the sample modules in `fixtures/marketplace/` (built from
//! `crates/creator-modules`), and hostile modules written in WAT for the refusals.

use std::path::PathBuf;

use quant_core::backtest::{BacktestConfig, ParamSet, StrategySpec, run_bars};
use quant_core::checks::{ValidationConfig, validate, validate_source};
use quant_core::indicators::BarInput;
use quant_core::sandbox::{Limits, ModuleKind, SandboxError, SandboxModule};
use serde::Deserialize;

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

fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn bars() -> Bars {
    let text = std::fs::read_to_string(root().join("fixtures/quant/bars.json")).unwrap();
    serde_json::from_str(&text).unwrap()
}

fn module(name: &str) -> SandboxModule {
    let bytes = std::fs::read(root().join("fixtures/marketplace").join(name)).unwrap();
    SandboxModule::load(&bytes, Limits::default()).unwrap()
}

fn ema_cross_spec() -> StrategySpec {
    let text = std::fs::read_to_string(
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src/backtest/samples/ema_cross.json"),
    )
    .unwrap();
    StrategySpec::from_json(&text).unwrap()
}

fn params(pairs: &[(&str, f64)]) -> ParamSet {
    pairs.iter().map(|(k, v)| ((*k).to_owned(), *v)).collect()
}

/// Appends a custom section to a module.
fn with_section(mut wasm: Vec<u8>, name: &str, payload: &[u8]) -> Vec<u8> {
    fn leb(mut v: usize, out: &mut Vec<u8>) {
        loop {
            let byte = (v & 0x7f) as u8;
            v >>= 7;
            if v == 0 {
                out.push(byte);
                return;
            }
            out.push(byte | 0x80);
        }
    }
    let mut body = Vec::new();
    leb(name.len(), &mut body);
    body.extend_from_slice(name.as_bytes());
    body.extend_from_slice(payload);
    wasm.push(0);
    leb(body.len(), &mut wasm);
    wasm.extend(body);
    wasm
}

fn wat_module(wat: &str, manifest: &str) -> Vec<u8> {
    with_section(
        wat::parse_str(wat).unwrap(),
        "qt.manifest",
        manifest.as_bytes(),
    )
}

const STRATEGY_MANIFEST: &str =
    r#"{"abi":1,"kind":"strategy","name":"probe","version":"1","params":{}}"#;
const INDICATOR_MANIFEST: &str =
    r#"{"abi":1,"kind":"indicator","name":"probe","version":"1","params":{},"outputs":["v"]}"#;

/// A bump allocator over pages grown on demand, shared by the WAT probes.
const ALLOC: &str = r#"
  (memory (export "memory") 1)
  (global $top (mut i32) (i32.const 1024))
  (func (export "qt_alloc") (param $n i32) (result i32)
    (local $p i32)
    (local.set $p (global.get $top))
    (global.set $top (i32.and (i32.add (i32.add (global.get $top) (local.get $n)) (i32.const 7)) (i32.const -8)))
    (if (i32.gt_u (global.get $top) (i32.mul (memory.size) (i32.const 65536)))
      (then (drop (memory.grow (i32.add (i32.div_u (global.get $top) (i32.const 65536)) (i32.const 1))))))
    (local.get $p))
"#;

#[test]
fn sample_strategy_loads_with_its_manifest_and_hash() {
    let bytes = std::fs::read(root().join("fixtures/marketplace/qt_ema_cross.wasm")).unwrap();
    let m = SandboxModule::load(&bytes, Limits::default()).unwrap();
    let info = m.info();
    assert_eq!(info.manifest.kind, ModuleKind::Strategy);
    assert_eq!(info.manifest.name, "EMA Cross (sandboxed)");
    assert_eq!(info.bytes, bytes.len());
    assert_eq!(info.module_hash.len(), 64);
    use sha2::{Digest, Sha256};
    let expected: String = Sha256::digest(&bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert_eq!(info.module_hash, expected);
    assert!(info.exports.contains(&"qt_on_bar".to_owned()));
}

#[test]
fn sandboxed_ema_cross_trades_exactly_like_the_specification() {
    let bars = bars();
    let input = bars.input();
    let spec = ema_cross_spec();
    let m = module("qt_ema_cross.wasm");
    let config = BacktestConfig::default();
    for p in [
        params(&[("fast", 12.0), ("slow", 26.0), ("stop_atr", 3.0)]),
        params(&[("fast", 6.0), ("slow", 40.0), ("stop_atr", 2.0)]),
        params(&[("fast", 30.0), ("slow", 80.0), ("stop_atr", 4.0)]),
    ] {
        let mut compiled = spec.compile(&p, &input).unwrap();
        let native = run_bars(&input, &mut compiled, &config).unwrap();
        let sandboxed = m.backtest_with_fuel(&p, &input, &config).unwrap();
        assert!(!native.trades.is_empty(), "{p:?} trades");
        assert_eq!(sandboxed.result, native, "{p:?}");
        assert!(sandboxed.fuel > 0);
    }
}

#[test]
fn the_six_checks_on_the_sandboxed_strategy_equal_the_specifications() {
    let bars = bars();
    let input = bars.input();
    let mut config = ValidationConfig {
        max_trials: 24,
        ..ValidationConfig::default()
    };
    config.monte_carlo.paths = 500;
    let native = validate(&ema_cross_spec(), &input, &config).unwrap();
    let m = module("qt_ema_cross.wasm");
    let sandboxed = validate_source(&m, &input, &config).unwrap();
    assert_eq!(sandboxed.strategy_hash, m.module_hash());
    let strip = |r: &quant_core::checks::ValidationReport| {
        let mut v = serde_json::to_value(r).unwrap();
        v["strategy_hash"] = serde_json::Value::Null;
        v["strategy_name"] = serde_json::Value::Null;
        v
    };
    assert_eq!(strip(&sandboxed), strip(&native));
    assert_eq!(sandboxed.trials, native.trials);
}

#[test]
fn sample_indicator_matches_a_plain_rolling_z_score_and_does_not_repaint() {
    let bars = bars();
    let input = bars.input();
    let m = module("qt_zscore.wasm");
    assert_eq!(m.manifest().outputs, vec!["z", "mean"]);
    let out = m.indicator(&params(&[("period", 20.0)]), &input).unwrap();
    let z = &out.outputs["z"];
    let mean = &out.outputs["mean"];
    assert_eq!(z.len(), bars.close.len());
    for t in 0..bars.close.len() {
        if t < 19 {
            assert!(z[t].is_nan() && mean[t].is_nan());
            continue;
        }
        let w = &bars.close[t - 19..=t];
        let mu = w.iter().sum::<f64>() / 20.0;
        let sd = (w.iter().map(|x| (x - mu) * (x - mu)).sum::<f64>() / 20.0).sqrt();
        assert_eq!(mean[t], mu);
        assert_eq!(z[t], (bars.close[t] - mu) / sd);
    }
    let audit = m
        .audit_indicator(&params(&[("period", 20.0)]), &input)
        .unwrap();
    assert!(
        audit.passed && audit.deterministic && !audit.repaints,
        "{audit:?}"
    );
    assert_eq!(audit.prefixes.len(), 3);
    assert!(audit.fuel_per_bar > 0.0);
}

#[test]
fn parameters_are_checked_against_the_manifest() {
    let bars = bars();
    let input = bars.input();
    let m = module("qt_zscore.wasm");
    let err = m
        .indicator(&params(&[("period", 20.5)]), &input)
        .unwrap_err();
    assert!(matches!(err, SandboxError::Input(_)), "{err}");
    let err = m
        .indicator(&params(&[("period", 20.0), ("x", 1.0)]), &input)
        .unwrap_err();
    assert!(err.to_string().contains("unknown parameter x"), "{err}");
    let err = m
        .indicator(&params(&[("period", 1.0)]), &input)
        .unwrap_err();
    assert_eq!(err, SandboxError::Module("qt_indicator returned 1".into()));
}

#[test]
fn modules_that_import_anything_are_rejected() {
    let wasm = wat_module(
        &format!(
            r#"(module (import "env" "now" (func $now (result f64))) {ALLOC}
              (func (export "qt_init") (param i32 i32 i32 i32) (result i32) (i32.const 0))
              (func (export "qt_on_bar") (param i32 i32) (result i32) (i32.const 0)))"#
        ),
        STRATEGY_MANIFEST,
    );
    let err = SandboxModule::load(&wasm, Limits::default()).unwrap_err();
    assert!(
        err.to_string()
            .contains("may not import anything; it imports env.now"),
        "{err}"
    );
}

#[test]
fn modules_need_exactly_one_valid_manifest_and_the_abi_exports() {
    let body = format!(
        r#"(module {ALLOC}
          (func (export "qt_init") (param i32 i32 i32 i32) (result i32) (i32.const 0))
          (func (export "qt_on_bar") (param i32 i32) (result i32) (i32.const 0)))"#
    );
    let plain = wat::parse_str(&body).unwrap();
    let err = SandboxModule::load(&plain, Limits::default()).unwrap_err();
    assert!(err.to_string().contains("exactly one qt.manifest"), "{err}");
    let twice = with_section(
        wat_module(&body, STRATEGY_MANIFEST),
        "qt.manifest",
        STRATEGY_MANIFEST.as_bytes(),
    );
    assert!(SandboxModule::load(&twice, Limits::default()).is_err());
    let wrong_abi = wat_module(&body, &STRATEGY_MANIFEST.replace("\"abi\":1", "\"abi\":2"));
    assert!(
        SandboxModule::load(&wrong_abi, Limits::default())
            .unwrap_err()
            .to_string()
            .contains("ABI version 2")
    );
    // Declared an indicator, but exports a strategy.
    let err =
        SandboxModule::load(&wat_module(&body, INDICATOR_MANIFEST), Limits::default()).unwrap_err();
    assert!(err.to_string().contains("qt_indicator"), "{err}");
    // Wrong signature.
    let bad = wat_module(
        &format!(
            r#"(module {ALLOC}
              (func (export "qt_init") (param i32 i32 i32 i32) (result i32) (i32.const 0))
              (func (export "qt_on_bar") (param i32) (result i32) (i32.const 0)))"#
        ),
        STRATEGY_MANIFEST,
    );
    assert!(SandboxModule::load(&bad, Limits::default()).is_err());
    let small = Limits {
        max_module_bytes: 64,
        ..Limits::default()
    };
    assert!(
        SandboxModule::load(&wat_module(&body, STRATEGY_MANIFEST), small)
            .unwrap_err()
            .to_string()
            .contains("byte limit")
    );
}

#[test]
fn an_endless_loop_runs_out_of_fuel() {
    let wasm = wat_module(
        &format!(
            r#"(module {ALLOC}
              (func (export "qt_init") (param i32 i32 i32 i32) (result i32) (i32.const 0))
              (func (export "qt_on_bar") (param i32 i32) (result i32)
                (loop $forever (br $forever)) (i32.const 0)))"#
        ),
        STRATEGY_MANIFEST,
    );
    let m = SandboxModule::load(
        &wasm,
        Limits {
            fuel_per_bar: 10_000,
            ..Limits::default()
        },
    )
    .unwrap();
    let bars = bars();
    let input = bars.input();
    let err = m
        .backtest_with_fuel(&ParamSet::new(), &input, &BacktestConfig::default())
        .unwrap_err();
    assert_eq!(err, SandboxError::OutOfFuel(10_000));
}

#[test]
fn one_budget_covers_everything_a_loaded_module_runs() {
    let bars = bars();
    let input = bars.input();
    let limited = |name: &str, total: u64| {
        let bytes = std::fs::read(root().join("fixtures/marketplace").join(name)).unwrap();
        let limits = Limits {
            fuel_total: Some(total),
            ..Limits::default()
        };
        SandboxModule::load(&bytes, limits).unwrap()
    };
    let config = BacktestConfig::default();
    let p = params(&[("fast", 12.0), ("slow", 26.0), ("stop_atr", 3.0)]);
    let whole = module("qt_ema_cross.wasm")
        .backtest_with_fuel(&p, &input, &config)
        .unwrap();
    let total = whole.fuel * 3 / 2;
    let m = limited("qt_ema_cross.wasm", total);
    assert_eq!(m.backtest_with_fuel(&p, &input, &config).unwrap(), whole);
    let err = m.backtest_with_fuel(&p, &input, &config).unwrap_err();
    assert_eq!(err, SandboxError::OutOfFuel(total));

    // The six checks are hundreds of backtests.
    let err = validate_source(
        &limited("qt_ema_cross.wasm", 10 * whole.fuel),
        &input,
        &ValidationConfig::default(),
    )
    .unwrap_err();
    assert!(err.to_string().contains("ran out of fuel"), "{err}");

    let p = params(&[("period", 20.0)]);
    let fuel = module("qt_zscore.wasm").indicator(&p, &input).unwrap().fuel;
    let total = fuel * 3 / 2;
    let err = limited("qt_zscore.wasm", total)
        .audit_indicator(&p, &input)
        .unwrap_err();
    assert_eq!(err, SandboxError::OutOfFuel(total));
}

#[test]
fn a_single_indicator_call_stops_at_the_total_budget() {
    let wasm = wat_module(
        &format!(
            r#"(module {ALLOC}
              (func (export "qt_indicator") (param i32 i32 i32 i32) (result i32)
                (loop $forever (br $forever)) (i32.const 0)))"#
        ),
        INDICATOR_MANIFEST,
    );
    let limits = Limits {
        fuel_per_bar: 1_000,
        fuel_fixed: 1_000_000,
        fuel_total: Some(100_000),
        ..Limits::default()
    };
    let m = SandboxModule::load(&wasm, limits).unwrap();
    let bars = bars();
    let err = m.indicator(&ParamSet::new(), &bars.input()).unwrap_err();
    assert_eq!(err, SandboxError::OutOfFuel(100_000));
}

#[test]
fn memory_beyond_the_cap_is_refused() {
    let wasm = wat_module(
        &format!(
            r#"(module {ALLOC}
              (func (export "qt_init") (param i32 i32 i32 i32) (result i32)
                (if (i32.eq (memory.grow (i32.const 4096)) (i32.const -1)) (then (return (i32.const 7))))
                (i32.const 0))
              (func (export "qt_on_bar") (param i32 i32) (result i32) (i32.const 0)))"#
        ),
        STRATEGY_MANIFEST,
    );
    let m = SandboxModule::load(&wasm, Limits::default()).unwrap();
    let bars = bars();
    let input = bars.input();
    // 4096 pages are 256 MiB, over the 64 MiB cap: the grow fails and the module says so.
    let err = m
        .backtest_with_fuel(&ParamSet::new(), &input, &BacktestConfig::default())
        .unwrap_err();
    assert_eq!(err, SandboxError::Module("qt_init returned 7".into()));
}

#[test]
fn a_strategy_cannot_read_the_next_bar() {
    // Goes long whenever the *next* close is higher: a perfect-foresight cheat. In the sandbox
    // the next bar is not written yet (it reads 0), so it never fires.
    let wasm = wat_module(
        &format!(
            r#"(module {ALLOC}
              (global $bars (mut i32) (i32.const 0))
              (global $cap (mut i32) (i32.const 0))
              (global $intent (mut i32) (i32.const 0))
              (func (export "qt_init") (param $p i32) (param $b i32) (param $c i32) (param $i i32) (result i32)
                (global.set $bars (local.get $b)) (global.set $cap (local.get $c)) (global.set $intent (local.get $i))
                (i32.const 0))
              (func $close (param $k i32) (result f64)
                (f64.load (i32.add (global.get $bars)
                  (i32.mul (i32.add (i32.mul (i32.const 3) (global.get $cap)) (local.get $k)) (i32.const 8)))))
              (func (export "qt_on_bar") (param $i i32) (param $pos i32) (result i32)
                (if (i32.ge_s (i32.add (local.get $i) (i32.const 1)) (global.get $cap)) (then (return (i32.const 0))))
                (if (f64.gt (call $close (i32.add (local.get $i) (i32.const 1))) (call $close (local.get $i)))
                  (then
                    (f64.store (global.get $intent) (f64.const 1))
                    (f64.store offset=8 (global.get $intent) (f64.const nan))
                    (f64.store offset=16 (global.get $intent) (f64.const nan))
                    (return (i32.const 1))))
                (i32.const 0)))"#
        ),
        STRATEGY_MANIFEST,
    );
    let m = SandboxModule::load(&wasm, Limits::default()).unwrap();
    let bars = bars();
    let input = bars.input();
    let run = m
        .backtest_with_fuel(&ParamSet::new(), &input, &BacktestConfig::default())
        .unwrap();
    assert!(run.result.trades.is_empty());
}

#[test]
fn a_repainting_indicator_is_caught() {
    // Every value is the last close: on a prefix it changes.
    let wasm = wat_module(
        &format!(
            r#"(module {ALLOC}
              (func (export "qt_indicator") (param $n i32) (param $p i32) (param $b i32) (param $o i32) (result i32)
                (local $t i32) (local $last f64)
                (local.set $last (f64.load (i32.add (local.get $b)
                  (i32.mul (i32.add (i32.mul (i32.const 3) (local.get $n)) (i32.sub (local.get $n) (i32.const 1))) (i32.const 8)))))
                (block $done (loop $each
                  (br_if $done (i32.ge_s (local.get $t) (local.get $n)))
                  (f64.store (i32.add (local.get $o) (i32.mul (local.get $t) (i32.const 8))) (local.get $last))
                  (local.set $t (i32.add (local.get $t) (i32.const 1)))
                  (br $each)))
                (i32.const 0)))"#
        ),
        INDICATOR_MANIFEST,
    );
    let m = SandboxModule::load(&wasm, Limits::default()).unwrap();
    let bars = bars();
    let input = bars.input();
    let audit = m.audit_indicator(&ParamSet::new(), &input).unwrap();
    assert!(audit.deterministic);
    assert!(audit.repaints && !audit.passed);
    let (output, index, prefix) = audit.first_difference.unwrap();
    assert_eq!((output.as_str(), index), ("v", 0));
    assert_eq!(prefix, bars.close.len() / 4);
}

#[test]
fn a_trap_is_reported_not_propagated() {
    let wasm = wat_module(
        &format!(
            r#"(module {ALLOC}
              (func (export "qt_init") (param i32 i32 i32 i32) (result i32) (i32.const 0))
              (func (export "qt_on_bar") (param i32 i32) (result i32) (unreachable)))"#
        ),
        STRATEGY_MANIFEST,
    );
    let m = SandboxModule::load(&wasm, Limits::default()).unwrap();
    let bars = bars();
    let input = bars.input();
    let err = m
        .backtest_with_fuel(&ParamSet::new(), &input, &BacktestConfig::default())
        .unwrap_err();
    assert!(matches!(err, SandboxError::Trap(_)), "{err}");
}
