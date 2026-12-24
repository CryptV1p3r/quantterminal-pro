//! Every function, variable and constant a script can use: names, signatures, what they do and
//! the code behind them. The compiler, the editor's help and the suggestions read this one table.

use std::collections::HashMap;
use std::sync::OnceLock;

use super::calendar::read_date;
use super::drawings::{self, Kind};
use super::program::Field;
use super::ta::{self, SiteFn};
use super::value::{Value, channel, with_transparency};
use super::vm::Vm;
use super::{collections, vm};

/// A function that depends on its arguments only. Worked out while compiling when they are
/// constants.
pub type PureFn = fn(&[Value]) -> Result<Value, String>;
/// A function that needs the runtime.
pub type HostFn = for<'p> fn(&mut Vm<'p>, &[Value]) -> Result<Value, String>;

/// Calls the compiler handles itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Special {
    /// `indicator`
    Indicator,
    /// `strategy` and `library`, which are refused.
    Refused,
    /// `input` and `input.*`
    Input(InputKind),
    /// `plot`
    Plot,
    /// `plotshape`
    Shape,
    /// `plotchar`
    Char,
    /// `plotarrow`
    Arrow,
    /// `plotcandle` and `plotbar`
    Candle,
    /// `hline`
    Hline,
    /// `fill`
    Fill,
    /// `bgcolor`
    Background,
    /// `barcolor`
    BarColor,
    /// `alertcondition`
    Alert,
    /// `request.security`
    Security,
    /// `array.new<T>`
    NewArray,
    /// `map.new<K, V>`
    NewMap,
    /// `nz`
    Nz,
    /// `int(x)` and the other casts
    Cast(&'static str),
}

/// What an input asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InputKind {
    /// Taken from the default's type.
    Any,
    /// A whole number.
    Int,
    /// A number.
    Float,
    /// On or off.
    Bool,
    /// A colour.
    Color,
    /// Text.
    String,
    /// Text of several lines.
    TextArea,
    /// A timeframe.
    Timeframe,
    /// A session.
    Session,
    /// A price of the bar.
    Source,
    /// A point in time.
    Time,
    /// A price.
    Price,
    /// A market.
    Symbol,
    /// A member of an enumeration.
    Enum,
}

/// The code behind a function.
#[derive(Clone, Copy)]
pub enum Run {
    /// Arguments in, value out.
    Pure(PureFn),
    /// Remembers earlier bars.
    Site(SiteFn),
    /// Needs the runtime.
    Host(HostFn),
    /// Makes a drawing whose fields are the arguments.
    Make(Kind),
    /// Sets fields of a drawing, in order, to the arguments after the first.
    Set(Kind, &'static [u8]),
    /// Reads a field of a drawing.
    Get(Kind, u8),
    /// Handled by the compiler.
    Special(Special),
}

/// A function of the library.
pub struct Function {
    /// Full name.
    pub name: &'static str,
    /// Its parameters, as `name: type = default, …`.
    pub params: &'static str,
    /// What it gives.
    pub returns: &'static str,
    /// The code behind it.
    pub run: Run,
    /// What it does. Empty for overloads and self-explanatory setters.
    pub doc: &'static str,
}

/// How a variable gets its value.
#[derive(Debug, Clone, Copy)]
pub enum Read {
    /// A column of the bars.
    Bar(Field),
    /// Remembers earlier bars.
    Site(SiteFn),
    /// Asks the runtime.
    Host(for<'p> fn(&mut Vm<'p>) -> Value),
}

/// A variable of the library.
pub struct Variable {
    /// Full name.
    pub name: &'static str,
    /// Its type.
    pub ty: &'static str,
    /// Where the value comes from.
    pub read: Read,
    /// What it is.
    pub doc: &'static str,
}

/// The value of a constant.
#[derive(Debug, Clone, Copy)]
pub enum Fixed {
    /// Text the chart understands.
    Str(&'static str),
    /// A number.
    Num(f64),
    /// A whole number.
    Int(i32),
    /// `0xRRGGBBAA`
    Color(u32),
}

/// A constant of the library.
pub struct Constant {
    /// Full name.
    pub name: &'static str,
    /// Its value.
    pub value: Fixed,
}

const fn f(
    name: &'static str,
    params: &'static str,
    returns: &'static str,
    run: Run,
    doc: &'static str,
) -> Function {
    Function {
        name,
        params,
        returns,
        run,
        doc,
    }
}

const fn v(name: &'static str, ty: &'static str, read: Read, doc: &'static str) -> Variable {
    Variable {
        name,
        ty,
        read,
        doc,
    }
}

const fn c(name: &'static str, value: Fixed) -> Constant {
    Constant { name, value }
}

fn num(x: f64) -> Result<Value, String> {
    Ok(Value::Num(x))
}

/// The nearest whole number, halves up.
fn rounded(x: f64) -> f64 {
    libm::floor(x + 0.5)
}

fn round_to(x: f64, precision: f64) -> f64 {
    let scale = libm::pow(10.0, precision);
    rounded(x * scale) / scale
}

/// The numbers of a call that are not `na`, folded; `na` when any of them is.
fn fold(args: &[Value], join: fn(f64, f64) -> f64) -> Result<Value, String> {
    let mut all = args.iter().map(Value::num);
    let first = all.next().unwrap_or(f64::NAN);
    num(all.fold(first, |a, b| {
        if a.is_nan() || b.is_nan() {
            f64::NAN
        } else {
            join(a, b)
        }
    }))
}

fn part(rgba: u32, shift: u32) -> f64 {
    f64::from(rgba >> shift & 0xff)
}

fn transparency(rgba: u32) -> f64 {
    libm::round(100.0 - part(rgba, 0) / 2.55)
}

/// A colour with a transparency of its own; one that has some already keeps it.
pub fn see_through(args: &[Value]) -> Result<Value, String> {
    Ok(match &args[0] {
        Value::Color(rgba) if rgba & 0xff == 0xff => {
            Value::Color(with_transparency(*rgba, args[1].num()))
        }
        other => other.clone(),
    })
}

fn gradient(args: &[Value]) -> Result<Value, String> {
    let (x, bottom, top) = (args[0].num(), args[1].num(), args[2].num());
    if args[..3].iter().any(Value::is_na) || args[3].is_na() || args[4].is_na() {
        return Ok(Value::Na);
    }
    let share = if top == bottom {
        1.0
    } else {
        ((x - bottom) / (top - bottom)).clamp(0.0, 1.0)
    };
    let (from, to) = (args[3].color(), args[4].color());
    let mix = |shift: u32| {
        channel(part(from, shift) + (part(to, shift) - part(from, shift)) * share) << shift
    };
    Ok(Value::Color(mix(24) | mix(16) | mix(8) | mix(0)))
}

fn text_position(args: &[Value]) -> Result<Value, String> {
    let (text, wanted) = (args[0].str(), args[1].str());
    num(text
        .find(&*wanted)
        .map_or(f64::NAN, |byte| text[..byte].chars().count() as f64))
}

fn substring(args: &[Value]) -> Result<Value, String> {
    let text = args[0].str();
    let count = text.chars().count() as f64;
    let from = args[1].num();
    let to = if args[2].is_na() {
        count
    } else {
        args[2].num().min(count)
    };
    if !(from >= 0.0 && to >= from) {
        return Err(format!("There is no part of the text from {from} to {to}"));
    }
    // Checked against the length above.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let (from, to) = (from as usize, to as usize);
    Ok(Value::text(
        text.chars().skip(from).take(to - from).collect::<String>(),
    ))
}

fn replace_nth(args: &[Value]) -> Result<Value, String> {
    let (text, target, with) = (args[0].str(), args[1].str(), args[2].str());
    // Saturates; a negative count means the first.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let nth = args[3].num() as usize;
    Ok(match text.match_indices(&*target).nth(nth) {
        Some((at, found)) => Value::text(format!(
            "{}{with}{}",
            &text[..at],
            &text[at + found.len()..]
        )),
        None => Value::Str(text),
    })
}

fn repeated(args: &[Value]) -> Result<Value, String> {
    let (text, times, between) = (args[0].str(), args[1].num().max(0.0), args[2].str());
    if times * (text.len() + between.len()) as f64 > 40_960.0 {
        return Err("The text would be longer than 40,960 characters".into());
    }
    // At most 40,960 as checked, except for an empty text.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let times = (times as usize).min(40_960);
    Ok(Value::text(vec![&*text; times].join(&between)))
}

fn from_date(args: &[Value]) -> Result<Value, String> {
    let text = args[0].str();
    read_date(&text)
        .map(|ms| Value::Num(ms as f64))
        .ok_or_else(|| {
            format!("\"{text}\" is not a date: write 2024-02-29 or 29 Feb 2024 14:30 +0000")
        })
}

use Run::{Get, Host, Make, Pure, Set, Site};
use Special as S;

const LINE: Kind = Kind::Line;
const LABEL: Kind = Kind::Label;
const BOX: Kind = Kind::Box;

/// The functions, overloads of one name next to each other.
pub static FUNCTIONS: &[Function] = &[
    // Declaration and settings
    f(
        "indicator",
        "title: string, shorttitle: string = na, overlay: bool = false, format: string = na, precision: int = na, scale: string = na, max_bars_back: int = na, timeframe: string = na, timeframe_gaps: bool = true, explicit_plot_zorder: bool = false, max_lines_count: int = 50, max_labels_count: int = 50, max_boxes_count: int = 50, calc_bars_count: int = na, max_polylines_count: int = 50, dynamic_requests: bool = true, behind_chart: bool = true",
        "void",
        Run::Special(S::Indicator),
        "Names the script and says whether it is drawn over the price (`overlay = true`) or in a pane of its own.",
    ),
    f(
        "strategy",
        "title: string, ...: any",
        "void",
        Run::Special(S::Refused),
        "",
    ),
    f(
        "library",
        "title: string, ...: any",
        "void",
        Run::Special(S::Refused),
        "",
    ),
    f(
        "input",
        "defval: any, title: string = na, tooltip: string = na, inline: string = na, group: string = na, display: int = na, active: bool = true",
        "any",
        Run::Special(S::Input(InputKind::Any)),
        "A setting whose kind follows from its default: a number, a text, a color, on or off, or a price such as `close`.",
    ),
    f(
        "input.int",
        "defval: int, title: string = na, minval: int = na, maxval: int = na, step: int = 1, tooltip: string = na, inline: string = na, group: string = na, confirm: bool = false, display: int = na, active: bool = true, options: any = na",
        "int",
        Run::Special(S::Input(InputKind::Int)),
        "A whole number in the settings window. `minval` and `maxval` limit it; `options = [5, 10, 20]` makes it a list.",
    ),
    f(
        "input.float",
        "defval: float, title: string = na, minval: float = na, maxval: float = na, step: float = 1, tooltip: string = na, inline: string = na, group: string = na, confirm: bool = false, display: int = na, active: bool = true, options: any = na",
        "float",
        Run::Special(S::Input(InputKind::Float)),
        "A number in the settings window.",
    ),
    f(
        "input.bool",
        "defval: bool, title: string = na, tooltip: string = na, inline: string = na, group: string = na, confirm: bool = false, display: int = na, active: bool = true",
        "bool",
        Run::Special(S::Input(InputKind::Bool)),
        "A checkbox in the settings window.",
    ),
    f(
        "input.color",
        "defval: color, title: string = na, tooltip: string = na, inline: string = na, group: string = na, confirm: bool = false, display: int = na, active: bool = true",
        "color",
        Run::Special(S::Input(InputKind::Color)),
        "A color in the settings window.",
    ),
    f(
        "input.string",
        "defval: string, title: string = na, options: any = na, tooltip: string = na, inline: string = na, group: string = na, confirm: bool = false, display: int = na, active: bool = true",
        "string",
        Run::Special(S::Input(InputKind::String)),
        "A text in the settings window, or a list with `options = [\"EMA\", \"SMA\"]`.",
    ),
    f(
        "input.text_area",
        "defval: string, title: string = na, tooltip: string = na, group: string = na, confirm: bool = false, display: int = na, active: bool = true",
        "string",
        Run::Special(S::Input(InputKind::TextArea)),
        "A text of several lines in the settings window.",
    ),
    f(
        "input.timeframe",
        "defval: string, title: string = na, options: any = na, tooltip: string = na, inline: string = na, group: string = na, confirm: bool = false, display: int = na, active: bool = true",
        "string",
        Run::Special(S::Input(InputKind::Timeframe)),
        "A timeframe in the settings window, such as \"60\" or \"1D\".",
    ),
    f(
        "input.session",
        "defval: string, title: string = na, options: any = na, tooltip: string = na, inline: string = na, group: string = na, confirm: bool = false, display: int = na, active: bool = true",
        "string",
        Run::Special(S::Input(InputKind::Session)),
        "Times of day in the settings window, such as \"0930-1600\".",
    ),
    f(
        "input.source",
        "defval: float, title: string = na, tooltip: string = na, inline: string = na, group: string = na, display: int = na, active: bool = true, confirm: bool = false",
        "float",
        Run::Special(S::Input(InputKind::Source)),
        "Which price the script reads: `open`, `high`, `low`, `close`, `hl2`, `hlc3`, `ohlc4` or `hlcc4`.",
    ),
    f(
        "input.time",
        "defval: int, title: string = na, tooltip: string = na, inline: string = na, group: string = na, confirm: bool = false, display: int = na, active: bool = true",
        "int",
        Run::Special(S::Input(InputKind::Time)),
        "A date and time in the settings window.",
    ),
    f(
        "input.price",
        "defval: float, title: string = na, tooltip: string = na, inline: string = na, group: string = na, confirm: bool = false, display: int = na, active: bool = true",
        "float",
        Run::Special(S::Input(InputKind::Price)),
        "A price in the settings window.",
    ),
    f(
        "input.symbol",
        "defval: string, title: string = na, tooltip: string = na, inline: string = na, group: string = na, confirm: bool = false, display: int = na, active: bool = true",
        "string",
        Run::Special(S::Input(InputKind::Symbol)),
        "A market in the settings window.",
    ),
    f(
        "input.enum",
        "defval: any, title: string = na, options: any = na, tooltip: string = na, inline: string = na, group: string = na, confirm: bool = false, display: int = na, active: bool = true",
        "any",
        Run::Special(S::Input(InputKind::Enum)),
        "A list of the members of an `enum` in the settings window.",
    ),
    // Plots
    f(
        "plot",
        "series: float, title: string = na, color: color = na, linewidth: int = 1, style: string = \"line\", trackprice: bool = false, histbase: float = 0, offset: int = 0, join: bool = false, editable: bool = true, show_last: int = na, display: int = 31, format: string = na, precision: int = na, force_overlay: bool = false, linestyle: string = \"solid\"",
        "plot",
        Run::Special(S::Plot),
        "Draws a value on every bar: a line, columns, circles or another `plot.style_*`.",
    ),
    f(
        "plotshape",
        "series: any, title: string = na, style: string = \"xcross\", location: string = \"abovebar\", color: color = na, offset: int = 0, text: string = na, textcolor: color = na, editable: bool = true, size: string = \"auto\", show_last: int = na, display: int = 31, format: string = na, precision: int = na, force_overlay: bool = false",
        "void",
        Run::Special(S::Shape),
        "Marks the bars where `series` holds with a shape and, if given, a text.",
    ),
    f(
        "plotchar",
        "series: any, title: string = na, char: string = \"★\", location: string = \"abovebar\", color: color = na, offset: int = 0, text: string = na, textcolor: color = na, editable: bool = true, size: string = \"auto\", show_last: int = na, display: int = 31, format: string = na, precision: int = na, force_overlay: bool = false",
        "void",
        Run::Special(S::Char),
        "Marks the bars where `series` holds with a character.",
    ),
    f(
        "plotarrow",
        "series: float, title: string = na, colorup: color = na, colordown: color = na, offset: int = 0, minheight: int = 5, maxheight: int = 100, editable: bool = true, show_last: int = na, display: int = 31, format: string = na, precision: int = na, force_overlay: bool = false",
        "void",
        Run::Special(S::Arrow),
        "An arrow up where the value is above zero and down where it is below.",
    ),
    f(
        "plotcandle",
        "open: float, high: float, low: float, close: float, title: string = na, color: color = na, wickcolor: color = na, editable: bool = true, show_last: int = na, bordercolor: color = na, display: int = 31, format: string = na, precision: int = na, force_overlay: bool = false",
        "void",
        Run::Special(S::Candle),
        "Draws candles of your own.",
    ),
    f(
        "plotbar",
        "open: float, high: float, low: float, close: float, title: string = na, color: color = na, editable: bool = true, show_last: int = na, display: int = 31, format: string = na, precision: int = na, force_overlay: bool = false",
        "void",
        Run::Special(S::Candle),
        "Draws bars of your own.",
    ),
    f(
        "hline",
        "price: float, title: string = na, color: color = na, linestyle: string = \"dashed\", linewidth: int = 1, editable: bool = true, display: int = 31",
        "hline",
        Run::Special(S::Hline),
        "A horizontal line at a fixed value.",
    ),
    f(
        "fill",
        "plot1: any, plot2: any, top_value: float, bottom_value: float, top_color: color, bottom_color: color, title: string = na, display: int = 31, fillgaps: bool = false, editable: bool = true",
        "void",
        Run::Special(S::Fill),
        "",
    ),
    f(
        "fill",
        "plot1: any, plot2: any, color: color = na, title: string = na, editable: bool = true, show_last: int = na, fillgaps: bool = false, display: int = 31",
        "void",
        Run::Special(S::Fill),
        "Colors the area between two plots or two horizontal lines, in one color or, with `top_value`, `bottom_value`, `top_color` and `bottom_color`, in a gradient.",
    ),
    f(
        "fill",
        "hline1: any, hline2: any, color: color = na, title: string = na, editable: bool = true, fillgaps: bool = false, display: int = 31",
        "void",
        Run::Special(S::Fill),
        "",
    ),
    f(
        "bgcolor",
        "color: color, offset: int = 0, editable: bool = true, show_last: int = na, title: string = na, display: int = 31, force_overlay: bool = false",
        "void",
        Run::Special(S::Background),
        "Colors the background behind the bars where the color is not `na`.",
    ),
    f(
        "barcolor",
        "color: color, offset: int = 0, editable: bool = true, show_last: int = na, title: string = na, display: int = 31",
        "void",
        Run::Special(S::BarColor),
        "Colors the candles of the chart where the color is not `na`.",
    ),
    f(
        "alertcondition",
        "condition: bool, title: string = na, message: string = na",
        "void",
        Run::Special(S::Alert),
        "A condition you can set an alert on. The message can use {{ticker}}, {{interval}}, {{close}}, {{time}} and {{plot_0}}.",
    ),
    f(
        "alert",
        "message: string, freq: string = \"once_per_bar\"",
        "void",
        Host(vm::alert),
        "Sends a message of your own to the alerts on this script.",
    ),
    // Values
    f(
        "na",
        "x: any",
        "bool",
        Pure(|a| Ok(Value::Bool(a[0].is_na()))),
        "Whether a value is missing. Use it instead of `x == na`, which is never true.",
    ),
    f(
        "nz",
        "source: any, replacement: any = na",
        "any",
        Run::Special(S::Nz),
        "The value, or 0 (or `replacement`) when it is `na`.",
    ),
    f(
        "fixnan",
        "source: float",
        "float",
        Site(ta::fixnan),
        "The value, or the newest one before it that was not `na`.",
    ),
    f(
        "int",
        "x: any",
        "int",
        Run::Special(S::Cast("int")),
        "A whole number: what stands after the decimal point is dropped.",
    ),
    f(
        "float",
        "x: any",
        "float",
        Run::Special(S::Cast("float")),
        "A number.",
    ),
    f(
        "bool",
        "x: any",
        "bool",
        Run::Special(S::Cast("bool")),
        "`true` unless the value is 0 or `na`.",
    ),
    f(
        "string",
        "x: any",
        "string",
        Run::Special(S::Cast("string")),
        "",
    ),
    f(
        "color",
        "x: any",
        "color",
        Run::Special(S::Cast("color")),
        "",
    ),
    f("line", "x: any", "line", Run::Special(S::Cast("line")), ""),
    f(
        "label",
        "x: any",
        "label",
        Run::Special(S::Cast("label")),
        "",
    ),
    f("box", "x: any", "box", Run::Special(S::Cast("box")), ""),
    f(
        "table",
        "x: any",
        "table",
        Run::Special(S::Cast("table")),
        "",
    ),
    f(
        "linefill",
        "x: any",
        "linefill",
        Run::Special(S::Cast("linefill")),
        "",
    ),
    f(
        "max_bars_back",
        "var: any, num: int",
        "void",
        Pure(|_| Ok(Value::Na)),
        "Not needed here: every earlier bar is kept.",
    ),
    // Averages
    f(
        "ta.sma",
        "source: float, length: int",
        "float",
        Site(ta::sma),
        "Simple moving average: the mean of the last `length` values.",
    ),
    f(
        "ta.ema",
        "source: float, length: int",
        "float",
        Site(ta::ema),
        "Exponential moving average, which weighs new values more. Starts from the simple average of the first `length` values.",
    ),
    f(
        "ta.rma",
        "source: float, length: int",
        "float",
        Site(ta::rma),
        "Wilder's average, the one inside RSI and ATR: exponential with a weight of 1 / `length`.",
    ),
    f(
        "ta.wma",
        "source: float, length: int",
        "float",
        Site(ta::wma),
        "Weighted moving average: the newest value counts `length` times, the oldest once.",
    ),
    f(
        "ta.vwma",
        "source: float, length: int",
        "float",
        Site(ta::vwma),
        "Moving average weighted by volume.",
    ),
    f(
        "ta.hma",
        "source: float, length: int",
        "float",
        Site(ta::hma),
        "Hull moving average, with less lag than a simple or weighted one.",
    ),
    f(
        "ta.swma",
        "source: float",
        "float",
        Site(ta::swma),
        "Average of the last four values with weights 1, 2, 2 and 1.",
    ),
    f(
        "ta.alma",
        "series: float, length: int, offset: float = 0.85, sigma: float = 6, floor: bool = false",
        "float",
        Site(ta::alma),
        "Arnaud Legoux average: weights in the shape of a bell whose center is `offset` of the way to the newest bar.",
    ),
    f(
        "ta.linreg",
        "source: float, length: int, offset: int = 0",
        "float",
        Site(ta::linreg),
        "Where the straight line through the last `length` values stands on this bar, or `offset` bars back.",
    ),
    f(
        "ta.vwap",
        "source: float",
        "float",
        Site(ta::vwap),
        "Average price weighted by volume, from the start of each day or from the bars where `anchor` holds.",
    ),
    f(
        "ta.vwap",
        "source: float, anchor: bool",
        "float",
        Site(ta::vwap),
        "",
    ),
    f(
        "ta.vwap",
        "source: float, anchor: bool, stdev_mult: float",
        "[float, float, float]",
        Site(ta::vwap_bands),
        "",
    ),
    // Oscillators
    f(
        "ta.rsi",
        "source: float, length: int",
        "float",
        Site(ta::rsi),
        "Relative strength index, from 0 to 100.",
    ),
    f(
        "ta.macd",
        "source: float, fastlen: int, slowlen: int, siglen: int",
        "[float, float, float]",
        Site(ta::macd),
        "The MACD line, its signal line and the histogram: `[line, signal, histogram] = ta.macd(close, 12, 26, 9)`.",
    ),
    f(
        "ta.stoch",
        "source: float, high: float, low: float, length: int",
        "float",
        Site(ta::stoch),
        "Where the value stands between the lowest low (0) and the highest high (100) of `length` bars.",
    ),
    f(
        "ta.cci",
        "source: float, length: int",
        "float",
        Site(ta::cci),
        "Commodity channel index.",
    ),
    f(
        "ta.mfi",
        "series: float, length: int",
        "float",
        Site(ta::mfi),
        "Money flow index: an RSI weighted by volume.",
    ),
    f(
        "ta.cmo",
        "series: float, length: int",
        "float",
        Site(ta::cmo),
        "Chande momentum oscillator, from -100 to 100.",
    ),
    f(
        "ta.tsi",
        "source: float, short_length: int, long_length: int",
        "float",
        Site(ta::tsi),
        "True strength index, from -1 to 1.",
    ),
    f(
        "ta.wpr",
        "length: int",
        "float",
        Site(ta::wpr),
        "Williams %R, from -100 to 0.",
    ),
    f(
        "ta.cog",
        "source: float, length: int",
        "float",
        Site(ta::cog),
        "Center of gravity.",
    ),
    f(
        "ta.mom",
        "source: float, length: int",
        "float",
        Site(ta::change),
        "The value less the one `length` bars ago.",
    ),
    f(
        "ta.roc",
        "source: float, length: int",
        "float",
        Site(ta::roc),
        "Change over `length` bars in percent.",
    ),
    f(
        "ta.change",
        "source: bool, length: int = 1",
        "bool",
        Site(ta::change_bool),
        "",
    ),
    f(
        "ta.change",
        "source: num, length: int = 1",
        "num",
        Site(ta::change),
        "The value less the one `length` bars ago; for a condition, whether it differs.",
    ),
    // Volatility and bands
    f(
        "ta.tr",
        "handle_na: bool = false",
        "float",
        Site(ta::tr),
        "True range: the bar's height with the gap from the last close.",
    ),
    f(
        "ta.atr",
        "length: int",
        "float",
        Site(ta::atr),
        "Average true range: the average size of a bar's move, gaps included.",
    ),
    f(
        "ta.stdev",
        "source: float, length: int, biased: bool = true",
        "float",
        Site(ta::stdev),
        "Standard deviation.",
    ),
    f(
        "ta.variance",
        "source: float, length: int, biased: bool = true",
        "float",
        Site(ta::variance),
        "Variance: the square of the standard deviation.",
    ),
    f(
        "ta.dev",
        "source: float, length: int",
        "float",
        Site(ta::dev),
        "Mean distance from the mean.",
    ),
    f(
        "ta.bb",
        "series: float, length: int, mult: float",
        "[float, float, float]",
        Site(ta::bb),
        "Bollinger Bands: `[middle, upper, lower] = ta.bb(close, 20, 2)`.",
    ),
    f(
        "ta.bbw",
        "series: float, length: int, mult: float",
        "float",
        Site(ta::bbw),
        "Width of the Bollinger Bands in percent of the middle.",
    ),
    f(
        "ta.kc",
        "series: float, length: int, mult: float, useTrueRange: bool = true",
        "[float, float, float]",
        Site(ta::kc),
        "Keltner Channels: `[middle, upper, lower] = ta.kc(close, 20, 1.5)`.",
    ),
    f(
        "ta.kcw",
        "series: float, length: int, mult: float, useTrueRange: bool = true",
        "float",
        Site(ta::kcw),
        "Width of the Keltner Channels against the middle.",
    ),
    // Trend
    f(
        "ta.supertrend",
        "factor: float, atrPeriod: int",
        "[float, float]",
        Site(ta::supertrend),
        "The Supertrend line and its direction: -1 while rising, 1 while falling.",
    ),
    f(
        "ta.dmi",
        "diLength: int, adxSmoothing: int",
        "[float, float, float]",
        Site(ta::dmi),
        "Directional movement: `[plus, minus, adx] = ta.dmi(14, 14)`.",
    ),
    f(
        "ta.sar",
        "start: float, inc: float, max: float",
        "float",
        Site(ta::sar),
        "Parabolic stop and reverse.",
    ),
    // Highs, lows and events
    f(
        "ta.highest",
        "length: int",
        "float",
        Site(|s, b, a| ta::highest(s, b, &[Value::Num(b.high[b.at]), a[0].clone()])),
        "",
    ),
    f(
        "ta.highest",
        "source: float, length: int",
        "float",
        Site(ta::highest),
        "Highest value of the last `length` bars, this one included.",
    ),
    f(
        "ta.lowest",
        "length: int",
        "float",
        Site(|s, b, a| ta::lowest(s, b, &[Value::Num(b.low[b.at]), a[0].clone()])),
        "",
    ),
    f(
        "ta.lowest",
        "source: float, length: int",
        "float",
        Site(ta::lowest),
        "Lowest value of the last `length` bars, this one included.",
    ),
    f(
        "ta.highestbars",
        "length: int",
        "int",
        Site(|s, b, a| ta::highestbars(s, b, &[Value::Num(b.high[b.at]), a[0].clone()])),
        "",
    ),
    f(
        "ta.highestbars",
        "source: float, length: int",
        "int",
        Site(ta::highestbars),
        "How far back the highest value is: 0 for this bar, -3 for three bars ago.",
    ),
    f(
        "ta.lowestbars",
        "length: int",
        "int",
        Site(|s, b, a| ta::lowestbars(s, b, &[Value::Num(b.low[b.at]), a[0].clone()])),
        "",
    ),
    f(
        "ta.lowestbars",
        "source: float, length: int",
        "int",
        Site(ta::lowestbars),
        "How far back the lowest value is, as a number of 0 or less.",
    ),
    f(
        "ta.pivothigh",
        "leftbars: int, rightbars: int",
        "float",
        Site(|s, b, a| {
            ta::pivothigh(
                s,
                b,
                &[Value::Num(b.high[b.at]), a[0].clone(), a[1].clone()],
            )
        }),
        "",
    ),
    f(
        "ta.pivothigh",
        "source: float, leftbars: int, rightbars: int",
        "float",
        Site(ta::pivothigh),
        "A swing high, given on the bar that confirms it (`rightbars` bars later), `na` on other bars.",
    ),
    f(
        "ta.pivotlow",
        "leftbars: int, rightbars: int",
        "float",
        Site(|s, b, a| ta::pivotlow(s, b, &[Value::Num(b.low[b.at]), a[0].clone(), a[1].clone()])),
        "",
    ),
    f(
        "ta.pivotlow",
        "source: float, leftbars: int, rightbars: int",
        "float",
        Site(ta::pivotlow),
        "A swing low, given on the bar that confirms it, `na` on other bars.",
    ),
    f(
        "ta.crossover",
        "source1: float, source2: float",
        "bool",
        Site(ta::crossover),
        "Whether the first value rose above the second on this bar.",
    ),
    f(
        "ta.crossunder",
        "source1: float, source2: float",
        "bool",
        Site(ta::crossunder),
        "Whether the first value fell below the second on this bar.",
    ),
    f(
        "ta.cross",
        "source1: float, source2: float",
        "bool",
        Site(ta::cross),
        "Whether the two values crossed on this bar.",
    ),
    f(
        "ta.rising",
        "source: float, length: int",
        "bool",
        Site(ta::rising),
        "Whether the value is above each of the `length` values before it.",
    ),
    f(
        "ta.falling",
        "source: float, length: int",
        "bool",
        Site(ta::falling),
        "Whether the value is below each of the `length` values before it.",
    ),
    f(
        "ta.barssince",
        "condition: bool",
        "int",
        Site(ta::barssince),
        "Bars since the condition last held; 0 when it holds now.",
    ),
    f(
        "ta.valuewhen",
        "condition: bool, source: num, occurrence: int = 0",
        "num",
        Site(ta::valuewhen),
        "The value on the bar where the condition last held; `occurrence = 1` for the time before that.",
    ),
    f(
        "ta.cum",
        "source: float",
        "float",
        Site(ta::cum),
        "Sum of all values so far.",
    ),
    f(
        "ta.max",
        "source: float",
        "float",
        Site(ta::max_so_far),
        "Highest value so far.",
    ),
    f(
        "ta.min",
        "source: float",
        "float",
        Site(ta::min_so_far),
        "Lowest value so far.",
    ),
    f(
        "ta.range",
        "source: float, length: int",
        "float",
        Site(ta::range),
        "Highest less lowest value.",
    ),
    f(
        "ta.median",
        "source: float, length: int",
        "float",
        Site(ta::median),
        "The middle value.",
    ),
    f(
        "ta.mode",
        "source: float, length: int",
        "float",
        Site(ta::mode),
        "The value that occurs most often.",
    ),
    f(
        "ta.percentile_linear_interpolation",
        "source: float, length: int, percentage: float",
        "float",
        Site(ta::percentile_linear_interpolation),
        "The value below which `percentage` percent of the values lie, read between two of them.",
    ),
    f(
        "ta.percentile_nearest_rank",
        "source: float, length: int, percentage: float",
        "float",
        Site(ta::percentile_nearest_rank),
        "The value below which `percentage` percent of the values lie.",
    ),
    f(
        "ta.percentrank",
        "source: float, length: int",
        "float",
        Site(ta::percentrank),
        "Share of the last `length` values that are not above this one, in percent.",
    ),
    f(
        "ta.correlation",
        "source1: float, source2: float, length: int",
        "float",
        Site(ta::correlation),
        "The correlation of two values, from -1 to 1.",
    ),
    // Math
    f(
        "math.abs",
        "number: num",
        "num",
        Pure(|a| num(a[0].num().abs())),
        "The number without its sign.",
    ),
    f(
        "math.sign",
        "number: float",
        "float",
        Pure(|a| {
            num(if a[0].num() == 0.0 {
                0.0
            } else if a[0].is_na() {
                f64::NAN
            } else {
                a[0].num().signum()
            })
        }),
        "1, 0 or -1.",
    ),
    f(
        "math.max",
        "number0: num, ...: num",
        "num",
        Pure(|a| fold(a, f64::max)),
        "The largest.",
    ),
    f(
        "math.min",
        "number0: num, ...: num",
        "num",
        Pure(|a| fold(a, f64::min)),
        "The smallest.",
    ),
    f(
        "math.avg",
        "number0: float, ...: float",
        "float",
        Pure(|a| fold(a, |x, y| x + y).map(|sum| Value::Num(sum.num() / a.len() as f64))),
        "The mean.",
    ),
    f(
        "math.sum",
        "source: float, length: int",
        "float",
        Site(ta::sum),
        "Sum of the last `length` values.",
    ),
    f(
        "math.round",
        "number: float",
        "int",
        Pure(|a| num(rounded(a[0].num()))),
        "The nearest whole number, or with `precision` that many decimals.",
    ),
    f(
        "math.round",
        "number: float, precision: int",
        "float",
        Pure(|a| {
            num(if a[1].is_na() {
                rounded(a[0].num())
            } else {
                round_to(a[0].num(), a[1].num())
            })
        }),
        "",
    ),
    f(
        "math.round_to_mintick",
        "number: float",
        "float",
        Host(|vm, a| {
            let step = vm.mintick();
            num(rounded(a[0].num() / step) * step)
        }),
        "The nearest price the market can trade at.",
    ),
    f(
        "math.floor",
        "number: float",
        "int",
        Pure(|a| num(libm::floor(a[0].num()))),
        "The whole number at or below.",
    ),
    f(
        "math.ceil",
        "number: float",
        "int",
        Pure(|a| num(libm::ceil(a[0].num()))),
        "The whole number at or above.",
    ),
    f(
        "math.pow",
        "base: float, exponent: float",
        "float",
        Pure(|a| num(libm::pow(a[0].num(), a[1].num()))),
        "`base` to the power of `exponent`.",
    ),
    f(
        "math.sqrt",
        "number: float",
        "float",
        Pure(|a| num(libm::sqrt(a[0].num()))),
        "Square root.",
    ),
    f(
        "math.exp",
        "number: float",
        "float",
        Pure(|a| num(libm::exp(a[0].num()))),
        "e to the power of the number.",
    ),
    f(
        "math.log",
        "number: float",
        "float",
        Pure(|a| num(libm::log(a[0].num()))),
        "Natural logarithm.",
    ),
    f(
        "math.log10",
        "number: float",
        "float",
        Pure(|a| num(libm::log10(a[0].num()))),
        "Logarithm to base 10.",
    ),
    f(
        "math.sin",
        "angle: float",
        "float",
        Pure(|a| num(libm::sin(a[0].num()))),
        "Sine of an angle in radians.",
    ),
    f(
        "math.cos",
        "angle: float",
        "float",
        Pure(|a| num(libm::cos(a[0].num()))),
        "Cosine.",
    ),
    f(
        "math.tan",
        "angle: float",
        "float",
        Pure(|a| num(libm::tan(a[0].num()))),
        "Tangent.",
    ),
    f(
        "math.asin",
        "angle: float",
        "float",
        Pure(|a| num(libm::asin(a[0].num()))),
        "Inverse sine, in radians.",
    ),
    f(
        "math.acos",
        "angle: float",
        "float",
        Pure(|a| num(libm::acos(a[0].num()))),
        "Inverse cosine, in radians.",
    ),
    f(
        "math.atan",
        "angle: float",
        "float",
        Pure(|a| num(libm::atan(a[0].num()))),
        "Inverse tangent, in radians.",
    ),
    f(
        "math.todegrees",
        "radians: float",
        "float",
        Pure(|a| num(a[0].num().to_degrees())),
        "Radians as degrees.",
    ),
    f(
        "math.toradians",
        "degrees: float",
        "float",
        Pure(|a| num(a[0].num().to_radians())),
        "Degrees as radians.",
    ),
    f(
        "math.random",
        "min: float = 0, max: float = 1, seed: int = na",
        "float",
        Site(ta::random),
        "A number between `min` and `max`, the same ones on every run.",
    ),
    // Text
    f(
        "str.tostring",
        "value: any, format: string = na",
        "string",
        Host(vm::to_string),
        "A value as text. `format` is a pattern such as \"#.##\", or `format.mintick`, `format.percent` or `format.volume`.",
    ),
    f(
        "str.tonumber",
        "string: string",
        "float",
        Pure(|a| num(a[0].str().trim().parse().unwrap_or(f64::NAN))),
        "A text read as a number, `na` when it is not one.",
    ),
    f(
        "str.format",
        "formatString: string, ...: any",
        "string",
        Host(vm::format),
        "Puts values into a text: `str.format(\"{0} at {1,number,#.##}\", syminfo.ticker, close)`.",
    ),
    f(
        "str.format_time",
        "time: int, format: string = \"yyyy-MM-dd'T'HH:mm:ssZ\", timezone: string = na",
        "string",
        Host(vm::format_time),
        "A time as text, by a pattern such as \"yyyy-MM-dd HH:mm\".",
    ),
    f(
        "str.length",
        "string: string",
        "int",
        Pure(|a| num(a[0].str().chars().count() as f64)),
        "Number of characters.",
    ),
    f(
        "str.contains",
        "source: string, str: string",
        "bool",
        Pure(|a| Ok(Value::Bool(a[0].str().contains(&*a[1].str())))),
        "Whether a text has another in it.",
    ),
    f(
        "str.startswith",
        "source: string, str: string",
        "bool",
        Pure(|a| Ok(Value::Bool(a[0].str().starts_with(&*a[1].str())))),
        "Whether a text starts with another.",
    ),
    f(
        "str.endswith",
        "source: string, str: string",
        "bool",
        Pure(|a| Ok(Value::Bool(a[0].str().ends_with(&*a[1].str())))),
        "Whether a text ends with another.",
    ),
    f(
        "str.pos",
        "source: string, str: string",
        "int",
        Pure(text_position),
        "Where a text first stands in another, counted from 0; `na` when it does not.",
    ),
    f(
        "str.substring",
        "source: string, begin_pos: int, end_pos: int = na",
        "string",
        Pure(substring),
        "Part of a text, from `begin_pos` up to but not including `end_pos`.",
    ),
    f(
        "str.replace",
        "source: string, target: string, replacement: string, occurrence: int = 0",
        "string",
        Pure(replace_nth),
        "The text with one `target` replaced.",
    ),
    f(
        "str.replace_all",
        "source: string, target: string, replacement: string",
        "string",
        Pure(|a| Ok(Value::text(a[0].str().replace(&*a[1].str(), &a[2].str())))),
        "The text with every `target` replaced.",
    ),
    f(
        "str.split",
        "string: string, separator: string",
        "array<string>",
        Host(collections::split),
        "The parts of a text between separators.",
    ),
    f(
        "str.upper",
        "source: string",
        "string",
        Pure(|a| Ok(Value::text(a[0].str().to_uppercase()))),
        "In capital letters.",
    ),
    f(
        "str.lower",
        "source: string",
        "string",
        Pure(|a| Ok(Value::text(a[0].str().to_lowercase()))),
        "In small letters.",
    ),
    f(
        "str.trim",
        "source: string",
        "string",
        Pure(|a| Ok(Value::text(a[0].str().trim()))),
        "Without spaces at the ends.",
    ),
    f(
        "str.repeat",
        "source: string, repeat: int, separator: string = \"\"",
        "string",
        Pure(repeated),
        "The text several times over.",
    ),
    // Colours
    f(
        "color.new",
        "color: color, transp: float",
        "color",
        Pure(|a| {
            Ok(if a[0].is_na() {
                Value::Na
            } else {
                Value::Color(with_transparency(a[0].color(), a[1].num()))
            })
        }),
        "A color with a transparency from 0 (solid) to 100 (invisible).",
    ),
    f(
        "color.rgb",
        "red: float, green: float, blue: float, transp: float = 0",
        "color",
        Pure(|a| {
            Ok(Value::Color(with_transparency(
                channel(a[0].num()) << 24 | channel(a[1].num()) << 16 | channel(a[2].num()) << 8,
                a[3].num(),
            )))
        }),
        "A color from its red, green and blue parts, each from 0 to 255.",
    ),
    f(
        "color.from_gradient",
        "value: float, bottom_value: float, top_value: float, bottom_color: color, top_color: color",
        "color",
        Pure(gradient),
        "A color between two, by where the value stands between `bottom_value` and `top_value`.",
    ),
    f(
        "color.r",
        "color: color",
        "float",
        Pure(|a| num(part(a[0].color(), 24))),
        "The red part, 0 to 255.",
    ),
    f(
        "color.g",
        "color: color",
        "float",
        Pure(|a| num(part(a[0].color(), 16))),
        "The green part, 0 to 255.",
    ),
    f(
        "color.b",
        "color: color",
        "float",
        Pure(|a| num(part(a[0].color(), 8))),
        "The blue part, 0 to 255.",
    ),
    f(
        "color.t",
        "color: color",
        "float",
        Pure(|a| num(transparency(a[0].color()))),
        "The transparency, 0 to 100.",
    ),
    // Time
    f(
        "time",
        "timeframe: string, session: string = na, timezone: string = na, bars_back: int = 0",
        "int",
        Host(|vm, a| vm::bar_time(vm, a, false)),
        "When the bar of a timeframe opened, `na` outside `session`: `na(time(timeframe.period, \"0930-1600\", \"America/New_York\"))` tells whether the bar is outside New York hours.",
    ),
    f(
        "time",
        "timeframe: string, bars_back: int",
        "int",
        Host(|vm, a| {
            vm::bar_time(
                vm,
                &[a[0].clone(), Value::Na, Value::Na, a[1].clone()],
                false,
            )
        }),
        "",
    ),
    f(
        "time_close",
        "timeframe: string, bars_back: int",
        "int",
        Host(|vm, a| {
            vm::bar_time(
                vm,
                &[a[0].clone(), Value::Na, Value::Na, a[1].clone()],
                true,
            )
        }),
        "",
    ),
    f(
        "time_close",
        "timeframe: string, session: string = na, timezone: string = na, bars_back: int = 0",
        "int",
        Host(|vm, a| vm::bar_time(vm, a, true)),
        "When the bar of a timeframe closes, `na` outside `session`.",
    ),
    f(
        "timestamp",
        "dateString: string",
        "int",
        Pure(from_date),
        "A date as a time: `timestamp(\"2024-02-29\")` or `timestamp(\"America/New_York\", 2024, 2, 29, 9, 30)`.",
    ),
    f(
        "timestamp",
        "year: int, month: int, day: int, hour: int = 0, minute: int = 0, second: int = 0",
        "int",
        Host(|vm, a| vm::timestamp(vm, None, a)),
        "",
    ),
    f(
        "timestamp",
        "timezone: string, year: int, month: int, day: int, hour: int = 0, minute: int = 0, second: int = 0",
        "int",
        Host(|vm, a| vm::timestamp(vm, Some(&a[0].str()), &a[1..])),
        "",
    ),
    f(
        "year",
        "time: int, timezone: string = na",
        "int",
        Host(|vm, a| vm::moment(vm, a, |m| m.year)),
        "The year of a time.",
    ),
    f(
        "month",
        "time: int, timezone: string = na",
        "int",
        Host(|vm, a| vm::moment(vm, a, |m| m.month)),
        "The month of a time, 1 to 12.",
    ),
    f(
        "weekofyear",
        "time: int, timezone: string = na",
        "int",
        Host(|vm, a| vm::moment(vm, a, super::calendar::week_of_year)),
        "The week of a time, 1 to 53.",
    ),
    f(
        "dayofmonth",
        "time: int, timezone: string = na",
        "int",
        Host(|vm, a| vm::moment(vm, a, |m| m.day)),
        "The day of the month of a time.",
    ),
    f(
        "dayofweek",
        "time: int, timezone: string = na",
        "int",
        Host(|vm, a| vm::moment(vm, a, |m| m.weekday)),
        "The day of the week of a time, 1 for Sunday.",
    ),
    f(
        "hour",
        "time: int, timezone: string = na",
        "int",
        Host(|vm, a| vm::moment(vm, a, |m| m.hour)),
        "The hour of a time, 0 to 23.",
    ),
    f(
        "minute",
        "time: int, timezone: string = na",
        "int",
        Host(|vm, a| vm::moment(vm, a, |m| m.minute)),
        "The minute of a time.",
    ),
    f(
        "second",
        "time: int, timezone: string = na",
        "int",
        Host(|vm, a| vm::moment(vm, a, |m| m.second)),
        "The second of a time.",
    ),
    f(
        "timeframe.in_seconds",
        "timeframe: string = na",
        "int",
        Host(vm::in_seconds),
        "Length of a timeframe in seconds, the chart's when none is given.",
    ),
    f(
        "timeframe.from_seconds",
        "seconds: int",
        "string",
        Host(vm::from_seconds),
        "The timeframe of this many seconds.",
    ),
    f(
        "timeframe.change",
        "timeframe: string",
        "bool",
        Host(vm::timeframe_change),
        "Whether a new bar of a larger timeframe starts here: `timeframe.change(\"1D\")` is true on the first bar of a day.",
    ),
    // Other timeframes
    f(
        "request.security",
        "symbol: string, timeframe: string, expression: any, gaps: any = \"gaps_off\", lookahead: any = \"lookahead_off\", ignore_invalid_symbol: bool = false, currency: string = na, calc_bars_count: int = na",
        "any",
        Run::Special(S::Security),
        "A value worked out on a larger timeframe: `request.security(syminfo.tickerid, \"1D\", ta.sma(close, 20))`. The larger bars are made from the chart's.",
    ),
    f(
        "ticker.heikinashi",
        "symbol: string",
        "string",
        Pure(|a| Ok(Value::text(format!("heikinashi:{}", a[0].str())))),
        "The market with Heikin-Ashi candles, for `request.security`.",
    ),
    f(
        "ticker.standard",
        "symbol: string = na",
        "string",
        Pure(|a| {
            Ok(Value::text(
                a[0].str().trim_start_matches("heikinashi:").to_owned(),
            ))
        }),
        "The market with its own candles, for `request.security`.",
    ),
    // Messages
    f(
        "log.info",
        "message: string, ...: any",
        "void",
        Host(|vm, a| vm::log(vm, a, "info")),
        "Writes a line in the editor's console. Values go in as with `str.format`.",
    ),
    f(
        "log.warning",
        "message: string, ...: any",
        "void",
        Host(|vm, a| vm::log(vm, a, "warning")),
        "Writes a warning in the editor's console.",
    ),
    f(
        "log.error",
        "message: string, ...: any",
        "void",
        Host(|vm, a| vm::log(vm, a, "error")),
        "Writes an error in the editor's console.",
    ),
    f(
        "runtime.error",
        "message: string",
        "void",
        Host(|_, a| Err(a[0].str().to_string())),
        "Stops the script with a message.",
    ),
    // Arrays
    f(
        "array.new",
        "size: int = 0, initial_value: any = na",
        "any",
        Run::Special(S::NewArray),
        "A list: `prices = array.new<float>()`, then `prices.push(close)`.",
    ),
    f(
        "array.new_float",
        "size: int = 0, initial_value: float = na",
        "array<float>",
        Host(collections::filled),
        "",
    ),
    f(
        "array.new_int",
        "size: int = 0, initial_value: int = na",
        "array<int>",
        Host(collections::filled),
        "",
    ),
    f(
        "array.new_bool",
        "size: int = 0, initial_value: bool = false",
        "array<bool>",
        Host(collections::filled),
        "",
    ),
    f(
        "array.new_string",
        "size: int = 0, initial_value: string = na",
        "array<string>",
        Host(collections::filled),
        "",
    ),
    f(
        "array.new_color",
        "size: int = 0, initial_value: color = na",
        "array<color>",
        Host(collections::filled),
        "",
    ),
    f(
        "array.new_line",
        "size: int = 0, initial_value: line = na",
        "array<line>",
        Host(collections::filled),
        "",
    ),
    f(
        "array.new_label",
        "size: int = 0, initial_value: label = na",
        "array<label>",
        Host(collections::filled),
        "",
    ),
    f(
        "array.new_box",
        "size: int = 0, initial_value: box = na",
        "array<box>",
        Host(collections::filled),
        "",
    ),
    f(
        "array.new_table",
        "size: int = 0, initial_value: table = na",
        "array<table>",
        Host(collections::filled),
        "",
    ),
    f(
        "array.new_linefill",
        "size: int = 0, initial_value: linefill = na",
        "array<linefill>",
        Host(collections::filled),
        "",
    ),
    f(
        "array.from",
        "arg0: T, ...: T",
        "array<T>",
        Host(collections::from),
        "A list of the values given.",
    ),
    f(
        "array.get",
        "id: array<T>, index: int",
        "T",
        Host(collections::get),
        "The element at a position, counted from 0; -1 is the last.",
    ),
    f(
        "array.set",
        "id: array<T>, index: int, value: T",
        "void",
        Host(collections::set),
        "Replaces an element.",
    ),
    f(
        "array.push",
        "id: array<T>, value: T",
        "void",
        Host(collections::push),
        "Adds an element at the end.",
    ),
    f(
        "array.pop",
        "id: array<T>",
        "T",
        Host(collections::pop),
        "Removes the last element and gives it.",
    ),
    f(
        "array.unshift",
        "id: array<T>, value: T",
        "void",
        Host(collections::unshift),
        "Adds an element at the start.",
    ),
    f(
        "array.shift",
        "id: array<T>",
        "T",
        Host(collections::shift),
        "Removes the first element and gives it.",
    ),
    f(
        "array.insert",
        "id: array<T>, index: int, value: T",
        "void",
        Host(collections::insert),
        "Adds an element before the one at a position.",
    ),
    f(
        "array.remove",
        "id: array<T>, index: int",
        "T",
        Host(collections::remove),
        "Removes the element at a position and gives it.",
    ),
    f(
        "array.clear",
        "id: array<T>",
        "void",
        Host(collections::clear),
        "Removes every element.",
    ),
    f(
        "array.size",
        "id: array<T>",
        "int",
        Host(collections::size),
        "Number of elements.",
    ),
    f(
        "array.first",
        "id: array<T>",
        "T",
        Host(|vm, a| collections::get(vm, &[a[0].clone(), Value::Num(0.0)])),
        "The first element.",
    ),
    f(
        "array.last",
        "id: array<T>",
        "T",
        Host(|vm, a| collections::get(vm, &[a[0].clone(), Value::Num(-1.0)])),
        "The last element.",
    ),
    f(
        "array.copy",
        "id: array<T>",
        "array<T>",
        Host(collections::copy),
        "A list of its own with the same elements.",
    ),
    f(
        "array.slice",
        "id: array<T>, index_from: int, index_to: int",
        "array<T>",
        Host(collections::slice),
        "The elements from one position up to but not including another, as a list of its own.",
    ),
    f(
        "array.concat",
        "id1: array<T>, id2: array<T>",
        "array<T>",
        Host(collections::concat),
        "Adds the elements of the second list to the first.",
    ),
    f(
        "array.join",
        "id: array<T>, separator: string = \",\"",
        "string",
        Host(collections::join),
        "The elements as one text.",
    ),
    f(
        "array.includes",
        "id: array<T>, value: T",
        "bool",
        Host(|vm, a| collections::position(vm, a, false).map(|v| Value::Bool(v.num() >= 0.0))),
        "Whether the list has a value.",
    ),
    f(
        "array.indexof",
        "id: array<T>, value: T",
        "int",
        Host(|vm, a| collections::position(vm, a, false)),
        "Position of the first equal element, -1 when there is none.",
    ),
    f(
        "array.lastindexof",
        "id: array<T>, value: T",
        "int",
        Host(|vm, a| collections::position(vm, a, true)),
        "Position of the last equal element, -1 when there is none.",
    ),
    f(
        "array.binary_search",
        "id: array<T>, val: T",
        "int",
        Host(|vm, a| collections::search(vm, a, 0)),
        "Position of a value in a sorted list, -1 when it is not there.",
    ),
    f(
        "array.binary_search_leftmost",
        "id: array<T>, val: T",
        "int",
        Host(|vm, a| collections::search(vm, a, -1)),
        "Position of a value in a sorted list, or of the element to its left.",
    ),
    f(
        "array.binary_search_rightmost",
        "id: array<T>, val: T",
        "int",
        Host(|vm, a| collections::search(vm, a, 1)),
        "Position of a value in a sorted list, or of the element to its right.",
    ),
    f(
        "array.sort",
        "id: array<T>, order: string = \"ascending\"",
        "void",
        Host(collections::sort),
        "Sorts the list, `order.ascending` or `order.descending`.",
    ),
    f(
        "array.sort_indices",
        "id: array<T>, order: string = \"ascending\"",
        "array<int>",
        Host(collections::sort_indices),
        "The positions of the elements in sorted order.",
    ),
    f(
        "array.reverse",
        "id: array<T>",
        "void",
        Host(collections::reverse),
        "Turns the list around.",
    ),
    f(
        "array.fill",
        "id: array<T>, value: T, index_from: int = 0, index_to: int = na",
        "void",
        Host(collections::fill),
        "Sets elements to one value.",
    ),
    f(
        "array.sum",
        "id: array<T>",
        "float",
        Host(|vm, a| collections::statistic(vm, a, |x| x.iter().sum())),
        "Sum of the elements.",
    ),
    f(
        "array.avg",
        "id: array<T>",
        "float",
        Host(|vm, a| collections::statistic(vm, a, collections::mean)),
        "Mean of the elements.",
    ),
    f(
        "array.min",
        "id: array<T>, nth: int = 0",
        "float",
        Host(|vm, a| collections::nth(vm, a, false)),
        "The smallest element, or the next smallest with `nth = 1`.",
    ),
    f(
        "array.max",
        "id: array<T>, nth: int = 0",
        "float",
        Host(|vm, a| collections::nth(vm, a, true)),
        "The largest element, or the next largest with `nth = 1`.",
    ),
    f(
        "array.median",
        "id: array<T>",
        "float",
        Host(|vm, a| collections::statistic(vm, a, collections::median)),
        "The middle value.",
    ),
    f(
        "array.mode",
        "id: array<T>",
        "float",
        Host(|vm, a| collections::statistic(vm, a, collections::mode)),
        "The value that occurs most often.",
    ),
    f(
        "array.range",
        "id: array<T>",
        "float",
        Host(|vm, a| collections::statistic(vm, a, collections::range)),
        "Largest less smallest element.",
    ),
    f(
        "array.stdev",
        "id: array<T>, biased: bool = true",
        "float",
        Host(|vm, a| collections::spread(vm, a).map(|x| Value::Num(libm::sqrt(x)))),
        "Standard deviation of the elements.",
    ),
    f(
        "array.variance",
        "id: array<T>, biased: bool = true",
        "float",
        Host(|vm, a| collections::spread(vm, a).map(Value::Num)),
        "Variance of the elements.",
    ),
    f(
        "array.covariance",
        "id1: array<T>, id2: array<T>, biased: bool = true",
        "float",
        Host(collections::covariance),
        "How two lists vary together.",
    ),
    f(
        "array.percentile_linear_interpolation",
        "id: array<T>, percentage: float",
        "float",
        Host(|vm, a| collections::percentile(vm, a, ta::percentile_linear)),
        "The value below which `percentage` percent of the elements lie, read between two of them.",
    ),
    f(
        "array.percentile_nearest_rank",
        "id: array<T>, percentage: float",
        "float",
        Host(|vm, a| collections::percentile(vm, a, ta::percentile_nearest)),
        "The value below which `percentage` percent of the elements lie.",
    ),
    f(
        "array.percentrank",
        "id: array<T>, index: int",
        "float",
        Host(collections::percentrank),
        "Share of the elements that are not above the one at `index`, in percent.",
    ),
    f(
        "array.standardize",
        "id: array<T>",
        "array<float>",
        Host(collections::standardize),
        "The elements as distances from the mean in standard deviations.",
    ),
    f(
        "array.abs",
        "id: array<T>",
        "array<T>",
        Host(collections::absolute),
        "The elements without their signs.",
    ),
    f(
        "array.every",
        "id: array<T>",
        "bool",
        Host(|vm, a| collections::truths(vm, a, true)),
        "Whether every element holds.",
    ),
    f(
        "array.some",
        "id: array<T>",
        "bool",
        Host(|vm, a| collections::truths(vm, a, false)),
        "Whether any element holds.",
    ),
    // Maps
    f(
        "map.new",
        "",
        "any",
        Run::Special(S::NewMap),
        "Values found by a key: `levels = map.new<string, float>()`.",
    ),
    f(
        "map.put",
        "id: map<K, V>, key: K, value: V",
        "V",
        Host(collections::map_put),
        "Sets the value of a key and gives the one it had.",
    ),
    f(
        "map.get",
        "id: map<K, V>, key: K",
        "V",
        Host(collections::map_get),
        "The value of a key, `na` when it has none.",
    ),
    f(
        "map.remove",
        "id: map<K, V>, key: K",
        "V",
        Host(collections::map_remove),
        "Removes a key and gives its value.",
    ),
    f(
        "map.contains",
        "id: map<K, V>, key: K",
        "bool",
        Host(collections::map_contains),
        "Whether there is a value for a key.",
    ),
    f(
        "map.keys",
        "id: map<K, V>",
        "array<K>",
        Host(|vm, a| collections::map_list(vm, a, true)),
        "The keys in the order they were added.",
    ),
    f(
        "map.values",
        "id: map<K, V>",
        "array<V>",
        Host(|vm, a| collections::map_list(vm, a, false)),
        "The values in the order their keys were added.",
    ),
    f(
        "map.size",
        "id: map<K, V>",
        "int",
        Host(collections::map_size),
        "Number of keys.",
    ),
    f(
        "map.clear",
        "id: map<K, V>",
        "void",
        Host(collections::map_clear),
        "Removes every key.",
    ),
    f(
        "map.copy",
        "id: map<K, V>",
        "map<K, V>",
        Host(collections::copy),
        "A map of its own with the same values.",
    ),
    f(
        "map.put_all",
        "id: map<K, V>, id2: map<K, V>",
        "void",
        Host(collections::map_put_all),
        "Adds every value of the second map to the first.",
    ),
    // Points
    f(
        "chart.point.new",
        "time: int, index: int, price: float",
        "chart.point",
        Host(vm::point),
        "A place on the chart, for drawings.",
    ),
    f(
        "chart.point.from_index",
        "index: int, price: float",
        "chart.point",
        Host(|vm, a| vm::point(vm, &[Value::Num(f64::NAN), a[0].clone(), a[1].clone()])),
        "A place on the chart by bar number and price.",
    ),
    f(
        "chart.point.from_time",
        "time: int, price: float",
        "chart.point",
        Host(|vm, a| vm::point(vm, &[a[0].clone(), Value::Num(f64::NAN), a[1].clone()])),
        "A place on the chart by time and price.",
    ),
    f(
        "chart.point.now",
        "price: float = na",
        "chart.point",
        Host(vm::point_now),
        "This bar at a price, the close when none is given.",
    ),
    f(
        "chart.point.copy",
        "id: chart.point",
        "chart.point",
        Host(collections::copy),
        "",
    ),
    // Lines
    f(
        "line.new",
        "x1: int, y1: float, x2: int, y2: float, xloc: string = \"bar_index\", extend: string = \"none\", color: color = #2962FF, style: string = \"solid\", width: int = 1, force_overlay: bool = false",
        "line",
        Make(LINE),
        "Draws a line between two points: `line.new(bar_index - 10, low, bar_index, high)`. `extend` carries it on past its ends.",
    ),
    f(
        "line.new",
        "first_point: chart.point, second_point: chart.point, xloc: string = \"bar_index\", extend: string = \"none\", color: color = #2962FF, style: string = \"solid\", width: int = 1, force_overlay: bool = false",
        "line",
        Host(|vm, a| drawings::from_points(vm, LINE, a)),
        "",
    ),
    f(
        "line.delete",
        "id: line",
        "void",
        Host(drawings::delete),
        "Removes a line.",
    ),
    f("line.copy", "id: line", "line", Host(drawings::copy), ""),
    f(
        "line.set_x1",
        "id: line, x: int",
        "void",
        Set(LINE, &[0]),
        "",
    ),
    f(
        "line.set_y1",
        "id: line, y: float",
        "void",
        Set(LINE, &[1]),
        "",
    ),
    f(
        "line.set_x2",
        "id: line, x: int",
        "void",
        Set(LINE, &[2]),
        "",
    ),
    f(
        "line.set_y2",
        "id: line, y: float",
        "void",
        Set(LINE, &[3]),
        "",
    ),
    f(
        "line.set_xy1",
        "id: line, x: int, y: float",
        "void",
        Set(LINE, &[0, 1]),
        "",
    ),
    f(
        "line.set_xy2",
        "id: line, x: int, y: float",
        "void",
        Set(LINE, &[2, 3]),
        "",
    ),
    f(
        "line.set_first_point",
        "id: line, point: chart.point",
        "void",
        Host(|vm, a| drawings::set_point(vm, a, [0, 1])),
        "",
    ),
    f(
        "line.set_second_point",
        "id: line, point: chart.point",
        "void",
        Host(|vm, a| drawings::set_point(vm, a, [2, 3])),
        "",
    ),
    f(
        "line.set_xloc",
        "id: line, x1: int, x2: int, xloc: string",
        "void",
        Set(LINE, &[0, 2, 4]),
        "",
    ),
    f(
        "line.set_extend",
        "id: line, extend: string",
        "void",
        Set(LINE, &[5]),
        "",
    ),
    f(
        "line.set_color",
        "id: line, color: color",
        "void",
        Set(LINE, &[6]),
        "",
    ),
    f(
        "line.set_style",
        "id: line, style: string",
        "void",
        Set(LINE, &[7]),
        "",
    ),
    f(
        "line.set_width",
        "id: line, width: int",
        "void",
        Set(LINE, &[8]),
        "",
    ),
    f("line.get_x1", "id: line", "int", Get(LINE, 0), ""),
    f("line.get_y1", "id: line", "float", Get(LINE, 1), ""),
    f("line.get_x2", "id: line", "int", Get(LINE, 2), ""),
    f("line.get_y2", "id: line", "float", Get(LINE, 3), ""),
    f(
        "line.get_price",
        "id: line, x: int",
        "float",
        Host(drawings::line_price),
        "Where the line stands on a bar.",
    ),
    // Labels
    f(
        "label.new",
        "x: int, y: float, text: string = \"\", xloc: string = \"bar_index\", yloc: string = \"price\", color: color = #2962FF, style: string = \"label_down\", textcolor: color = #FFFFFF, size: any = \"normal\", textalign: string = \"center\", tooltip: string = na, text_font_family: string = \"default\", force_overlay: bool = false, text_formatting: int = 0",
        "label",
        Make(LABEL),
        "Writes a text on the chart: `label.new(bar_index, high, \"Top\")`.",
    ),
    f(
        "label.new",
        "point: chart.point, text: string = \"\", xloc: string = \"bar_index\", yloc: string = \"price\", color: color = #2962FF, style: string = \"label_down\", textcolor: color = #FFFFFF, size: any = \"normal\", textalign: string = \"center\", tooltip: string = na, text_font_family: string = \"default\", force_overlay: bool = false, text_formatting: int = 0",
        "label",
        Host(|vm, a| drawings::from_points(vm, LABEL, a)),
        "",
    ),
    f(
        "label.delete",
        "id: label",
        "void",
        Host(drawings::delete),
        "Removes a label.",
    ),
    f("label.copy", "id: label", "label", Host(drawings::copy), ""),
    f(
        "label.set_x",
        "id: label, x: int",
        "void",
        Set(LABEL, &[0]),
        "",
    ),
    f(
        "label.set_y",
        "id: label, y: float",
        "void",
        Set(LABEL, &[1]),
        "",
    ),
    f(
        "label.set_xy",
        "id: label, x: int, y: float",
        "void",
        Set(LABEL, &[0, 1]),
        "",
    ),
    f(
        "label.set_point",
        "id: label, point: chart.point",
        "void",
        Host(|vm, a| drawings::set_point(vm, a, [0, 1])),
        "",
    ),
    f(
        "label.set_text",
        "id: label, text: string",
        "void",
        Set(LABEL, &[2]),
        "",
    ),
    f(
        "label.set_xloc",
        "id: label, x: int, xloc: string",
        "void",
        Set(LABEL, &[0, 3]),
        "",
    ),
    f(
        "label.set_yloc",
        "id: label, yloc: string",
        "void",
        Set(LABEL, &[4]),
        "",
    ),
    f(
        "label.set_color",
        "id: label, color: color",
        "void",
        Set(LABEL, &[5]),
        "",
    ),
    f(
        "label.set_style",
        "id: label, style: string",
        "void",
        Set(LABEL, &[6]),
        "",
    ),
    f(
        "label.set_textcolor",
        "id: label, textcolor: color",
        "void",
        Set(LABEL, &[7]),
        "",
    ),
    f(
        "label.set_size",
        "id: label, size: any",
        "void",
        Set(LABEL, &[8]),
        "",
    ),
    f(
        "label.set_textalign",
        "id: label, textalign: string",
        "void",
        Set(LABEL, &[9]),
        "",
    ),
    f(
        "label.set_tooltip",
        "id: label, tooltip: string",
        "void",
        Set(LABEL, &[10]),
        "",
    ),
    f(
        "label.set_text_font_family",
        "id: label, text_font_family: string",
        "void",
        Set(LABEL, &[11]),
        "",
    ),
    f(
        "label.set_text_formatting",
        "id: label, text_formatting: int",
        "void",
        Set(LABEL, &[13]),
        "",
    ),
    f("label.get_x", "id: label", "int", Get(LABEL, 0), ""),
    f("label.get_y", "id: label", "float", Get(LABEL, 1), ""),
    f("label.get_text", "id: label", "string", Get(LABEL, 2), ""),
    // Boxes
    f(
        "box.new",
        "left: int, top: float, right: int, bottom: float, border_color: color = #2962FF, border_width: int = 1, border_style: string = \"solid\", extend: string = \"none\", xloc: string = \"bar_index\", bgcolor: color = #2962FF, text: string = \"\", text_size: any = \"auto\", text_color: color = #000000, text_halign: string = \"center\", text_valign: string = \"center\", text_wrap: string = \"none\", text_font_family: string = \"default\", force_overlay: bool = false, text_formatting: int = 0",
        "box",
        Make(BOX),
        "Draws a rectangle: `box.new(bar_index - 10, high, bar_index, low, bgcolor = color.new(color.blue, 85))`.",
    ),
    f(
        "box.new",
        "top_left: chart.point, bottom_right: chart.point, border_color: color = #2962FF, border_width: int = 1, border_style: string = \"solid\", extend: string = \"none\", xloc: string = \"bar_index\", bgcolor: color = #2962FF, text: string = \"\", text_size: any = \"auto\", text_color: color = #000000, text_halign: string = \"center\", text_valign: string = \"center\", text_wrap: string = \"none\", text_font_family: string = \"default\", force_overlay: bool = false, text_formatting: int = 0",
        "box",
        Host(|vm, a| drawings::from_points(vm, BOX, a)),
        "",
    ),
    f(
        "box.delete",
        "id: box",
        "void",
        Host(drawings::delete),
        "Removes a box.",
    ),
    f("box.copy", "id: box", "box", Host(drawings::copy), ""),
    f(
        "box.set_left",
        "id: box, left: int",
        "void",
        Set(BOX, &[0]),
        "",
    ),
    f(
        "box.set_top",
        "id: box, top: float",
        "void",
        Set(BOX, &[1]),
        "",
    ),
    f(
        "box.set_right",
        "id: box, right: int",
        "void",
        Set(BOX, &[2]),
        "",
    ),
    f(
        "box.set_bottom",
        "id: box, bottom: float",
        "void",
        Set(BOX, &[3]),
        "",
    ),
    f(
        "box.set_lefttop",
        "id: box, left: int, top: float",
        "void",
        Set(BOX, &[0, 1]),
        "",
    ),
    f(
        "box.set_rightbottom",
        "id: box, right: int, bottom: float",
        "void",
        Set(BOX, &[2, 3]),
        "",
    ),
    f(
        "box.set_top_left_point",
        "id: box, point: chart.point",
        "void",
        Host(|vm, a| drawings::set_point(vm, a, [0, 1])),
        "",
    ),
    f(
        "box.set_bottom_right_point",
        "id: box, point: chart.point",
        "void",
        Host(|vm, a| drawings::set_point(vm, a, [2, 3])),
        "",
    ),
    f(
        "box.set_border_color",
        "id: box, color: color",
        "void",
        Set(BOX, &[4]),
        "",
    ),
    f(
        "box.set_border_width",
        "id: box, width: int",
        "void",
        Set(BOX, &[5]),
        "",
    ),
    f(
        "box.set_border_style",
        "id: box, style: string",
        "void",
        Set(BOX, &[6]),
        "",
    ),
    f(
        "box.set_extend",
        "id: box, extend: string",
        "void",
        Set(BOX, &[7]),
        "",
    ),
    f(
        "box.set_xloc",
        "id: box, left: int, right: int, xloc: string",
        "void",
        Set(BOX, &[0, 2, 8]),
        "",
    ),
    f(
        "box.set_bgcolor",
        "id: box, color: color",
        "void",
        Set(BOX, &[9]),
        "",
    ),
    f(
        "box.set_text",
        "id: box, text: string",
        "void",
        Set(BOX, &[10]),
        "",
    ),
    f(
        "box.set_text_size",
        "id: box, text_size: any",
        "void",
        Set(BOX, &[11]),
        "",
    ),
    f(
        "box.set_text_color",
        "id: box, text_color: color",
        "void",
        Set(BOX, &[12]),
        "",
    ),
    f(
        "box.set_text_halign",
        "id: box, text_halign: string",
        "void",
        Set(BOX, &[13]),
        "",
    ),
    f(
        "box.set_text_valign",
        "id: box, text_valign: string",
        "void",
        Set(BOX, &[14]),
        "",
    ),
    f(
        "box.set_text_wrap",
        "id: box, text_wrap: string",
        "void",
        Set(BOX, &[15]),
        "",
    ),
    f(
        "box.set_text_font_family",
        "id: box, text_font_family: string",
        "void",
        Set(BOX, &[16]),
        "",
    ),
    f(
        "box.set_text_formatting",
        "id: box, text_formatting: int",
        "void",
        Set(BOX, &[18]),
        "",
    ),
    f("box.get_left", "id: box", "int", Get(BOX, 0), ""),
    f("box.get_top", "id: box", "float", Get(BOX, 1), ""),
    f("box.get_right", "id: box", "int", Get(BOX, 2), ""),
    f("box.get_bottom", "id: box", "float", Get(BOX, 3), ""),
    // Fills between lines, and lines through many points
    f(
        "linefill.new",
        "line1: line, line2: line, color: color",
        "linefill",
        Make(Kind::Linefill),
        "Colors the area between two lines.",
    ),
    f(
        "linefill.delete",
        "id: linefill",
        "void",
        Host(drawings::delete),
        "",
    ),
    f(
        "linefill.set_color",
        "id: linefill, color: color",
        "void",
        Set(Kind::Linefill, &[2]),
        "",
    ),
    f(
        "linefill.get_line1",
        "id: linefill",
        "line",
        Get(Kind::Linefill, 0),
        "",
    ),
    f(
        "linefill.get_line2",
        "id: linefill",
        "line",
        Get(Kind::Linefill, 1),
        "",
    ),
    f(
        "polyline.new",
        "points: array<chart.point>, curved: bool = false, closed: bool = false, xloc: string = \"bar_index\", line_color: color = #2962FF, fill_color: color = na, line_style: string = \"solid\", line_width: int = 1, force_overlay: bool = false",
        "polyline",
        Host(drawings::polyline),
        "Draws a line through many points.",
    ),
    f(
        "polyline.delete",
        "id: polyline",
        "void",
        Host(drawings::delete),
        "",
    ),
    // Tables
    f(
        "table.new",
        "position: string, columns: int, rows: int, bgcolor: color = na, frame_color: color = na, frame_width: int = 0, border_color: color = na, border_width: int = 0, force_overlay: bool = false",
        "table",
        Host(drawings::table),
        "A table that stays in a corner of the chart: `t = table.new(position.top_right, 2, 3)`.",
    ),
    f(
        "table.cell",
        "table_id: table, column: int, row: int, text: string = \"\", width: float = 0, height: float = 0, text_color: color = #000000, text_halign: string = \"center\", text_valign: string = \"center\", text_size: any = \"normal\", bgcolor: color = na, tooltip: string = na, text_font_family: string = \"default\", text_formatting: int = 0",
        "void",
        Host(drawings::cell),
        "Writes in a cell of a table, counted from 0.",
    ),
    f(
        "table.delete",
        "table_id: table",
        "void",
        Host(drawings::delete),
        "Removes a table.",
    ),
    f(
        "table.clear",
        "table_id: table, start_column: int, start_row: int, end_column: int = na, end_row: int = na",
        "void",
        Host(drawings::clear_cells),
        "Empties cells.",
    ),
    f(
        "table.merge_cells",
        "table_id: table, start_column: int, start_row: int, end_column: int, end_row: int",
        "void",
        Host(drawings::merge_cells),
        "Makes one cell of several.",
    ),
    f(
        "table.set_position",
        "table_id: table, position: string",
        "void",
        Host(|vm, a| drawings::set_table(vm, a, 0)),
        "",
    ),
    f(
        "table.set_bgcolor",
        "table_id: table, bgcolor: color",
        "void",
        Host(|vm, a| drawings::set_table(vm, a, 3)),
        "",
    ),
    f(
        "table.set_frame_color",
        "table_id: table, frame_color: color",
        "void",
        Host(|vm, a| drawings::set_table(vm, a, 4)),
        "",
    ),
    f(
        "table.set_frame_width",
        "table_id: table, frame_width: int",
        "void",
        Host(|vm, a| drawings::set_table(vm, a, 5)),
        "",
    ),
    f(
        "table.set_border_color",
        "table_id: table, border_color: color",
        "void",
        Host(|vm, a| drawings::set_table(vm, a, 6)),
        "",
    ),
    f(
        "table.set_border_width",
        "table_id: table, border_width: int",
        "void",
        Host(|vm, a| drawings::set_table(vm, a, 7)),
        "",
    ),
    f(
        "table.cell_set_text",
        "table_id: table, column: int, row: int, text: string",
        "void",
        Host(|vm, a| drawings::set_cell(vm, a, 0)),
        "",
    ),
    f(
        "table.cell_set_text_color",
        "table_id: table, column: int, row: int, text_color: color",
        "void",
        Host(|vm, a| drawings::set_cell(vm, a, 3)),
        "",
    ),
    f(
        "table.cell_set_text_halign",
        "table_id: table, column: int, row: int, text_halign: string",
        "void",
        Host(|vm, a| drawings::set_cell(vm, a, 4)),
        "",
    ),
    f(
        "table.cell_set_text_valign",
        "table_id: table, column: int, row: int, text_valign: string",
        "void",
        Host(|vm, a| drawings::set_cell(vm, a, 5)),
        "",
    ),
    f(
        "table.cell_set_text_size",
        "table_id: table, column: int, row: int, text_size: any",
        "void",
        Host(|vm, a| drawings::set_cell(vm, a, 6)),
        "",
    ),
    f(
        "table.cell_set_bgcolor",
        "table_id: table, column: int, row: int, bgcolor: color",
        "void",
        Host(|vm, a| drawings::set_cell(vm, a, 7)),
        "",
    ),
    f(
        "table.cell_set_tooltip",
        "table_id: table, column: int, row: int, tooltip: string",
        "void",
        Host(|vm, a| drawings::set_cell(vm, a, 8)),
        "",
    ),
    f(
        "table.cell_set_width",
        "table_id: table, column: int, row: int, width: float",
        "void",
        Host(|vm, a| drawings::set_cell(vm, a, 1)),
        "",
    ),
    f(
        "table.cell_set_height",
        "table_id: table, column: int, row: int, height: float",
        "void",
        Host(|vm, a| drawings::set_cell(vm, a, 2)),
        "",
    ),
];

/// The variables.
pub static VARIABLES: &[Variable] = &[
    v(
        "open",
        "float",
        Read::Bar(Field::Open),
        "First price of the bar.",
    ),
    v(
        "high",
        "float",
        Read::Bar(Field::High),
        "Highest price of the bar.",
    ),
    v(
        "low",
        "float",
        Read::Bar(Field::Low),
        "Lowest price of the bar.",
    ),
    v(
        "close",
        "float",
        Read::Bar(Field::Close),
        "Last price of the bar. `close[1]` is the bar before.",
    ),
    v(
        "volume",
        "float",
        Read::Bar(Field::Volume),
        "How much was traded in the bar.",
    ),
    v(
        "hl2",
        "float",
        Read::Bar(Field::Hl2),
        "Middle of the bar: (high + low) / 2.",
    ),
    v(
        "hlc3",
        "float",
        Read::Bar(Field::Hlc3),
        "Typical price: (high + low + close) / 3.",
    ),
    v(
        "ohlc4",
        "float",
        Read::Bar(Field::Ohlc4),
        "Mean of the four prices.",
    ),
    v(
        "hlcc4",
        "float",
        Read::Bar(Field::Hlcc4),
        "(high + low + close + close) / 4.",
    ),
    v(
        "bar_index",
        "int",
        Read::Bar(Field::Index),
        "Number of the bar, 0 for the oldest.",
    ),
    v(
        "time",
        "int",
        Read::Bar(Field::Time),
        "When the bar opened, in milliseconds since 1970.",
    ),
    v(
        "time_close",
        "int",
        Read::Bar(Field::TimeClose),
        "When the bar closes.",
    ),
    v(
        "last_bar_index",
        "int",
        Read::Host(|vm| Value::Num(vm.market.time.len() as f64 - 1.0)),
        "Number of the newest bar.",
    ),
    v(
        "last_bar_time",
        "int",
        Read::Host(|vm| Value::Num(vm.market.time.last().map_or(f64::NAN, |t| *t as f64))),
        "When the newest bar opened.",
    ),
    v(
        "timenow",
        "int",
        Read::Host(|vm| Value::Num(vm.now() as f64)),
        "The time of the newest data: when the newest bar closes, or the clock of the app on a live chart.",
    ),
    v(
        "time_tradingday",
        "int",
        Read::Host(|vm| vm.trading_day()),
        "Midnight of the bar's day, UTC.",
    ),
    v(
        "year",
        "int",
        Read::Host(|vm| vm.date(|m| m.year)),
        "Year of the bar.",
    ),
    v(
        "month",
        "int",
        Read::Host(|vm| vm.date(|m| m.month)),
        "Month of the bar, 1 to 12.",
    ),
    v(
        "weekofyear",
        "int",
        Read::Host(|vm| vm.date(super::calendar::week_of_year)),
        "Week of the bar, 1 to 53.",
    ),
    v(
        "dayofmonth",
        "int",
        Read::Host(|vm| vm.date(|m| m.day)),
        "Day of the month of the bar.",
    ),
    v(
        "dayofweek",
        "int",
        Read::Host(|vm| vm.date(|m| m.weekday)),
        "Day of the week of the bar, 1 for Sunday; compare with `dayofweek.monday`.",
    ),
    v(
        "hour",
        "int",
        Read::Host(|vm| vm.date(|m| m.hour)),
        "Hour the bar opened, 0 to 23.",
    ),
    v(
        "minute",
        "int",
        Read::Host(|vm| vm.date(|m| m.minute)),
        "Minute the bar opened.",
    ),
    v(
        "second",
        "int",
        Read::Host(|vm| vm.date(|m| m.second)),
        "Second the bar opened.",
    ),
    v(
        "barstate.isfirst",
        "bool",
        Read::Host(|vm| Value::Bool(vm.market.at == 0)),
        "Whether this is the oldest bar.",
    ),
    v(
        "barstate.islast",
        "bool",
        Read::Host(|vm| Value::Bool(vm.is_last())),
        "Whether this is the newest bar.",
    ),
    v(
        "barstate.ishistory",
        "bool",
        Read::Host(|vm| Value::Bool(!vm.is_open())),
        "Whether the bar had closed when the script ran.",
    ),
    v(
        "barstate.isrealtime",
        "bool",
        Read::Host(|vm| Value::Bool(vm.is_open())),
        "Whether the bar is still trading.",
    ),
    v(
        "barstate.isnew",
        "bool",
        Read::Host(|_| Value::Bool(true)),
        "Whether this is the first run on the bar.",
    ),
    v(
        "barstate.isconfirmed",
        "bool",
        Read::Host(|vm| Value::Bool(!vm.is_open())),
        "Whether the bar has closed.",
    ),
    v(
        "barstate.islastconfirmedhistory",
        "bool",
        Read::Host(|vm| Value::Bool(vm.is_last_closed())),
        "Whether this is the newest bar that has closed.",
    ),
    v(
        "syminfo.ticker",
        "string",
        Read::Host(|vm| vm.symbol(false)),
        "Name of the market, such as BTCUSDT.",
    ),
    v(
        "syminfo.tickerid",
        "string",
        Read::Host(|vm| vm.symbol(true)),
        "Name of the market with its venue.",
    ),
    v(
        "syminfo.main_tickerid",
        "string",
        Read::Host(|vm| vm.symbol(true)),
        "Name of the chart's market with its venue.",
    ),
    v(
        "syminfo.root",
        "string",
        Read::Host(|vm| vm.symbol(false)),
        "Name of the market without a contract month.",
    ),
    v(
        "syminfo.prefix",
        "string",
        Read::Host(|vm| Value::Str(vm.options().venue.to_uppercase().into())),
        "The venue.",
    ),
    v(
        "syminfo.description",
        "string",
        Read::Host(|vm| vm.symbol(false)),
        "Name of the market.",
    ),
    v(
        "syminfo.type",
        "string",
        Read::Host(|vm| vm.kind()),
        "Kind of market: crypto, stock, forex, futures or option.",
    ),
    v(
        "syminfo.currency",
        "string",
        Read::Host(|vm| vm.currencies(true)),
        "What prices are quoted in.",
    ),
    v(
        "syminfo.basecurrency",
        "string",
        Read::Host(|vm| vm.currencies(false)),
        "What is traded.",
    ),
    v(
        "syminfo.mintick",
        "float",
        Read::Host(|vm| Value::Num(vm.mintick())),
        "Smallest price step.",
    ),
    v(
        "syminfo.minmove",
        "int",
        Read::Host(|_| Value::Num(1.0)),
        "Smallest price step in units of 1 / `syminfo.pricescale`.",
    ),
    v(
        "syminfo.pricescale",
        "int",
        Read::Host(|vm| Value::Num(libm::round(1.0 / vm.mintick()).max(1.0))),
        "Price steps in one unit of price.",
    ),
    v(
        "syminfo.pointvalue",
        "float",
        Read::Host(|_| Value::Num(1.0)),
        "Value of one point of price.",
    ),
    v(
        "syminfo.timezone",
        "string",
        Read::Host(|vm| Value::Str(vm.options().timezone.clone().into())),
        "Time zone of the market.",
    ),
    v(
        "syminfo.session",
        "string",
        Read::Host(|_| Value::text("regular")),
        "Kind of session on the chart.",
    ),
    v(
        "syminfo.volumetype",
        "string",
        Read::Host(|_| Value::text("base")),
        "What volume is counted in.",
    ),
    v(
        "timeframe.period",
        "string",
        Read::Host(|vm| Value::Str(vm.period().into())),
        "Timeframe of the bars, such as 60 or 1D.",
    ),
    v(
        "timeframe.main_period",
        "string",
        Read::Host(|vm| Value::Str(vm.main_period().into())),
        "Timeframe of the chart, also inside `request.security`.",
    ),
    v(
        "timeframe.multiplier",
        "int",
        Read::Host(|vm| Value::Num(vm.timeframe().count as f64)),
        "Number in the timeframe: 5 for five minutes.",
    ),
    v(
        "timeframe.isintraday",
        "bool",
        Read::Host(|vm| Value::Bool(vm.timeframe().seconds() < 86_400)),
        "Whether bars are shorter than a day.",
    ),
    v(
        "timeframe.isdwm",
        "bool",
        Read::Host(|vm| Value::Bool(vm.timeframe().seconds() >= 86_400)),
        "Whether bars are days, weeks or months.",
    ),
    v(
        "timeframe.isdaily",
        "bool",
        Read::Host(|vm| Value::Bool(vm.is_unit(super::calendar::Unit::Day))),
        "Whether bars are days.",
    ),
    v(
        "timeframe.isweekly",
        "bool",
        Read::Host(|vm| Value::Bool(vm.is_unit(super::calendar::Unit::Week))),
        "Whether bars are weeks.",
    ),
    v(
        "timeframe.ismonthly",
        "bool",
        Read::Host(|vm| Value::Bool(vm.is_unit(super::calendar::Unit::Month))),
        "Whether bars are months.",
    ),
    v(
        "timeframe.isminutes",
        "bool",
        Read::Host(|vm| Value::Bool(vm.is_unit(super::calendar::Unit::Minute))),
        "Whether bars are minutes or hours.",
    ),
    v(
        "timeframe.isseconds",
        "bool",
        Read::Host(|vm| Value::Bool(vm.is_unit(super::calendar::Unit::Second))),
        "Whether bars are seconds.",
    ),
    v(
        "timeframe.isticks",
        "bool",
        Read::Host(|_| Value::Bool(false)),
        "Whether bars are ticks.",
    ),
    v(
        "session.ismarket",
        "bool",
        Read::Host(|_| Value::Bool(true)),
        "Whether the bar is in regular hours.",
    ),
    v(
        "session.ispremarket",
        "bool",
        Read::Host(|_| Value::Bool(false)),
        "Whether the bar is before regular hours.",
    ),
    v(
        "session.ispostmarket",
        "bool",
        Read::Host(|_| Value::Bool(false)),
        "Whether the bar is after regular hours.",
    ),
    v(
        "chart.fg_color",
        "color",
        Read::Host(|vm| Value::Color(vm.options().foreground)),
        "A color that stands out from the chart's background.",
    ),
    v(
        "chart.bg_color",
        "color",
        Read::Host(|vm| Value::Color(vm.options().background)),
        "The chart's background.",
    ),
    v(
        "chart.is_standard",
        "bool",
        Read::Host(|_| Value::Bool(true)),
        "Whether the chart shows the market's own prices.",
    ),
    v(
        "chart.is_heikinashi",
        "bool",
        Read::Host(|_| Value::Bool(false)),
        "Whether the chart shows Heikin-Ashi candles.",
    ),
    v(
        "chart.is_renko",
        "bool",
        Read::Host(|_| Value::Bool(false)),
        "Whether the chart shows Renko bricks.",
    ),
    v(
        "chart.left_visible_bar_time",
        "int",
        Read::Host(|vm| Value::Num(vm.market.time.first().map_or(f64::NAN, |t| *t as f64))),
        "Time of the oldest bar.",
    ),
    v(
        "chart.right_visible_bar_time",
        "int",
        Read::Host(|vm| Value::Num(vm.market.time.last().map_or(f64::NAN, |t| *t as f64))),
        "Time of the newest bar.",
    ),
    v(
        "line.all",
        "array<line>",
        Read::Host(|vm| vm.all(LINE)),
        "Every line on the chart.",
    ),
    v(
        "label.all",
        "array<label>",
        Read::Host(|vm| vm.all(LABEL)),
        "Every label on the chart.",
    ),
    v(
        "box.all",
        "array<box>",
        Read::Host(|vm| vm.all(BOX)),
        "Every box on the chart.",
    ),
    v(
        "linefill.all",
        "array<linefill>",
        Read::Host(|vm| vm.all(Kind::Linefill)),
        "Every fill between lines.",
    ),
    v(
        "polyline.all",
        "array<polyline>",
        Read::Host(|vm| vm.all(Kind::Polyline)),
        "Every polyline.",
    ),
    v(
        "table.all",
        "array<table>",
        Read::Host(|vm| vm.all(Kind::Table)),
        "Every table.",
    ),
    v(
        "ta.tr",
        "float",
        Read::Site(ta::tr),
        "True range: the bar's height with the gap from the last close.",
    ),
    v(
        "ta.vwap",
        "float",
        Read::Site(ta::vwap_variable),
        "Average price weighted by volume, from the start of each day.",
    ),
    v("ta.obv", "float", Read::Site(ta::obv), "On-balance volume."),
    v(
        "ta.accdist",
        "float",
        Read::Site(ta::accdist),
        "Accumulation and distribution.",
    ),
    v(
        "ta.pvt",
        "float",
        Read::Site(ta::pvt),
        "Price volume trend.",
    ),
    v(
        "ta.nvi",
        "float",
        Read::Site(ta::nvi),
        "Negative volume index.",
    ),
    v(
        "ta.pvi",
        "float",
        Read::Site(ta::pvi),
        "Positive volume index.",
    ),
    v(
        "ta.iii",
        "float",
        Read::Site(ta::iii),
        "Intraday intensity index.",
    ),
    v(
        "ta.wad",
        "float",
        Read::Site(ta::wad),
        "Williams accumulation and distribution.",
    ),
    v(
        "ta.wvad",
        "float",
        Read::Site(ta::wvad),
        "Williams variable accumulation and distribution.",
    ),
];

use Fixed::{Color, Int, Num, Str};

/// The constants.
pub static CONSTANTS: &[Constant] = &[
    c("color.aqua", Color(0x00BC_D4FF)),
    c("color.black", Color(0x363A_45FF)),
    c("color.blue", Color(0x2962_FFFF)),
    c("color.fuchsia", Color(0xE040_FBFF)),
    c("color.gray", Color(0x787B_86FF)),
    c("color.green", Color(0x4CAF_50FF)),
    c("color.lime", Color(0x00E6_76FF)),
    c("color.maroon", Color(0x880E_4FFF)),
    c("color.navy", Color(0x311B_92FF)),
    c("color.olive", Color(0x8080_00FF)),
    c("color.orange", Color(0xFF98_00FF)),
    c("color.purple", Color(0x9C27_B0FF)),
    c("color.red", Color(0xF236_45FF)),
    c("color.silver", Color(0xB2B5_BEFF)),
    c("color.teal", Color(0x0899_81FF)),
    c("color.white", Color(0xFFFF_FFFF)),
    c("color.yellow", Color(0xFDD8_35FF)),
    c("math.pi", Num(std::f64::consts::PI)),
    c("math.e", Num(std::f64::consts::E)),
    c("math.phi", Num(1.618_033_988_749_895)),
    c("math.rphi", Num(0.618_033_988_749_895)),
    c("plot.style_line", Str("line")),
    c("plot.style_linebr", Str("linebr")),
    c("plot.style_stepline", Str("stepline")),
    c("plot.style_stepline_diamond", Str("stepline_diamond")),
    c("plot.style_steplinebr", Str("steplinebr")),
    c("plot.style_histogram", Str("histogram")),
    c("plot.style_columns", Str("columns")),
    c("plot.style_area", Str("area")),
    c("plot.style_areabr", Str("areabr")),
    c("plot.style_circles", Str("circles")),
    c("plot.style_cross", Str("cross")),
    c("plot.linestyle_solid", Str("solid")),
    c("plot.linestyle_dashed", Str("dashed")),
    c("plot.linestyle_dotted", Str("dotted")),
    c("hline.style_solid", Str("solid")),
    c("hline.style_dashed", Str("dashed")),
    c("hline.style_dotted", Str("dotted")),
    c("shape.xcross", Str("xcross")),
    c("shape.cross", Str("cross")),
    c("shape.circle", Str("circle")),
    c("shape.square", Str("square")),
    c("shape.diamond", Str("diamond")),
    c("shape.triangleup", Str("triangleup")),
    c("shape.triangledown", Str("triangledown")),
    c("shape.arrowup", Str("arrowup")),
    c("shape.arrowdown", Str("arrowdown")),
    c("shape.flag", Str("flag")),
    c("shape.labelup", Str("labelup")),
    c("shape.labeldown", Str("labeldown")),
    c("location.abovebar", Str("abovebar")),
    c("location.belowbar", Str("belowbar")),
    c("location.top", Str("top")),
    c("location.bottom", Str("bottom")),
    c("location.absolute", Str("absolute")),
    c("size.auto", Str("auto")),
    c("size.tiny", Str("tiny")),
    c("size.small", Str("small")),
    c("size.normal", Str("normal")),
    c("size.large", Str("large")),
    c("size.huge", Str("huge")),
    c("line.style_solid", Str("solid")),
    c("line.style_dashed", Str("dashed")),
    c("line.style_dotted", Str("dotted")),
    c("line.style_arrow_left", Str("arrow_left")),
    c("line.style_arrow_right", Str("arrow_right")),
    c("line.style_arrow_both", Str("arrow_both")),
    c("label.style_none", Str("none")),
    c("label.style_xcross", Str("xcross")),
    c("label.style_cross", Str("cross")),
    c("label.style_triangleup", Str("triangleup")),
    c("label.style_triangledown", Str("triangledown")),
    c("label.style_flag", Str("flag")),
    c("label.style_circle", Str("circle")),
    c("label.style_arrowup", Str("arrowup")),
    c("label.style_arrowdown", Str("arrowdown")),
    c("label.style_label_up", Str("label_up")),
    c("label.style_label_down", Str("label_down")),
    c("label.style_label_left", Str("label_left")),
    c("label.style_label_right", Str("label_right")),
    c("label.style_label_lower_left", Str("label_lower_left")),
    c("label.style_label_lower_right", Str("label_lower_right")),
    c("label.style_label_upper_left", Str("label_upper_left")),
    c("label.style_label_upper_right", Str("label_upper_right")),
    c("label.style_label_center", Str("label_center")),
    c("label.style_square", Str("square")),
    c("label.style_diamond", Str("diamond")),
    c("label.style_text_outline", Str("text_outline")),
    c("extend.none", Str("none")),
    c("extend.left", Str("left")),
    c("extend.right", Str("right")),
    c("extend.both", Str("both")),
    c("xloc.bar_index", Str("bar_index")),
    c("xloc.bar_time", Str("bar_time")),
    c("yloc.price", Str("price")),
    c("yloc.abovebar", Str("abovebar")),
    c("yloc.belowbar", Str("belowbar")),
    c("text.align_left", Str("left")),
    c("text.align_center", Str("center")),
    c("text.align_right", Str("right")),
    c("text.align_top", Str("top")),
    c("text.align_bottom", Str("bottom")),
    c("text.wrap_auto", Str("auto")),
    c("text.wrap_none", Str("none")),
    c("text.format_none", Int(0)),
    c("text.format_bold", Int(1)),
    c("text.format_italic", Int(2)),
    c("font.family_default", Str("default")),
    c("font.family_monospace", Str("monospace")),
    c("position.top_left", Str("top_left")),
    c("position.top_center", Str("top_center")),
    c("position.top_right", Str("top_right")),
    c("position.middle_left", Str("middle_left")),
    c("position.middle_center", Str("middle_center")),
    c("position.middle_right", Str("middle_right")),
    c("position.bottom_left", Str("bottom_left")),
    c("position.bottom_center", Str("bottom_center")),
    c("position.bottom_right", Str("bottom_right")),
    c("display.none", Int(0)),
    c("display.pane", Int(1)),
    c("display.data_window", Int(2)),
    c("display.price_scale", Int(4)),
    c("display.status_line", Int(8)),
    c("display.pine_screener", Int(16)),
    c("display.all", Int(31)),
    c("format.inherit", Str("inherit")),
    c("format.price", Str("price")),
    c("format.volume", Str("volume")),
    c("format.percent", Str("percent")),
    c("format.mintick", Str("mintick")),
    c("scale.left", Str("left")),
    c("scale.right", Str("right")),
    c("scale.none", Str("none")),
    c("order.ascending", Str("ascending")),
    c("order.descending", Str("descending")),
    c("alert.freq_all", Str("all")),
    c("alert.freq_once_per_bar", Str("once_per_bar")),
    c("alert.freq_once_per_bar_close", Str("once_per_bar_close")),
    c("barmerge.gaps_on", Str("gaps_on")),
    c("barmerge.gaps_off", Str("gaps_off")),
    c("barmerge.lookahead_on", Str("lookahead_on")),
    c("barmerge.lookahead_off", Str("lookahead_off")),
    c("session.regular", Str("regular")),
    c("session.extended", Str("extended")),
    c("adjustment.none", Str("none")),
    c("adjustment.splits", Str("splits")),
    c("adjustment.dividends", Str("dividends")),
    c("currency.NONE", Str("")),
    c("currency.USD", Str("USD")),
    c("currency.EUR", Str("EUR")),
    c("currency.GBP", Str("GBP")),
    c("currency.JPY", Str("JPY")),
    c("currency.BTC", Str("BTC")),
    c("currency.ETH", Str("ETH")),
    c("dayofweek.sunday", Int(1)),
    c("dayofweek.monday", Int(2)),
    c("dayofweek.tuesday", Int(3)),
    c("dayofweek.wednesday", Int(4)),
    c("dayofweek.thursday", Int(5)),
    c("dayofweek.friday", Int(6)),
    c("dayofweek.saturday", Int(7)),
];

/// Functions of the language that are not here yet, or can never be.
pub static MISSING: &[(&str, &str)] = &[
    ("matrix.", "Matrices are not available here yet"),
    (
        "strategy.",
        "Orders are not available in an indicator. Backtest rules in the Strategy Tester",
    ),
    (
        "request.security_lower_tf",
        "Smaller timeframes than the chart's are not available here yet",
    ),
    (
        "request.footprint",
        "Footprints are not available to scripts yet",
    ),
    (
        "request.",
        "Only request.security is available: financial, economic and seed data are not",
    ),
    (
        "ticker.",
        "Of ticker.*, only ticker.heikinashi and ticker.standard are available",
    ),
    (
        "str.match",
        "Regular expressions are not available here yet",
    ),
    (
        "ta.pivot_point_levels",
        "ta.pivot_point_levels is not available here yet. The Pivot Points indicator draws them",
    ),
    (
        "ta.requestUpAndDownVolume",
        "Volume by direction is not available to scripts yet",
    ),
    ("tile.", "Tiles are not available here"),
    ("earnings.", "Earnings are not available to scripts"),
    ("dividends.", "Dividends are not available to scripts"),
    ("splits.", "Splits are not available to scripts"),
];

/// What names were called before version 5.
pub static OLD_NAMES: &[(&str, &str)] = &[
    ("study", "indicator"),
    ("security", "request.security"),
    ("tostring", "str.tostring"),
    ("tonumber", "str.tonumber"),
    ("heikinashi", "ticker.heikinashi"),
    ("tickerid", "syminfo.tickerid"),
    ("ticker", "syminfo.ticker"),
    ("period", "timeframe.period"),
    ("resolution", "timeframe.period"),
    ("isintraday", "timeframe.isintraday"),
    ("isdaily", "timeframe.isdaily"),
    ("isweekly", "timeframe.isweekly"),
    ("ismonthly", "timeframe.ismonthly"),
    ("isdwm", "timeframe.isdwm"),
    ("interval", "timeframe.multiplier"),
    ("n", "bar_index"),
    ("rgb", "color.rgb"),
    ("sum", "math.sum"),
    ("max", "math.max"),
    ("min", "math.min"),
];

/// Namespaces whose functions stood without them before version 5.
pub const OLD_PREFIXES: [&str; 3] = ["ta.", "math.", "str."];

struct Index {
    functions: HashMap<&'static str, Vec<usize>>,
    variables: HashMap<&'static str, usize>,
    constants: HashMap<&'static str, usize>,
}

fn index() -> &'static Index {
    static INDEX: OnceLock<Index> = OnceLock::new();
    INDEX.get_or_init(|| {
        let mut functions: HashMap<&'static str, Vec<usize>> = HashMap::new();
        for (i, function) in FUNCTIONS.iter().enumerate() {
            functions.entry(function.name).or_default().push(i);
        }
        Index {
            functions,
            variables: VARIABLES
                .iter()
                .enumerate()
                .map(|(i, v)| (v.name, i))
                .collect(),
            constants: CONSTANTS
                .iter()
                .enumerate()
                .map(|(i, c)| (c.name, i))
                .collect(),
        }
    })
}

/// The overloads of a function.
pub fn functions(name: &str) -> &'static [usize] {
    index().functions.get(name).map_or(&[], Vec::as_slice)
}

/// A variable by name.
pub fn variable(name: &str) -> Option<&'static Variable> {
    index().variables.get(name).map(|i| &VARIABLES[*i])
}

/// A constant by name.
pub fn constant(name: &str) -> Option<&'static Constant> {
    index().constants.get(name).map(|i| &CONSTANTS[*i])
}

/// Whether `name` starts anything of the library: `ta` of `ta.sma`.
pub fn is_namespace(name: &str) -> bool {
    let inside = |full: &str| {
        full.strip_prefix(name)
            .is_some_and(|rest| rest.starts_with('.'))
    };
    let idx = index();
    idx.functions.keys().any(|n| inside(n))
        || idx.variables.keys().any(|n| inside(n))
        || idx.constants.keys().any(|n| inside(n))
        || MISSING.iter().any(|(n, _)| inside(n))
}
