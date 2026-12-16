//! The chart-to-backtest pipeline end to end on the gappy candle fixture.

use std::path::PathBuf;

use quant_core::agent::{self, ChartContext, DataSource, PipelineOptions, STEPS};
use quant_core::api;
use quant_core::checks::ValidationConfig;
use quant_core::indicators::BarInput;
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
struct Candles {
    ts_open: Vec<i64>,
    open: Vec<f64>,
    high: Vec<f64>,
    low: Vec<f64>,
    close: Vec<f64>,
    volume: Vec<f64>,
}

fn candles() -> Candles {
    let path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/indicators/candles.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn source() -> DataSource {
    DataSource {
        symbol: "BTCUSDT".into(),
        venue: "binance".into(),
        asset_class: "CRYPTO".into(),
        timeframe: "1h".into(),
        snapshot_sha256: "0".repeat(64),
        snapshot_file: "snapshot.parquet".into(),
    }
}

fn options() -> PipelineOptions {
    let mut validation = ValidationConfig::default();
    validation.monte_carlo.paths = 2_000;
    PipelineOptions {
        validation,
        issued_at_ms: 1_765_400_000_000,
        ..PipelineOptions::default()
    }
}

#[test]
fn the_example_request_runs_every_step() {
    let c = candles();
    let bars = BarInput {
        open: &c.open,
        high: &c.high,
        low: &c.low,
        close: &c.close,
        volume: &c.volume,
        ts_open_ms: Some(&c.ts_open),
    };
    let request = "fetch BTC 1h data -> find bullish engulfing -> build a strategy with $1,000 capital -> backtest";
    let plan = agent::plan(request, &ChartContext::default()).unwrap();
    let result = agent::run(&plan, &bars, &source(), &options()).unwrap();

    let names: Vec<&str> = result.steps.iter().map(|s| s.name).collect();
    assert_eq!(names, STEPS);
    assert_eq!(
        result.steps.iter().map(|s| s.requested).collect::<Vec<_>>(),
        [true, true, true, true, false, false]
    );
    assert!(result.detection.occurrences.len() >= 3);
    assert!(
        result
            .detection
            .occurrences
            .iter()
            .all(|o| o.direction == "bullish")
    );

    // The pipeline's backtest is the API's backtest of the compiled specification.
    let spec_json = &result.strategy.spec_json;
    let config = serde_json::to_string(&result.strategy.config).unwrap();
    let direct: Value = serde_json::from_str(
        &api::backtest(spec_json, "", &bars, &config, api::Mode::Bars).unwrap(),
    )
    .unwrap();
    assert_eq!(direct["strategy_hash"], result.strategy.strategy_hash);
    assert_eq!(
        direct["metrics"],
        serde_json::to_value(result.backtest.metrics).unwrap()
    );
    assert_eq!(result.backtest.equity[0], 1_000.0);
    assert_eq!(result.artifacts.equity.len(), c.close.len());
    assert!(result.artifacts.drawdown.iter().all(|d| *d <= 0.0));

    // The six checks are the API's validation of the same specification and settings.
    let report = result.validation.as_ref().unwrap();
    let mut vc = options().validation;
    vc.backtest = result.strategy.config;
    let direct = api::validate(spec_json, &bars, &serde_json::to_string(&vc).unwrap()).unwrap();
    assert_eq!(direct, serde_json::to_string(report).unwrap());
    // ... and `validation.json` is that exact text.
    assert_eq!(
        result.artifacts.validation_json.as_deref(),
        Some(direct.as_str())
    );

    // Heatmap: the joint ±10 %/±20 % grid with the base Sharpe in the middle.
    let h = result.artifacts.heatmap.as_ref().unwrap();
    assert_eq!(
        (h.y_param.as_str(), h.x_param.as_str()),
        ("stop_atr", "target_r")
    );
    assert_eq!(h.y_moves, [-0.2, -0.1, 0.0, 0.1, 0.2]);
    assert_eq!(h.sharpe.len(), 5);
    assert!(h.sharpe.iter().flatten().all(Option::is_some));
    assert_eq!(h.sharpe[2][2], Some(h.base_sharpe));
    assert!((h.y_values[2] - 1.5).abs() < 1e-12 && (h.x_values[2] - 2.0).abs() < 1e-12);

    // Certificate payload: canonical, pinned to the report and the strategy.
    let payload_text = result.artifacts.certificate_payload.as_ref().unwrap();
    let payload: Value = serde_json::from_str(payload_text).unwrap();
    assert_eq!(payload["type"], "quantterminal.validation-certificate");
    assert_eq!(
        payload["strategy"]["strategy_hash"],
        result.strategy.strategy_hash
    );
    assert_eq!(payload["data"]["bars"], c.close.len());
    assert_eq!(payload["passed"], report.passed);
    assert_eq!(
        payload["report_sha256"],
        agent::artifacts::sha256_hex(&direct)
    );
    assert!(
        payload_text
            .starts_with("{\"type\":\"quantterminal.validation-certificate\",\"version\":1,")
    );
    assert!(
        result
            .strategy
            .python
            .contains(&result.strategy.strategy_hash)
    );

    // Deterministic: the same inputs give the same bytes.
    let plan_json = serde_json::to_string(&plan).unwrap();
    let source_json = serde_json::to_string(&source()).unwrap();
    let options_json = serde_json::to_string(&options()).unwrap();
    let a = api::agent_run(&plan_json, &bars, &source_json, &options_json).unwrap();
    let b = api::agent_run(&plan_json, &bars, &source_json, &options_json).unwrap();
    assert_eq!(a, b);
    assert_eq!(a, serde_json::to_string(&result).unwrap());
}

#[test]
fn api_reports_request_errors_with_spans() {
    let err = api::agent_plan("fetch BTC 1h -> dance", "").unwrap_err();
    assert_eq!(
        err.to_string(),
        "“dance” is not part of a data request (symbol, timeframe, from/to, last N bars) (at 16..21)"
    );
    let plan: Value = serde_json::from_str(
        &api::agent_plan("find hammer", r#"{"symbol": "ETHUSDT", "timeframe": "4h"}"#).unwrap(),
    )
    .unwrap();
    assert_eq!(plan["symbol"], "ETHUSDT");
    assert_eq!(plan["direction"], "long");
    let found = api::agent_resolve(
        "BTC",
        "",
        "1h",
        r#"[{"symbol": "BTCUSDT", "venue": "binance", "asset_class": "CRYPTO", "timeframes": ["1h"]}]"#,
    )
    .unwrap();
    assert!(found.contains("\"BTCUSDT\""));
    assert_eq!(api::agent_resolve("ETH", "", "1h", "[]").unwrap(), "null");
}
