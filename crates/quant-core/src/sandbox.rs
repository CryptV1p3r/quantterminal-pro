//! Sandboxed marketplace modules: creator WebAssembly run in an interpreter with no host access.
//!
//! A creator publishes a compiled module, never source. The host runs it in
//! [wasmi](https://github.com/wasmi-labs/wasmi) with:
//!
//! * **no imports**: a module that imports anything (a host function, a memory, a table, a
//!   global) is rejected, so it can reach nothing but its own linear memory: no clock, no
//!   files, no network, no randomness;
//! * a **fuel budget** per call (every executed instruction costs fuel; an empty tank traps),
//!   so a module cannot hang the host, and one for everything a loaded module runs
//!   ([`Limits::fuel_total`]), so that an audit ends too;
//! * a **memory cap** on its linear memory and tables, and one instance per store;
//! * **causal strategies**: the host writes bar `i` into the module's bar columns just before
//!   `qt_on_bar(i)`, so the bars after `i` are not in memory to be read.
//!
//! The ABI (version 1) is documented in `crates/creator-modules/sdk`: modules export `memory`,
//! `qt_alloc` and either `qt_indicator` or `qt_init` + `qt_on_bar`, and carry a JSON
//! [`Manifest`] in a custom section named `qt.manifest`. Sandboxed strategies are
//! [`StrategySource`]s, so [`crate::checks::validate_source`] runs the six checks on them
//! exactly as on a [`crate::backtest::StrategySpec`]; [`SandboxModule::audit_indicator`]
//! checks that an indicator is deterministic and does not repaint (its values on a prefix of
//! the bars equal its values on all of them).

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
use wasmi::{
    Config, Engine, ExternType, Instance, Linker, Memory, Module, Store, StoreLimits,
    StoreLimitsBuilder, TypedFunc, ValType,
};

use crate::backtest::spec::{Constraint, ParamDef, check_params, param_defaults, param_grid};
use crate::backtest::{
    BacktestConfig, BacktestError, BacktestResult, Intent, ParamSet, PositionSide, Strategy,
    run_bars,
};
use crate::checks::{ParamSpace, StrategySource};
use crate::indicators::BarInput;

/// The module ABI this host implements.
pub const ABI_VERSION: u32 = 1;
/// Name of the custom section that holds a module's manifest.
pub const MANIFEST_SECTION: &str = "qt.manifest";

/// Why a module was refused or failed.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum SandboxError {
    /// The module breaks the ABI or the limits and was not loaded.
    #[error("module rejected: {0}")]
    Rejected(String),
    /// The module trapped (a panic, an out-of-bounds access, memory beyond the cap).
    #[error("module trapped: {0}")]
    Trap(String),
    /// A call used up its fuel.
    #[error("module ran out of fuel (budget {0})")]
    OutOfFuel(u64),
    /// The module reported an error code, or an answer outside the ABI.
    #[error("module error: {0}")]
    Module(String),
    /// The parameters or bars given to the module are invalid.
    #[error("invalid input: {0}")]
    Input(String),
}

/// Result alias for the sandbox.
pub type Result<T, E = SandboxError> = std::result::Result<T, E>;

impl From<SandboxError> for BacktestError {
    fn from(e: SandboxError) -> Self {
        BacktestError::InvalidStrategy(format!("sandboxed module: {e}"))
    }
}

/// Resource limits of a module.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Limits {
    /// Largest module accepted, in bytes.
    pub max_module_bytes: usize,
    /// Largest linear memory (and table) a module may grow to, in bytes.
    pub max_memory_bytes: usize,
    /// Fuel of each `qt_on_bar` call, and per bar of a `qt_indicator` call.
    pub fuel_per_bar: u64,
    /// Fuel of instantiation, `qt_alloc` and `qt_init` calls, and the fixed part of a
    /// `qt_indicator` call.
    pub fuel_fixed: u64,
    /// Fuel of everything one loaded module runs together: every backtest of the six checks,
    /// every run of an audit (`None`: no limit).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fuel_total: Option<u64>,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_module_bytes: 4 << 20,
            max_memory_bytes: 64 << 20,
            fuel_per_bar: 2_000_000,
            fuel_fixed: 50_000_000,
            fuel_total: None,
        }
    }
}

/// What a module is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ModuleKind {
    /// Series for a chart (`qt_indicator`).
    Indicator,
    /// Bar-by-bar trading decisions (`qt_init`, `qt_on_bar`).
    Strategy,
}

/// The metadata a module carries in its `qt.manifest` section.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    /// ABI version, [`ABI_VERSION`].
    pub abi: u32,
    /// Indicator or strategy.
    pub kind: ModuleKind,
    /// Display name.
    pub name: String,
    /// The creator's version label.
    pub version: String,
    /// Free text.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    /// Tunable parameters, passed to the module as `f64`s in name order.
    #[serde(default)]
    pub params: BTreeMap<String, ParamDef>,
    /// Relations parameter sets must satisfy.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub constraints: Vec<Constraint>,
    /// Output series of an indicator, in the order the module writes them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub outputs: Vec<String>,
}

/// What [`SandboxModule::info`] reports about a loaded module.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ModuleInfo {
    /// The manifest.
    pub manifest: Manifest,
    /// SHA-256 of the module bytes, lowercase hex: the module's `strategy_hash`.
    pub module_hash: String,
    /// Module size in bytes.
    pub bytes: usize,
    /// Its exported names.
    pub exports: Vec<String>,
    /// The limits it runs under.
    pub limits: Limits,
}

/// Values of an indicator module.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct IndicatorOutput {
    /// One series per declared output, each as long as the bars.
    pub outputs: BTreeMap<String, Vec<f64>>,
    /// Fuel used (instructions executed, roughly).
    pub fuel: u64,
}

/// Result of [`SandboxModule::audit_indicator`].
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct IndicatorAudit {
    /// Two runs on the same bars gave identical values.
    pub deterministic: bool,
    /// Some value on a prefix of the bars differs from the value on all of them: the
    /// indicator looks ahead (or depends on how much history follows).
    pub repaints: bool,
    /// Prefix lengths compared.
    pub prefixes: Vec<usize>,
    /// First disagreement, as `(output, bar index, prefix length)`.
    pub first_difference: Option<(String, usize, usize)>,
    /// Fuel per bar of the full run.
    pub fuel_per_bar: f64,
    /// Whether the audit passed (deterministic and not repainting).
    pub passed: bool,
}

/// A backtest of a sandboxed strategy and the fuel it used.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SandboxBacktest {
    /// The backtest.
    #[serde(flatten)]
    pub result: BacktestResult,
    /// Fuel used by the module.
    pub fuel: u64,
}

/// A loaded, checked module.
#[derive(Debug, Clone)]
pub struct SandboxModule {
    engine: Engine,
    module: Module,
    manifest: Manifest,
    hash: String,
    size: usize,
    exports: Vec<String>,
    limits: Limits,
    tank: Tank,
}

struct Host {
    limits: StoreLimits,
}

/// What is left of [`Limits::fuel_total`], shared by the clones of a module and by the
/// backtests that run at the same time. Each of them may overdraw it by one call.
#[derive(Debug, Clone)]
struct Tank {
    total: Option<u64>,
    spent: Arc<AtomicU64>,
}

impl Tank {
    fn new(total: Option<u64>) -> Self {
        Self {
            total,
            spent: Arc::new(AtomicU64::new(0)),
        }
    }

    /// Runs `call` with `budget` fuel, or with what is left if that is less. Returns what the
    /// call gives and the fuel it used.
    fn meter<T>(
        &self,
        store: &mut Store<Host>,
        budget: u64,
        call: impl FnOnce(&mut Store<Host>) -> std::result::Result<T, wasmi::Error>,
    ) -> Result<(T, u64)> {
        let (budget, limit) = match self.total {
            Some(total) => {
                let left = total.saturating_sub(self.spent.load(Ordering::Relaxed));
                if left < budget {
                    (left, total)
                } else {
                    (budget, budget)
                }
            }
            None => (budget, budget),
        };
        store
            .set_fuel(budget)
            .map_err(|e| SandboxError::Trap(e.to_string()))?;
        let out = call(store);
        let left = store.get_fuel().unwrap_or(0);
        let used = budget.saturating_sub(left);
        self.spent.fetch_add(used, Ordering::Relaxed);
        match out {
            Ok(value) => Ok((value, used)),
            Err(e) if left == 0 || e.as_trap_code() == Some(wasmi::TrapCode::OutOfFuel) => {
                Err(SandboxError::OutOfFuel(limit))
            }
            Err(e) => Err(SandboxError::Trap(e.to_string())),
        }
    }
}

fn valid_name(s: &str) -> bool {
    let mut chars = s.chars();
    chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
        && s.len() <= 64
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

impl SandboxModule {
    /// Checks and compiles `bytes`. Refuses modules over the size limit, with any import,
    /// without the exports their kind needs (with exactly the ABI's signatures), or without
    /// exactly one valid manifest.
    pub fn load(bytes: &[u8], limits: Limits) -> Result<Self> {
        let reject = |m: String| Err(SandboxError::Rejected(m));
        if bytes.len() > limits.max_module_bytes {
            return reject(format!(
                "{} bytes is over the {} byte limit",
                bytes.len(),
                limits.max_module_bytes
            ));
        }
        let mut config = Config::default();
        config
            .consume_fuel(true)
            .wasm_multi_memory(false)
            .ignore_custom_sections(false);
        let engine = Engine::new(&config);
        let module = Module::new(&engine, bytes)
            .map_err(|e| SandboxError::Rejected(format!("not a valid WebAssembly module: {e}")))?;
        if let Some(import) = module.imports().next() {
            return reject(format!(
                "modules may not import anything; it imports {}.{}",
                import.module(),
                import.name()
            ));
        }
        let sections: Vec<&[u8]> = module
            .custom_sections()
            .filter(|s| s.name() == MANIFEST_SECTION)
            .map(|s| s.data())
            .collect();
        let [manifest] = sections.as_slice() else {
            return reject(format!(
                "a module needs exactly one {MANIFEST_SECTION} custom section, found {}",
                sections.len()
            ));
        };
        let manifest: Manifest = serde_json::from_slice(manifest)
            .map_err(|e| SandboxError::Rejected(format!("invalid manifest: {e}")))?;
        check_manifest(&manifest)?;
        let mut exports = Vec::new();
        let mut types: BTreeMap<String, ExternType> = BTreeMap::new();
        for export in module.exports() {
            exports.push(export.name().to_owned());
            types.insert(export.name().to_owned(), export.ty().clone());
        }
        if !matches!(types.get("memory"), Some(ExternType::Memory(_))) {
            return reject("a module must export its memory as `memory`".into());
        }
        let wants: &[(&str, usize, Option<ValType>)] = match manifest.kind {
            ModuleKind::Indicator => &[
                ("qt_alloc", 1, Some(ValType::I32)),
                ("qt_indicator", 4, Some(ValType::I32)),
            ],
            ModuleKind::Strategy => &[
                ("qt_alloc", 1, Some(ValType::I32)),
                ("qt_init", 4, Some(ValType::I32)),
                ("qt_on_bar", 2, Some(ValType::I32)),
            ],
        };
        for (name, params, result) in wants {
            let ok = match types.get(*name) {
                Some(ExternType::Func(f)) => {
                    f.params().len() == *params
                        && f.params().iter().all(|t| *t == ValType::I32)
                        && f.results() == result.as_slice()
                }
                _ => false,
            };
            if !ok {
                return reject(format!(
                    "a {} module must export `{name}` taking {params} i32 and returning i32",
                    match manifest.kind {
                        ModuleKind::Indicator => "indicator",
                        ModuleKind::Strategy => "strategy",
                    }
                ));
            }
        }
        Ok(Self {
            engine,
            module,
            manifest,
            hash: sha256_hex(bytes),
            size: bytes.len(),
            exports,
            limits,
            tank: Tank::new(limits.fuel_total),
        })
    }

    /// The manifest.
    pub fn manifest(&self) -> &Manifest {
        &self.manifest
    }

    /// SHA-256 of the module bytes.
    pub fn module_hash(&self) -> &str {
        &self.hash
    }

    /// What the module is and declares.
    pub fn info(&self) -> ModuleInfo {
        ModuleInfo {
            manifest: self.manifest.clone(),
            module_hash: self.hash.clone(),
            bytes: self.size,
            exports: self.exports.clone(),
            limits: self.limits,
        }
    }

    fn instance(&self) -> Result<(Store<Host>, Instance, Memory)> {
        let limits = StoreLimitsBuilder::new()
            .memory_size(self.limits.max_memory_bytes)
            .table_elements(self.limits.max_memory_bytes / 8)
            .instances(1)
            .memories(1)
            .tables(1)
            .build();
        let mut store = Store::new(&self.engine, Host { limits });
        store.limiter(|host| &mut host.limits);
        let linker = Linker::<Host>::new(&self.engine);
        let (instance, _) = self
            .tank
            .meter(&mut store, self.limits.fuel_fixed, |store| {
                linker.instantiate_and_start(store, &self.module)
            })?;
        let memory = instance
            .get_memory(&store, "memory")
            .ok_or_else(|| SandboxError::Rejected("no memory export".into()))?;
        Ok((store, instance, memory))
    }

    /// The parameter values in name order, after checking that `params` names exactly the
    /// declared parameters with finite values (whole numbers where declared integer).
    fn param_values(&self, params: &ParamSet) -> Result<Vec<f64>> {
        for name in params.keys() {
            if !self.manifest.params.contains_key(name) {
                return Err(SandboxError::Input(format!("unknown parameter {name}")));
            }
        }
        self.manifest
            .params
            .iter()
            .map(|(name, def)| {
                let v = *params
                    .get(name)
                    .ok_or_else(|| SandboxError::Input(format!("parameter {name} missing")))?;
                if !v.is_finite() || (def.integer && v.fract() != 0.0) {
                    return Err(SandboxError::Input(format!(
                        "parameter {name} must be a finite{} number",
                        if def.integer { " whole" } else { "" }
                    )));
                }
                Ok(v)
            })
            .collect()
    }

    /// Runs an indicator module on `bars` (all at once; see [`Self::audit_indicator`] for the
    /// repaint check).
    pub fn indicator(&self, params: &ParamSet, bars: &BarInput<'_>) -> Result<IndicatorOutput> {
        if self.manifest.kind != ModuleKind::Indicator {
            return Err(SandboxError::Input("not an indicator module".into()));
        }
        let n = check_bars(bars)?;
        let values = self.param_values(params)?;
        let (mut store, instance, memory) = self.instance()?;
        let alloc: TypedFunc<i32, i32> = typed(&store, &instance, "qt_alloc")?;
        let run: TypedFunc<(i32, i32, i32, i32), i32> = typed(&store, &instance, "qt_indicator")?;
        let outputs = self.manifest.outputs.len();
        let fixed = self.limits.fuel_fixed;
        let mut fuel = 0;
        let mut reserve = |store: &mut Store<Host>, bytes: usize| {
            allocate(store, &memory, &alloc, bytes, fixed, &self.tank, &mut fuel)
        };
        let params_ptr = reserve(&mut store, values.len().max(1) * 8)?;
        write_f64(&mut store, &memory, params_ptr, &values)?;
        let bars_ptr = reserve(&mut store, 5 * n * 8)?;
        for (k, column) in columns(bars).iter().enumerate() {
            write_f64(&mut store, &memory, bars_ptr + k * n * 8, column)?;
        }
        let out_ptr = reserve(&mut store, outputs * n * 8)?;
        let budget = fixed.saturating_add(self.limits.fuel_per_bar.saturating_mul(n as u64));
        let args = (n as i32, params_ptr as i32, bars_ptr as i32, out_ptr as i32);
        let (code, used) = self
            .tank
            .meter(&mut store, budget, |store| run.call(store, args))?;
        fuel += used;
        if code != 0 {
            return Err(SandboxError::Module(format!(
                "qt_indicator returned {code}"
            )));
        }
        let mut series = BTreeMap::new();
        for (k, name) in self.manifest.outputs.iter().enumerate() {
            series.insert(
                name.clone(),
                read_f64(&store, &memory, out_ptr + k * n * 8, n)?,
            );
        }
        Ok(IndicatorOutput {
            outputs: series,
            fuel,
        })
    }

    /// Runs an indicator twice on all of `bars` and once on prefixes of a quarter, a half and
    /// three quarters of them: it must give the same values every time (bit for bit, `NaN`
    /// equal to `NaN`).
    pub fn audit_indicator(
        &self,
        params: &ParamSet,
        bars: &BarInput<'_>,
    ) -> Result<IndicatorAudit> {
        let full = self.indicator(params, bars)?;
        let again = self.indicator(params, bars)?;
        let deterministic = full
            .outputs
            .iter()
            .all(|(name, v)| same(v, &again.outputs[name]));
        let n = bars.close.len();
        let mut prefixes: Vec<usize> = [n / 4, n / 2, 3 * n / 4]
            .into_iter()
            .filter(|&k| k >= 1 && k < n)
            .collect();
        prefixes.dedup();
        let mut first_difference = None;
        for &k in &prefixes {
            let cut = BarInput {
                open: &bars.open[..k],
                high: &bars.high[..k],
                low: &bars.low[..k],
                close: &bars.close[..k],
                volume: &bars.volume[..k],
                ts_open_ms: bars.ts_open_ms.map(|t| &t[..k]),
            };
            let part = self.indicator(params, &cut)?;
            for (name, values) in &part.outputs {
                let whole = &full.outputs[name][..k];
                if let Some(i) = (0..k).find(|&i| !same_value(values[i], whole[i])) {
                    first_difference = Some((name.clone(), i, k));
                    break;
                }
            }
            if first_difference.is_some() {
                break;
            }
        }
        let repaints = first_difference.is_some();
        Ok(IndicatorAudit {
            deterministic,
            repaints,
            prefixes,
            first_difference,
            fuel_per_bar: full.fuel as f64 / n as f64,
            passed: deterministic && !repaints,
        })
    }

    /// Backtests a strategy module, reporting the fuel it used.
    pub fn backtest_with_fuel(
        &self,
        params: &ParamSet,
        bars: &BarInput<'_>,
        config: &BacktestConfig,
    ) -> Result<SandboxBacktest> {
        let mut strategy = self.strategy(params, bars)?;
        let result = run_bars(bars, &mut strategy, config)
            .map_err(|e| SandboxError::Input(e.to_string()))?;
        if let Some(error) = strategy.error {
            return Err(error);
        }
        Ok(SandboxBacktest {
            result,
            fuel: strategy.fuel,
        })
    }

    /// An instance of a strategy module ready for [`run_bars`] (or any runner).
    pub fn strategy<'b>(
        &self,
        params: &ParamSet,
        bars: &'b BarInput<'b>,
    ) -> Result<SandboxStrategy<'b>> {
        if self.manifest.kind != ModuleKind::Strategy {
            return Err(SandboxError::Input("not a strategy module".into()));
        }
        let n = check_bars(bars)?;
        let values = self.param_values(params)?;
        let (mut store, instance, memory) = self.instance()?;
        let alloc: TypedFunc<i32, i32> = typed(&store, &instance, "qt_alloc")?;
        let init: TypedFunc<(i32, i32, i32, i32), i32> = typed(&store, &instance, "qt_init")?;
        let on_bar: TypedFunc<(i32, i32), i32> = typed(&store, &instance, "qt_on_bar")?;
        let fixed = self.limits.fuel_fixed;
        let mut fuel = 0;
        let mut reserve = |store: &mut Store<Host>, bytes: usize| {
            allocate(store, &memory, &alloc, bytes, fixed, &self.tank, &mut fuel)
        };
        let params_ptr = reserve(&mut store, values.len().max(1) * 8)?;
        write_f64(&mut store, &memory, params_ptr, &values)?;
        let bars_ptr = reserve(&mut store, 5 * n * 8)?;
        let intent_ptr = reserve(&mut store, 3 * 8)?;
        let args = (
            params_ptr as i32,
            bars_ptr as i32,
            n as i32,
            intent_ptr as i32,
        );
        let (code, used) = self
            .tank
            .meter(&mut store, fixed, |store| init.call(store, args))?;
        fuel += used;
        if code != 0 {
            return Err(SandboxError::Module(format!("qt_init returned {code}")));
        }
        Ok(SandboxStrategy {
            store,
            memory,
            on_bar,
            bars,
            bars_ptr,
            capacity: n,
            intent_ptr,
            fuel_per_bar: self.limits.fuel_per_bar,
            tank: self.tank.clone(),
            next: 0,
            fuel,
            error: None,
        })
    }
}

/// A running strategy module: a [`Strategy`] whose first failure stops it (later bars return
/// no intent) and is kept in [`SandboxStrategy::error`].
pub struct SandboxStrategy<'b> {
    store: Store<Host>,
    memory: Memory,
    on_bar: TypedFunc<(i32, i32), i32>,
    bars: &'b BarInput<'b>,
    bars_ptr: usize,
    capacity: usize,
    intent_ptr: usize,
    fuel_per_bar: u64,
    tank: Tank,
    next: usize,
    /// Fuel used so far.
    pub fuel: u64,
    /// The first failure, if any.
    pub error: Option<SandboxError>,
}

impl std::fmt::Debug for SandboxStrategy<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SandboxStrategy")
            .field("next", &self.next)
            .field("fuel", &self.fuel)
            .field("error", &self.error)
            .finish_non_exhaustive()
    }
}

impl SandboxStrategy<'_> {
    fn step(&mut self, index: usize, position: PositionSide) -> Result<Option<Intent>> {
        if index != self.next {
            return Err(SandboxError::Input(format!(
                "bars must be fed in order: expected bar {}, got {index}",
                self.next
            )));
        }
        // Bars up to `index` are written; the module never sees a later one.
        for k in self.next..=index {
            let row = [
                self.bars.open[k],
                self.bars.high[k],
                self.bars.low[k],
                self.bars.close[k],
                self.bars.volume[k],
            ];
            for (c, v) in row.iter().enumerate() {
                let at = self.bars_ptr + (c * self.capacity + k) * 8;
                write_f64(&mut self.store, &self.memory, at, &[*v])?;
            }
        }
        self.next = index + 1;
        let pos = match position {
            PositionSide::Flat => 0,
            PositionSide::Long => 1,
            PositionSide::Short => -1,
        };
        let (code, used) = self
            .tank
            .meter(&mut self.store, self.fuel_per_bar, |store| {
                self.on_bar.call(store, (index as i32, pos))
            })?;
        self.fuel += used;
        let distance = |v: f64, what: &str| -> Result<Option<f64>> {
            if v.is_nan() {
                Ok(None)
            } else if v.is_finite() && v > 0.0 {
                Ok(Some(v))
            } else {
                Err(SandboxError::Module(format!(
                    "{what} distance {v} at bar {index} is neither NaN nor positive"
                )))
            }
        };
        match code {
            0 => Ok(None),
            3 => Ok(Some(Intent::Flat)),
            1 | 2 => {
                let v = read_f64(&self.store, &self.memory, self.intent_ptr, 3)?;
                if !(v[0].is_finite() && v[0] > 0.0 && v[0] <= 1.0) {
                    return Err(SandboxError::Module(format!(
                        "position fraction {} at bar {index} is outside (0, 1]",
                        v[0]
                    )));
                }
                let (stop_distance, target_distance) =
                    (distance(v[1], "stop")?, distance(v[2], "target")?);
                Ok(Some(if code == 1 {
                    Intent::Long {
                        fraction: v[0],
                        stop_distance,
                        target_distance,
                    }
                } else {
                    Intent::Short {
                        fraction: v[0],
                        stop_distance,
                        target_distance,
                    }
                }))
            }
            other => Err(SandboxError::Module(format!(
                "qt_on_bar returned {other} at bar {index}"
            ))),
        }
    }
}

impl Strategy for SandboxStrategy<'_> {
    fn on_bar(&mut self, index: usize, position: PositionSide) -> Option<Intent> {
        if self.error.is_some() {
            return None;
        }
        match self.step(index, position) {
            Ok(intent) => intent,
            Err(e) => {
                self.error = Some(e);
                None
            }
        }
    }
}

impl ParamSpace for SandboxModule {
    fn param_defs(&self) -> &BTreeMap<String, ParamDef> {
        &self.manifest.params
    }

    fn grid_is_valid(&self, params: &ParamSet) -> bool {
        self.manifest.constraints.iter().all(|c| c.holds(params))
    }
}

impl StrategySource for SandboxModule {
    fn strategy_name(&self) -> String {
        self.manifest.name.clone()
    }

    fn strategy_hash(&self) -> String {
        self.hash.clone()
    }

    fn defaults(&self) -> ParamSet {
        param_defaults(&self.manifest.params)
    }

    fn grid(&self, max: usize) -> crate::backtest::Result<Vec<ParamSet>> {
        param_grid(&self.manifest.params, &self.manifest.constraints, max)
    }

    fn backtest(
        &self,
        params: &ParamSet,
        bars: &BarInput<'_>,
        config: &BacktestConfig,
    ) -> crate::backtest::Result<BacktestResult> {
        Ok(self.backtest_with_fuel(params, bars, config)?.result)
    }
}

fn check_manifest(m: &Manifest) -> Result<()> {
    let reject = |s: String| Err(SandboxError::Rejected(s));
    if m.abi != ABI_VERSION {
        return reject(format!(
            "ABI version {} is not supported (this host runs {ABI_VERSION})",
            m.abi
        ));
    }
    if m.name.trim().is_empty() || m.name.len() > 120 {
        return reject("the manifest needs a name of at most 120 characters".into());
    }
    if m.version.trim().is_empty() || m.version.len() > 40 {
        return reject("the manifest needs a version of at most 40 characters".into());
    }
    if m.description.len() > 2_000 {
        return reject("the description is longer than 2,000 characters".into());
    }
    if m.params.len() > 16 {
        return reject("a module may declare at most 16 parameters".into());
    }
    for name in m.params.keys() {
        if !valid_name(name) {
            return reject(format!(
                "parameter name {name:?} must match [a-z][a-z0-9_]*"
            ));
        }
    }
    check_params(&m.params, &m.constraints).map_err(|e| SandboxError::Rejected(e.to_string()))?;
    match m.kind {
        ModuleKind::Indicator => {
            if m.outputs.is_empty() || m.outputs.len() > 16 {
                return reject("an indicator declares between 1 and 16 outputs".into());
            }
            let mut seen = std::collections::BTreeSet::new();
            for o in &m.outputs {
                if !valid_name(o) || !seen.insert(o) {
                    return reject(format!(
                        "output {o:?} is a duplicate or not [a-z][a-z0-9_]*"
                    ));
                }
            }
        }
        ModuleKind::Strategy => {
            if !m.outputs.is_empty() {
                return reject("a strategy declares no outputs".into());
            }
        }
    }
    Ok(())
}

fn check_bars(bars: &BarInput<'_>) -> Result<usize> {
    let n = bars.close.len();
    if n == 0 {
        return Err(SandboxError::Input("no bars".into()));
    }
    if [bars.open, bars.high, bars.low, bars.volume]
        .iter()
        .any(|c| c.len() != n)
    {
        return Err(SandboxError::Input("bar columns differ in length".into()));
    }
    if n > (i32::MAX as usize) / 64 {
        return Err(SandboxError::Input(
            "too many bars for one module call".into(),
        ));
    }
    if columns(bars)
        .iter()
        .any(|c| c.iter().any(|v| !v.is_finite()))
    {
        return Err(SandboxError::Input("bars must be finite".into()));
    }
    Ok(n)
}

fn columns<'a>(bars: &BarInput<'a>) -> [&'a [f64]; 5] {
    [bars.open, bars.high, bars.low, bars.close, bars.volume]
}

fn typed<P: wasmi::WasmParams, R: wasmi::WasmResults>(
    store: &Store<Host>,
    instance: &Instance,
    name: &str,
) -> Result<TypedFunc<P, R>> {
    instance
        .get_typed_func::<P, R>(store, name)
        .map_err(|e| SandboxError::Rejected(format!("{name}: {e}")))
}

fn allocate(
    store: &mut Store<Host>,
    memory: &Memory,
    alloc: &TypedFunc<i32, i32>,
    bytes: usize,
    budget: u64,
    tank: &Tank,
    fuel: &mut u64,
) -> Result<usize> {
    let size =
        i32::try_from(bytes).map_err(|_| SandboxError::Input("allocation too large".into()))?;
    let (ptr, used) = tank.meter(store, budget, |store| alloc.call(store, size))?;
    *fuel += used;
    let at = usize::try_from(ptr)
        .ok()
        .filter(|&p| p != 0 && p % 8 == 0 && p + bytes <= memory.data_size(&*store))
        .ok_or_else(|| {
            SandboxError::Module(format!(
                "qt_alloc({bytes}) returned {ptr}: not an aligned block inside memory (or memory cap reached)"
            ))
        })?;
    Ok(at)
}

fn write_f64(store: &mut Store<Host>, memory: &Memory, at: usize, values: &[f64]) -> Result<()> {
    let bytes: Vec<u8> = values.iter().flat_map(|v| v.to_le_bytes()).collect();
    memory
        .write(store, at, &bytes)
        .map_err(|e| SandboxError::Module(format!("writing module memory at {at}: {e}")))
}

fn read_f64(store: &Store<Host>, memory: &Memory, at: usize, n: usize) -> Result<Vec<f64>> {
    let mut bytes = vec![0_u8; n * 8];
    memory
        .read(store, at, &mut bytes)
        .map_err(|e| SandboxError::Module(format!("reading module memory at {at}: {e}")))?;
    Ok(bytes
        .chunks_exact(8)
        .map(|c| f64::from_le_bytes(c.try_into().expect("8-byte chunk")))
        .collect())
}

fn same_value(a: f64, b: f64) -> bool {
    (a.is_nan() && b.is_nan()) || a.to_bits() == b.to_bits()
}

fn same(a: &[f64], b: &[f64]) -> bool {
    a.len() == b.len() && a.iter().zip(b).all(|(x, y)| same_value(*x, *y))
}
