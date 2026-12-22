//! What the compiler makes of a script and the runtime runs: a tree of expressions and
//! statements whose names are resolved to numbered slots.

use std::collections::BTreeMap;
use std::rc::Rc;

use serde::Serialize;
use serde_json::Value as Json;

use super::Span;
use super::ast::BinOp;
use super::drawings::Kind;
use super::library::{HostFn, InputKind, PureFn, Read};
use super::ta::SiteFn;
use super::types::Enumeration;
use super::value::Value;

/// A column of the bars.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Field {
    /// Open.
    Open,
    /// High.
    High,
    /// Low.
    Low,
    /// Close.
    Close,
    /// Volume.
    Volume,
    /// `(high + low) / 2`
    Hl2,
    /// `(high + low + close) / 3`
    Hlc3,
    /// `(open + high + low + close) / 4`
    Ohlc4,
    /// `(high + low + close + close) / 4`
    Hlcc4,
    /// Number of the bar.
    Index,
    /// When it opens.
    Time,
    /// When it closes.
    TimeClose,
}

impl Field {
    /// The prices `input.source` offers, by name.
    pub const SOURCES: [(&'static str, Self); 9] = [
        ("open", Self::Open),
        ("high", Self::High),
        ("low", Self::Low),
        ("close", Self::Close),
        ("hl2", Self::Hl2),
        ("hlc3", Self::Hlc3),
        ("ohlc4", Self::Ohlc4),
        ("hlcc4", Self::Hlcc4),
        ("volume", Self::Volume),
    ];
}

/// An expression.
#[derive(Clone)]
pub enum Ex {
    /// A fixed value.
    Const(Value),
    /// A column of the bar.
    Bar(Field),
    /// A column of an earlier bar.
    BarBack(Field, Box<Ex>),
    /// A variable.
    Slot(usize),
    /// A variable as an earlier bar left it.
    SlotBack(usize, Box<Ex>),
    /// Works out a value on every bar, keeps it in a slot, and gives what an earlier bar left there.
    Past(usize, Box<Ex>, Box<Ex>),
    /// A setting.
    Input(usize),
    /// A variable of the library.
    Read(Read, usize),
    /// `-x`
    Neg(Box<Ex>),
    /// `not x`
    Not(Box<Ex>),
    /// Arithmetic and order of numbers.
    Math(BinOp, Box<Ex>, Box<Ex>),
    /// A division of whole numbers whose fraction is dropped.
    Quotient(Box<Ex>, Box<Ex>),
    /// Texts one after the other.
    Concat(Box<Ex>, Box<Ex>),
    /// `==`, or `!=` when the flag is set.
    Same(Box<Ex>, Box<Ex>, bool),
    /// `and`, which leaves the second out when the first decides.
    And(Box<Ex>, Box<Ex>),
    /// `or`, likewise.
    Or(Box<Ex>, Box<Ex>),
    /// `and` (or `or`, when the flag is set) that always works out both.
    Both(Box<Ex>, Box<Ex>, bool),
    /// `x` as a truth value.
    Truth(Box<Ex>),
    /// A number without its fraction.
    Whole(Box<Ex>),
    /// `nz(x, y)`
    Nz(Box<Ex>, Box<Ex>),
    /// The title of an enumeration's member.
    Title(Rc<Enumeration>, Box<Ex>),
    /// `a ? b : c`
    Choose(Box<Ex>, Box<Ex>, Box<Ex>),
    /// Several values.
    Tuple(Vec<Ex>),
    /// A call that depends on its arguments only.
    Pure(PureFn, Vec<Ex>),
    /// A call that remembers earlier bars.
    Site(SiteFn, usize, Vec<Ex>),
    /// A call that needs the runtime.
    Host(HostFn, Vec<Ex>),
    /// Makes a drawing.
    Make(Kind, Vec<Ex>),
    /// Sets fields of a drawing.
    Set(Kind, &'static [u8], Vec<Ex>),
    /// Reads a field of a drawing.
    Get(Kind, u8, Box<Ex>),
    /// Makes an object of a type of the script.
    Record(Vec<Ex>),
    /// A field of an object.
    Field(Box<Ex>, usize),
    /// One value of a request, by its number.
    Security(Box<Request>),
    /// Hands the bar's values to a plot.
    Plot(usize, Vec<Ex>),
    /// Says whether an alert condition holds.
    Alert(usize, Box<Ex>),
    /// Statements with a value of their own names.
    Block(Box<Body>),
    /// `if`
    If(Box<Ex>, Box<Body>, Option<Box<Body>>),
    /// `switch` on a value.
    Switch(Box<Ex>, Vec<(Ex, Body)>, Option<Box<Body>>),
    /// `for`
    For(Box<Count>),
    /// `for … in`
    Each(Box<Each>),
    /// `while`
    While(Box<Ex>, Box<Body>),
    /// The place in the script to name when something inside fails.
    At(Span, Box<Ex>),
}

impl std::fmt::Debug for Ex {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Const(value) => write!(f, "{value:?}"),
            Self::Slot(slot) => write!(f, "slot {slot}"),
            _ => f.write_str("…"),
        }
    }
}

/// `request.security`
#[derive(Debug, Clone)]
pub struct Request {
    /// Which one, in the order of the script.
    pub number: usize,
    /// The market.
    pub symbol: Ex,
    /// The timeframe.
    pub timeframe: Ex,
    /// What to work out there.
    pub value: Ex,
    /// `barmerge.gaps_on` or not, as a truth value or the constant's text.
    pub gaps: Ex,
    /// `barmerge.lookahead_on` or not.
    pub lookahead: Ex,
    /// Give `na` for a market that is not there.
    pub lenient: Ex,
    /// Values in the answer when it is a tuple.
    pub width: Option<usize>,
}

/// `for counter = from to end by step`
#[derive(Debug, Clone)]
pub struct Count {
    /// The counter.
    pub slot: usize,
    /// First value.
    pub from: Ex,
    /// Last value.
    pub to: Ex,
    /// Step.
    pub by: Option<Ex>,
    /// What to repeat.
    pub body: Body,
}

/// `for [index, item] in collection`
#[derive(Debug, Clone)]
pub struct Each {
    /// The index or key.
    pub index: Option<usize>,
    /// The element or value.
    pub item: usize,
    /// The collection.
    pub of: Ex,
    /// What to repeat.
    pub body: Body,
}

/// A statement.
#[derive(Debug, Clone)]
pub enum St {
    /// Gives a variable its value.
    Set(usize, Ex),
    /// Gives a `var` variable its value, the first time.
    Init(usize, Ex),
    /// Gives several variables theirs.
    Unpack(Vec<Option<usize>>, Ex),
    /// Gives a field of an object its value.
    SetField(Ex, usize, Ex),
    /// Runs an expression for what it does.
    Do(Ex),
    /// Leaves the loop.
    Break,
    /// Goes on with the next turn of the loop.
    Continue,
}

/// Statements, and the value they end with.
#[derive(Debug, Clone, Default)]
pub struct Body {
    /// What to run.
    pub run: Vec<St>,
    /// What it gives.
    pub value: Option<Ex>,
}

/// How the history of a variable is kept.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum History {
    /// Nobody asks for it.
    #[default]
    None,
    /// Numbers.
    Numbers,
    /// Truth values.
    Truths,
    /// Anything else.
    Values,
}

/// A setting of the script.
#[derive(Debug, Clone, Serialize)]
pub struct Input {
    /// Its name in the script, which saved settings use.
    pub id: String,
    /// What it asks for.
    pub kind: InputKind,
    /// Its label.
    pub title: String,
    /// The value it starts with.
    pub default: Json,
    /// Smallest value.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    /// Largest value.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    /// Step of the arrows.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step: Option<f64>,
    /// The values to choose from, with their labels.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<Choice>,
    /// The heading it stands under.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub group: String,
    /// Inputs with the same word here share a line.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub inline: String,
    /// What the question mark next to it says.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub tooltip: String,
    /// Names of the members of its enumeration, in order.
    #[serde(skip)]
    pub members: Vec<String>,
}

/// A value to choose, with its label.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Choice {
    /// The value.
    pub value: Json,
    /// What the list shows.
    pub label: String,
}

/// What a plot draws.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PlotKind {
    /// `plot`: a value, a colour.
    Line,
    /// `plotshape`: a condition or price, a colour, a text colour.
    Shape,
    /// `plotchar`: likewise.
    Char,
    /// `plotarrow`: a value, two colours.
    Arrow,
    /// `plotcandle`: four prices; colours of the body, the wick and the border.
    Candle,
    /// `plotbar`: four prices, a colour.
    Bar,
    /// `hline`: nothing per bar.
    Hline,
    /// `fill`: a colour, or two values and two colours of a gradient.
    Fill,
    /// `bgcolor`: a colour.
    Background,
    /// `barcolor`: a colour.
    BarColor,
}

/// A plot, or anything else drawn bar by bar.
#[derive(Debug, Clone)]
pub struct Plot {
    /// What it draws.
    pub kind: PlotKind,
    /// Its title when it is fixed.
    pub title: String,
    /// How many numbers each bar gives; colours come after them.
    pub numbers: usize,
    /// How many colours each bar gives.
    pub colors: usize,
    /// Arguments that are the same on every bar, worked out when it first runs.
    pub settings: Vec<(&'static str, Ex)>,
}

/// A condition to set an alert on.
#[derive(Debug, Clone)]
pub struct Alert {
    /// Its title.
    pub title: String,
    /// What the alert says, with `{{placeholders}}`.
    pub message: String,
}

/// Most drawings of a kind to keep, the oldest go first.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// Lines.
    pub lines: usize,
    /// Labels.
    pub labels: usize,
    /// Boxes.
    pub boxes: usize,
    /// Polylines.
    pub polylines: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            lines: 50,
            labels: 50,
            boxes: 50,
            polylines: 50,
        }
    }
}

/// A script ready to run.
#[derive(Debug, Default)]
pub struct Program {
    /// Language version.
    pub version: u32,
    /// Its name.
    pub title: String,
    /// The name on the chart.
    pub short_title: String,
    /// Drawn over the price.
    pub overlay: bool,
    /// Drawn over the price, but in front of the bars.
    pub in_front: bool,
    /// How its values are written.
    pub format: Option<String>,
    /// Decimals of its values.
    pub precision: Option<u32>,
    /// Most drawings.
    pub limits: Limits,
    /// Its settings.
    pub inputs: Vec<Input>,
    /// Which settings can be changed, for those that say so.
    pub active: BTreeMap<usize, Ex>,
    /// Its plots.
    pub plots: Vec<Plot>,
    /// Its alert conditions.
    pub alerts: Vec<Alert>,
    /// Time zones it names.
    pub zones: Vec<String>,
    /// How many requests it has.
    pub requests: usize,
    /// How many calls remember earlier bars.
    pub sites: usize,
    /// Its variables.
    pub slots: Vec<History>,
    /// What runs on every bar.
    pub body: Body,
}
