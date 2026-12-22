//! Indicators written as text: a compiler and a sandboxed runtime for chart scripts in the Pine
//! language (versions 5 and 6, and the older spellings of version 4).
//!
//! ```text
//! //@version=6
//! indicator("Bands", overlay = true)
//! length = input.int(20, "Length", minval = 1)
//! basis = ta.sma(close, length)
//! plot(basis, "Basis", color.orange)
//! ```
//!
//! # From text to chart
//!
//! 1. [`lexer`] splits the text into tokens and lines (blocks are made by indentation).
//! 2. [`parse`] builds the syntax tree and reports what it cannot read, one problem per statement.
//! 3. [`compile`] resolves names against the [`library`] and the script, checks types, copies each
//!    function into its call sites (every written call keeps its own history, as the language
//!    asks) and gives a [`program::Program`].
//! 4. [`vm`] runs the program once per bar, oldest first, and collects plots, fills, drawings,
//!    alerts and messages in an [`output::Output`].
//!
//! # What a script can do
//!
//! Nothing but compute: there is no clock beyond the bars, no network, no storage. Every
//! statement and loop step costs fuel, collections and drawings are capped, and memory a script
//! dropped is collected between bars. A script sees only bars up to the one it runs on, except
//! through `last_bar_index`, `barstate.islast` and `barmerge.lookahead_on`, as in the language.
//!
//! # Rules worth knowing
//!
//! * A number that is not available is `NaN`, written `na`. Comparing it with anything is false.
//! * `x[n]` is the value `x` had when the bar `n` bars ago ended. In a block that does not run on
//!   every bar it is the last value the block left by then.
//! * `ta.*` functions skip `na` values, keep one state per written call, and warm up like the
//!   indicators of [`crate::indicators`] they are tested against.
//! * `request.security` reads the chart's own instrument at larger timeframes, made from the
//!   chart's bars; a value counts from the bar that closes the larger one, unless the script asks
//!   for lookahead.

mod ast;
mod calendar;
mod calls;
mod collections;
mod compile;
mod drawings;
mod heap;
mod lexer;
mod library;
mod output;
mod parse;
mod program;
mod reference;
mod signature;
mod strings;
mod ta;
mod types;
mod value;
mod vm;

use serde::Serialize;

pub use output::{Output, Paint, PlotKind, PlotOutput};
pub use reference::reference;
pub use vm::{RunOptions, ScriptBars};

/// Code points `start..end` of the script.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
pub struct Span {
    /// First code point.
    pub start: u32,
    /// One past the last.
    pub end: u32,
}

impl Span {
    fn new(start: usize, end: usize) -> Self {
        let index = |i: usize| u32::try_from(i).unwrap_or(u32::MAX);
        Self {
            start: index(start),
            end: index(end),
        }
    }
}

/// How bad a [`Diagnostic`] is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    /// The script cannot run.
    Error,
    /// The script runs, but probably not as meant.
    Warning,
}

/// Something to tell the author about a place in the script.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Diagnostic {
    /// How bad it is.
    pub severity: Severity,
    /// What it is, for people.
    pub message: String,
    /// The text it is about.
    #[serde(flatten)]
    pub span: Span,
    /// Its line, counted from 1.
    pub line: u32,
    /// Its column, counted from 1.
    pub column: u32,
}

impl Diagnostic {
    fn new(severity: Severity, message: impl Into<String>, span: Span) -> Self {
        Self {
            severity,
            message: message.into(),
            span,
            line: 0,
            column: 0,
        }
    }

    fn error(message: impl Into<String>, span: Span) -> Self {
        Self::new(Severity::Error, message, span)
    }

    fn warning(message: impl Into<String>, span: Span) -> Self {
        Self::new(Severity::Warning, message, span)
    }

    /// Fills in the line and the column, from where lines start.
    fn locate(&mut self, lines: &[u32]) {
        let line = lines
            .partition_point(|start| *start <= self.span.start)
            .max(1);
        self.line = u32::try_from(line).unwrap_or(u32::MAX);
        self.column = self.span.start - lines.get(line - 1).copied().unwrap_or(0) + 1;
    }
}

/// Longest script accepted, in code points.
pub const MAX_LENGTH: usize = 400_000;

/// A script that has been read: runnable unless a diagnostic is an error.
#[derive(Debug)]
pub struct Script {
    program: program::Program,
    diagnostics: Vec<Diagnostic>,
    /// Where each line starts, in code points.
    lines: Vec<u32>,
}

/// What a script declares, for the editor and the settings window.
#[derive(Debug, Clone, Serialize)]
pub struct ScriptInfo {
    /// Whether it can run.
    pub ok: bool,
    /// Language version it is read as.
    pub version: u32,
    /// Its name.
    pub title: String,
    /// The name on the chart.
    pub short_title: String,
    /// Drawn over the price instead of in a pane of its own.
    pub overlay: bool,
    /// Drawn behind the bars it lies over, as scripts are unless they ask for the front.
    pub behind_chart: bool,
    /// Its settings.
    pub inputs: Vec<program::Input>,
    /// Titles of its plots, in order.
    pub plots: Vec<String>,
    /// Conditions an alert can watch.
    pub alerts: Vec<String>,
    /// Time zones it names, whose offsets a run needs.
    pub zones: Vec<String>,
    /// What to tell the author.
    pub diagnostics: Vec<Diagnostic>,
}

/// Reads a script. Problems are in [`Script::diagnostics`].
pub fn compile(source: &str) -> Script {
    let chars: Vec<char> = source.chars().take(MAX_LENGTH + 1).collect();
    if chars.len() > MAX_LENGTH {
        let message = format!("Scripts are limited to {MAX_LENGTH} characters");
        return Script {
            program: program::Program::default(),
            diagnostics: vec![Diagnostic {
                line: 1,
                column: 1,
                ..Diagnostic::error(message, Span::default())
            }],
            lines: Vec::new(),
        };
    }
    let lexed = lexer::lex(&chars);
    let (tree, mut problems) = parse::parse(&lexed.tokens);
    let mut diagnostics = lexed.errors;
    diagnostics.append(&mut problems);
    let (mut program, mut problems) = compile::compile(&tree, lexed.version);
    diagnostics.append(&mut problems);
    program.zones = zones(&lexed.tokens);
    let breaks = chars
        .iter()
        .enumerate()
        .filter(|(_, c)| **c == '\n')
        .map(|(i, _)| i + 1);
    let lines: Vec<u32> = std::iter::once(0)
        .chain(breaks)
        .map(|i| Span::new(i, i).start)
        .collect();
    for diagnostic in &mut diagnostics {
        diagnostic.locate(&lines);
    }
    diagnostics.sort_by_key(|d| d.span.start);
    diagnostics.dedup();
    Script {
        program,
        diagnostics,
        lines,
    }
}

/// Texts of a script that look like the name of a time zone, such as `America/New_York`.
fn zones(tokens: &[lexer::Token]) -> Vec<String> {
    let looks = |text: &str| {
        text.split_once('/').is_some_and(|(area, place)| {
            area.starts_with(|c: char| c.is_ascii_uppercase()) && !place.is_empty()
        }) && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '_' | '-' | '+'))
    };
    let mut names: Vec<String> = tokens
        .iter()
        .filter_map(|t| {
            if let lexer::Tok::Str(text) = &t.tok {
                Some(text)
            } else {
                None
            }
        })
        .filter(|text| looks(text))
        .cloned()
        .collect();
    names.sort();
    names.dedup();
    names
}

impl Script {
    /// What was found while reading.
    pub fn diagnostics(&self) -> &[Diagnostic] {
        &self.diagnostics
    }

    /// Whether it can run.
    pub fn is_ok(&self) -> bool {
        self.diagnostics
            .iter()
            .all(|d| d.severity != Severity::Error)
    }

    /// What it declares.
    pub fn info(&self) -> ScriptInfo {
        let p = &self.program;
        ScriptInfo {
            ok: self.is_ok(),
            version: p.version,
            title: p.title.clone(),
            short_title: p.short_title.clone(),
            overlay: p.overlay,
            behind_chart: !p.in_front,
            inputs: p.inputs.clone(),
            plots: p.plots.iter().map(|plot| plot.title.clone()).collect(),
            alerts: p.alerts.iter().map(|a| a.title.clone()).collect(),
            zones: p.zones.clone(),
            diagnostics: self.diagnostics.clone(),
        }
    }

    /// Runs it over `bars`. A script with errors gives an output that says so.
    pub fn run(&self, bars: &ScriptBars<'_>, options: &RunOptions) -> Output {
        if let Some(error) = self
            .diagnostics
            .iter()
            .find(|d| d.severity == Severity::Error)
        {
            return Output::failed(error.clone(), None);
        }
        let mut output = vm::run(&self.program, bars, options);
        if let Some(failure) = &mut output.error {
            failure.diagnostic.locate(&self.lines);
        }
        output
    }
}

#[cfg(test)]
mod tests;
