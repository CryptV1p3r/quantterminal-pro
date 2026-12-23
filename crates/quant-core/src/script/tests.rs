//! Scripts from text to output: the rules of the language. What `ta.*` calculates is held to the
//! pinned references in `tests/script.rs`.

use serde_json::{Value as Json, json};

use super::*;

/// Ten hourly bars from 2025-01-06 00:00 UTC, a Monday.
const CLOSES: [f64; 10] = [10.0, 11.0, 12.0, 11.0, 10.0, 9.0, 10.0, 12.0, 14.0, 13.0];
const START: i64 = 1_736_121_600_000;
const HOUR: i64 = 3_600_000;

fn run_on(source: &str, closes: &[f64], step: i64, options: &RunOptions) -> Output {
    let script = compile(source);
    assert!(script.is_ok(), "{source}\n{:?}", script.diagnostics());
    let ts: Vec<i64> = (0..)
        .take(closes.len())
        .map(|i: i64| START + i * step)
        .collect();
    let open: Vec<f64> = std::iter::once(closes[0])
        .chain(closes.iter().copied())
        .take(closes.len())
        .collect();
    let high: Vec<f64> = open
        .iter()
        .zip(closes)
        .map(|(a, b)| a.max(*b) + 1.0)
        .collect();
    let low: Vec<f64> = open
        .iter()
        .zip(closes)
        .map(|(a, b)| a.min(*b) - 1.0)
        .collect();
    let volume: Vec<f64> = (1..)
        .take(closes.len())
        .map(|i: i32| f64::from(i) * 10.0)
        .collect();
    script.run(
        &ScriptBars {
            ts: &ts,
            open: &open,
            high: &high,
            low: &low,
            close: closes,
            volume: &volume,
        },
        options,
    )
}

fn options() -> RunOptions {
    RunOptions {
        symbol: "BTCUSDT".into(),
        venue: "binance".into(),
        mintick: 0.01,
        ..RunOptions::default()
    }
}

fn run(body: &str) -> Output {
    let output = run_on(
        &format!("//@version=6\nindicator(\"t\", overlay = true)\n{body}\n"),
        &CLOSES,
        HOUR,
        &options(),
    );
    assert!(output.error.is_none(), "{body}\n{:?}", output.error);
    output
}

/// What the script writes to the console on the last bar, one text per call.
fn said(body: &str) -> Vec<String> {
    run(body)
        .messages
        .iter()
        .filter(|m| m.bar == CLOSES.len() - 1)
        .map(|m| m.text.clone())
        .collect()
}

/// The first plot on every bar, -1 where it has no value.
fn plotted(body: &str) -> Vec<f64> {
    run(body).plots[0].numbers[0]
        .iter()
        .map(|x| if x.is_nan() { -1.0 } else { *x })
        .collect()
}

fn problems(body: &str) -> Vec<String> {
    let script = compile(&format!("//@version=6\nindicator(\"t\")\n{body}\n"));
    script
        .diagnostics()
        .iter()
        .filter(|d| d.severity == Severity::Error)
        .map(|d| format!("{}:{} {}", d.line, d.column, d.message))
        .collect()
}

/// `log.info` for each expression, and what they are expected to say.
fn check(prelude: &str, cases: &[(&str, &str)]) {
    let calls: String = cases.iter().fold(String::new(), |all, (code, _)| {
        format!("{all}    log.info(str.tostring({code}))\n")
    });
    let said = said(&format!("{prelude}\nif barstate.islast\n{calls}"));
    assert_eq!(said.len(), cases.len());
    for ((code, wanted), got) in cases.iter().zip(said) {
        assert_eq!(got, *wanted, "{code}");
    }
}

#[test]
fn numbers_and_conditions() {
    check(
        "int seven = 7\nfloat nothing = na",
        &[
            ("1 + 2 * 3 - 4 / 2", "5"),
            ("(1 + 2) * 3", "9"),
            ("-seven % 3", "-1"),
            ("seven / 2", "3.5"),
            ("7 / 2", "3.5"),
            ("nz(nothing)", "0"),
            ("nz(nothing, 4)", "4"),
            ("1 / 0", "NaN"),
            ("nothing == nothing", "false"),
            ("nothing != 1", "false"),
            ("na(nothing + 1)", "true"),
            ("not (nothing > 1)", "true"),
            ("true and not false or false", "true"),
            (
                "close > 12 ? \"high\" : close > 5 ? \"middle\" : \"low\"",
                "high",
            ),
            ("#ff8000 == color.rgb(255, 128, 0)", "true"),
            ("1e3", "1000"),
            (".5 * 2", "1"),
            ("\"a\" + 'b' + \"\\\"c\\\"\"", "ab\"c\""),
            ("int(3.9)", "3"),
            ("math.round(2.5)", "3"),
            ("math.round(-2.5)", "-2"),
            ("math.round(1.2345, 2)", "1.23"),
            ("math.max(1, seven, 3)", "7"),
            ("math.avg(1, 2, 6)", "3"),
            ("math.sign(-3)", "-1"),
            ("math.pow(2, 10)", "1024"),
            ("math.round_to_mintick(1.23456)", "1.23"),
        ],
    );
}

#[test]
fn texts() {
    check(
        "string s = \"Hello, World\"",
        &[
            ("str.length(s)", "12"),
            ("str.upper(s)", "HELLO, WORLD"),
            ("str.contains(s, \"World\")", "true"),
            ("str.pos(s, \"World\")", "7"),
            ("str.substring(s, 7)", "World"),
            ("str.substring(s, 0, 5)", "Hello"),
            ("str.replace_all(s, \"l\", \"L\")", "HeLLo, WorLd"),
            ("str.replace(s, \"l\", \"L\", 1)", "HelLo, World"),
            ("str.split(\"a,b,c\", \",\").get(1)", "b"),
            ("str.tonumber(\"12.5\")", "12.5"),
            ("str.tostring(1234.5678, \"#,###.##\")", "1,234.57"),
            ("str.tostring(0.5, \"0.00%\")", "50.00%"),
            ("str.tostring(3.14159, \"#.##\")", "3.14"),
            ("str.tostring(1.0)", "1"),
            ("str.tostring(12.3456, format.mintick)", "12.35"),
            ("str.format(\"{0} and {1}\", 1, \"two\")", "1 and two"),
            ("str.format(\"{0,number,#.#}\", 3.14159)", "3.1"),
            (
                "str.format_time(time, \"yyyy-MM-dd HH:mm\", \"UTC\")",
                "2025-01-06 09:00",
            ),
            (
                "str.format_time(time, \"yyyy-MM-dd HH:mm\", \"GMT+2\")",
                "2025-01-06 11:00",
            ),
            ("str.trim(\"  a \")", "a"),
            ("str.repeat(\"ab\", 3, \"-\")", "ab-ab-ab"),
            (
                "str.startswith(s, \"Hell\") and str.endswith(s, \"ld\")",
                "true",
            ),
        ],
    );
}

#[test]
fn variables_keep_their_past() {
    // A plain variable starts anew on every bar, `var` goes on, `x[n]` looks back.
    assert_eq!(
        plotted("var n = 0\nn += 1\nplot(n)"),
        [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0]
    );
    assert_eq!(plotted("n = 0\nn += 1\nplot(n)"), [1.0; 10]);
    assert_eq!(
        plotted("plot(close[2])"),
        [-1.0, -1.0, 10.0, 11.0, 12.0, 11.0, 10.0, 9.0, 10.0, 12.0]
    );
    assert_eq!(
        plotted("float sum = 0\nsum := nz(sum[1]) + close\nplot(sum)"),
        [10.0, 21.0, 33.0, 44.0, 54.0, 63.0, 73.0, 85.0, 99.0, 112.0]
    );
    assert_eq!(
        plotted("back = bar_index % 3\nplot(close[back])"),
        [10.0, 10.0, 10.0, 11.0, 11.0, 11.0, 10.0, 10.0, 10.0, 13.0]
    );
    // The past of an expression, and of a call.
    assert_eq!(
        plotted("plot((close + open)[1])"),
        [-1.0, 20.0, 21.0, 23.0, 23.0, 21.0, 19.0, 19.0, 22.0, 26.0]
    );
    assert_eq!(
        plotted("plot(ta.sma(close, 2)[1])"),
        [-1.0, -1.0, 10.5, 11.5, 11.5, 10.5, 9.5, 9.5, 11.0, 13.0]
    );
    // A block that does not run keeps what it left.
    assert_eq!(
        plotted("var float last = na\nif close > close[1]\n    last := close\nplot(last)"),
        [-1.0, 11.0, 12.0, 12.0, 12.0, 12.0, 10.0, 12.0, 14.0, 14.0]
    );
    // Several at once.
    assert_eq!(
        plotted("[a, b] = [close, open]\nplot(a - b)"),
        [0.0, 1.0, 1.0, -1.0, -1.0, -1.0, 1.0, 2.0, 2.0, -1.0].map(|x: f64| x)
    );
}

#[test]
fn blocks_give_values() {
    let grade = "grade = if close > 12\n    3\nelse if close > 10\n    2\nelse\n    1\n";
    assert_eq!(
        plotted(&format!("{grade}plot(grade)")),
        [1.0, 2.0, 2.0, 2.0, 1.0, 1.0, 1.0, 2.0, 3.0, 3.0]
    );
    let choose = "x = switch\n    close > 12 => 3\n    close > 10 => 2\n    => 1\n";
    assert_eq!(
        plotted(&format!("{choose}plot(x)")),
        [1.0, 2.0, 2.0, 2.0, 1.0, 1.0, 1.0, 2.0, 3.0, 3.0]
    );
    let named = "kind = bar_index % 2 == 0 ? \"even\" : \"odd\"\nx = switch kind\n    \"even\" => 2\n    \"odd\" =>\n        y = 10\n        y + 1\n";
    assert_eq!(
        plotted(&format!("{named}plot(x)")),
        [2.0, 11.0, 2.0, 11.0, 2.0, 11.0, 2.0, 11.0, 2.0, 11.0]
    );
    // Without a branch that runs there is no value.
    assert_eq!(
        plotted("x = if close > 12\n    1\nplot(x)"),
        [-1.0, -1.0, -1.0, -1.0, -1.0, -1.0, -1.0, -1.0, 1.0, 1.0]
    );
}

#[test]
fn loops() {
    check(
        "\
up = 0
for i = 1 to 5
    if i == 2
        continue
    if i == 5
        break
    up += i
down = \"\"
for i = 3 to 1
    down += str.tostring(i)
steps = \"\"
for i = 0 to 1 by 0.5
    steps += str.tostring(i) + \" \"
n = 0
while n < 7
    n += 2
list = array.from(3, 4, 5)
total = 0
for x in list
    total += x
spot = 0
for [i, x] in list
    spot += i * x
last = for i = 0 to 3
    i * 10
",
        &[
            ("up", "8"),
            ("down", "321"),
            ("steps", "0 0.5 1 "),
            ("n", "8"),
            ("total", "12"),
            ("spot", "14"),
            ("last", "30"),
        ],
    );
}

#[test]
fn functions_keep_a_history_per_call() {
    let body = "\
count(bool condition) =>
    var int n = 0
    if condition
        n += 1
    n
ups = count(close > close[1])
all = count(true)
";
    assert_eq!(
        plotted(&format!("{body}plot(ups)")),
        [0.0, 1.0, 2.0, 2.0, 2.0, 2.0, 3.0, 4.0, 5.0, 5.0]
    );
    assert_eq!(
        plotted(&format!("{body}plot(all)")),
        [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0]
    );
    check(
        "\
add(a, b = 10) => a + b
pair(float x) =>
    [x + 1, x * 2]
[one, two] = pair(4)
twice(x) => add(x, x)
",
        &[
            ("add(1)", "11"),
            ("add(1, 2)", "3"),
            ("add(b = 1, a = 5)", "6"),
            ("add(\"a\", \"b\")", "ab"),
            ("one", "5"),
            ("two", "8"),
            ("twice(3.5)", "7"),
        ],
    );
}

#[test]
fn types_methods_and_enums() {
    check(
        "\
enum Side
    up = \"Going up\"
    down
type Point
    int at
    float price = 1.5
    array<int> marks
type Leg
    Point start
    Point end
    Side side = Side.up
method size(Leg this) => this.end.price - this.start.price
method shout(string this, int times = 2) => str.repeat(this, times, \"!\")
p = Point.new(1, 2.5)
q = Point.new(at = 2)
leg = Leg.new(q, p)
copy = p.copy()
copy.price := 9
same = p
same.at += 5
var Point kept = Point.new(0, 0)
kept.at += 1
var list = array.new<Point>()
list.push(Point.new(bar_index, close))
Point none = na
",
        &[
            ("p.price", "2.5"),
            ("p.at", "6"),
            ("copy.price", "9"),
            ("leg.size()", "1"),
            ("size(leg)", "1"),
            ("leg.start.price", "1.5"),
            ("leg.side", "Going up"),
            ("str.tostring(Side.down)", "down"),
            ("leg.side == Side.up", "true"),
            ("\"ab\".shout()", "ab!ab"),
            ("kept.at", "10"),
            ("list.size()", "10"),
            ("list.get(3).price", "11"),
            ("list.last().at", "9"),
            ("na(none)", "true"),
            ("na(p.marks)", "true"),
        ],
    );
}

#[test]
fn arrays_and_maps() {
    check(
        "\
a = array.from(5, 2, 8, 1)
b = a.copy()
b.sort()
c = array.new<float>(3, 1.5)
c.set(1, 4)
d = array.from(1, 2, 3, 4)
d.insert(1, 9)
gone = d.remove(0)
first = d.shift()
d.unshift(7)
words = array.from(\"b\", \"a\")
words.sort(order.descending)
m = map.new<string, float>()
m.put(\"x\", 1)
m.put(\"y\", 2)
before = m.put(\"x\", 3)
sum = 0.0
for [key, value] in m
    sum += value
part = a.slice(1, 3)
part.set(0, 100)
",
        &[
            ("b", "[1, 2, 5, 8]"),
            ("a.size()", "4"),
            ("a.get(1)", "100"),
            ("part", "[100, 8]"),
            ("a.get(-1)", "1"),
            ("array.max(b)", "8"),
            ("b.min(1)", "2"),
            ("b.sum()", "16"),
            ("b.avg()", "4"),
            ("b.median()", "3.5"),
            ("b.stdev()", "2.7386127875"),
            ("b.indexof(5)", "2"),
            ("b.includes(7)", "false"),
            ("b.join(\"/\")", "1/2/5/8"),
            ("b.range()", "7"),
            ("b.binary_search(5)", "2"),
            ("c", "[1.5, 4, 1.5]"),
            ("d", "[7, 2, 3, 4]"),
            ("gone", "1"),
            ("first", "9"),
            ("words", "[b, a]"),
            ("m.get(\"x\")", "3"),
            ("before", "1"),
            ("m.size()", "2"),
            ("m.keys()", "[x, y]"),
            ("m.contains(\"z\")", "false"),
            ("na(m.get(\"z\"))", "true"),
            ("sum", "5"),
            ("b.percentrank(2)", "66.6666666667"),
        ],
    );
}

#[test]
fn time_and_sessions() {
    check(
        "\
inside = not na(time(timeframe.period, \"0800-1200\", \"UTC\"))
outside = na(time(timeframe.period, \"1000-1200\", \"UTC\"))
",
        &[
            ("year", "2025"),
            ("month", "1"),
            ("dayofmonth", "6"),
            ("dayofweek == dayofweek.monday", "true"),
            ("hour", "9"),
            ("hour(time, \"GMT-3\")", "6"),
            ("time_close - time", "3600000"),
            ("timestamp(\"UTC\", 2025, 1, 6, 9, 0)", "1736154000000"),
            ("timestamp(\"2025-01-06T09:00:00Z\")", "1736154000000"),
            ("time(\"1D\")", "1736121600000"),
            ("inside", "true"),
            ("outside", "true"),
            ("timeframe.period", "60"),
            ("timeframe.multiplier", "60"),
            ("timeframe.isintraday", "true"),
            ("timeframe.in_seconds(\"240\")", "14400"),
            ("syminfo.ticker", "BTCUSDT"),
            ("syminfo.tickerid", "BINANCE:BTCUSDT"),
            ("syminfo.mintick", "0.01"),
            ("bar_index", "9"),
            ("last_bar_index", "9"),
            ("barstate.islast", "true"),
            ("barstate.isfirst", "false"),
        ],
    );
    // A named zone takes its offsets from the host: New York is five hours back in January.
    let mut options = options();
    options
        .zones
        .insert("America/New_York".into(), vec![(i64::MIN, -300)]);
    let source = "//@version=6\nindicator(\"t\")\nplot(hour(time, \"America/New_York\"))\nplot(na(time(\"60\", \"1900-2100:1\", \"America/New_York\")) ? 0 : 1)";
    let output = run_on(source, &CLOSES, HOUR, &options);
    assert_eq!(
        output.plots[0].numbers[0],
        [19.0, 20.0, 21.0, 22.0, 23.0, 0.0, 1.0, 2.0, 3.0, 4.0]
    );
    // Day 1 is Sunday, which it still is in New York.
    assert_eq!(
        output.plots[1].numbers[0],
        [1.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
    );
}

#[test]
fn larger_timeframes_do_not_know_the_future() {
    let request =
        |more: &str| format!("plot(request.security(syminfo.tickerid, \"180\", close{more}))");
    // Three-hour bars close with bars 2, 5 and 8; the last one is not finished.
    assert_eq!(
        plotted(&request("")),
        [-1.0, -1.0, 12.0, 12.0, 12.0, 9.0, 9.0, 9.0, 14.0, 14.0]
    );
    // While the newest bar trades, the larger one is as far as it has come.
    let trading = RunOptions {
        now: Some(START + 9 * HOUR + 60_000),
        ..options()
    };
    let source = format!("//@version=6\nindicator(\"t\")\n{}", request(""));
    assert_eq!(
        run_on(&source, &CLOSES, HOUR, &trading).plots[0].numbers[0][8..],
        [14.0, 13.0]
    );
    assert_eq!(
        plotted(&request(", lookahead = barmerge.lookahead_on")),
        [12.0, 12.0, 12.0, 9.0, 9.0, 9.0, 14.0, 14.0, 14.0, 13.0]
    );
    assert_eq!(
        plotted(&request(", gaps = barmerge.gaps_on")),
        [-1.0, -1.0, 12.0, -1.0, -1.0, 9.0, -1.0, -1.0, 14.0, -1.0]
    );
    // The usual way to have only finished values: one bar back, with lookahead.
    assert_eq!(
        plotted(
            "plot(request.security(\"\", \"180\", close[1], lookahead = barmerge.lookahead_on))"
        ),
        [-1.0, -1.0, -1.0, 12.0, 12.0, 12.0, 9.0, 9.0, 9.0, 14.0]
    );
    // Several values, and calculations made on the larger bars.
    assert_eq!(
        plotted("[h, s] = request.security(\"\", \"180\", [high, ta.sma(close, 2)])\nplot(s)"),
        [-1.0, -1.0, -1.0, -1.0, -1.0, 10.5, 10.5, 10.5, 11.5, 11.5]
    );
    // Another market is not at hand.
    let body =
        "//@version=6\nindicator(\"t\")\nplot(request.security(\"NASDAQ:AAPL\", \"1D\", close))";
    let output = run_on(body, &CLOSES, HOUR, &options());
    assert!(
        output
            .error
            .as_ref()
            .is_some_and(|e| e.diagnostic.message.contains("AAPL")),
        "{:?}",
        output.error
    );
}

#[test]
fn settings_come_from_inputs() {
    let source = "\
//@version=6
indicator(\"Inputs\", \"In\", overlay = true)
length = input.int(3, \"Length\", minval = 1, maxval = 50, tooltip = \"Bars\", group = \"Main\")
src = input.source(hl2, \"Source\")
style = input.string(\"Fast\", \"Style\", options = [\"Fast\", \"Slow\"])
tint = input.color(color.red, \"Color\")
on = input.bool(true, \"On\")
free = input(1.5, \"Free\")
plot(on ? ta.sma(src, length) + (style == \"Slow\" ? 100 : 0) + free : 0, color = tint)
";
    let info = serde_json::to_value(compile(source).info()).expect("json");
    assert_eq!(info["title"], "Inputs");
    assert_eq!(info["short_title"], "In");
    assert_eq!(info["overlay"], true);
    assert_eq!(info["behind_chart"], true);
    let front =
        compile("//@version=6\nindicator(\"t\", overlay = true, behind_chart = false)\nplot(1)");
    assert!(!front.info().behind_chart);
    let ids: Vec<&str> = info["inputs"]
        .as_array()
        .expect("inputs")
        .iter()
        .map(|i| i["id"].as_str().expect("id"))
        .collect();
    assert_eq!(ids, ["length", "src", "style", "tint", "on", "free"]);
    assert_eq!(info["inputs"][0]["default"], 3);
    assert_eq!(info["inputs"][1]["default"], "hl2");

    let last = |inputs: Json| {
        let options = RunOptions {
            inputs: inputs
                .as_object()
                .expect("object")
                .clone()
                .into_iter()
                .collect(),
            ..options()
        };
        let output = run_on(source, &CLOSES, HOUR, &options);
        assert!(output.error.is_none(), "{:?}", output.error);
        (
            output.plots[0].numbers[0][9],
            output.plots[0].colors[0].clone(),
        )
    };
    // The middles of the last three bars are 11, 13 and 13.5.
    assert_eq!(last(json!({})), (12.5 + 1.5, Paint::One(0xF236_45FF)));
    assert_eq!(
        last(
            json!({ "length": 1, "src": "close", "style": "Slow", "free": 0, "tint": "#00FF0080" })
        ),
        (113.0, Paint::One(0x00FF_0080))
    );
    assert_eq!(last(json!({ "on": false })).0, 0.0);
    // A value outside what the script allows becomes the nearest one it does.
    assert_eq!(
        last(json!({ "length": 0 })).0,
        last(json!({ "length": 1 })).0
    );
}

#[test]
fn plots_carry_their_look() {
    let output = run("\
a = plot(close, \"Close\", close > open ? color.green : color.red, 2, plot.style_stepline)
b = plot(open, \"Open\", color.new(#112233, 50))
hline(12, \"Limit\", color.gray, hline.style_dotted)
fill(a, b, color.new(color.blue, 80), \"Between\")
plotshape(close > 12, \"Up\", shape.triangleup, location.belowbar, color.lime, text = \"Go\", size = size.small)
plotchar(close == 9, \"Low\", \"x\", location.abovebar)
bgcolor(close > 12 ? color.new(color.green, 90) : na)
barcolor(close < 10 ? color.black : na)
plotcandle(open, high, low, close, \"Candles\", color.white)
");
    let kinds: Vec<PlotKind> = output.plots.iter().map(|p| p.kind).collect();
    use PlotKind::{Background, BarColor, Candle, Char, Fill, Hline, Line, Shape};
    assert_eq!(
        kinds,
        [
            Line, Line, Hline, Fill, Shape, Char, Background, BarColor, Candle
        ]
    );
    let first = &output.plots[0];
    assert_eq!(
        (first.title.as_str(), &first.settings["linewidth"]),
        ("Close", &json!(2.0))
    );
    assert!(
        matches!(&first.colors[0], Paint::Each(colors) if colors[1] == 0x4CAF_50FF && colors[3] == 0xF236_45FF),
        "{:?}",
        first.colors
    );
    assert_eq!(output.plots[1].colors[0], Paint::One(0x1122_3380));
    assert_eq!(
        output.plots[4].numbers[0]
            .iter()
            .filter(|x| !x.is_nan())
            .count(),
        2
    );
    assert_eq!(output.plots[4].settings["text"], "Go");
    assert_eq!(output.plots[8].numbers.len(), 4);
}

#[test]
fn drawings_are_kept_changed_and_dropped() {
    let output = run("\
indicator_line = line.new(bar_index - 1, low, bar_index, high, color = color.red, style = line.style_dashed)
var tag = label.new(bar_index, high, \"Start\", style = label.style_label_down, textcolor = color.white)
tag.set_xy(bar_index, close)
tag.set_text(\"Now \" + str.tostring(close))
if bar_index > 3
    line.delete(indicator_line[3])
var zone = box.new(0, 14, 5, 9, bgcolor = color.new(color.blue, 80), text = \"Zone\")
zone.set_right(bar_index)
var t = table.new(position.top_right, 2, 2, bgcolor = color.black)
if barstate.islast
    t.cell(0, 0, \"Close\")
    t.cell(1, 0, str.tostring(close), text_color = color.green)
");
    let drawn = |kind: &str| output.drawings[kind].as_array().expect(kind).clone();
    assert_eq!(drawn("lines").len(), 4);
    assert_eq!(drawn("lines")[3]["x2"], 9.0);
    assert_eq!(drawn("labels").len(), 1);
    assert_eq!(drawn("labels")[0]["text"], "Now 13");
    assert_eq!(drawn("labels")[0]["y"], 13.0);
    assert_eq!(drawn("boxes")[0]["right"], 9.0);
    assert_eq!(drawn("tables").len(), 1);
    // Only the newest 50 lines stay unless the script asks for more.
    let many = |declared: &str| {
        run_on(&format!("//@version=6\nindicator(\"t\"{declared})\nfor i = 0 to 99\n    line.new(0, i, 1, i)"), &CLOSES, HOUR, &options()).drawings["lines"].as_array().expect("lines").len()
    };
    assert_eq!(many(""), 50);
    assert_eq!(many(", max_lines_count = 200"), 200);
}

#[test]
fn alerts_name_the_bars_they_hold_on() {
    let output = run(
        "alertcondition(close > 12, \"High\", \"{{ticker}} at {{close}}\")\nif close < 10\n    alert(\"Low \" + str.tostring(close), alert.freq_once_per_bar)",
    );
    assert_eq!(
        (output.alerts[0].title.as_str(), &output.alerts[0].bars),
        ("High", &vec![8, 9])
    );
    assert!(
        output
            .messages
            .iter()
            .any(|m| m.level == "alert" && m.text == "Low 9" && m.bar == 5),
        "{:?}",
        output.messages
    );
}

#[test]
fn older_versions() {
    let four = "\
//@version=4
study(\"Old\", overlay=true)
len = input(3, title=\"Length\", minval=1)
kind = input(defval=\"A\", title=\"Kind\", options=[\"A\", \"B\"])
src = input(close)
basis = sma(src, len)
up = crossover(close, basis) ? 1 : 0
state = iff(close > basis, 1, -1)
plot(basis, color=color.new(color.red, 0), linewidth=2, style=plot.style_line)
plot(security(syminfo.tickerid, \"D\", close), transp=50)
plotshape(up, style=shape.labelup, location=location.belowbar, text=\"up\")
plot(state)
plot(max(1, highest(3)))
";
    let output = run_on(four, &CLOSES, HOUR, &options());
    assert!(output.error.is_none(), "{:?}", output.error);
    assert_eq!(output.plots[0].numbers[0][2], 11.0);
    assert_eq!(
        output.plots[3].numbers[0][9],
        -1.0 + 2.0 * f64::from(u8::from(13.0 > 13.0))
    );
    assert_eq!(output.plots[4].numbers[0][9], 15.0);
    let five = "//@version=5\nindicator(\"Old\")\nplot(5 / 2)\nplot(bar_index ? 1 : 0)\nbool b = na\nplot(na(b) ? 1 : 0)\nplot(ta.rsi(close, 3), color = color.red)";
    let output = run_on(five, &CLOSES, HOUR, &options());
    // Whole numbers fixed before the run divide to a whole number before version 6.
    assert_eq!(output.plots[0].numbers[0][0], 2.0);
    assert_eq!(output.plots[1].numbers[0][..2], [0.0, 1.0]);
    assert_eq!(output.plots[2].numbers[0][0], 1.0);
    assert_eq!(output.plots[3].colors[0], Paint::One(0xFF52_52FF));
}

#[test]
fn long_statements_go_over_lines() {
    let body = "\
x = close > 10 and
     close < 13
     ? 1
     : 0
y = math.max(
     1,
     2,   // the larger
     x)
if x == 1 and
     y == 2
    y := 5
plot(y)";
    assert_eq!(
        plotted(body),
        [2.0, 5.0, 5.0, 5.0, 2.0, 2.0, 2.0, 5.0, 2.0, 2.0]
    );
}

#[test]
fn problems_name_their_place() {
    for (body, wanted) in [
        ("plot(clos)", "3:6 "),
        ("x = 1\nx = 2", "4:1 "),
        ("y := 1", "3:1 "),
        ("plot(ta.sma(close))", "3:6 "),
        ("plot(ta.smaa(close, 3))", "3:6 "),
        ("plot(ta.sma(close, 3)", "3:"),
        ("x = \"open", "3:5 "),
        ("if close > 1\nplot(close)", "3:12 "),
        ("f(x) =>\n    f(x - 1)\nplot(f(1))", "4:5 "),
        ("if close > 1\n    plot(close)", "4:5 "),
        ("a = close + \"b\" * 2", "3:"),
        ("type A\n    int x\na = A.new(1)\nplot(a.y)", "6:"),
        ("matrix.new<float>(1, 1)", "3:1 "),
        ("strategy.entry(\"a\", strategy.long)", "3:1 "),
    ] {
        let found = problems(body);
        assert!(
            found.first().is_some_and(|p| p.starts_with(wanted)),
            "{body}\n{found:?}"
        );
    }
    // One wrong line does not hide the next.
    assert_eq!(problems("a = foo\nb = bar\nplot(close)").len(), 2);
    // A close name is suggested.
    assert!(
        problems("plot(ta.smaa(close, 3))")[0].contains("ta.sma"),
        "{:?}",
        problems("plot(ta.smaa(close, 3))")
    );
}

#[test]
fn a_run_ends_whatever_the_script_does() {
    let failing = |body: &str, options: &RunOptions| {
        run_on(
            &format!("//@version=6\nindicator(\"t\")\n{body}\nplot(close)"),
            &CLOSES,
            HOUR,
            options,
        )
        .error
        .expect("an error")
    };
    let short = RunOptions {
        fuel: 100_000,
        ..options()
    };
    let endless = failing("n = 0\nwhile true\n    n += 1", &short);
    assert_eq!(
        (endless.bar, endless.diagnostic.line),
        (Some(0), 4),
        "{endless:?}"
    );
    // One bar cannot use up what all of them have together.
    let heavy = failing(
        "n = 0\nif bar_index == 3\n    while true\n        n += 1",
        &RunOptions {
            bar_fuel: 10_000,
            ..options()
        },
    );
    assert_eq!(
        (heavy.bar, heavy.diagnostic.line),
        (Some(3), 5),
        "{heavy:?}"
    );
    let out_of_reach = failing("a = array.from(1)\nb = a.get(bar_index)", &options());
    assert_eq!(
        (out_of_reach.bar, out_of_reach.diagnostic.line),
        (Some(1), 4),
        "{out_of_reach:?}"
    );
    assert_eq!(
        failing("if close > 13\n    runtime.error(\"Too high\")", &options())
            .diagnostic
            .message,
        "Too high"
    );
    assert_eq!(
        failing("type P\n    int x\nP p = na\nq = p.x", &options()).bar,
        Some(0)
    );
    let growing = failing(
        "a = array.new<int>()\nwhile true\n    a.push(1)",
        &options(),
    );
    assert!(growing.diagnostic.message.contains("100000"), "{growing:?}");
}

#[test]
fn deep_and_broken_text_is_refused() {
    for body in [
        format!("x = {}1{}", "(".repeat(50_000), ")".repeat(50_000)),
        format!("x = {}1", "-".repeat(50_000)),
        format!("x = 1{}", " + 1".repeat(50_000)),
        format!("x = {}", "close > 1 ? ".repeat(20_000)),
        format!("x = close{}", "[1]".repeat(20_000)),
        (0..500).fold(String::new(), |text, i| {
            format!("{text}{}if true\n", "    ".repeat(i))
        }),
        (0..60).fold("f0(x) => x\n".to_owned(), |text, i| {
            format!("{text}f{}(x) => f{i}(x) + f{i}(x)\n", i + 1)
        }) + "plot(f60(1))",
    ] {
        assert!(!problems(&body).is_empty() || run(&body).error.is_none());
    }
    // Whatever is cut off or shuffled must be answered, never a crash.
    let source = include_str!("tests.rs");
    let sample = "//@version=6\nindicator(\"t\")\ntype A\n    int x = 1\nf(a, b = 2) =>\n    [m, n] = [a, b]\n    m[1] + n\nfor [i, v] in array.from(1, 2)\n    x = switch v\n        1 => 'a'\n        => \"b\"\nplot(f(close), color = #ff0000)\n";
    let chars: Vec<char> = sample.chars().collect();
    for end in 0..chars.len() {
        let _ = compile(&chars[..end].iter().collect::<String>());
        let _ = compile(&chars[end..].iter().collect::<String>());
    }
    assert!(!compile(source).is_ok());
    assert!(!compile(&"x".repeat(MAX_LENGTH + 1)).is_ok());
    let empty = compile("");
    let _ = empty.run(
        &ScriptBars {
            ts: &[],
            open: &[],
            high: &[],
            low: &[],
            close: &[],
            volume: &[],
        },
        &options(),
    );
}

#[test]
fn the_reference_covers_every_function() {
    let reference = reference();
    let names: Vec<&str> = reference["functions"]
        .as_array()
        .expect("functions")
        .iter()
        .map(|f| f["name"].as_str().expect("name"))
        .collect();
    for name in [
        "ta.sma",
        "plot",
        "input.int",
        "array.push",
        "request.security",
        "line.new",
        "str.format",
    ] {
        assert!(names.contains(&name), "{name}");
    }
    for function in reference["functions"].as_array().expect("functions") {
        assert!(
            !function["overloads"]
                .as_array()
                .expect("overloads")
                .is_empty()
        );
    }
    let silent = |kind: &str| -> Vec<String> {
        reference[kind]
            .as_array()
            .expect(kind)
            .iter()
            .filter(|x| x["doc"].as_str().unwrap_or("").is_empty())
            .map(|x| x["name"].to_string())
            .collect()
    };
    assert!(
        silent("functions").is_empty() && silent("variables").is_empty(),
        "No help for {:?} {:?}",
        silent("functions"),
        silent("variables")
    );
}

#[test]
fn the_reference_writes_defaults_the_way_a_script_does() {
    let reference = reference();
    let params = |name: &str| -> String {
        reference["functions"]
            .as_array()
            .expect("functions")
            .iter()
            .find(|f| f["name"] == name)
            .and_then(|f| f["overloads"][0]["params"].as_str())
            .expect(name)
            .to_owned()
    };
    let plot = params("plot");
    for part in [
        "style: string = plot.style_line",
        "display: int = display.all",
        "linestyle: string = plot.linestyle_solid",
    ] {
        assert!(plot.contains(part), "{part} in {plot}");
    }
    assert!(
        params("label.new")
            .contains("style: string = label.style_label_down, textcolor: color = color.white")
    );
    assert!(params("hline").contains("linestyle: string = hline.style_dashed"));
    assert!(params("alert").contains("freq: string = alert.freq_once_per_bar"));
    // A default in quotes is text a reader can use as it is, never the inner name of a constant.
    let quoted: std::collections::BTreeSet<&str> = reference["functions"]
        .as_array()
        .expect("functions")
        .iter()
        .flat_map(|f| f["overloads"].as_array().expect("overloads"))
        .flat_map(|o| {
            o["params"]
                .as_str()
                .expect("params")
                .split(" = \"")
                .skip(1)
                .filter_map(|rest| rest.split('"').next())
        })
        .collect();
    assert_eq!(
        quoted.into_iter().collect::<Vec<_>>(),
        ["", ",", "yyyy-MM-dd'T'HH:mm:ssZ", "\u{2605}"]
    );
}
