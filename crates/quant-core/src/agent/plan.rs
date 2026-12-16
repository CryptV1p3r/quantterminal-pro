//! Turns a chart-to-backtest request ("fetch BTC 1h data -> find bullish engulfing -> build a
//! strategy with $1,000 capital -> backtest") into a plan of pipeline steps.
//!
//! A request is a list of steps separated by `->`, `→`, `;`, a line break, `then`, or a comma
//! followed by a space. Each step starts with a verb:
//!
//! | Step | Verbs | Reads |
//! | --- | --- | --- |
//! | data | fetch, load, get, pull, use, open | symbol, timeframe (`1h`, `hourly`, `4-hour`), `from`/`to` dates, `last N bars/days/weeks/months/years` |
//! | pattern | find, detect, look for, scan for, spot, identify | a candlestick pattern, optionally `bullish`/`bearish` |
//! | strategy | build, compile, create, make, write, generate, design | capital (`$1,000`, `5k capital`), `stop 1.5 ATR`, `target 2R`, `long only`/`short only` |
//! | backtest | backtest, test, simulate, run a backtest | the strategy settings above (`backtest with $5,000, long only`) |
//! | checks | validate, verify, run the six checks | |
//! | artifacts | emit, export, save, show artifacts | |
//!
//! Whatever the request leaves out comes from the chart context (symbol, venue, timeframe,
//! visible range); every plan runs all six pipeline steps, and `steps` records which ones the
//! request named.

use serde::{Deserialize, Serialize};

use super::AgentError;

/// What the chart shows when the request is made.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChartContext {
    /// Symbol on the chart.
    #[serde(default)]
    pub symbol: Option<String>,
    /// Its venue.
    #[serde(default)]
    pub venue: Option<String>,
    /// Chart timeframe.
    #[serde(default)]
    pub timeframe: Option<String>,
    /// Asset class of the symbol.
    #[serde(default)]
    pub asset_class: Option<String>,
    /// First visible bar, epoch ms.
    #[serde(default)]
    pub start_ms: Option<i64>,
    /// Last visible bar, epoch ms.
    #[serde(default)]
    pub end_ms: Option<i64>,
    /// Indicators on the chart (catalog ids).
    #[serde(default)]
    pub indicators: Vec<String>,
}

/// The six pipeline steps, in order.
pub const STEPS: [&str; 6] = [
    "extract_chart_context",
    "detect_pattern",
    "compile_strategy",
    "run_backtest",
    "run_6_quant_checks",
    "emit_artifacts",
];

/// Which side the strategy trades.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Direction {
    /// Buys bullish occurrences.
    Long,
    /// Sells bearish occurrences.
    Short,
    /// Both.
    Both,
}

/// A parsed request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentPlan {
    /// The request text.
    pub request: String,
    /// The symbol as written (or the chart's), resolved against the lake by the host.
    pub symbol: String,
    /// Venue, when the chart context names one.
    pub venue: Option<String>,
    /// Bar timeframe.
    pub timeframe: String,
    /// First bar, epoch ms (absent: as far back as the lake goes).
    pub start_ms: Option<i64>,
    /// Last bar, epoch ms (absent: the latest).
    pub end_ms: Option<i64>,
    /// Keep only the latest this many bars.
    pub max_bars: Option<usize>,
    /// Catalog id of the pattern.
    pub pattern: String,
    /// Side traded.
    pub direction: Direction,
    /// Starting capital.
    pub capital: f64,
    /// Stop distance in ATR(14) multiples.
    pub stop_atr: f64,
    /// Target in multiples of the stop distance.
    pub target_r: f64,
    /// The pipeline steps the request named, in [`STEPS`] order.
    pub requested: Vec<String>,
    /// Where each setting came from, for people.
    pub explain: Vec<String>,
}

/// Default bar budget when the request names no range.
pub const DEFAULT_MAX_BARS: usize = 5_000;
const DEFAULT_CAPITAL: f64 = 10_000.0;
const DEFAULT_STOP_ATR: f64 = 1.5;
const DEFAULT_TARGET_R: f64 = 2.0;

/// Candlestick patterns by the names people use, longest first.
const PATTERNS: &[(&str, &str)] = &[
    ("dark cloud cover", "cdl_dark_cloud_cover"),
    ("dark cloud", "cdl_dark_cloud_cover"),
    ("inverted hammer", "cdl_inverted_hammer"),
    ("piercing pattern", "cdl_piercing"),
    ("piercing line", "cdl_piercing"),
    ("shooting star", "cdl_shooting_star"),
    ("morning star", "cdl_morning_star"),
    ("evening star", "cdl_evening_star"),
    ("hanging man", "cdl_hanging_man"),
    ("engulfing", "cdl_engulfing"),
    ("piercing", "cdl_piercing"),
    ("harami", "cdl_harami"),
    ("hammer", "cdl_hammer"),
    ("doji", "cdl_doji"),
];

/// The side a pattern signals by itself (`None`: either).
pub fn pattern_bias(id: &str) -> Option<Direction> {
    match id {
        "cdl_hammer" | "cdl_inverted_hammer" | "cdl_morning_star" | "cdl_piercing" => {
            Some(Direction::Long)
        }
        "cdl_hanging_man" | "cdl_shooting_star" | "cdl_evening_star" | "cdl_dark_cloud_cover" => {
            Some(Direction::Short)
        }
        _ => None,
    }
}

const DATA_VERBS: &[&str] = &[
    "fetch", "load", "get", "pull", "use", "open", "grab", "take", "download",
];
const PATTERN_VERBS: &[&str] = &[
    "find",
    "detect",
    "look for",
    "scan for",
    "search for",
    "spot",
    "identify",
    "locate",
];
const STRATEGY_VERBS: &[&str] = &[
    "build",
    "compile",
    "create",
    "make",
    "write",
    "generate",
    "design",
    "construct",
];
const BACKTEST_VERBS: &[&str] = &[
    "backtest",
    "back-test",
    "back test",
    "test",
    "simulate",
    "run a backtest",
    "run the backtest",
    "run backtest",
];
const CHECK_VERBS: &[&str] = &[
    "validate",
    "verify",
    "check",
    "run the six checks",
    "run the 6 checks",
    "run six checks",
    "run 6 checks",
    "run the quant checks",
    "run the 6 quant checks",
    "run the six quant checks",
    "run quant checks",
];
const EMIT_VERBS: &[&str] = &["emit", "export", "save", "show", "produce", "output"];

fn starts_with_verb(text: &str) -> bool {
    [
        DATA_VERBS,
        PATTERN_VERBS,
        STRATEGY_VERBS,
        BACKTEST_VERBS,
        CHECK_VERBS,
        EMIT_VERBS,
    ]
    .iter()
    .any(|verbs| starts_with_any(text, verbs))
}

/// A step of the request with its position (code points) in the text.
struct Segment {
    text: String,
    start: usize,
    end: usize,
}

fn segments(request: &str) -> Vec<Segment> {
    let chars: Vec<char> = request.chars().collect();
    let lower: Vec<char> = request.to_lowercase().chars().collect();
    // Lowercasing can change the length of a few scripts; fall back to the original then.
    let lower = if lower.len() == chars.len() {
        lower
    } else {
        chars.clone()
    };
    let mut out = Vec::new();
    let mut start = 0;
    let mut i = 0;
    let push = |out: &mut Vec<Segment>, from: usize, to: usize| {
        let text: String = lower[from..to].iter().collect();
        let lead = text.len() - text.trim_start().len();
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            let s = from + text[..lead].chars().count();
            out.push(Segment {
                text: trimmed.to_owned(),
                start: s,
                end: s + trimmed.chars().count(),
            });
        }
    };
    while i < lower.len() {
        let rest: String = lower[i..lower.len().min(i + 6)].iter().collect();
        let sep = if rest.starts_with("->") || rest.starts_with("=>") {
            2
        } else if matches!(lower[i], '→' | ';' | '\n' | '|')
            || (lower[i] == ',' && lower.get(i + 1).is_some_and(|c| c.is_whitespace()))
        {
            1
        } else if (i == 0 || lower[i - 1].is_whitespace())
            && rest.starts_with("then")
            && lower.get(i + 4).is_none_or(|c| c.is_whitespace())
        {
            4
        } else {
            0
        };
        if sep > 0 {
            push(&mut out, start, i);
            i += sep;
            start = i;
        } else {
            i += 1;
        }
    }
    push(&mut out, start, lower.len());
    // "and then" leaves a trailing "and" on the previous step.
    for s in &mut out {
        if let Some(t) = s.text.strip_suffix(" and") {
            s.text = t.trim_end().to_owned();
            s.end -= 4;
        }
    }
    out
}

fn words(text: &str) -> Vec<String> {
    text.split(|c: char| c.is_whitespace())
        .map(|w| w.trim_matches(|c: char| matches!(c, ',' | '.' | ':' | '(' | ')' | '"' | '\'')))
        .filter(|w| !w.is_empty())
        .map(str::to_owned)
        .collect()
}

fn starts_with_any(text: &str, verbs: &[&str]) -> bool {
    verbs.iter().any(|v| {
        text == *v
            || text
                .strip_prefix(v)
                .is_some_and(|rest| rest.starts_with(' '))
    })
}

/// A timeframe written as `1h`, `15m`, `hourly`, `4-hour`, `4 hour`, `daily`...
fn timeframe(ws: &[String], i: usize) -> Option<(String, usize)> {
    let w = ws[i].as_str();
    let named = match w {
        "hourly" => Some("1h"),
        "daily" => Some("1d"),
        "weekly" => Some("1w"),
        "minute" => Some("1m"),
        _ => None,
    };
    if let Some(tf) = named {
        return Some((tf.to_owned(), 1));
    }
    let unit = |u: &str| -> Option<char> {
        match u.trim_end_matches('s') {
            "m" | "min" | "minute" => Some('m'),
            "h" | "hr" | "hour" => Some('h'),
            "d" | "day" => Some('d'),
            "w" | "wk" | "week" => Some('w'),
            _ => None,
        }
    };
    let split = w.find(|c: char| !c.is_ascii_digit()).unwrap_or(w.len());
    let (digits, rest) = w.split_at(split);
    if digits.is_empty() {
        return None;
    }
    let n: u32 = digits.parse().ok().filter(|n| *n > 0)?;
    let rest = rest.trim_start_matches('-');
    if rest.is_empty() {
        let next = ws.get(i + 1)?;
        let u = unit(next)?;
        return Some((format!("{n}{u}"), 2));
    }
    let u = unit(rest)?;
    Some((format!("{n}{u}"), 1))
}

/// Midnight UTC of a `YYYY-MM-DD` date, epoch ms.
pub(crate) fn date_ms(text: &str) -> Option<i64> {
    let parts: Vec<&str> = text.split('-').collect();
    let [y, m, d] = parts.as_slice() else {
        return None;
    };
    let (y, m, d): (i64, i64, i64) = (y.parse().ok()?, m.parse().ok()?, d.parse().ok()?);
    if !(1970..=9999).contains(&y) || !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    // Days from the civil date (Howard Hinnant's algorithm).
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some((era * 146_097 + doe - 719_468) * 86_400_000)
}

fn number(text: &str) -> Option<f64> {
    let t = text.trim_start_matches('$').replace(',', "");
    let (t, scale) = match t.chars().last() {
        Some('k') => (&t[..t.len() - 1], 1_000.0),
        Some('m') if t.len() > 1 && t[..t.len() - 1].parse::<f64>().is_ok() => {
            (&t[..t.len() - 1], 1_000_000.0)
        }
        _ => (t.as_str(), 1.0),
    };
    let v: f64 = t.parse().ok()?;
    (v.is_finite() && v > 0.0).then_some(v * scale)
}

const STOPWORDS: &[&str] = &[
    "the",
    "data",
    "bars",
    "bar",
    "candles",
    "candle",
    "of",
    "for",
    "on",
    "chart",
    "prices",
    "price",
    "history",
    "historical",
    "ohlcv",
    "and",
    "with",
    "a",
    "an",
    "some",
    "me",
    "my",
    "this",
    "that",
    "in",
    "timeframe",
];

fn data_step(seg: &Segment, plan: &mut Draft, verb: bool) -> Result<(), AgentError> {
    let ws = words(&seg.text);
    let mut i = usize::from(verb);
    if verb && ws.get(1).is_some_and(|w| w == "up") {
        i = 2;
    }
    while i < ws.len() {
        let w = ws[i].as_str();
        if let Some((tf, used)) = timeframe(&ws, i) {
            plan.timeframe = Some(tf);
            i += used;
            continue;
        }
        match w {
            "from" | "since" => {
                let d = ws.get(i + 1).and_then(|d| date_ms(d)).ok_or_else(|| {
                    AgentError::at("“from” needs a date like 2024-01-31", seg.start, seg.end)
                })?;
                plan.start_ms = Some(d);
                i += 2;
            }
            "to" | "until" => {
                let d = ws.get(i + 1).and_then(|d| date_ms(d)).ok_or_else(|| {
                    AgentError::at("“to” needs a date like 2024-12-31", seg.start, seg.end)
                })?;
                plan.end_ms = Some(d + 86_400_000 - 1);
                i += 2;
            }
            "last" | "past" | "latest" | "recent" => {
                let n = ws.get(i + 1).and_then(|n| number(n)).ok_or_else(|| {
                    AgentError::at(
                        "“last” needs a count like “last 2000 bars”",
                        seg.start,
                        seg.end,
                    )
                })?;
                let unit = ws.get(i + 2).map(String::as_str).unwrap_or("bars");
                plan.last = Some((n, unit.trim_end_matches('s').to_owned()));
                i += 3;
            }
            w if STOPWORDS.contains(&w) => i += 1,
            w if plan.symbol.is_none() => {
                if !w
                    .chars()
                    .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '/' | '.' | ':'))
                {
                    return Err(AgentError::at(
                        format!("“{w}” is not a symbol"),
                        seg.start,
                        seg.end,
                    ));
                }
                plan.symbol = Some(w.to_uppercase());
                i += 1;
            }
            other => {
                return Err(AgentError::at(
                    format!(
                        "“{other}” is not part of a data request (symbol, timeframe, from/to, last N bars)"
                    ),
                    seg.start,
                    seg.end,
                ));
            }
        }
    }
    Ok(())
}

fn pattern_step(seg: &Segment, plan: &mut Draft) -> Result<(), AgentError> {
    let text = &seg.text;
    let Some((name, id)) = PATTERNS.iter().find(|(name, _)| text.contains(name)) else {
        return Err(AgentError::at(
            format!(
                "no candlestick pattern named here; try one of: {}",
                PATTERNS
                    .iter()
                    .map(|(n, _)| *n)
                    .filter(|n| !matches!(*n, "dark cloud" | "piercing pattern" | "piercing"))
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
            seg.start,
            seg.end,
        ));
    };
    let bullish = text.contains("bullish");
    let bearish = text.contains("bearish");
    let asked = match (bullish, bearish) {
        (true, false) => Some(Direction::Long),
        (false, true) => Some(Direction::Short),
        _ => None,
    };
    let bias = pattern_bias(id);
    if let (Some(a), Some(b)) = (asked, bias)
        && a != b
    {
        return Err(AgentError::at(
            format!(
                "the {name} is a {} pattern",
                if b == Direction::Long {
                    "bullish"
                } else {
                    "bearish"
                }
            ),
            seg.start,
            seg.end,
        ));
    }
    plan.pattern = Some((*id).to_owned());
    plan.direction = asked.or(bias);
    Ok(())
}

/// Reads strategy settings (capital, ATR stop, R target, side) from a clause; returns whether it
/// found any.
fn strategy_step(seg: &Segment, plan: &mut Draft) -> Result<bool, AgentError> {
    let ws = words(&seg.text);
    let mut found = false;
    let mut skip = 0;
    for (i, w) in ws.iter().enumerate() {
        if skip > 0 {
            skip -= 1;
            continue;
        }
        let next = ws.get(i + 1).map(String::as_str);
        let prev = i.checked_sub(1).map(|p| ws[p].as_str());
        let money = w.starts_with('$')
            || matches!(
                next,
                Some("capital" | "account" | "equity" | "usd" | "dollars" | "bankroll")
            )
            || matches!(prev, Some("capital" | "equity" | "bankroll" | "of"))
                && ws[..i]
                    .iter()
                    .any(|x| x == "capital" || x == "equity" || x == "bankroll");
        if money && let Some(v) = number(w) {
            plan.capital = Some(v);
            found = true;
            continue;
        }
        if w == "atr" || w.ends_with("atr") || w.ends_with("xatr") {
            let digits = w.trim_end_matches("atr").trim_end_matches('x');
            let v = if digits.is_empty() {
                prev.and_then(|p| number(p.trim_end_matches('x')))
            } else {
                number(digits)
            };
            if let Some(v) = v {
                plan.stop_atr = Some(v);
                found = true;
            }
            continue;
        }
        if let Some(digits) = w.strip_suffix('r')
            && let Some(v) = number(digits)
            && !w.starts_with('$')
        {
            plan.target_r = Some(v);
            found = true;
            continue;
        }
        if w == "r"
            && let Some(v) = prev.and_then(number)
        {
            plan.target_r = Some(v);
            found = true;
            continue;
        }
        let side = |word: Option<&str>| match word {
            Some("long" | "longs") => Some(Direction::Long),
            Some("short" | "shorts") => Some(Direction::Short),
            _ => None,
        };
        if let Some(first) = side(Some(w.as_str())) {
            // "long and short", "long & short", "short or long": both sides.
            let joined = matches!(next, Some("and" | "&" | "or" | "/"))
                && side(ws.get(i + 2).map(String::as_str)).is_some_and(|d| d != first);
            plan.direction = Some(if joined { Direction::Both } else { first });
            skip = if joined { 2 } else { 0 };
            found = true;
            continue;
        }
        if w == "long/short"
            || w == "short/long"
            || (w == "both" && matches!(next, Some("sides" | "ways" | "directions")))
        {
            plan.direction = Some(Direction::Both);
            found = true;
        }
    }
    Ok(found)
}

#[derive(Default)]
struct Draft {
    symbol: Option<String>,
    timeframe: Option<String>,
    start_ms: Option<i64>,
    end_ms: Option<i64>,
    last: Option<(f64, String)>,
    pattern: Option<String>,
    direction: Option<Direction>,
    capital: Option<f64>,
    stop_atr: Option<f64>,
    target_r: Option<f64>,
    requested: Vec<&'static str>,
}

fn tf_ms(tf: &str) -> Option<i64> {
    crate::screener::timeframe_ms(tf)
}

impl AgentPlan {
    /// Whether the request named `step`.
    pub fn named(&self, step: &str) -> bool {
        self.requested.iter().any(|s| s == step)
    }
}

/// Parses a request against the chart context.
pub fn plan(request: &str, context: &ChartContext) -> Result<AgentPlan, AgentError> {
    let mut d = Draft::default();
    let segs = segments(request);
    if segs.is_empty() {
        return Err(AgentError::at("the request is empty", 0, 0));
    }
    let mut last: Option<&'static str> = None;
    for seg in &segs {
        let t = seg.text.as_str();
        let step = if let Some(prev) = last.filter(|_| !starts_with_verb(t)) {
            // A clause without a verb continues the step before it
            // ("build a strategy with 5k capital, stop 2 ATR, short only").
            match prev {
                "extract_chart_context" => data_step(seg, &mut d, false)?,
                // After a pattern, a clause that names no pattern may carry strategy settings
                // ("find hammer, short, stop 2 ATR").
                "detect_pattern" => {
                    let names_pattern = PATTERNS.iter().any(|(name, _)| t.contains(name));
                    if names_pattern || !strategy_step(seg, &mut d)? {
                        pattern_step(seg, &mut d)?;
                    }
                }
                // Settings may also follow the backtest ("backtest with $5,000, long only").
                "compile_strategy" | "run_backtest" => {
                    strategy_step(seg, &mut d)?;
                }
                _ => {
                    return Err(AgentError::at(
                        format!(
                            "“{}” is not a step; start each step with fetch, find, build, backtest, validate or export",
                            t.split_whitespace().next().unwrap_or(t)
                        ),
                        seg.start,
                        seg.end,
                    ));
                }
            }
            prev
        } else if starts_with_any(t, DATA_VERBS) {
            data_step(seg, &mut d, true)?;
            "extract_chart_context"
        } else if starts_with_any(t, PATTERN_VERBS) {
            pattern_step(seg, &mut d)?;
            "detect_pattern"
        } else if starts_with_any(t, STRATEGY_VERBS) {
            strategy_step(seg, &mut d)?;
            "compile_strategy"
        } else if starts_with_any(t, BACKTEST_VERBS) {
            strategy_step(seg, &mut d)?;
            "run_backtest"
        } else if starts_with_any(t, CHECK_VERBS) {
            "run_6_quant_checks"
        } else if starts_with_any(t, EMIT_VERBS) {
            "emit_artifacts"
        } else {
            return Err(AgentError::at(
                format!(
                    "“{}” is not a step; start each step with fetch, find, build, backtest, validate or export",
                    t.split_whitespace().next().unwrap_or(t)
                ),
                seg.start,
                seg.end,
            ));
        };
        if !d.requested.contains(&step) {
            d.requested.push(step);
        }
        last = Some(step);
    }
    d.requested
        .sort_by_key(|s| STEPS.iter().position(|x| x == s).unwrap_or(STEPS.len()));
    let mut explain = Vec::new();
    let symbol = match d.symbol.clone() {
        Some(s) => s,
        None => {
            let s = context.symbol.clone().ok_or_else(|| {
                AgentError::at("name a symbol (“fetch BTC 1h data”) or open a chart", 0, 0)
            })?;
            explain.push(format!("Symbol {s} from the chart."));
            s
        }
    };
    let timeframe = match d.timeframe.clone() {
        Some(tf) => tf,
        None => {
            let tf = context.timeframe.clone().unwrap_or_else(|| "1d".to_owned());
            explain.push(format!(
                "Timeframe {tf} from {}.",
                if context.timeframe.is_some() {
                    "the chart"
                } else {
                    "the default"
                }
            ));
            tf
        }
    };
    let step_ms = tf_ms(&timeframe).ok_or_else(|| {
        AgentError::at(
            format!("“{timeframe}” is not a timeframe like 15m, 1h or 1d"),
            0,
            0,
        )
    })?;
    let mut start_ms = d.start_ms;
    let end_ms = d.end_ms;
    let mut max_bars = None;
    if let Some((n, unit)) = d.last.clone() {
        let day = 86_400_000.0;
        let span = match unit.as_str() {
            "bar" | "candle" => {
                max_bars = Some(n as usize);
                None
            }
            "minute" => Some(n * 60_000.0),
            "hour" => Some(n * 3_600_000.0),
            "day" => Some(n * day),
            "week" => Some(n * 7.0 * day),
            "month" => Some(n * 30.0 * day),
            "year" => Some(n * 365.0 * day),
            other => {
                return Err(AgentError::at(
                    format!("“{other}” is not a unit (bars, days, weeks, months, years)"),
                    0,
                    0,
                ));
            }
        };
        if let Some(span) = span {
            explain.push(format!(
                "Range: the last {n} {unit}s before the latest bar."
            ));
            // Resolved by the host against the latest bar; carried as a bar budget here.
            max_bars = Some((span / step_ms as f64).ceil().max(1.0) as usize);
        }
    }
    if start_ms.is_none() && end_ms.is_none() && max_bars.is_none() {
        if d.symbol.is_none()
            && let (Some(s), Some(e)) = (context.start_ms, context.end_ms)
        {
            start_ms = Some(s);
            explain.push("Range: the bars visible on the chart.".into());
            return finish(
                request,
                symbol,
                context,
                timeframe,
                start_ms,
                Some(e),
                None,
                d,
                explain,
            );
        }
        max_bars = Some(DEFAULT_MAX_BARS);
        explain.push(format!(
            "Range: the latest {DEFAULT_MAX_BARS} bars in the lake."
        ));
    }
    finish(
        request, symbol, context, timeframe, start_ms, end_ms, max_bars, d, explain,
    )
}

#[allow(clippy::too_many_arguments)]
fn finish(
    request: &str,
    symbol: String,
    context: &ChartContext,
    timeframe: String,
    start_ms: Option<i64>,
    end_ms: Option<i64>,
    max_bars: Option<usize>,
    d: Draft,
    mut explain: Vec<String>,
) -> Result<AgentPlan, AgentError> {
    let pattern = match d.pattern {
        Some(p) => p,
        None => {
            explain.push("Pattern: engulfing (no pattern named).".into());
            "cdl_engulfing".to_owned()
        }
    };
    let direction = d.direction.unwrap_or(Direction::Both);
    let capital = d.capital.unwrap_or_else(|| {
        explain.push(format!("Capital: {DEFAULT_CAPITAL} (default)."));
        DEFAULT_CAPITAL
    });
    let stop_atr = d.stop_atr.unwrap_or(DEFAULT_STOP_ATR);
    let target_r = d.target_r.unwrap_or(DEFAULT_TARGET_R);
    if !(stop_atr > 0.0 && stop_atr <= 20.0) {
        return Err(AgentError::at(
            "the stop must be between 0 and 20 ATR",
            0,
            0,
        ));
    }
    if !(target_r > 0.0 && target_r <= 50.0) {
        return Err(AgentError::at(
            "the target must be between 0 and 50 R",
            0,
            0,
        ));
    }
    let venue = if context
        .symbol
        .as_deref()
        .is_some_and(|s| s.eq_ignore_ascii_case(&symbol))
    {
        context.venue.clone()
    } else {
        None
    };
    Ok(AgentPlan {
        request: request.to_owned(),
        symbol,
        venue,
        timeframe,
        start_ms,
        end_ms,
        max_bars,
        pattern,
        direction,
        capital,
        stop_atr,
        target_r,
        requested: d.requested.iter().map(|s| (*s).to_owned()).collect(),
        explain,
    })
}

/// An instrument in the lake.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Instrument {
    /// Symbol.
    pub symbol: String,
    /// Venue.
    pub venue: String,
    /// Asset class.
    #[serde(default)]
    pub asset_class: String,
    /// Timeframes stored.
    #[serde(default)]
    pub timeframes: Vec<String>,
}

const QUOTES: &[&str] = &["USDT", "USD", "USDC", "PERP", "BUSD", "FDUSD", "EUR"];

/// Matches what a request calls a symbol ("BTC") to an instrument in the lake: the exact
/// symbol first, then the symbol followed by a quote currency (`BTCUSDT`, `BTC-USD`,
/// `BTC/USDT`) in the order USDT, USD, USDC, PERP, BUSD, FDUSD, EUR. Instruments that store
/// `timeframe` come first, then the plan's venue, then alphabetical order.
pub fn resolve_instrument<'a>(
    query: &str,
    venue: Option<&str>,
    timeframe: &str,
    instruments: &'a [Instrument],
) -> Option<&'a Instrument> {
    let q = query.to_uppercase();
    let rank = |inst: &Instrument| -> Option<usize> {
        let s = inst.symbol.to_uppercase();
        if s == q {
            return Some(0);
        }
        let rest = s.strip_prefix(&q)?;
        let rest = rest.trim_start_matches(['-', '/', '_', ':']);
        QUOTES
            .iter()
            .position(|quote| rest == *quote)
            .map(|p| p + 1)
    };
    instruments
        .iter()
        .filter_map(|inst| rank(inst).map(|r| (r, inst)))
        .min_by(|(ra, a), (rb, b)| {
            let tf = |i: &Instrument| !i.timeframes.iter().any(|t| t == timeframe);
            let ven = |i: &Instrument| venue.is_some_and(|v| v != i.venue);
            (tf(a), *ra, ven(a), &a.symbol, &a.venue).cmp(&(
                tf(b),
                *rb,
                ven(b),
                &b.symbol,
                &b.venue,
            ))
        })
        .map(|(_, inst)| inst)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_example_request() {
        let p = plan(
            "fetch BTC 1h data -> find bullish engulfing -> build a strategy with $1,000 capital -> backtest",
            &ChartContext::default(),
        )
        .unwrap();
        assert_eq!(p.symbol, "BTC");
        assert_eq!(p.timeframe, "1h");
        assert_eq!(p.pattern, "cdl_engulfing");
        assert_eq!(p.direction, Direction::Long);
        assert_eq!(p.capital, 1_000.0);
        assert_eq!(p.max_bars, Some(DEFAULT_MAX_BARS));
        assert_eq!(
            p.requested,
            vec![
                "extract_chart_context",
                "detect_pattern",
                "compile_strategy",
                "run_backtest"
            ]
        );
    }

    #[test]
    fn phrasings_and_context() {
        let ctx = ChartContext {
            symbol: Some("ETHUSDT".into()),
            venue: Some("binance".into()),
            timeframe: Some("4h".into()),
            start_ms: Some(1_000),
            end_ms: Some(2_000),
            ..ChartContext::default()
        };
        let p = plan(
            "look for a hammer, then make a strategy with 5k capital, stop 2 ATR and a 3R target; validate",
            &ctx,
        )
        .unwrap();
        assert_eq!(
            (p.symbol.as_str(), p.venue.as_deref()),
            ("ETHUSDT", Some("binance"))
        );
        assert_eq!(p.timeframe, "4h");
        assert_eq!(
            (p.start_ms, p.end_ms, p.max_bars),
            (Some(1_000), Some(2_000), None)
        );
        assert_eq!(p.pattern, "cdl_hammer");
        assert_eq!(p.direction, Direction::Long);
        assert_eq!((p.capital, p.stop_atr, p.target_r), (5_000.0, 2.0, 3.0));
        let p = plan(
            "load aapl daily bars from 2023-01-02 to 2024-06-28 → detect evening star → backtest",
            &ctx,
        )
        .unwrap();
        assert_eq!((p.symbol.as_str(), p.timeframe.as_str()), ("AAPL", "1d"));
        assert_eq!(p.start_ms, Some(1_672_617_600_000));
        assert_eq!(p.end_ms, Some(1_719_532_800_000 + 86_400_000 - 1));
        assert_eq!(p.direction, Direction::Short);
        let p = plan(
            "get SOL 15 minute data for the last 30 days then find doji",
            &ctx,
        )
        .unwrap();
        assert_eq!(p.timeframe, "15m");
        assert_eq!(p.max_bars, Some(30 * 96));
        assert_eq!(p.direction, Direction::Both);
    }

    #[test]
    fn sides_and_settings_after_the_pattern() {
        let none = ChartContext::default();
        let p = plan(
            "fetch BTC 1h data, find hammer, short, stop 2 atr, target 3r, capital 5000",
            &none,
        )
        .unwrap();
        assert_eq!(p.pattern, "cdl_hammer");
        assert_eq!(p.direction, Direction::Short);
        assert_eq!((p.capital, p.stop_atr, p.target_r), (5_000.0, 2.0, 3.0));
        assert_eq!(p.requested, ["extract_chart_context", "detect_pattern"]);
        let p = plan(
            "fetch BTC 1h -> find engulfing -> build a long and short strategy -> backtest",
            &none,
        )
        .unwrap();
        assert_eq!(p.direction, Direction::Both);
        let p = plan(
            "fetch BTC 1h -> find hammer -> build a short strategy with $5,000 capital",
            &none,
        )
        .unwrap();
        assert_eq!((p.direction, p.capital), (Direction::Short, 5_000.0));
        // Settings written on the backtest step, or in a clause after it, count too.
        let p = plan(
            "fetch BTC 1h data -> find hammer -> backtest with $5,000, stop 2 ATR, long only",
            &none,
        )
        .unwrap();
        assert_eq!(
            (p.capital, p.stop_atr, p.direction),
            (5_000.0, 2.0, Direction::Long)
        );
        assert_eq!(
            p.requested,
            ["extract_chart_context", "detect_pattern", "run_backtest"]
        );
        // A clause after the pattern with neither a pattern nor a setting is still an error.
        let e = plan("fetch BTC 1h, find hammer, quickly", &none).unwrap_err();
        assert!(e.message.contains("no candlestick pattern"));
    }

    #[test]
    fn errors_point_at_the_step() {
        let e = plan(
            "fetch BTC 1h data -> dance -> backtest",
            &ChartContext::default(),
        )
        .unwrap_err();
        assert_eq!((e.start, e.end), (21, 26));
        let e = plan(
            "fetch BTC 1h -> find bearish hammer",
            &ChartContext::default(),
        )
        .unwrap_err();
        assert!(e.message.contains("bullish pattern"));
        assert!(plan("find doji", &ChartContext::default()).is_err());
    }

    #[test]
    fn resolves_symbols_against_the_lake() {
        let inst = |s: &str, v: &str, tf: &[&str]| Instrument {
            symbol: s.into(),
            venue: v.into(),
            asset_class: "CRYPTO".into(),
            timeframes: tf.iter().map(|t| (*t).to_owned()).collect(),
        };
        let lake = vec![
            inst("BTCUSD", "coinbase", &["1h"]),
            inst("BTCUSDT", "binance", &["1d"]),
            inst("BTCUSDT", "bybit", &["1h"]),
            inst("BTCDOM", "binance", &["1h"]),
        ];
        let r = resolve_instrument("btc", None, "1h", &lake).unwrap();
        assert_eq!((r.symbol.as_str(), r.venue.as_str()), ("BTCUSDT", "bybit"));
        let r = resolve_instrument("BTC", None, "1d", &lake).unwrap();
        assert_eq!(r.venue, "binance");
        assert!(resolve_instrument("ETH", None, "1h", &lake).is_none());
    }
}
