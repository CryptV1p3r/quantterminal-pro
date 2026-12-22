//! What a run gives the chart.

use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::{Value as Json, json};

use super::program::{Plot, Program};
use super::value::Value;
use super::vm::{Message, Vm, hex};
use super::{Diagnostic, drawings};

pub use super::program::PlotKind;

/// What a plot collects while the script runs.
#[derive(Debug, Default)]
pub struct PlotData {
    /// Whether its settings are known.
    pub ready: bool,
    settings: Vec<(&'static str, Value)>,
    /// Numbers of every bar.
    pub numbers: Vec<Vec<f64>>,
    /// Colours of every bar, 0 where there is none.
    pub colors: Vec<Vec<u32>>,
}

impl PlotData {
    /// Room for `bars` bars.
    pub fn new(
        settings: Vec<(&'static str, Value)>,
        numbers: usize,
        colors: usize,
        bars: usize,
    ) -> Self {
        Self {
            ready: true,
            settings,
            numbers: vec![vec![f64::NAN; bars]; numbers],
            colors: vec![vec![0; bars]; colors],
        }
    }
}

/// The colour of a plot.
#[derive(Debug, Clone, PartialEq)]
pub enum Paint {
    /// The same on every bar.
    One(u32),
    /// One for every bar, `0xRRGGBBAA`, 0 for none.
    Each(Vec<u32>),
}

/// A plot as the chart draws it.
#[derive(Debug, Clone)]
pub struct PlotOutput {
    /// What it draws.
    pub kind: PlotKind,
    /// Its title.
    pub title: String,
    /// Its other settings, by the names of the language.
    pub settings: BTreeMap<&'static str, Json>,
    /// Numbers for every bar; see [`PlotKind`] for how many.
    pub numbers: Vec<Vec<f64>>,
    /// Colours; see [`PlotKind`] for how many.
    pub colors: Vec<Paint>,
}

/// An alert condition with the bars it held on.
#[derive(Debug, Clone, Serialize)]
pub struct AlertOutput {
    /// Its title.
    pub title: String,
    /// What the alert says, with `{{placeholders}}`.
    pub message: String,
    /// Bars it held on, oldest first.
    pub bars: Vec<u32>,
}

/// Why the script stopped before the last bar.
#[derive(Debug, Clone, Serialize)]
pub struct Failure {
    /// The problem and its place.
    #[serde(flatten)]
    pub diagnostic: Diagnostic,
    /// The bar it stopped on, when it was running.
    pub bar: Option<usize>,
}

/// Everything a run gives.
#[derive(Debug, Clone)]
pub struct Output {
    /// Why it stopped, if it did. What came before stands.
    pub error: Option<Failure>,
    /// How many bars it ran on.
    pub bars: usize,
    /// How the script wants its values written.
    pub format: Option<String>,
    /// Decimals of its values.
    pub precision: Option<u32>,
    /// Smallest price step.
    pub mintick: f64,
    /// Its plots.
    pub plots: Vec<PlotOutput>,
    /// Lines, labels, boxes, tables and the rest.
    pub drawings: Json,
    /// Its alert conditions.
    pub alerts: Vec<AlertOutput>,
    /// The console.
    pub messages: Vec<Message>,
    /// Which settings can be changed.
    pub active: Vec<bool>,
}

impl Output {
    /// The output of a script that could not run.
    pub fn failed(diagnostic: Diagnostic, bar: Option<usize>) -> Self {
        Self {
            error: Some(Failure { diagnostic, bar }),
            bars: 0,
            format: None,
            precision: None,
            mintick: 0.0,
            plots: Vec::new(),
            drawings: json!({}),
            alerts: Vec::new(),
            messages: Vec::new(),
            active: Vec::new(),
        }
    }

    /// What a run has collected.
    pub fn collect(mut vm: Vm<'_>, program: &Program, failed: Option<(Diagnostic, usize)>) -> Self {
        let plots = std::mem::take(&mut vm.plots);
        let alerts = std::mem::take(&mut vm.alerts);
        Self {
            error: failed.map(|(diagnostic, bar)| Failure {
                diagnostic,
                bar: Some(bar),
            }),
            bars: vm.market.time.len(),
            format: program.format.clone(),
            precision: program.precision,
            mintick: vm.mintick(),
            plots: program
                .plots
                .iter()
                .zip(plots)
                .map(|(plot, data)| plotted(plot, data))
                .collect(),
            drawings: drawings::output(&vm),
            alerts: program
                .alerts
                .iter()
                .zip(alerts)
                .map(|(alert, bars)| AlertOutput {
                    title: alert.title.clone(),
                    message: alert.message.clone(),
                    bars,
                })
                .collect(),
            messages: vm.messages.iter().cloned().collect(),
            active: vm.active.clone(),
        }
    }

    /// Everything but the numbers and colours of the plots, which bindings hand over as arrays.
    pub fn summary(&self) -> Json {
        let plots: Vec<Json> = self
            .plots
            .iter()
            .map(|plot| {
                let colors: Vec<Json> = plot
                    .colors
                    .iter()
                    .map(|paint| match paint {
                        Paint::One(rgba) => json!(hex(*rgba)),
                        Paint::Each(_) => Json::Null,
                    })
                    .collect();
                json!({ "kind": plot.kind, "title": plot.title, "settings": plot.settings, "numbers": plot.numbers.len(), "colors": colors })
            })
            .collect();
        json!({
            "error": self.error,
            "bars": self.bars,
            "format": self.format,
            "precision": self.precision,
            "mintick": self.mintick,
            "plots": plots,
            "drawings": self.drawings,
            "alerts": self.alerts,
            "messages": self.messages,
            "active": self.active,
        })
    }
}

fn plotted(plot: &Plot, mut data: PlotData) -> PlotOutput {
    let mut settings: BTreeMap<&'static str, Json> = BTreeMap::new();
    let mut title = plot.title.clone();
    for (name, value) in &data.settings {
        if *name == "title" && !value.is_na() {
            title = value.str().to_string();
            continue;
        }
        let json = match value {
            Value::Num(x) if x.is_finite() => json!(x),
            Value::Bool(b) => json!(b),
            Value::Str(text) => json!(&**text),
            Value::Color(rgba) => json!(hex(*rgba)),
            _ => continue,
        };
        settings.insert(name, json);
    }
    let absolute = settings.get("location").is_some_and(|l| l == "absolute");
    if matches!(plot.kind, PlotKind::Shape | PlotKind::Char) && !absolute {
        // Only whether the value holds counts, and zero does not.
        for x in data.numbers.iter_mut().flatten().filter(|x| **x == 0.0) {
            *x = f64::NAN;
        }
    }
    let colors = data
        .colors
        .into_iter()
        .map(|column| match column.first() {
            Some(first) if column.iter().all(|rgba| rgba == first) => Paint::One(*first),
            Some(_) => Paint::Each(column),
            None => Paint::One(0),
        })
        .collect();
    PlotOutput {
        kind: plot.kind,
        title,
        settings,
        numbers: data.numbers,
        colors,
    }
}
