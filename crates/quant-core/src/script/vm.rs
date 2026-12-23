//! Runs a [`Program`], bar by bar.

use std::collections::{BTreeMap, HashMap};
use std::rc::Rc;

use serde::Deserialize;
use serde_json::Value as Json;

use super::ast::BinOp;
use super::calendar::{Moment, Session, Timeframe, Unit, Zone, write_date};
use super::drawings::{self, Kind};
use super::heap::{Heap, Object};
use super::library::{InputKind, Read};
use super::output::{Output, PlotData};
use super::program::{Body, Ex, Field, History, Input, Program, Request, St};
use super::ta::{Market, Site};
use super::value::Value;
use super::{Diagnostic, Span, collections, strings};

/// The bars a script runs on, oldest first.
#[derive(Debug, Clone, Copy)]
pub struct ScriptBars<'a> {
    /// When each bar opens, epoch milliseconds.
    pub ts: &'a [i64],
    /// Open.
    pub open: &'a [f64],
    /// High.
    pub high: &'a [f64],
    /// Low.
    pub low: &'a [f64],
    /// Close.
    pub close: &'a [f64],
    /// Volume.
    pub volume: &'a [f64],
}

/// What a run needs to know besides the bars.
#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct RunOptions {
    /// Name of the market.
    pub symbol: String,
    /// Its venue.
    pub venue: String,
    /// `CRYPTO`, `EQUITY`, `FX`, `FUTURES` or `OPTIONS`.
    pub asset_class: String,
    /// Timeframe of the bars: `5m`, `1h`, `1d`. Found out from the bars when empty.
    pub timeframe: String,
    /// Smallest price step. Found out from the prices when 0.
    pub mintick: f64,
    /// Time zone of the market.
    pub timezone: String,
    /// Offsets of the zones the script names, in minutes, each from a time on.
    pub zones: HashMap<String, Vec<(i64, i32)>>,
    /// Settings that differ from the script's defaults.
    pub inputs: serde_json::Map<String, Json>,
    /// The clock, epoch milliseconds, when the last bar may still be trading.
    pub now: Option<i64>,
    /// A colour that stands out on the chart, `0xRRGGBBAA`.
    pub foreground: u32,
    /// The chart's background.
    pub background: u32,
    /// Steps the run may take before it is stopped.
    pub fuel: u64,
    /// Steps it may take on one bar: a loop without an end is found within a second.
    pub bar_fuel: u64,
}

impl Default for RunOptions {
    fn default() -> Self {
        Self {
            symbol: String::new(),
            venue: String::new(),
            asset_class: "CRYPTO".into(),
            timeframe: String::new(),
            mintick: 0.0,
            timezone: "UTC".into(),
            zones: HashMap::new(),
            inputs: serde_json::Map::new(),
            now: None,
            foreground: 0xD1D4_DCFF,
            background: 0x0000_00FF,
            fuel: 400_000_000,
            bar_fuel: 50_000_000,
        }
    }
}

/// Why a script stopped.
#[derive(Debug)]
pub struct Fault {
    message: String,
    span: Option<Span>,
}

type Run<T> = Result<T, Box<Fault>>;

fn fault(message: impl Into<String>) -> Box<Fault> {
    Box::new(Fault {
        message: message.into(),
        span: None,
    })
}

/// How a block ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Flow {
    Next,
    Break,
    Continue,
}

/// The past values of a variable, one per bar.
#[derive(Debug)]
enum Column {
    None,
    Numbers(Vec<f64>),
    Truths(Vec<bool>),
    Values(Vec<Value>),
}

/// The value of a setting.
#[derive(Debug, Clone)]
enum Setting {
    Value(Value),
    Source(Field),
}

/// A larger timeframe: its bars, and what each request of the script gives on them.
#[derive(Debug)]
struct Capture {
    open: Vec<i64>,
    close: Vec<i64>,
    values: Vec<Vec<Value>>,
}

/// What the chart's run and those on larger timeframes have in common.
#[derive(Debug, Default)]
struct Shared {
    captures: HashMap<(i64, bool), Rc<Capture>>,
    zones: HashMap<Rc<str>, Zone>,
    sessions: HashMap<Rc<str>, Session>,
    frames: HashMap<Rc<str>, Timeframe>,
    fuel: u64,
    /// What the bar at work must leave for the others.
    reserve: u64,
}

/// A line of the console.
#[derive(Debug, Clone, serde::Serialize)]
pub struct Message {
    /// The bar it was written on.
    pub bar: usize,
    /// `info`, `warning`, `error` or `alert`.
    pub level: &'static str,
    /// What it says.
    pub text: String,
}

/// Lines of the console to keep, the newest.
const MAX_MESSAGES: usize = 1_000;

/// A running script.
pub struct Vm<'p> {
    program: &'p Program,
    options: &'p RunOptions,
    /// The chart's bars, for requests.
    chart: Rc<Market>,
    chart_frame: Timeframe,
    /// The bars it runs on, and the bar it is on.
    pub market: Market,
    frame: Timeframe,
    zone: Zone,
    tick: f64,
    /// Arrays, objects and drawings.
    pub heap: Heap,
    slots: Vec<Value>,
    ready: Vec<bool>,
    columns: Vec<Column>,
    tracked: Vec<usize>,
    sites: Vec<Site>,
    inputs: Vec<Setting>,
    pub(super) active: Vec<bool>,
    args: Vec<Value>,
    pub(super) plots: Vec<PlotData>,
    pub(super) alerts: Vec<Vec<u32>>,
    pub(super) messages: std::collections::VecDeque<Message>,
    /// What the requests give on these bars, when they are a larger timeframe.
    capture: Option<Vec<Vec<Value>>>,
    shared: Box<Shared>,
}

impl std::fmt::Debug for Vm<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Vm")
            .field("bar", &self.market.at)
            .finish_non_exhaustive()
    }
}

/// `+ - * / %` and order. A comparison with `na` is false, and so is division by zero `na`.
pub fn math(op: BinOp, x: f64, y: f64) -> Value {
    Value::Num(match op {
        BinOp::Add => x + y,
        BinOp::Sub => x - y,
        BinOp::Mul => x * y,
        BinOp::Div if y == 0.0 => f64::NAN,
        BinOp::Div => x / y,
        BinOp::Rem => x % y,
        BinOp::Lt => return Value::Bool(x < y),
        BinOp::Le => return Value::Bool(x <= y),
        BinOp::Gt => return Value::Bool(x > y),
        BinOp::Ge => return Value::Bool(x >= y),
        BinOp::Eq | BinOp::Ne | BinOp::And | BinOp::Or => f64::NAN,
    })
}

/// `==`, or `!=` when `not`. Neither holds for `na`.
pub fn same(a: &Value, b: &Value, not: bool) -> bool {
    match (a, b) {
        // Truth values and numbers meet in versions before 6.
        (Value::Bool(_), Value::Num(_)) | (Value::Num(_), Value::Bool(_)) => {
            !a.is_na() && !b.is_na() && (a.num() == b.num()) != not
        }
        _ => !a.is_na() && !b.is_na() && a.same(b) != not,
    }
}

/// `#RRGGBBAA`
pub fn hex(rgba: u32) -> String {
    format!("#{rgba:08X}")
}

/// Works out an expression that needs neither bars nor settings; `None` when it needs them.
pub fn constant(ex: &Ex) -> Option<Value> {
    fn alone(ex: &Ex) -> bool {
        match ex {
            Ex::Const(_) => true,
            Ex::Neg(a)
            | Ex::Not(a)
            | Ex::Truth(a)
            | Ex::Whole(a)
            | Ex::Title(_, a)
            | Ex::At(_, a) => alone(a),
            Ex::Math(_, a, b)
            | Ex::Concat(a, b)
            | Ex::Same(a, b, _)
            | Ex::And(a, b)
            | Ex::Or(a, b)
            | Ex::Both(a, b, _)
            | Ex::Nz(a, b) => alone(a) && alone(b),
            Ex::Choose(a, b, c) => alone(a) && alone(b) && alone(c),
            Ex::Pure(_, args) | Ex::Host(_, args) => args.iter().all(alone),
            _ => false,
        }
    }
    if !alone(ex) {
        return None;
    }
    let (program, options) = (Program::default(), RunOptions::default());
    let mut vm = Vm::new(
        &program,
        &options,
        Rc::default(),
        Market::default(),
        Timeframe {
            count: 1,
            unit: Unit::Day,
        },
        None,
        Box::default(),
    );
    vm.shared.fuel = 100_000;
    vm.eval(ex)
        .ok()
        .filter(|value| !matches!(value, Value::Ref(_)))
}

/// The most common distance between bars, as a timeframe.
fn frame_of(ts: &[i64]) -> Timeframe {
    let mut gaps: BTreeMap<i64, usize> = BTreeMap::new();
    for pair in ts.windows(2).rev().take(500) {
        *gaps.entry(pair[1] - pair[0]).or_default() += 1;
    }
    let gap = gaps
        .into_iter()
        .max_by_key(|(gap, n)| (*n, -gap))
        .map_or(60_000, |(gap, _)| gap);
    Timeframe::of_seconds((gap / 1000).max(1))
}

/// The price step that every one of the newest closes is a multiple of.
fn tick_of(close: &[f64]) -> f64 {
    let decimals = close.iter().rev().take(500).map(|x| {
        let text = format!("{x}");
        text.split_once('.').map_or(0, |(_, d)| d.len())
    });
    let decimals = i32::try_from(decimals.max().unwrap_or(2))
        .unwrap_or(8)
        .min(8);
    libm::pow(10.0, -f64::from(decimals))
}

/// Runs a program over bars.
pub fn run(program: &Program, bars: &ScriptBars<'_>, options: &RunOptions) -> Output {
    let n = bars.ts.len();
    let columns = [bars.open, bars.high, bars.low, bars.close, bars.volume];
    if columns.iter().any(|column| column.len() != n) {
        return Output::failed(
            Diagnostic::error(
                "The columns of the bars have different lengths",
                Span::default(),
            ),
            None,
        );
    }
    let frame = Timeframe::of_bars(&options.timeframe).unwrap_or_else(|| frame_of(bars.ts));
    let mut shared = Box::new(Shared {
        fuel: options.fuel,
        ..Shared::default()
    });
    for (name, table) in &options.zones {
        shared
            .zones
            .insert(name.as_str().into(), Zone::Table(table.clone().into()));
    }
    let Some(zone) = shared
        .zones
        .get(&*options.timezone)
        .cloned()
        .or_else(|| Zone::parse(&options.timezone))
    else {
        return Output::failed(
            Diagnostic::error(
                format!(
                    "The offsets of the time zone {} are missing",
                    options.timezone
                ),
                Span::default(),
            ),
            None,
        );
    };
    let close = |i: usize| {
        bars.ts
            .get(i + 1)
            .map_or(i64::MAX, |next| *next)
            .min(frame.bar(bars.ts[i], &zone).1)
    };
    let market = Market {
        open: bars.open.to_vec(),
        high: bars.high.to_vec(),
        low: bars.low.to_vec(),
        close: bars.close.to_vec(),
        volume: bars.volume.to_vec(),
        time: bars.ts.to_vec(),
        time_close: (0..n).map(close).collect(),
        at: 0,
    };
    let mut vm = Vm::new(
        program,
        options,
        Rc::new(market.clone()),
        market,
        frame,
        None,
        shared,
    );
    vm.zone = zone;
    let failed = vm.all_bars().err();
    let at = vm.market.at;
    let failed = failed.map(|fault| {
        (
            Diagnostic::error(fault.message, fault.span.unwrap_or_default()),
            at,
        )
    });
    Output::collect(vm, program, failed)
}

impl<'p> Vm<'p> {
    fn new(
        program: &'p Program,
        options: &'p RunOptions,
        chart: Rc<Market>,
        market: Market,
        frame: Timeframe,
        capture: Option<Vec<Vec<Value>>>,
        shared: Box<Shared>,
    ) -> Self {
        let columns: Vec<Column> = program
            .slots
            .iter()
            .map(|history| match history {
                History::None => Column::None,
                History::Numbers => Column::Numbers(Vec::with_capacity(market.time.len())),
                History::Truths => Column::Truths(Vec::with_capacity(market.time.len())),
                History::Values => Column::Values(Vec::with_capacity(market.time.len())),
            })
            .collect();
        Self {
            program,
            options,
            chart,
            chart_frame: frame,
            frame,
            zone: Zone::Fixed(0),
            tick: if options.mintick > 0.0 {
                options.mintick
            } else {
                tick_of(&market.close)
            },
            heap: Heap::new(program.limits),
            slots: vec![Value::Na; program.slots.len()],
            ready: vec![false; program.slots.len()],
            tracked: (0..columns.len())
                .filter(|i| !matches!(columns[*i], Column::None))
                .collect(),
            columns,
            sites: vec![Site::default(); program.sites],
            inputs: program
                .inputs
                .iter()
                .map(|input| setting(input, options.inputs.get(&input.id)))
                .collect(),
            active: vec![true; program.inputs.len()],
            args: Vec::new(),
            plots: program.plots.iter().map(|_| PlotData::default()).collect(),
            alerts: vec![Vec::new(); program.alerts.len()],
            messages: std::collections::VecDeque::new(),
            market,
            capture,
            shared,
        }
    }

    fn all_bars(&mut self) -> Run<()> {
        let program = self.program;
        for at in 0..self.market.time.len() {
            self.market.at = at;
            self.refuel();
            self.body(&program.body)?;
            if at == 0 && self.capture.is_none() {
                for (input, active) in &program.active {
                    self.active[*input] = self.truth(active)?;
                }
            }
            for slot in &self.tracked {
                let value = &self.slots[*slot];
                match &mut self.columns[*slot] {
                    Column::Numbers(column) => column.push(value.num()),
                    Column::Truths(column) => column.push(value.truth()),
                    Column::Values(column) => column.push(value.clone()),
                    Column::None => {}
                }
            }
            if self.heap.is_due() {
                let past = self.columns.iter().filter_map(|column| {
                    if let Column::Values(column) = column {
                        Some(column)
                    } else {
                        None
                    }
                });
                self.heap.collect(self.slots.iter().chain(past.flatten()));
            }
        }
        Ok(())
    }

    /// Gives a bar the steps it may take.
    fn refuel(&mut self) {
        self.shared.reserve = self.shared.fuel.saturating_sub(self.options.bar_fuel);
    }

    /// Pays for `n` steps.
    pub fn burn(&mut self, n: usize) -> Result<(), String> {
        match self.shared.fuel.checked_sub(n as u64) {
            Some(left) if left >= self.shared.reserve => {
                self.shared.fuel = left;
                Ok(())
            }
            _ => Err("The script was stopped because it takes too long. Look for a loop that never ends or goes through too many bars".into()),
        }
    }

    // --- Statements -----------------------------------------------------------------------------

    fn body(&mut self, body: &'p Body) -> Run<Flow> {
        for st in &body.run {
            let flow = self.statement(st)?;
            if flow != Flow::Next {
                return Ok(flow);
            }
        }
        Ok(Flow::Next)
    }

    fn statement(&mut self, st: &'p St) -> Run<Flow> {
        self.burn(1).map_err(fault)?;
        match st {
            St::Set(slot, ex) => self.slots[*slot] = self.eval(ex)?,
            St::Init(slot, ex) => {
                if !self.ready[*slot] {
                    self.slots[*slot] = self.eval(ex)?;
                    self.ready[*slot] = true;
                }
            }
            St::Unpack(slots, ex) => {
                let value = self.eval(ex)?;
                for (i, slot) in slots.iter().enumerate() {
                    if let Some(slot) = slot {
                        self.slots[*slot] = match &value {
                            Value::Tuple(items) => items.get(i).cloned().unwrap_or_default(),
                            _ => Value::Na,
                        };
                    }
                }
            }
            St::SetField(of, field, ex) => {
                let value = self.eval(ex)?;
                let (span, of) = match of {
                    Ex::At(span, of) => (Some(*span), &**of),
                    of => (None, of),
                };
                let object = self.eval(of)?;
                match self.heap.get_mut(&object) {
                    Some(Object::Record(fields)) => fields[*field] = value,
                    _ => {
                        return Err(Box::new(Fault {
                            message: "This object is na, so its fields cannot be set. Create it with .new() first".into(),
                            span,
                        }));
                    }
                }
            }
            // Whether a structure ended early matters to the loop around it, its value does not.
            St::Do(Ex::If(when, then, other)) => {
                return match (self.truth(when)?, other) {
                    (true, _) => self.whole(then),
                    (false, Some(other)) => self.whole(other),
                    (false, None) => Ok(Flow::Next),
                };
            }
            St::Do(Ex::Block(body)) => return self.whole(body),
            St::Do(Ex::Switch(on, cases, default)) => {
                return match self.case(on, cases, default.as_deref())? {
                    Some(body) => self.whole(body),
                    None => Ok(Flow::Next),
                };
            }
            St::Do(ex) => {
                self.eval(ex)?;
            }
            St::Break => return Ok(Flow::Break),
            St::Continue => return Ok(Flow::Continue),
        }
        Ok(Flow::Next)
    }

    /// A block whose value nobody needs.
    fn whole(&mut self, body: &'p Body) -> Run<Flow> {
        let flow = self.body(body)?;
        if flow != Flow::Next {
            return Ok(flow);
        }
        match &body.value {
            Some(ex @ (Ex::If(..) | Ex::Block(_) | Ex::Switch(..))) => self.nested(ex),
            Some(ex) => self.eval(ex).map(|_| Flow::Next),
            None => Ok(Flow::Next),
        }
    }

    /// `whole` for a structure that is the last thing of a block.
    fn nested(&mut self, ex: &'p Ex) -> Run<Flow> {
        match ex {
            Ex::If(when, then, other) => match (self.truth(when)?, other) {
                (true, _) => self.whole(then),
                (false, Some(other)) => self.whole(other),
                (false, None) => Ok(Flow::Next),
            },
            Ex::Block(body) => self.whole(body),
            Ex::Switch(on, cases, default) => match self.case(on, cases, default.as_deref())? {
                Some(body) => self.whole(body),
                None => Ok(Flow::Next),
            },
            _ => Ok(Flow::Next),
        }
    }

    /// A block with its value.
    fn valued(&mut self, body: &'p Body) -> Run<Value> {
        if self.body(body)? != Flow::Next {
            return Ok(Value::Na);
        }
        body.value
            .as_ref()
            .map_or(Ok(Value::Na), |ex| self.eval(ex))
    }

    fn case(
        &mut self,
        on: &'p Ex,
        cases: &'p [(Ex, Body)],
        default: Option<&'p Body>,
    ) -> Run<Option<&'p Body>> {
        let on = self.eval(on)?;
        for (when, body) in cases {
            if same(&on, &self.eval(when)?, false) {
                return Ok(Some(body));
            }
        }
        Ok(default)
    }

    /// One turn of a loop. `None` ends it.
    fn turn(&mut self, body: &'p Body, last: &mut Value) -> Run<bool> {
        self.burn(1).map_err(fault)?;
        match self.body(body)? {
            Flow::Break => return Ok(false),
            Flow::Continue => return Ok(true),
            Flow::Next => {}
        }
        match &body.value {
            Some(ex @ (Ex::If(..) | Ex::Block(_) | Ex::Switch(..))) if leaves(ex) => {
                Ok(self.nested(ex)? != Flow::Break)
            }
            Some(ex) => {
                *last = self.eval(ex)?;
                Ok(true)
            }
            None => Ok(true),
        }
    }

    // --- Expressions ----------------------------------------------------------------------------

    /// An expression that gives a number.
    fn num(&mut self, ex: &'p Ex) -> Run<f64> {
        Ok(match ex {
            Ex::Const(Value::Num(x)) => *x,
            Ex::Bar(field) => self.bar(*field, self.market.at),
            Ex::Slot(slot) => self.slots[*slot].num(),
            Ex::Neg(x) => -self.num(x)?,
            Ex::Math(
                op @ (BinOp::Add | BinOp::Sub | BinOp::Mul | BinOp::Div | BinOp::Rem),
                a,
                b,
            ) => {
                let (a, b) = (self.num(a)?, self.num(b)?);
                match op {
                    BinOp::Add => a + b,
                    BinOp::Sub => a - b,
                    BinOp::Mul => a * b,
                    op => math(*op, a, b).num(),
                }
            }
            ex => self.eval(ex)?.num(),
        })
    }

    /// An expression used as a condition.
    fn truth(&mut self, ex: &'p Ex) -> Run<bool> {
        Ok(match ex {
            Ex::Math(op @ (BinOp::Lt | BinOp::Le | BinOp::Gt | BinOp::Ge), a, b) => {
                let (a, b) = (self.num(a)?, self.num(b)?);
                match op {
                    BinOp::Lt => a < b,
                    BinOp::Le => a <= b,
                    BinOp::Gt => a > b,
                    _ => a >= b,
                }
            }
            Ex::And(a, b) => self.truth(a)? && self.truth(b)?,
            Ex::Or(a, b) => self.truth(a)? || self.truth(b)?,
            Ex::Not(x) => !self.truth(x)?,
            ex => self.eval(ex)?.truth(),
        })
    }

    fn bar(&self, field: Field, at: usize) -> f64 {
        let m = &self.market;
        match field {
            Field::Open => m.open[at],
            Field::High => m.high[at],
            Field::Low => m.low[at],
            Field::Close => m.close[at],
            Field::Volume => m.volume[at],
            Field::Hl2 => f64::midpoint(m.high[at], m.low[at]),
            Field::Hlc3 => (m.high[at] + m.low[at] + m.close[at]) / 3.0,
            Field::Ohlc4 => (m.open[at] + m.high[at] + m.low[at] + m.close[at]) / 4.0,
            Field::Hlcc4 => (m.high[at] + m.low[at] + m.close[at] + m.close[at]) / 4.0,
            Field::Index => at as f64,
            // Milliseconds since 1970 fit a double exactly.
            Field::Time => m.time[at] as f64,
            Field::TimeClose => m.time_close[at] as f64,
        }
    }

    /// The bar `back` bars ago; `None` before the first one or for `na`.
    fn ago(&mut self, back: &'p Ex) -> Run<Option<usize>> {
        let n = self.num(back)?;
        if n < 0.0 {
            return Err(fault("Bars that have not come yet cannot be read"));
        }
        // Not negative; larger than any chart saturates.
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        Ok(if n.is_nan() {
            None
        } else {
            self.market.at.checked_sub(n as usize)
        })
    }

    /// A slot as the bar `at` left it.
    fn past(&self, slot: usize, at: Option<usize>) -> Value {
        if at == Some(self.market.at) {
            return self.slots[slot].clone();
        }
        match (&self.columns[slot], at) {
            (Column::Numbers(column), at) => Value::Num(at.map_or(f64::NAN, |i| column[i])),
            (Column::Truths(column), at) => Value::Bool(at.is_some_and(|i| column[i])),
            (Column::Values(column), Some(i)) => column[i].clone(),
            (Column::Values(_) | Column::None, _) => Value::Na,
        }
    }

    /// Puts the values of arguments on the stack and gives the place of the first.
    fn push(&mut self, list: &'p [Ex]) -> Run<usize> {
        let base = self.args.len();
        for ex in list {
            let value = self.eval(ex)?;
            self.args.push(value);
        }
        Ok(base)
    }

    fn eval(&mut self, ex: &'p Ex) -> Run<Value> {
        Ok(match ex {
            Ex::Const(value) => value.clone(),
            Ex::Bar(field) => Value::Num(self.bar(*field, self.market.at)),
            Ex::BarBack(field, back) => {
                Value::Num(self.ago(back)?.map_or(f64::NAN, |at| self.bar(*field, at)))
            }
            Ex::Slot(slot) => self.slots[*slot].clone(),
            Ex::SlotBack(slot, back) => {
                let at = self.ago(back)?;
                self.past(*slot, at)
            }
            Ex::Past(slot, value, back) => {
                self.slots[*slot] = self.eval(value)?;
                let at = self.ago(back)?;
                self.past(*slot, at)
            }
            Ex::Input(i) => match &self.inputs[*i] {
                Setting::Value(value) => value.clone(),
                Setting::Source(field) => Value::Num(self.bar(*field, self.market.at)),
            },
            Ex::Read(read, site) => match read {
                Read::Bar(field) => Value::Num(self.bar(*field, self.market.at)),
                Read::Site(run) => run(&mut self.sites[*site], &self.market, &[]).map_err(fault)?,
                Read::Host(run) => run(self),
            },
            Ex::Neg(_)
            | Ex::Math(BinOp::Add | BinOp::Sub | BinOp::Mul | BinOp::Div | BinOp::Rem, ..) => {
                Value::Num(self.num(ex)?)
            }
            Ex::Not(_) | Ex::And(..) | Ex::Or(..) | Ex::Math(..) => Value::Bool(self.truth(ex)?),
            Ex::Quotient(a, b) => Value::Num(libm::trunc(self.num(a)? / self.num(b)?)),
            Ex::Concat(a, b) => {
                let (a, b) = (self.eval(a)?.str(), self.eval(b)?.str());
                if a.len() + b.len() > 100_000 {
                    return Err(fault("This text is longer than 100,000 characters"));
                }
                self.burn((a.len() + b.len()) / 64).map_err(fault)?;
                Value::text(format!("{a}{b}"))
            }
            Ex::Same(a, b, not) => {
                let (a, b) = (self.eval(a)?, self.eval(b)?);
                Value::Bool(same(&a, &b, *not))
            }
            Ex::Both(a, b, or) => {
                let (a, b) = (self.truth(a)?, self.truth(b)?);
                Value::Bool(if *or { a || b } else { a && b })
            }
            Ex::Truth(x) => Value::Bool(self.truth(x)?),
            Ex::Whole(x) => Value::Num(libm::trunc(self.num(x)?)),
            Ex::Nz(x, other) => {
                let x = self.eval(x)?;
                if x.is_na() { self.eval(other)? } else { x }
            }
            Ex::Title(members, x) => {
                let x = self.num(x)?;
                // Positions are small whole numbers; `na` has no title.
                #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                let title = if x.is_nan() {
                    None
                } else {
                    members.members.get(x as usize)
                };
                title.map_or(Value::Na, |(_, title)| Value::text(title.as_str()))
            }
            Ex::Choose(when, a, b) => {
                if self.truth(when)? {
                    self.eval(a)?
                } else {
                    self.eval(b)?
                }
            }
            Ex::Tuple(items) => {
                let base = self.push(items)?;
                Value::Tuple(self.args.drain(base..).collect())
            }
            Ex::Pure(run, list) => {
                let base = self.push(list)?;
                let value = run(&self.args[base..]).map_err(fault)?;
                self.args.truncate(base);
                value
            }
            Ex::Site(run, site, list) => {
                let base = self.push(list)?;
                let value =
                    run(&mut self.sites[*site], &self.market, &self.args[base..]).map_err(fault)?;
                self.args.truncate(base);
                // Going through a window is some sixteen times as fast as a statement.
                self.burn(self.sites[*site].taken() / 16).map_err(fault)?;
                value
            }
            Ex::Host(run, list) => {
                let args = self.taken(list)?;
                run(self, &args).map_err(fault)?
            }
            Ex::Make(kind, list) => {
                let args = self.taken(list)?;
                drawings::make(self, *kind, args).map_err(fault)?
            }
            Ex::Set(_, places, list) => {
                let args = self.taken(list)?;
                drawings::set(self, places, &args).map_err(fault)?
            }
            Ex::Get(_, place, of) => {
                let of = self.eval(of)?;
                drawings::get(self, &of, *place)
            }
            Ex::Record(list) => {
                let fields = self.taken(list)?;
                self.heap.add(Object::Record(fields)).map_err(fault)?
            }
            Ex::Field(of, field) => {
                let of = self.eval(of)?;
                match self.heap.get(&of) {
                    Some(Object::Record(fields)) => fields[*field].clone(),
                    _ => {
                        return Err(fault(
                            "This object is na, so it has no fields. Check it with na() first",
                        ));
                    }
                }
            }
            Ex::Security(request) => self.security(request)?,
            Ex::Plot(number, list) => self.plot(*number, list)?,
            Ex::Alert(number, when) => {
                if self.truth(when)? && self.capture.is_none() {
                    self.alerts[*number].push(u32::try_from(self.market.at).unwrap_or(u32::MAX));
                }
                Value::Na
            }
            Ex::Block(body) => self.valued(body)?,
            Ex::If(when, then, other) => match (self.truth(when)?, other) {
                (true, _) => self.valued(then)?,
                (false, Some(other)) => self.valued(other)?,
                (false, None) => Value::Na,
            },
            Ex::Switch(on, cases, default) => match self.case(on, cases, default.as_deref())? {
                Some(body) => self.valued(body)?,
                None => Value::Na,
            },
            Ex::For(count) => {
                let (mut x, first) = (self.num(&count.from)?, self.num(&count.to)?);
                let by = match &count.by {
                    Some(by) => self.num(by)?.abs(),
                    None => 1.0,
                };
                let (down, mut last) = (first < x, Value::Na);
                if by == 0.0 {
                    return Err(fault("The step of this loop is 0, so it would never end"));
                }
                loop {
                    let to = self.num(&count.to)?;
                    // `na` anywhere ends the loop before it starts.
                    let inside = if down { x >= to } else { x <= to };
                    if !inside || by.is_nan() {
                        break;
                    }
                    self.slots[count.slot] = Value::Num(x);
                    if !self.turn(&count.body, &mut last)? {
                        break;
                    }
                    // The body may move the counter.
                    x = self.slots[count.slot].num() + if down { -by } else { by };
                }
                last
            }
            Ex::Each(each) => {
                let of = self.eval(&each.of)?;
                let (mut i, mut last) = (0, Value::Na);
                loop {
                    let next = match self.heap.get(&of) {
                        Some(Object::Map(map)) => {
                            map.keys().get(i).cloned().zip(map.values().get(i).cloned())
                        }
                        _ => collections::array(self, &of)
                            .map_err(fault)?
                            .get(i)
                            .map(|item| (Value::Num(i as f64), item.clone())),
                    };
                    let Some((index, item)) = next else { break };
                    if let Some(slot) = each.index {
                        self.slots[slot] = index;
                    }
                    self.slots[each.item] = item;
                    if !self.turn(&each.body, &mut last)? {
                        break;
                    }
                    i += 1;
                }
                last
            }
            Ex::While(when, body) => {
                let mut last = Value::Na;
                while self.truth(when)? {
                    if !self.turn(body, &mut last)? {
                        break;
                    }
                }
                last
            }
            Ex::At(span, inside) => {
                return self.eval(inside).map_err(|mut fault| {
                    fault.span.get_or_insert(*span);
                    fault
                });
            }
        })
    }

    /// The values of arguments, taken off the stack.
    fn taken(&mut self, list: &'p [Ex]) -> Run<Vec<Value>> {
        let base = self.push(list)?;
        Ok(self.args.split_off(base))
    }

    // --- Plots ----------------------------------------------------------------------------------

    fn plot(&mut self, number: usize, list: &'p [Ex]) -> Run<Value> {
        let plot = &self.program.plots[number];
        let answer = Value::Num(number as f64);
        if self.capture.is_some() {
            // Nothing is drawn on a larger timeframe, but there may be a request in here.
            let base = self.push(list)?;
            self.args.truncate(base);
            return Ok(answer);
        }
        if !self.plots[number].ready {
            let mut settings = Vec::with_capacity(plot.settings.len());
            for (name, ex) in &plot.settings {
                settings.push((*name, self.eval(ex)?));
            }
            self.plots[number] =
                PlotData::new(settings, plot.numbers, plot.colors, self.market.time.len());
        }
        let base = self.push(list)?;
        let at = self.market.at;
        let data = &mut self.plots[number];
        for (i, value) in self.args[base..].iter().enumerate() {
            if i < plot.numbers {
                data.numbers[i][at] = match value {
                    Value::Bool(false) => f64::NAN,
                    value => value.num(),
                };
            } else {
                data.colors[i - plot.numbers][at] = value.color();
            }
        }
        self.args.truncate(base);
        Ok(answer)
    }

    // --- Other timeframes -----------------------------------------------------------------------

    fn security(&mut self, r: &'p Request) -> Run<Value> {
        let at = self.market.at;
        let nothing = || {
            r.width
                .map_or(Value::Na, |n| Value::Tuple(vec![Value::Na; n].into()))
        };
        // On a larger timeframe this is the moment to note what the request gives there.
        let here = match &self.capture {
            Some(_) => Some(self.eval(&r.value)?),
            None => None,
        };
        if let (Some(value), Some(capture)) = (&here, &mut self.capture) {
            capture[r.number][at] = value.clone();
        }
        let (symbol, name) = (self.eval(&r.symbol)?.str(), self.eval(&r.timeframe)?.str());
        let (symbol, heikin) = symbol
            .strip_prefix("heikinashi:")
            .map_or((&*symbol, false), |rest| (rest, true));
        if !self.is_own(symbol) {
            if self.truth(&r.lenient)? {
                return Ok(nothing());
            }
            return Err(fault(format!(
                "Only the chart's own market can be read here, not {symbol}. Use syminfo.tickerid"
            )));
        }
        let frame = self.frame_named(&name).map_err(fault)?;
        if frame.seconds() < self.frame.seconds() && self.capture.is_none() && at == 0 {
            let text = format!(
                "{name} is smaller than the chart's timeframe, so request.security() uses the chart's bars"
            );
            self.say("warning", text);
        }
        if frame.seconds() <= self.frame.seconds() && !heikin {
            return match here {
                Some(value) => Ok(value),
                None => self.eval(&r.value),
            };
        }
        let on = |value: Value| value.truth() || value.str().ends_with("_on");
        let (gaps, ahead) = (on(self.eval(&r.gaps)?), on(self.eval(&r.lookahead)?));
        let capture = self.captured(frame, heikin)?;
        let opened = self.market.time[at];
        let Some(bar) = capture
            .open
            .partition_point(|open| *open <= opened)
            .checked_sub(1)
        else {
            return Ok(nothing());
        };
        let value = |bar: usize| capture.values[r.number][bar].clone();
        let first = at == 0 || self.market.time[at - 1] < capture.open[bar];
        // The bar that ends the larger one: it closes with it, or the next one is past it.
        let next = self
            .market
            .time
            .get(at + 1)
            .copied()
            .unwrap_or(self.market.time_close[at]);
        let last = next >= capture.close[bar];
        Ok(if ahead {
            if gaps && !first {
                nothing()
            } else {
                value(bar)
            }
        } else if last || self.is_open() {
            value(bar)
        } else if gaps || bar == 0 {
            nothing()
        } else {
            value(bar - 1)
        })
    }

    /// Whether a market a request names is the chart's.
    fn is_own(&self, symbol: &str) -> bool {
        let own = &self.options.symbol;
        symbol.is_empty()
            || symbol.eq_ignore_ascii_case(own)
            || symbol.split_once(':').is_some_and(|(venue, name)| {
                venue.eq_ignore_ascii_case(&self.options.venue) && name.eq_ignore_ascii_case(own)
            })
    }

    /// Runs the script over the bars of a larger timeframe, once, and keeps what its requests give.
    fn captured(&mut self, frame: Timeframe, heikin: bool) -> Run<Rc<Capture>> {
        let key = (frame.seconds(), heikin);
        if let Some(capture) = self.shared.captures.get(&key) {
            return Ok(capture.clone());
        }
        let market = larger(&self.chart, frame, &self.zone, heikin);
        let (open, close) = (market.time.clone(), market.time_close.clone());
        self.burn(open.len()).map_err(fault)?;
        let empty = vec![vec![Value::Na; open.len()]; self.program.requests];
        let mut vm = Vm::new(
            self.program,
            self.options,
            self.chart.clone(),
            market,
            self.chart_frame,
            Some(empty),
            std::mem::take(&mut self.shared),
        );
        vm.frame = frame;
        vm.zone = self.zone.clone();
        vm.tick = self.tick;
        let done = vm.all_bars();
        let values = vm.capture.take().unwrap_or_default();
        self.shared = std::mem::take(&mut vm.shared);
        done?;
        self.refuel();
        let capture = Rc::new(Capture {
            open,
            close,
            values,
        });
        self.shared.captures.insert(key, capture.clone());
        Ok(capture)
    }

    // --- What the library asks ------------------------------------------------------------------

    /// What the run was told.
    pub fn options(&self) -> &'p RunOptions {
        self.options
    }

    /// Smallest price step.
    pub fn mintick(&self) -> f64 {
        self.tick
    }

    /// The timeframe of the bars.
    pub fn timeframe(&self) -> Timeframe {
        self.frame
    }

    /// The timeframe of the bars, as scripts read it.
    pub fn period(&self) -> String {
        self.frame.text(self.program.version)
    }

    /// The chart's timeframe, as scripts read it.
    pub fn main_period(&self) -> String {
        self.chart_frame.text(self.program.version)
    }

    /// Whether the timeframe counts in this unit.
    pub fn is_unit(&self, unit: Unit) -> bool {
        self.frame.unit == unit
    }

    /// Whether this is the newest bar.
    pub fn is_last(&self) -> bool {
        self.market.at + 1 == self.market.time.len()
    }

    /// Whether the bar is still trading.
    pub fn is_open(&self) -> bool {
        self.is_last()
            && self
                .options
                .now
                .is_some_and(|now| now < self.market.time_close[self.market.at])
    }

    /// Whether this is the newest bar that has closed.
    pub fn is_last_closed(&self) -> bool {
        let n = self.market.time.len();
        let trading = n > 0
            && self
                .options
                .now
                .is_some_and(|now| now < self.market.time_close[n - 1]);
        self.market.at + 1 + usize::from(trading) == n
    }

    /// The clock.
    pub fn now(&self) -> i64 {
        self.options
            .now
            .or(self.market.time_close.last().copied())
            .unwrap_or(0)
    }

    /// Midnight of the bar's day.
    pub fn trading_day(&mut self) -> Value {
        let day = Timeframe {
            count: 1,
            unit: Unit::Day,
        };
        Value::Num(day.bar(self.market.time[self.market.at], &self.zone).0 as f64)
    }

    /// A part of the bar's date in the market's time zone.
    pub fn date(&mut self, part: fn(&Moment) -> i64) -> Value {
        Value::Num(part(&self.zone.at(self.market.time[self.market.at])) as f64)
    }

    /// Name of the market, with its venue when `full`.
    pub fn symbol(&self, full: bool) -> Value {
        let RunOptions { symbol, venue, .. } = self.options;
        Value::text(if full && !venue.is_empty() {
            format!("{}:{symbol}", venue.to_uppercase())
        } else {
            symbol.clone()
        })
    }

    /// Kind of market.
    pub fn kind(&self) -> Value {
        Value::text(
            match self.options.asset_class.to_ascii_uppercase().as_str() {
                "EQUITY" => "stock",
                "FX" => "forex",
                "FUTURES" => "futures",
                "OPTIONS" => "option",
                _ => "crypto",
            },
        )
    }

    /// What prices are quoted in (`quote`), or what is traded.
    pub fn currencies(&self, quote: bool) -> Value {
        const QUOTES: [&str; 16] = [
            "USDT", "USDC", "FDUSD", "TUSD", "BUSD", "USD", "EUR", "GBP", "JPY", "TRY", "BRL",
            "BTC", "ETH", "BNB", "CHF", "AUD",
        ];
        let symbol = self.options.symbol.to_uppercase();
        let (base, currency) = match symbol.split_once(['-', '/', '_']) {
            Some((base, currency)) => (base.to_owned(), currency.to_owned()),
            None => match QUOTES
                .iter()
                .find(|q| symbol.len() > q.len() && symbol.ends_with(**q))
            {
                Some(q) if matches!(&*self.kind().str(), "crypto" | "forex") => {
                    (symbol[..symbol.len() - q.len()].to_owned(), (*q).to_owned())
                }
                _ => (symbol, "USD".to_owned()),
            },
        };
        Value::text(if quote { currency } else { base })
    }

    /// The drawings of a kind as an array.
    pub fn all(&mut self, kind: Kind) -> Value {
        let items = self.heap.shown(kind).map(Value::Ref).collect();
        self.heap.add(Object::Array(items)).unwrap_or_default()
    }

    /// Writes a line in the console.
    fn say(&mut self, level: &'static str, text: String) {
        if self.capture.is_some() {
            return;
        }
        if self.messages.len() == MAX_MESSAGES {
            self.messages.pop_front();
        }
        self.messages.push_back(Message {
            bar: self.market.at,
            level,
            text,
        });
    }

    /// A time zone by name; the market's when it is empty.
    fn zone_named(&mut self, name: &Value) -> Result<Zone, String> {
        let name = name.str();
        if name.is_empty() {
            return Ok(self.zone.clone());
        }
        if let Some(zone) = self.shared.zones.get(&name) {
            return Ok(zone.clone());
        }
        let zone = Zone::parse(&name).ok_or_else(|| {
            format!(
                "There is no time zone called {name}: write a name such as Europe/London, or UTC-5"
            )
        })?;
        self.shared.zones.insert(name, zone.clone());
        Ok(zone)
    }

    /// A timeframe by name; the chart's when it is empty.
    fn frame_named(&mut self, name: &Rc<str>) -> Result<Timeframe, String> {
        if name.is_empty() {
            return Ok(self.chart_frame);
        }
        if let Some(frame) = self.shared.frames.get(name) {
            return Ok(*frame);
        }
        let frame = Timeframe::parse(name).ok_or_else(|| {
            format!("{name} is not a timeframe: write minutes such as 60, or 1D, 1W or 1M")
        })?;
        self.shared.frames.insert(name.clone(), frame);
        Ok(frame)
    }
}

/// Whether a structure at the end of a loop's body can leave the loop.
fn leaves(ex: &Ex) -> bool {
    fn body(b: &Body) -> bool {
        b.run.iter().any(|st| match st {
            St::Break | St::Continue => true,
            St::Do(ex) => leaves(ex),
            _ => false,
        }) || b.value.as_ref().is_some_and(leaves)
    }
    match ex {
        Ex::If(_, then, other) => body(then) || other.as_deref().is_some_and(body),
        Ex::Switch(_, cases, default) => {
            cases.iter().any(|(_, b)| body(b)) || default.as_deref().is_some_and(body)
        }
        Ex::Block(b) => body(b),
        _ => false,
    }
}

/// Bars of a larger timeframe made from smaller ones.
fn larger(bars: &Market, frame: Timeframe, zone: &Zone, heikin: bool) -> Market {
    let mut out = Market::default();
    for i in 0..bars.time.len() {
        if out
            .time_close
            .last()
            .is_none_or(|close| bars.time[i] >= *close)
        {
            let (open, close) = frame.bar(bars.time[i], zone);
            out.time.push(open);
            out.time_close.push(close);
            out.open.push(bars.open[i]);
            out.high.push(bars.high[i]);
            out.low.push(bars.low[i]);
            out.close.push(bars.close[i]);
            out.volume.push(bars.volume[i]);
        } else {
            let last = out.time.len() - 1;
            out.high[last] = out.high[last].max(bars.high[i]);
            out.low[last] = out.low[last].min(bars.low[i]);
            out.close[last] = bars.close[i];
            out.volume[last] += bars.volume[i];
        }
    }
    if heikin {
        for i in 0..out.time.len() {
            let close = (out.open[i] + out.high[i] + out.low[i] + out.close[i]) / 4.0;
            let open = if i == 0 {
                f64::midpoint(out.open[0], out.close[0])
            } else {
                f64::midpoint(out.open[i - 1], out.close[i - 1])
            };
            // `out.close[i - 1]` is the smoothed one already.
            out.high[i] = out.high[i].max(open).max(close);
            out.low[i] = out.low[i].min(open).min(close);
            (out.open[i], out.close[i]) = (open, close);
        }
    }
    out
}

/// What a setting is worth: what the user chose when it fits, or the default.
fn setting(input: &Input, chosen: Option<&Json>) -> Setting {
    let fits = |value: &Json| {
        let listed = input.options.is_empty()
            || input.options.iter().any(|choice| {
                choice.value == *value
                    || choice
                        .value
                        .as_f64()
                        .is_some_and(|x| value.as_f64() == Some(x))
            });
        let right = match input.kind {
            InputKind::Int | InputKind::Float | InputKind::Price | InputKind::Time => {
                value.is_number()
            }
            InputKind::Bool => value.is_boolean(),
            InputKind::Color => value.as_str().is_some_and(|text| color(text).is_some()),
            InputKind::Source => value
                .as_str()
                .is_some_and(|name| Field::SOURCES.iter().any(|(n, _)| *n == name)),
            _ => value.is_string(),
        };
        listed && right
    };
    let json = chosen.filter(|value| fits(value)).unwrap_or(&input.default);
    let text = json.as_str().unwrap_or_default();
    let limited = |x: f64| {
        x.max(input.min.unwrap_or(f64::NEG_INFINITY))
            .min(input.max.unwrap_or(f64::INFINITY))
    };
    Setting::Value(match input.kind {
        InputKind::Source => {
            let field = Field::SOURCES
                .iter()
                .find(|(name, _)| *name == text)
                .map_or(Field::Close, |(_, field)| *field);
            return Setting::Source(field);
        }
        InputKind::Int | InputKind::Time => {
            Value::Num(json.as_f64().map_or(f64::NAN, |x| libm::round(limited(x))))
        }
        InputKind::Float | InputKind::Price => Value::Num(json.as_f64().map_or(f64::NAN, limited)),
        InputKind::Bool => Value::Bool(json.as_bool().unwrap_or(false)),
        InputKind::Color => color(text).map_or(Value::Na, Value::Color),
        InputKind::Enum => Value::Num(
            input
                .members
                .iter()
                .position(|name| name == text)
                .map_or(f64::NAN, |i| i as f64),
        ),
        _ => json.as_str().map_or(Value::Na, Value::text),
    })
}

/// `#RRGGBB` or `#RRGGBBAA`
fn color(text: &str) -> Option<u32> {
    let digits = text.strip_prefix('#')?;
    let value = u32::from_str_radix(digits, 16).ok()?;
    match digits.len() {
        6 => Some(value << 8 | 0xff),
        8 => Some(value),
        _ => None,
    }
}

// --- Functions of the library that need the runtime ---------------------------------------------

type Answer = Result<Value, String>;

/// Milliseconds since 1970 from a script's number.
fn millis(x: f64) -> i64 {
    // Times are far inside i64; the cast saturates.
    #[allow(clippy::cast_possible_truncation)]
    let ms = x as i64;
    ms
}

/// A value as text, objects included.
fn text_of(vm: &Vm<'_>, value: &Value) -> String {
    match collections::array(vm, value) {
        Ok(items) => format!(
            "[{}]",
            items
                .iter()
                .map(strings::plain)
                .collect::<Vec<_>>()
                .join(", ")
        ),
        Err(_) => strings::plain(value),
    }
}

/// `str.tostring(value, format)`
pub fn to_string(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let format = if args[1].is_na() {
        None
    } else {
        Some(args[1].str())
    };
    Ok(match &args[0] {
        Value::Num(x) => Value::text(strings::number(*x, format.as_deref(), vm.tick)),
        Value::Str(text) => Value::Str(text.clone()),
        value => Value::text(text_of(vm, value)),
    })
}

/// `str.format(pattern, …)`
pub fn format(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    strings::format(&args[0].str(), &args[1..], |value| text_of(vm, value)).map(Value::text)
}

/// `str.format_time(time, format, timezone)`
pub fn format_time(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    if args[0].is_na() {
        return Ok(Value::text("NaN"));
    }
    let moment = vm.zone_named(&args[2])?.at(millis(args[0].num()));
    Ok(Value::text(write_date(&moment, &args[1].str())))
}

/// `log.*`
pub fn log(vm: &mut Vm<'_>, args: &[Value], level: &'static str) -> Answer {
    let text = if args.len() > 1 {
        format(vm, args)?.str().to_string()
    } else {
        args[0].str().to_string()
    };
    vm.say(level, text);
    Ok(Value::Na)
}

/// `alert(message, freq)`
pub fn alert(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    vm.say("alert", args[0].str().to_string());
    Ok(Value::Na)
}

/// `time(timeframe, session, timezone, bars_back)`, or the close when `close`.
pub fn bar_time(vm: &mut Vm<'_>, args: &[Value], close: bool) -> Answer {
    let frame = vm.frame_named(&args[0].str())?;
    let back = if args[3].is_na() { 0.0 } else { args[3].num() };
    let at = vm.market.at as f64 - back;
    let last = vm.market.time.len() - 1;
    if at < 0.0 {
        return Ok(Value::Num(f64::NAN));
    }
    // Between 0 and the last bar.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let bar = at.min(last as f64) as usize;
    // Bars that have not come yet are expected one after the other.
    let ahead = (at - last as f64).max(0.0) * vm.frame.seconds() as f64 * 1000.0;
    let ts = vm.market.time[bar] + millis(ahead);
    let session = args[1].str();
    if !session.is_empty() && vm.frame.seconds() < 86_400 {
        let zone = vm.zone_named(&args[2])?;
        if !vm.shared.sessions.contains_key(&session) {
            let read = Session::parse(&session).ok_or_else(|| {
                format!("{session} is not a session: write times of day such as 0930-1600")
            })?;
            vm.shared.sessions.insert(session.clone(), read);
        }
        if !vm.shared.sessions[&session].holds(&zone.at(ts)) {
            return Ok(Value::Num(f64::NAN));
        }
    }
    if frame == vm.frame {
        return Ok(Value::Num(if close {
            frame.bar(ts, &vm.zone).1 as f64
        } else {
            ts as f64
        }));
    }
    let (from, to) = frame.bar(ts, &vm.zone);
    Ok(Value::Num(if close { to } else { from } as f64))
}

/// `timestamp(timezone, year, month, day, hour, minute, second)`
pub fn timestamp(vm: &mut Vm<'_>, zone: Option<&str>, parts: &[Value]) -> Answer {
    if parts.iter().any(Value::is_na) {
        return Ok(Value::Num(f64::NAN));
    }
    let zone = vm.zone_named(&zone.map_or(Value::Na, Value::text))?;
    let parts = [0, 1, 2, 3, 4, 5].map(|i| millis(parts[i].num()));
    Ok(Value::Num(zone.time(parts) as f64))
}

/// A part of a date: `hour(time, timezone)`.
pub fn moment(vm: &mut Vm<'_>, args: &[Value], part: fn(&Moment) -> i64) -> Answer {
    if args[0].is_na() {
        return Ok(Value::Num(f64::NAN));
    }
    let zone = vm.zone_named(&args[1])?;
    Ok(Value::Num(part(&zone.at(millis(args[0].num()))) as f64))
}

/// `timeframe.in_seconds(timeframe)`
pub fn in_seconds(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let name = args[0].str();
    let frame = if name.is_empty() {
        vm.frame
    } else {
        vm.frame_named(&name)?
    };
    Ok(Value::Num(frame.seconds() as f64))
}

/// `timeframe.from_seconds(seconds)`
pub fn from_seconds(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let seconds = args[0].num();
    if seconds.is_nan() {
        return Ok(Value::Na);
    }
    Ok(Value::text(
        Timeframe::of_seconds(millis(seconds)).text(vm.program.version),
    ))
}

/// `timeframe.change(timeframe)`
pub fn timeframe_change(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let frame = vm.frame_named(&args[0].str())?;
    let opened = |i: usize| frame.bar(vm.market.time[i], &vm.zone).0;
    let at = vm.market.at;
    Ok(Value::Bool(at > 0 && opened(at) != opened(at - 1)))
}

/// `chart.point.new(time, index, price)`
pub fn point(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    vm.heap.add(Object::Record(args.to_vec()))
}

/// `chart.point.now(price)`
pub fn point_now(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let at = vm.market.at;
    let price = if args[0].is_na() {
        vm.market.close[at]
    } else {
        args[0].num()
    };
    let fields = [vm.market.time[at] as f64, at as f64, price];
    vm.heap.add(Object::Record(fields.map(Value::Num).to_vec()))
}
