//! Declarative strategies: a JSON document of indicators, rules, stops and parameters.
//!
//! ```json
//! {
//!   "name": "EMA Cross",
//!   "params": {
//!     "fast": {"default": 12, "min": 6, "max": 30, "step": 2, "integer": true},
//!     "slow": {"default": 26, "min": 20, "max": 80, "step": 5, "integer": true}
//!   },
//!   "constraints": [{"lt": ["fast", "slow"]}],
//!   "indicators": {
//!     "fast_ema": {"id": "ema", "params": {"period": {"param": "fast"}}},
//!     "slow_ema": {"id": "ema", "params": {"period": {"param": "slow"}}}
//!   },
//!   "entry_long": {"cross_above": ["fast_ema", "slow_ema"]},
//!   "exit_long": {"cross_below": ["fast_ema", "slow_ema"]},
//!   "stop": {"atr": {"period": 14, "multiple": 2}},
//!   "target": {"r_multiple": 3}
//! }
//! ```
//!
//! Indicators are catalog ids (see [`crate::indicators::catalog`]) with parameters that may name
//! a strategy parameter (`{"param": "fast"}`). Operands of a rule are numbers, parameters, bar
//! fields (`open`, `high`, `low`, `close`, `volume`) or indicator outputs (`fast_ema` for the
//! first output, `bb.upper` for a named one), optionally lagged (`dc.upper[1]` is the value one
//! bar earlier). Rules: `cross_above`, `cross_below`, `gt`, `ge`,
//! `lt`, `le` (two operands), `all`, `any` (lists) and `not`. A comparison whose operand is
//! still warming up is unknown, and so is its `not`; only a rule known to be true acts.
//!
//! Every rule reads only the bar that closed and the one before it, and indicators are causal,
//! so a compiled strategy cannot see the future.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Number, Value};

use super::{BacktestError, Intent, PositionSide, Result, Strategy};
use crate::indicators::{self, BarInput};

/// A concrete value for every strategy parameter.
pub type ParamSet = BTreeMap<String, f64>;

/// The most parameter combinations a grid may have.
pub const MAX_GRID: usize = 100_000;

/// A strategy specification (see the module documentation).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StrategySpec {
    /// Display name.
    pub name: String,
    /// Free text.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    /// Tunable parameters, with the default traded live and the range searched.
    #[serde(default)]
    pub params: BTreeMap<String, ParamDef>,
    /// Relations parameter combinations must satisfy (e.g. fast below slow).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub constraints: Vec<Constraint>,
    /// Named indicator series.
    #[serde(default)]
    pub indicators: BTreeMap<String, IndicatorRef>,
    /// Opens (or reverses into) a long.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry_long: Option<Condition>,
    /// Closes a long.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_long: Option<Condition>,
    /// Opens (or reverses into) a short.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry_short: Option<Condition>,
    /// Closes a short.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_short: Option<Condition>,
    /// Protective stop placed with every entry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop: Option<Distance>,
    /// Profit target placed with every entry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<Distance>,
    /// Share of equity committed per entry, in `(0, 1]`.
    #[serde(default = "full")]
    pub position_fraction: f64,
}

fn full() -> f64 {
    1.0
}

/// One tunable parameter.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ParamDef {
    /// Value traded live (and the centre of the sensitivity surface).
    pub default: f64,
    /// Smallest value searched.
    pub min: f64,
    /// Largest value searched.
    pub max: f64,
    /// Grid spacing.
    pub step: f64,
    /// Whole numbers only (periods).
    #[serde(default)]
    pub integer: bool,
}

/// A parameter or a literal number.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Value64 {
    /// A literal.
    Number(f64),
    /// A strategy parameter.
    Param {
        /// Parameter name.
        param: String,
    },
}

/// A relation between two parameters (or a parameter and a number).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum Constraint {
    /// `a < b`.
    Lt([ConstraintOperand; 2]),
    /// `a <= b`.
    Le([ConstraintOperand; 2]),
    /// `a > b`.
    Gt([ConstraintOperand; 2]),
    /// `a >= b`.
    Ge([ConstraintOperand; 2]),
}

/// A parameter name or a number.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ConstraintOperand {
    /// A literal.
    Number(f64),
    /// A parameter name.
    Param(String),
}

/// An indicator from the catalog.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IndicatorRef {
    /// Catalog id (`ema`, `rsi`, `bbands`, ...).
    pub id: String,
    /// Catalog parameters; a value may be `{"param": "name"}`.
    #[serde(default)]
    pub params: Map<String, Value>,
}

/// A rule operand.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Operand {
    /// A literal.
    Number(f64),
    /// A strategy parameter.
    Param {
        /// Parameter name.
        param: String,
    },
    /// A bar field or an indicator output.
    Series(String),
}

/// An entry or exit rule.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum Condition {
    /// `a` crosses from at-or-below `b` to above it on this bar.
    CrossAbove([Operand; 2]),
    /// `a` crosses from at-or-above `b` to below it on this bar.
    CrossBelow([Operand; 2]),
    /// `a > b`.
    Gt([Operand; 2]),
    /// `a >= b`.
    Ge([Operand; 2]),
    /// `a < b`.
    Lt([Operand; 2]),
    /// `a <= b`.
    Le([Operand; 2]),
    /// Every rule holds.
    All(Vec<Condition>),
    /// At least one rule holds.
    Any(Vec<Condition>),
    /// The rule does not hold.
    Not(Box<Condition>),
}

/// A stop or target distance from the entry fill.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum Distance {
    /// A fraction of the price (`0.02` = 2 %).
    Percent(Value64),
    /// A multiple of the Average True Range at the signal bar.
    Atr {
        /// ATR period.
        period: Value64,
        /// Multiple of the ATR.
        multiple: Value64,
    },
    /// A multiple of the stop distance (targets only).
    RMultiple(Value64),
}

impl StrategySpec {
    /// Parses and checks a specification.
    pub fn from_json(json: &str) -> Result<Self> {
        let spec: Self = serde_json::from_str(json)
            .map_err(|e| BacktestError::InvalidStrategy(format!("not a strategy: {e}")))?;
        spec.check()?;
        Ok(spec)
    }

    /// The canonical JSON text of this specification: fixed field order, sorted maps, no
    /// whitespace. [`crate::backtest::spec::StrategySpec::hash`] is computed over it.
    pub fn canonical_json(&self) -> String {
        serde_json::to_string(self).expect("a strategy spec always serializes")
    }

    /// SHA-256 of [`Self::canonical_json`], lowercase hex: the `strategy_hash` that links
    /// signals, backtests, validation reports and live orders to one exact strategy.
    pub fn hash(&self) -> String {
        use sha2::{Digest, Sha256};
        let digest = Sha256::digest(self.canonical_json().as_bytes());
        digest.iter().map(|b| format!("{b:02x}")).collect()
    }

    fn check(&self) -> Result<()> {
        let bad = |m: String| Err(BacktestError::InvalidStrategy(m));
        if self.name.trim().is_empty() {
            return bad("name must not be empty".into());
        }
        if self.entry_long.is_none() && self.entry_short.is_none() {
            return bad("give entry_long, entry_short or both".into());
        }
        if !(self.position_fraction > 0.0 && self.position_fraction <= 1.0) {
            return bad("position_fraction must be in (0, 1]".into());
        }
        for (name, p) in &self.params {
            let finite = [p.default, p.min, p.max, p.step]
                .iter()
                .all(|v| v.is_finite());
            if !finite || p.min > p.max || p.step <= 0.0 {
                return bad(format!(
                    "parameter {name}: need finite min <= max and step > 0"
                ));
            }
            if p.default < p.min || p.default > p.max {
                return bad(format!("parameter {name}: default outside [min, max]"));
            }
            if p.integer
                && [p.default, p.min, p.max, p.step]
                    .iter()
                    .any(|v| v.fract() != 0.0)
            {
                return bad(format!(
                    "parameter {name}: integer parameters need whole numbers"
                ));
            }
        }
        for name in self.referenced_params() {
            if !self.params.contains_key(&name) {
                return bad(format!("unknown parameter {name:?}"));
            }
        }
        for (name, ind) in &self.indicators {
            if ["open", "high", "low", "close", "volume"].contains(&name.as_str())
                || name.contains('.')
            {
                return bad(format!(
                    "indicator name {name:?} is reserved or contains '.'"
                ));
            }
            if indicators::registry::find(&ind.id).is_none() {
                return bad(format!("indicator {name}: unknown id {:?}", ind.id));
            }
        }
        for reference in self.referenced_series() {
            let (series, _) = split_lag(&reference)?;
            let series = series.to_owned();
            let base = series.split('.').next().unwrap_or_default();
            let builtin = ["open", "high", "low", "close", "volume"].contains(&series.as_str());
            let Some(ind) = self.indicators.get(base) else {
                if builtin {
                    continue;
                }
                return bad(format!("unknown series {series:?}"));
            };
            if let Some((_, output)) = series.split_once('.') {
                let spec = indicators::registry::find(&ind.id).expect("checked above");
                if !spec.outputs.contains(&output) {
                    return bad(format!(
                        "{base} ({}) has no output {output:?}; it has {}",
                        ind.id,
                        spec.outputs.join(", ")
                    ));
                }
            }
        }
        if matches!(self.stop, Some(Distance::RMultiple(_))) {
            return bad("a stop cannot be an R multiple".into());
        }
        if matches!(self.target, Some(Distance::RMultiple(_))) && self.stop.is_none() {
            return bad("an R-multiple target needs a stop".into());
        }
        if !self.grid_is_valid(&self.defaults()) {
            return bad("the default parameters break a constraint".into());
        }
        Ok(())
    }

    fn referenced_params(&self) -> Vec<String> {
        let mut out = Vec::new();
        for ind in self.indicators.values() {
            for v in ind.params.values() {
                if let Some(name) = param_name(v) {
                    out.push(name.to_owned());
                }
            }
        }
        for c in self.conditions() {
            c.visit_operands(&mut |o| {
                if let Operand::Param { param } = o {
                    out.push(param.clone());
                }
            });
        }
        for d in [&self.stop, &self.target].into_iter().flatten() {
            d.visit(&mut |v| {
                if let Value64::Param { param } = v {
                    out.push(param.clone());
                }
            });
        }
        for c in &self.constraints {
            for o in c.operands() {
                if let ConstraintOperand::Param(name) = o {
                    out.push(name.clone());
                }
            }
        }
        out
    }

    fn referenced_series(&self) -> Vec<String> {
        let mut out = Vec::new();
        for c in self.conditions() {
            c.visit_operands(&mut |o| {
                if let Operand::Series(s) = o {
                    out.push(s.clone());
                }
            });
        }
        out
    }

    fn conditions(&self) -> impl Iterator<Item = &Condition> {
        [
            &self.entry_long,
            &self.exit_long,
            &self.entry_short,
            &self.exit_short,
        ]
        .into_iter()
        .flatten()
    }

    /// The parameters traded live.
    pub fn defaults(&self) -> ParamSet {
        self.params
            .iter()
            .map(|(k, p)| (k.clone(), p.default))
            .collect()
    }

    /// Whether `params` satisfies every constraint.
    pub fn grid_is_valid(&self, params: &ParamSet) -> bool {
        self.constraints.iter().all(|c| c.holds(params))
    }

    /// Every combination of the parameter ranges that satisfies the constraints, in
    /// lexicographic order of parameter names. When there are more than `max` combinations an
    /// evenly spaced subset of `max` is returned. The defaults are always included.
    pub fn grid(&self, max: usize) -> Result<Vec<ParamSet>> {
        param_grid(&self.params, &self.constraints, max)
    }

    /// Computes the indicators for `params` on `bars`.
    pub fn compile(&self, params: &ParamSet, bars: &BarInput<'_>) -> Result<CompiledStrategy> {
        for name in self.params.keys() {
            if !params.contains_key(name) {
                return Err(BacktestError::InvalidStrategy(format!(
                    "parameter {name} missing"
                )));
            }
        }
        let mut series: BTreeMap<String, Vec<f64>> = BTreeMap::new();
        for (name, ind) in &self.indicators {
            let mut resolved = Map::new();
            for (key, value) in &ind.params {
                resolved.insert(key.clone(), self.resolve_value(value, params)?);
            }
            let outputs = indicators::registry::compute(&ind.id, &resolved, bars)?;
            for (k, out) in outputs.into_iter().enumerate() {
                let values = shift(out.values, out.offset);
                if k == 0 {
                    series.insert(name.clone(), values.clone());
                }
                series.insert(format!("{name}.{}", out.name), values);
            }
        }
        let n = bars.close.len();
        let stop = self.distance_series(self.stop.as_ref(), params, bars)?;
        let target = match &self.target {
            Some(Distance::RMultiple(v)) => DistanceSeries::RMultiple(self.number(v, params)?),
            other => self.distance_series(other.as_ref(), params, bars)?,
        };
        let close = bars.close.to_vec();
        let prices = [
            ("open", bars.open.to_vec()),
            ("high", bars.high.to_vec()),
            ("low", bars.low.to_vec()),
            ("close", close.clone()),
            ("volume", bars.volume.to_vec()),
        ];
        for (name, values) in prices {
            series.insert(name.to_owned(), values);
        }
        let rule = |c: &Option<Condition>| -> Result<Option<Rule>> {
            c.as_ref()
                .map(|c| Rule::compile(c, &series, params, n))
                .transpose()
        };
        Ok(CompiledStrategy {
            entry_long: rule(&self.entry_long)?,
            exit_long: rule(&self.exit_long)?,
            entry_short: rule(&self.entry_short)?,
            exit_short: rule(&self.exit_short)?,
            stop,
            target,
            close,
            fraction: self.position_fraction,
        })
    }

    fn number(&self, v: &Value64, params: &ParamSet) -> Result<f64> {
        match v {
            Value64::Number(x) => Ok(*x),
            Value64::Param { param } => params.get(param).copied().ok_or_else(|| {
                BacktestError::InvalidStrategy(format!("parameter {param} missing"))
            }),
        }
    }

    fn resolve_value(&self, value: &Value, params: &ParamSet) -> Result<Value> {
        let Some(name) = param_name(value) else {
            return Ok(value.clone());
        };
        let v = *params
            .get(name)
            .ok_or_else(|| BacktestError::InvalidStrategy(format!("parameter {name} missing")))?;
        let integer = self.params.get(name).is_some_and(|p| p.integer);
        Ok(if integer {
            Value::Number(Number::from(v.round() as i64))
        } else {
            Number::from_f64(v).map(Value::Number).ok_or_else(|| {
                BacktestError::InvalidStrategy(format!("parameter {name} is not finite"))
            })?
        })
    }

    fn distance_series(
        &self,
        d: Option<&Distance>,
        params: &ParamSet,
        bars: &BarInput<'_>,
    ) -> Result<DistanceSeries> {
        Ok(match d {
            None => DistanceSeries::None,
            Some(Distance::Percent(v)) => {
                let pct = self.number(v, params)?;
                if !(pct > 0.0 && pct < 1.0) {
                    return Err(BacktestError::InvalidStrategy(
                        "a percent distance must be in (0, 1)".into(),
                    ));
                }
                DistanceSeries::Percent(pct)
            }
            Some(Distance::Atr { period, multiple }) => {
                let period = self.number(period, params)?.round();
                let multiple = self.number(multiple, params)?;
                if !(period >= 1.0 && multiple > 0.0) {
                    return Err(BacktestError::InvalidStrategy(
                        "an ATR distance needs period >= 1 and multiple > 0".into(),
                    ));
                }
                let atr = indicators::atr(bars.high, bars.low, bars.close, period as usize)?;
                DistanceSeries::Absolute(atr.into_iter().map(|a| a * multiple).collect())
            }
            Some(Distance::RMultiple(_)) => {
                return Err(BacktestError::InvalidStrategy(
                    "an R multiple is only valid as a target".into(),
                ));
            }
        })
    }
}

/// Splits `name[k]` into `(name, k)`; a plain name has lag 0.
fn split_lag(reference: &str) -> Result<(&str, usize)> {
    let Some(open) = reference.find('[') else {
        return Ok((reference, 0));
    };
    let lag = reference[open..]
        .strip_prefix('[')
        .and_then(|r| r.strip_suffix(']'))
        .and_then(|k| k.parse::<usize>().ok())
        .filter(|k| *k <= 10_000)
        .ok_or_else(|| {
            BacktestError::InvalidStrategy(format!(
                "{reference:?}: a lag is written name[k] with a whole number k"
            ))
        })?;
    Ok((&reference[..open], lag))
}

/// `values` delayed by `lag` bars (`NaN` where no earlier value exists).
fn lagged(values: &[f64], lag: usize) -> Vec<f64> {
    (0..values.len())
        .map(|t| if t >= lag { values[t - lag] } else { f64::NAN })
        .collect()
}

fn param_name(v: &Value) -> Option<&str> {
    let obj = v.as_object()?;
    if obj.len() != 1 {
        return None;
    }
    obj.get("param")?.as_str()
}

/// Places a series drawn ahead of its bar (Ichimoku's leading spans) where the chart shows it,
/// so a rule at bar `t` compares against what is drawn at `t`: value `k` is drawn at
/// `k + offset`, which at bar `t` is `values[t - offset]`, computed from older data. Series
/// drawn behind their bar (negative offsets, such as the lagging span) stay on the bar they
/// were computed at: reading them where they are drawn would look into the future.
fn shift(values: Vec<f64>, offset: i64) -> Vec<f64> {
    if offset <= 0 {
        return values;
    }
    lagged(&values, offset as usize)
}

/// The defaults of `params`: the parameter set traded live.
pub fn param_defaults(params: &BTreeMap<String, ParamDef>) -> ParamSet {
    params.iter().map(|(k, p)| (k.clone(), p.default)).collect()
}

/// Checks parameter definitions: finite ranges, positive steps, the default inside its range,
/// whole numbers for integer parameters, and defaults that satisfy `constraints`.
pub fn check_params(params: &BTreeMap<String, ParamDef>, constraints: &[Constraint]) -> Result<()> {
    let bad = |m: String| Err(BacktestError::InvalidStrategy(m));
    for (name, p) in params {
        let finite = [p.default, p.min, p.max, p.step]
            .iter()
            .all(|v| v.is_finite());
        if !finite || p.min > p.max || p.step <= 0.0 {
            return bad(format!(
                "parameter {name}: need finite min <= max and step > 0"
            ));
        }
        if p.default < p.min || p.default > p.max {
            return bad(format!("parameter {name}: default outside [min, max]"));
        }
        if p.integer
            && [p.default, p.min, p.max, p.step]
                .iter()
                .any(|v| v.fract() != 0.0)
        {
            return bad(format!(
                "parameter {name}: integer parameters need whole numbers"
            ));
        }
    }
    for c in constraints {
        for o in c.operands() {
            if let ConstraintOperand::Param(name) = o
                && !params.contains_key(name)
            {
                return bad(format!("unknown parameter {name:?}"));
            }
        }
    }
    let defaults = param_defaults(params);
    if !constraints.iter().all(|c| c.holds(&defaults)) {
        return bad("the default parameters break a constraint".into());
    }
    Ok(())
}

/// Every combination of the ranges of `params` that satisfies `constraints`, in lexicographic
/// order of parameter names; an evenly spaced subset of `max` when there are more, always
/// including the defaults (see [`StrategySpec::grid`]).
pub fn param_grid(
    params: &BTreeMap<String, ParamDef>,
    constraints: &[Constraint],
    max: usize,
) -> Result<Vec<ParamSet>> {
    let axes: Vec<(String, Vec<f64>)> = params
        .iter()
        .map(|(name, p)| {
            let count = ((p.max - p.min) / p.step + 1e-9).floor() as usize + 1;
            let values = (0..count)
                .map(|k| {
                    let v = p.min + k as f64 * p.step;
                    if p.integer { v.round() } else { v }
                })
                .collect();
            (name.clone(), values)
        })
        .collect();
    let total = axes
        .iter()
        .try_fold(1_usize, |acc, (_, v)| acc.checked_mul(v.len()));
    match total {
        Some(t) if t <= MAX_GRID => {}
        _ => {
            return Err(BacktestError::InvalidStrategy(format!(
                "the parameter grid has more than {MAX_GRID} combinations; widen the steps"
            )));
        }
    }
    let holds = |p: &ParamSet| constraints.iter().all(|c| c.holds(p));
    let mut all = vec![ParamSet::new()];
    for (name, values) in &axes {
        let mut next = Vec::with_capacity(all.len() * values.len());
        for base in &all {
            for v in values {
                let mut p = base.clone();
                p.insert(name.clone(), *v);
                next.push(p);
            }
        }
        all = next;
    }
    all.retain(|p| holds(p));
    let max = max.max(1);
    let mut grid = if all.len() > max {
        let stride = all.len() as f64 / max as f64;
        (0..max)
            .map(|k| all[(k as f64 * stride).floor() as usize].clone())
            .collect()
    } else {
        all
    };
    let defaults = param_defaults(params);
    if !grid.contains(&defaults) {
        grid.push(defaults);
    }
    Ok(grid)
}

impl Constraint {
    fn operands(&self) -> &[ConstraintOperand; 2] {
        match self {
            Constraint::Lt(o) | Constraint::Le(o) | Constraint::Gt(o) | Constraint::Ge(o) => o,
        }
    }

    /// Whether `params` satisfies the relation (a missing parameter fails it).
    pub fn holds(&self, params: &ParamSet) -> bool {
        let value = |o: &ConstraintOperand| match o {
            ConstraintOperand::Number(x) => Some(*x),
            ConstraintOperand::Param(name) => params.get(name).copied(),
        };
        let [a, b] = self.operands();
        let (Some(a), Some(b)) = (value(a), value(b)) else {
            return false;
        };
        match self {
            Constraint::Lt(_) => a < b,
            Constraint::Le(_) => a <= b,
            Constraint::Gt(_) => a > b,
            Constraint::Ge(_) => a >= b,
        }
    }
}

impl Condition {
    fn visit_operands(&self, f: &mut dyn FnMut(&Operand)) {
        match self {
            Condition::CrossAbove(o)
            | Condition::CrossBelow(o)
            | Condition::Gt(o)
            | Condition::Ge(o)
            | Condition::Lt(o)
            | Condition::Le(o) => o.iter().for_each(&mut *f),
            Condition::All(cs) | Condition::Any(cs) => cs.iter().for_each(|c| c.visit_operands(f)),
            Condition::Not(c) => c.visit_operands(f),
        }
    }
}

impl Distance {
    fn visit(&self, f: &mut dyn FnMut(&Value64)) {
        match self {
            Distance::Percent(v) | Distance::RMultiple(v) => f(v),
            Distance::Atr { period, multiple } => {
                f(period);
                f(multiple);
            }
        }
    }
}

#[derive(Debug, Clone)]
enum Series {
    Constant(f64),
    Values(Vec<f64>),
}

impl Series {
    fn at(&self, i: usize) -> f64 {
        match self {
            Series::Constant(x) => *x,
            Series::Values(v) => v[i],
        }
    }
}

#[derive(Debug, Clone, Copy)]
enum Cmp {
    CrossAbove,
    CrossBelow,
    Gt,
    Ge,
    Lt,
    Le,
}

#[derive(Debug, Clone)]
enum Rule {
    Compare(Cmp, Series, Series),
    All(Vec<Rule>),
    Any(Vec<Rule>),
    Not(Box<Rule>),
}

impl Rule {
    fn compile(
        c: &Condition,
        series: &BTreeMap<String, Vec<f64>>,
        params: &ParamSet,
        n: usize,
    ) -> Result<Self> {
        let operand = |o: &Operand| -> Result<Series> {
            Ok(match o {
                Operand::Number(x) => Series::Constant(*x),
                Operand::Param { param } => {
                    Series::Constant(*params.get(param).ok_or_else(|| {
                        BacktestError::InvalidStrategy(format!("parameter {param} missing"))
                    })?)
                }
                Operand::Series(reference) => {
                    let (name, lag) = split_lag(reference)?;
                    let values = series.get(name).ok_or_else(|| {
                        BacktestError::InvalidStrategy(format!("unknown series {name:?}"))
                    })?;
                    debug_assert_eq!(values.len(), n);
                    Series::Values(lagged(values, lag))
                }
            })
        };
        let pair = |cmp: Cmp, o: &[Operand; 2]| -> Result<Rule> {
            Ok(Rule::Compare(cmp, operand(&o[0])?, operand(&o[1])?))
        };
        Ok(match c {
            Condition::CrossAbove(o) => pair(Cmp::CrossAbove, o)?,
            Condition::CrossBelow(o) => pair(Cmp::CrossBelow, o)?,
            Condition::Gt(o) => pair(Cmp::Gt, o)?,
            Condition::Ge(o) => pair(Cmp::Ge, o)?,
            Condition::Lt(o) => pair(Cmp::Lt, o)?,
            Condition::Le(o) => pair(Cmp::Le, o)?,
            Condition::All(cs) => Rule::All(
                cs.iter()
                    .map(|c| Rule::compile(c, series, params, n))
                    .collect::<Result<_>>()?,
            ),
            Condition::Any(cs) => Rule::Any(
                cs.iter()
                    .map(|c| Rule::compile(c, series, params, n))
                    .collect::<Result<_>>()?,
            ),
            Condition::Not(c) => Rule::Not(Box::new(Rule::compile(c, series, params, n)?)),
        })
    }

    /// Three-valued: `None` where an operand is still warming up, so that `not` never turns a
    /// missing indicator into a signal.
    fn eval(&self, i: usize) -> Option<bool> {
        match self {
            Rule::Compare(cmp, a, b) => {
                let (x, y) = (a.at(i), b.at(i));
                if !(x.is_finite() && y.is_finite()) {
                    return None;
                }
                Some(match cmp {
                    Cmp::Gt => x > y,
                    Cmp::Ge => x >= y,
                    Cmp::Lt => x < y,
                    Cmp::Le => x <= y,
                    Cmp::CrossAbove | Cmp::CrossBelow => {
                        if i == 0 {
                            return None;
                        }
                        let (px, py) = (a.at(i - 1), b.at(i - 1));
                        if !(px.is_finite() && py.is_finite()) {
                            return None;
                        }
                        match cmp {
                            Cmp::CrossAbove => px <= py && x > y,
                            _ => px >= py && x < y,
                        }
                    }
                })
            }
            Rule::All(rules) => Self::decide(rules, i, false),
            Rule::Any(rules) => Self::decide(rules, i, true),
            Rule::Not(r) => r.eval(i).map(|known| !known),
        }
    }

    /// The value of a list of rules that a single `decisive` one settles (`false` for `all`,
    /// `true` for `any`): unknown if none is decisive but one is unknown.
    fn decide(rules: &[Rule], i: usize, decisive: bool) -> Option<bool> {
        let mut out = Some(!decisive);
        for rule in rules {
            match rule.eval(i) {
                Some(value) if value == decisive => return Some(decisive),
                Some(_) => {}
                None => out = None,
            }
        }
        out
    }
}

#[derive(Debug, Clone)]
enum DistanceSeries {
    None,
    Percent(f64),
    Absolute(Vec<f64>),
    RMultiple(f64),
}

impl DistanceSeries {
    /// Distance in price units at bar `i`, or `None` (no order, or still warming up).
    fn at(&self, i: usize, close: f64, stop: Option<f64>) -> Option<f64> {
        match self {
            DistanceSeries::None => None,
            DistanceSeries::Percent(p) => Some(close * p),
            DistanceSeries::Absolute(v) => Some(v[i]).filter(|d| d.is_finite() && *d > 0.0),
            DistanceSeries::RMultiple(r) => stop.map(|s| s * r),
        }
    }
}

/// A [`StrategySpec`] with its indicators computed for one parameter set: a [`Strategy`] for
/// the runners.
#[derive(Debug, Clone)]
pub struct CompiledStrategy {
    entry_long: Option<Rule>,
    exit_long: Option<Rule>,
    entry_short: Option<Rule>,
    exit_short: Option<Rule>,
    stop: DistanceSeries,
    target: DistanceSeries,
    close: Vec<f64>,
    fraction: f64,
}

impl CompiledStrategy {
    fn holds(rule: &Option<Rule>, i: usize) -> bool {
        rule.as_ref().is_some_and(|r| r.eval(i) == Some(true))
    }

    fn distances(&self, i: usize) -> (Option<f64>, Option<f64>) {
        let stop = self.stop.at(i, self.close[i], None);
        let target = self.target.at(i, self.close[i], stop);
        (stop, target)
    }

    /// Whether the ATR distance (if any) is still warming up at bar `i`: entries wait for it,
    /// so every trade carries the stop the strategy asked for.
    fn ready(&self, i: usize) -> bool {
        let needs = |d: &DistanceSeries| matches!(d, DistanceSeries::Absolute(_));
        let (stop, target) = self.distances(i);
        (!needs(&self.stop) || stop.is_some()) && (!needs(&self.target) || target.is_some())
    }
}

impl CompiledStrategy {
    /// The strategy's signals as a target-exposure series for
    /// [`crate::backtest::run_vectorized`]: `+fraction` while its rules hold a long, `-fraction`
    /// while they hold a short and `0` while flat. Stops and targets are not simulated (the
    /// vectorized runner has none), so a position only ends on an exit or reversal rule.
    pub fn targets(&mut self, bars: usize) -> Vec<f64> {
        let mut side = PositionSide::Flat;
        let mut out = Vec::with_capacity(bars);
        for i in 0..bars {
            match self.on_bar(i, side) {
                Some(Intent::Long { .. }) => side = PositionSide::Long,
                Some(Intent::Short { .. }) => side = PositionSide::Short,
                Some(Intent::Flat) => side = PositionSide::Flat,
                None => {}
            }
            out.push(match side {
                PositionSide::Flat => 0.0,
                PositionSide::Long => self.fraction,
                PositionSide::Short => -self.fraction,
            });
        }
        out
    }
}

impl Strategy for CompiledStrategy {
    fn on_bar(&mut self, i: usize, position: PositionSide) -> Option<Intent> {
        let long_entry = Self::holds(&self.entry_long, i) && self.ready(i);
        let short_entry = Self::holds(&self.entry_short, i) && self.ready(i);
        let (stop_distance, target_distance) = self.distances(i);
        let long = Intent::Long {
            fraction: self.fraction,
            stop_distance,
            target_distance,
        };
        let short = Intent::Short {
            fraction: self.fraction,
            stop_distance,
            target_distance,
        };
        match position {
            PositionSide::Flat => {
                if long_entry && !short_entry {
                    Some(long)
                } else if short_entry && !long_entry {
                    Some(short)
                } else {
                    None
                }
            }
            PositionSide::Long => {
                if short_entry {
                    Some(short)
                } else if Self::holds(&self.exit_long, i) {
                    Some(Intent::Flat)
                } else {
                    None
                }
            }
            PositionSide::Short => {
                if long_entry {
                    Some(long)
                } else if Self::holds(&self.exit_short, i) {
                    Some(Intent::Flat)
                } else {
                    None
                }
            }
        }
    }
}

/// Sample strategies shipped with the Strategy Tester, as `(id, JSON)`.
pub fn samples() -> &'static [(&'static str, &'static str)] {
    &[
        ("ema_cross", include_str!("samples/ema_cross.json")),
        ("rsi_reversion", include_str!("samples/rsi_reversion.json")),
        (
            "donchian_breakout",
            include_str!("samples/donchian_breakout.json"),
        ),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    type Ohlcv = (Vec<f64>, Vec<f64>, Vec<f64>, Vec<f64>, Vec<f64>);

    fn trending(n: usize) -> Ohlcv {
        let close: Vec<f64> = (0..n)
            .map(|i| 100.0 + 10.0 * ((i as f64) / 15.0).sin() + i as f64 * 0.2)
            .collect();
        let open: Vec<f64> = (0..n)
            .map(|i| if i == 0 { close[0] } else { close[i - 1] })
            .collect();
        let high: Vec<f64> = (0..n).map(|i| open[i].max(close[i]) + 0.5).collect();
        let low: Vec<f64> = (0..n).map(|i| open[i].min(close[i]) - 0.5).collect();
        (open, high, low, close, vec![1_000.0; n])
    }

    #[test]
    fn samples_parse_and_hash_stably() {
        for (id, json) in samples() {
            let spec = StrategySpec::from_json(json).unwrap_or_else(|e| panic!("{id}: {e}"));
            let again = StrategySpec::from_json(&spec.canonical_json()).unwrap();
            assert_eq!(spec, again);
            assert_eq!(spec.hash(), again.hash());
            assert_eq!(spec.hash().len(), 64);
            assert!(spec.grid(10_000).unwrap().contains(&spec.defaults()));
        }
    }

    #[test]
    fn grid_respects_constraints_and_steps() {
        let spec = StrategySpec::from_json(samples()[0].1).unwrap();
        let grid = spec.grid(usize::MAX).unwrap();
        assert!(grid.iter().all(|p| p["fast"] < p["slow"]));
        assert!(grid.iter().all(|p| p["fast"].fract() == 0.0));
        let small = spec.grid(5).unwrap();
        assert!(small.len() <= 6 && small.contains(&spec.defaults()));
    }

    #[test]
    fn rejects_unknown_names() {
        let bad = r#"{"name": "x", "indicators": {"e": {"id": "nope"}},
                      "entry_long": {"gt": ["close", "e"]}}"#;
        assert!(StrategySpec::from_json(bad).is_err());
        let bad = r#"{"name": "x", "entry_long": {"gt": ["close", "missing"]}}"#;
        assert!(StrategySpec::from_json(bad).is_err());
        let bad = r#"{"name": "x", "entry_long": {"gt": ["close", {"param": "p"}]}}"#;
        assert!(StrategySpec::from_json(bad).is_err());
        let bad = r#"{"name": "x", "indicators": {"b": {"id": "bbands"}},
                      "entry_long": {"gt": ["close", "b.nope"]}}"#;
        assert!(StrategySpec::from_json(bad).is_err());
        let bad = r#"{"name": "x", "entry_long": {"gt": ["close", 1]}, "colour": "red"}"#;
        assert!(StrategySpec::from_json(bad).is_err());
    }

    #[test]
    fn ema_cross_trades_only_on_crosses() {
        let spec = StrategySpec::from_json(samples()[0].1).unwrap();
        let (o, h, l, c, v) = trending(400);
        let bars = BarInput {
            open: &o,
            high: &h,
            low: &l,
            close: &c,
            volume: &v,
            ts_open_ms: None,
        };
        let params = spec.defaults();
        let mut strategy = spec.compile(&params, &bars).unwrap();
        let fast = indicators::ema(&c, params["fast"] as usize).unwrap();
        let slow = indicators::ema(&c, params["slow"] as usize).unwrap();
        for i in 1..c.len() {
            let crossed = fast[i - 1] <= slow[i - 1] && fast[i] > slow[i];
            let intent = strategy.on_bar(i, PositionSide::Flat);
            assert_eq!(
                matches!(intent, Some(Intent::Long { .. })),
                crossed && strategy.ready(i),
                "bar {i}"
            );
        }
        let result = crate::backtest::run_bars(&bars, &mut strategy, &Default::default()).unwrap();
        assert!(result.metrics.trade_count > 0);
    }

    #[test]
    fn negated_rules_wait_for_the_warm_up_too() {
        let (o, h, l, c, v) = trending(60);
        let bars = BarInput {
            open: &o,
            high: &h,
            low: &l,
            close: &c,
            volume: &v,
            ts_open_ms: None,
        };
        let first_entry = |rule: &str| {
            let json = format!(
                r#"{{"name": "n", "indicators": {{"slow": {{"id": "sma", "params": {{"period": 20}}}}}},
                    "entry_long": {rule}}}"#
            );
            let spec = StrategySpec::from_json(&json).unwrap();
            let mut strategy = spec.compile(&spec.defaults(), &bars).unwrap();
            (0..60).find(|&i| strategy.on_bar(i, PositionSide::Flat).is_some())
        };
        // The 20-bar average exists from bar 19. The rising closes stay above it.
        assert_eq!(first_entry(r#"{"gt": ["close", "slow"]}"#), Some(19));
        assert_eq!(
            first_entry(r#"{"not": {"le": ["close", "slow"]}}"#),
            Some(19)
        );
        // A cross needs the bar before as well, and there is none before bar 0.
        assert_eq!(
            first_entry(r#"{"not": {"cross_below": ["close", "slow"]}}"#),
            Some(20)
        );
        assert_eq!(
            first_entry(r#"{"not": {"cross_below": ["close", 0]}}"#),
            Some(1)
        );
        // One rule that is known settles a list, whatever the others are waiting for.
        assert_eq!(
            first_entry(r#"{"any": [{"gt": ["close", 0]}, {"gt": ["close", "slow"]}]}"#),
            Some(0)
        );
        assert_eq!(
            first_entry(r#"{"not": {"all": [{"lt": ["close", 0]}, {"gt": ["close", "slow"]}]}}"#),
            Some(0)
        );
        assert_eq!(
            first_entry(r#"{"all": [{"gt": ["close", 0]}, {"not": {"le": ["close", "slow"]}}]}"#),
            Some(19)
        );
    }

    #[test]
    fn lags_read_earlier_bars() {
        assert_eq!(split_lag("dc.upper[2]").unwrap(), ("dc.upper", 2));
        assert_eq!(split_lag("close").unwrap(), ("close", 0));
        assert!(split_lag("close[x]").is_err());
        assert!(split_lag("close[1").is_err());
        let lag = lagged(&[1.0, 2.0, 3.0], 2);
        assert!(lag[1].is_nan());
        assert_eq!(lag[2], 1.0);
    }

    #[test]
    fn offsets_are_shifted_back() {
        assert_eq!(shift(vec![1.0, 2.0, 3.0], 1)[1], 1.0);
        assert!(shift(vec![1.0, 2.0, 3.0], 1)[0].is_nan());
    }
}
