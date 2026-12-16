//! Step 3: the plan's pattern as a [`StrategySpec`], plus a typed Python script that rebuilds
//! the same specification with `quantterminal.strategy`, checks its hash and re-runs the
//! backtest and the six checks on the Parquet snapshot.
//!
//! The strategy enters on the bar after a print in the plan's direction (fills at the next
//! open, as every runner does), places a stop `stop_atr` ATR(14) from the fill and a target
//! `target_r` times the stop distance away, and exits early on a print in the other direction
//! when the pattern has both. `stop_atr` and `target_r` are the tunable parameters: the plan's
//! values are the defaults, searched from half to twice the default in quarters.

use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::{Map, Value, json};

use super::plan::{AgentPlan, Direction, pattern_bias};
use super::{AgentError, DataSource, backtest_config};
use crate::backtest::spec::{Condition, Distance, IndicatorRef, Operand, ParamDef, Value64};
use crate::backtest::{BacktestConfig, Costs, StrategySpec};
use crate::checks::ValidationConfig;
use crate::indicators::registry;

/// ATR period of the stop.
pub const STOP_ATR_PERIOD: f64 = 14.0;

/// What step 3 produced.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CompiledPlan {
    /// The specification.
    pub spec: StrategySpec,
    /// Its canonical JSON (what the hash is taken over).
    pub spec_json: String,
    /// SHA-256 of `spec_json`.
    pub strategy_hash: String,
    /// Capital, costs and annualization of the backtest.
    pub config: BacktestConfig,
    /// The Python script (see the module documentation).
    pub python: String,
    /// What each rule does, for people.
    pub rules: Vec<String>,
}

/// Patterns with no direction of their own (a doji is `+100` whatever follows).
pub fn is_neutral(pattern: &str) -> bool {
    pattern == "cdl_doji"
}

fn series(name: &str) -> Operand {
    Operand::Series(name.to_owned())
}

fn range(default: f64) -> ParamDef {
    ParamDef {
        default,
        min: default * 0.5,
        max: default * 2.0,
        step: default * 0.25,
        integer: false,
    }
}

fn param(name: &str) -> Value64 {
    Value64::Param {
        param: name.to_owned(),
    }
}

/// Builds the specification for `plan`.
pub fn strategy_spec(
    plan: &AgentPlan,
    symbol: &str,
    timeframe: &str,
) -> Result<StrategySpec, AgentError> {
    let spec = registry::find(&plan.pattern)
        .ok_or_else(|| AgentError::new(format!("unknown pattern {}", plan.pattern)))?;
    let bull = Condition::Gt([series("pattern"), Operand::Number(0.0)]);
    let bear = Condition::Lt([series("pattern"), Operand::Number(0.0)]);
    let two_sided = pattern_bias(&plan.pattern).is_none() && !is_neutral(&plan.pattern);
    let (mut entry_long, mut exit_long, mut entry_short, mut exit_short) = (None, None, None, None);
    if is_neutral(&plan.pattern) {
        if plan.direction == Direction::Short {
            entry_short = Some(bull);
        } else {
            entry_long = Some(bull);
        }
    } else {
        match plan.direction {
            Direction::Long => {
                entry_long = Some(bull);
                exit_long = two_sided.then_some(bear);
            }
            Direction::Short => {
                entry_short = Some(bear);
                exit_short = two_sided.then_some(bull);
            }
            Direction::Both => {
                entry_long = Some(bull);
                entry_short = Some(bear);
            }
        }
    }
    let side = match plan.direction {
        Direction::Long => "Bullish ",
        Direction::Short => "Bearish ",
        Direction::Both => "",
    };
    let name = format!("{side}{} on {symbol} {timeframe}", spec.name);
    let mut indicators = BTreeMap::new();
    indicators.insert(
        "pattern".to_owned(),
        IndicatorRef {
            id: plan.pattern.clone(),
            params: Map::new(),
        },
    );
    let mut params = BTreeMap::new();
    params.insert("stop_atr".to_owned(), range(plan.stop_atr));
    params.insert("target_r".to_owned(), range(plan.target_r));
    let out = StrategySpec {
        name,
        description: format!(
            "Chart-to-backtest strategy for the request: {}",
            plan.request.trim()
        ),
        params,
        constraints: Vec::new(),
        indicators,
        entry_long,
        exit_long,
        entry_short,
        exit_short,
        stop: Some(Distance::Atr {
            period: Value64::Number(STOP_ATR_PERIOD),
            multiple: param("stop_atr"),
        }),
        target: Some(Distance::RMultiple(param("target_r"))),
        position_fraction: 1.0,
    };
    // Round trip through the checking parser so every rule is validated like user input.
    StrategySpec::from_json(&out.canonical_json()).map_err(|e| AgentError::new(e.to_string()))
}

/// Runs step 3.
pub fn compile(
    plan: &AgentPlan,
    source: &DataSource,
    costs: &Costs,
) -> Result<CompiledPlan, AgentError> {
    let spec = strategy_spec(plan, &source.symbol, &source.timeframe)?;
    let config = backtest_config(plan, &source.asset_class, costs);
    let spec_json = spec.canonical_json();
    let strategy_hash = spec.hash();
    let rules = describe(&spec, plan);
    let validation = ValidationConfig {
        backtest: config,
        ..ValidationConfig::default()
    };
    let python = python_script(plan, source, &spec, &strategy_hash, &config, &validation);
    Ok(CompiledPlan {
        spec,
        spec_json,
        strategy_hash,
        config,
        python,
        rules,
    })
}

fn describe(spec: &StrategySpec, plan: &AgentPlan) -> Vec<String> {
    let name = registry::find(&plan.pattern).map_or("pattern", |s| s.name);
    let mut out = Vec::new();
    let mut rule = |cond: &Option<Condition>, what: &str| {
        if let Some(c) = cond {
            let print = match c {
                Condition::Gt(_) if is_neutral(&plan.pattern) => "a print",
                Condition::Gt(_) => "a bullish print",
                _ => "a bearish print",
            };
            out.push(format!(
                "{what} at the next open after {print} of the {name}."
            ));
        }
    };
    rule(&spec.entry_long, "Buy");
    rule(&spec.exit_long, "Close a long");
    rule(&spec.entry_short, "Sell short");
    rule(&spec.exit_short, "Cover a short");
    out.push(format!(
        "Stop {} ATR({}) from the entry fill; target {} R. Both are searched from half to twice these values.",
        plan.stop_atr, STOP_ATR_PERIOD, plan.target_r
    ));
    out.push(format!(
        "All equity in each trade, starting from {}.",
        plan.capital
    ));
    out
}

/// A JSON value written as a Python literal (JSON strings are valid Python strings).
fn py_literal(value: &Value, indent: usize, out: &mut String) {
    let pad = "    ".repeat(indent + 1);
    let end = "    ".repeat(indent);
    match value {
        Value::Null => out.push_str("None"),
        Value::Bool(b) => out.push_str(if *b { "True" } else { "False" }),
        Value::Number(n) => out.push_str(&n.to_string()),
        Value::String(s) => out.push_str(&Value::String(s.clone()).to_string()),
        Value::Array(items) => {
            if items.iter().all(|v| !v.is_object() && !v.is_array()) {
                out.push('[');
                for (i, v) in items.iter().enumerate() {
                    if i > 0 {
                        out.push_str(", ");
                    }
                    py_literal(v, indent, out);
                }
                out.push(']');
            } else {
                out.push_str("[\n");
                for v in items {
                    out.push_str(&pad);
                    py_literal(v, indent + 1, out);
                    out.push_str(",\n");
                }
                out.push_str(&end);
                out.push(']');
            }
        }
        Value::Object(map) => {
            if map.is_empty() {
                out.push_str("{}");
                return;
            }
            out.push_str("{\n");
            for (k, v) in map {
                out.push_str(&pad);
                out.push_str(&Value::String(k.clone()).to_string());
                out.push_str(": ");
                py_literal(v, indent + 1, out);
                out.push_str(",\n");
            }
            out.push_str(&end);
            out.push('}');
        }
    }
}

fn py_str(s: &str) -> String {
    Value::String(s.to_owned()).to_string()
}

fn py_num(x: f64) -> String {
    json!(x).to_string()
}

fn condition_call(c: &Condition) -> String {
    let (f, [a, b]) = match c {
        Condition::Gt(ops) => ("gt", ops),
        Condition::Lt(ops) => ("lt", ops),
        _ => unreachable!("pattern strategies use gt and lt only"),
    };
    let op = |o: &Operand| match o {
        Operand::Series(s) => py_str(s),
        Operand::Number(x) => {
            if x.fract() == 0.0 && x.abs() < 1e15 {
                format!("{}", *x as i64)
            } else {
                py_num(*x)
            }
        }
        Operand::Param { param } => format!("param({})", py_str(param)),
    };
    format!("{f}({}, {})", op(a), op(b))
}

fn python_script(
    plan: &AgentPlan,
    source: &DataSource,
    spec: &StrategySpec,
    hash: &str,
    config: &BacktestConfig,
    validation: &ValidationConfig,
) -> String {
    let mut helpers = vec![
        "atr",
        "indicator",
        "param",
        "param_range",
        "r_multiple",
        "strategy",
    ];
    let mut rules = String::new();
    for (key, cond) in [
        ("entry_long", &spec.entry_long),
        ("exit_long", &spec.exit_long),
        ("entry_short", &spec.entry_short),
        ("exit_short", &spec.exit_short),
    ] {
        if let Some(c) = cond {
            let call = condition_call(c);
            let helper = call.split('(').next().unwrap_or("gt").to_owned();
            if !helpers.contains(&helper.as_str()) {
                helpers.push(if helper == "gt" { "gt" } else { "lt" });
            }
            rules.push_str(&format!("    {key}={call},\n"));
        }
    }
    helpers.sort_unstable();
    let p = |name: &str| {
        let d = &spec.params[name];
        format!(
            "param_range({}, {}, {}, {})",
            py_num(d.default),
            py_num(d.min),
            py_num(d.max),
            py_num(d.step)
        )
    };
    let mut config_literal = String::new();
    py_literal(
        &serde_json::to_value(config).unwrap_or(Value::Null),
        0,
        &mut config_literal,
    );
    let mut validation_value = serde_json::to_value(validation).unwrap_or(Value::Null);
    if let Value::Object(map) = &mut validation_value {
        map.remove("backtest");
    }
    let mut validation_literal = String::new();
    py_literal(&validation_value, 0, &mut validation_literal);
    let request = plan.request.replace("\"\"\"", "\\\"\\\"\\\"");
    format!(
        r#"#!/usr/bin/env python3
"""{name}: generated by the QuantTerminal Pro chart-to-backtest pipeline.

Request: {request}
Data: {snapshot} ({symbol} on {venue}, {timeframe}), SHA-256 {sha}
Strategy hash: {hash}

Re-run it with the QuantTerminal SDK next to the snapshot::

    uv run python strategy.py {snapshot}

The script rebuilds the specification, checks that its hash is still the certified one,
backtests it, runs the six checks, prints both as JSON and exits with status 0 only when every
check passes.
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path
from typing import Any, Final

from quantterminal import agent, quant
from quantterminal.strategy import {helpers}

STRATEGY_HASH: Final = {hash_lit}
SNAPSHOT_SHA256: Final = {sha_lit}

SPEC: Final[dict[str, Any]] = strategy(
    {name_lit},
    description={description},
    params={{
        "stop_atr": {stop_range},
        "target_r": {target_range},
    }},
    indicators={{"pattern": indicator({pattern})}},
{rules}    stop=atr({atr_period}, param("stop_atr")),
    target=r_multiple(param("target_r")),
)

CONFIG: Final[dict[str, Any]] = {config_literal}

CHECKS: Final[dict[str, Any]] = {validation_literal}


def main(argv: list[str]) -> int:
    snapshot = Path(argv[1]) if len(argv) > 1 else Path(__file__).with_name({snapshot_lit})
    if hashlib.sha256(snapshot.read_bytes()).hexdigest() != SNAPSHOT_SHA256:
        print(f"note: {{snapshot}} is not the snapshot this run was certified on", file=sys.stderr)
    if quant.strategy_hash(SPEC) != STRATEGY_HASH:
        print("the specification no longer matches its certified hash", file=sys.stderr)
        return 2
    bars = agent.read_snapshot(snapshot)
    result = quant.backtest(SPEC, bars, config=CONFIG)
    report = quant.validate(SPEC, bars, config={{**CHECKS, "backtest": CONFIG}})
    summary = {{
        "strategy_hash": result["strategy_hash"],
        "metrics": result["metrics"],
        "trades": len(result["trades"]),
        "checks": {{name: check["passed"] for name, check in report["checks"].items()}},
        "passed": report["passed"],
    }}
    print(json.dumps(summary, indent=2))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
"#,
        name = spec.name,
        request = request,
        snapshot = source.snapshot_file,
        symbol = source.symbol,
        venue = source.venue,
        timeframe = source.timeframe,
        sha = source.snapshot_sha256,
        hash = hash,
        helpers = helpers.join(", "),
        hash_lit = py_str(hash),
        sha_lit = py_str(&source.snapshot_sha256),
        name_lit = py_str(&spec.name),
        description = py_str(&spec.description),
        stop_range = p("stop_atr"),
        target_range = p("target_r"),
        pattern = py_str(&plan.pattern),
        rules = rules,
        atr_period = STOP_ATR_PERIOD as i64,
        config_literal = config_literal,
        validation_literal = validation_literal,
        snapshot_lit = py_str(&source.snapshot_file),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::plan::{ChartContext, plan};

    fn source() -> DataSource {
        DataSource {
            symbol: "BTCUSDT".into(),
            venue: "binance".into(),
            asset_class: "CRYPTO".into(),
            timeframe: "1h".into(),
            snapshot_sha256: "ab".repeat(32),
            snapshot_file: "snapshot.parquet".into(),
        }
    }

    #[test]
    fn pattern_strategies_by_direction() {
        let ctx = ChartContext::default();
        let p = plan(
            "fetch BTC 1h -> find bullish engulfing -> build with $1,000",
            &ctx,
        )
        .unwrap();
        let s = strategy_spec(&p, "BTCUSDT", "1h").unwrap();
        assert_eq!(s.name, "Bullish Engulfing on BTCUSDT 1h");
        assert!(s.entry_long.is_some() && s.exit_long.is_some());
        assert!(s.entry_short.is_none() && s.exit_short.is_none());
        assert_eq!(s.params["stop_atr"].default, 1.5);
        assert!(s.grid(100_000).unwrap().contains(&s.defaults()));
        let p = plan("fetch BTC 1h -> find hammer", &ctx).unwrap();
        let s = strategy_spec(&p, "BTCUSDT", "1h").unwrap();
        assert!(s.entry_long.is_some() && s.exit_long.is_none());
        let p = plan("fetch BTC 1h -> find engulfing", &ctx).unwrap();
        let s = strategy_spec(&p, "BTCUSDT", "1h").unwrap();
        assert!(s.entry_long.is_some() && s.entry_short.is_some());
        let p = plan(
            "fetch BTC 1h -> find doji -> build a strategy, short only",
            &ctx,
        )
        .unwrap();
        let s = strategy_spec(&p, "BTCUSDT", "1h").unwrap();
        assert!(s.entry_short.is_some() && s.entry_long.is_none());
    }

    #[test]
    fn script_embeds_the_hash_and_settings() {
        let p = plan(
            "fetch BTC 1h -> find bullish engulfing -> build with $1,000 capital",
            &ChartContext::default(),
        )
        .unwrap();
        let c = compile(&p, &source(), &Costs::default()).unwrap();
        assert_eq!(c.config.initial_equity, 1_000.0);
        assert_eq!(c.config.periods_per_year, 8_760.0);
        assert!(
            c.python
                .contains(&format!("STRATEGY_HASH: Final = \"{}\"", c.strategy_hash))
        );
        assert!(c.python.contains("entry_long=gt(\"pattern\", 0),"));
        assert!(c.python.contains("exit_long=lt(\"pattern\", 0),"));
        assert!(c.python.contains("from quantterminal.strategy import atr, gt, indicator, lt, param, param_range, r_multiple, strategy"));
        assert!(c.python.contains("\"initial_equity\": 1000.0,"));
        assert!(!c.python.contains("\"backtest\": {"));
    }
}
