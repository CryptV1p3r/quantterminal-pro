//! Recursive-descent parser from screener tokens to a [`Query`].
//!
//! The grammar is deliberately forgiving: filler words ("show me", "with a", "that are") are
//! skipped, conditions may be joined by `and`, commas, `&`, `with` or nothing at all, and
//! universe, timeframe and ordering words may appear anywhere outside an `or`/`not`.

use std::collections::BTreeSet;

use serde::Serialize;

use super::ScreenerError;
use super::ast::{Expr, Kind, Metric, Operand, Unit};
use super::lexer::{CmpOp, Number, Tok, Token, lex};

/// Market-cap classes in quote currency: `[low, high)`.
pub const CAP_CLASSES: [(&str, f64, f64); 6] = [
    ("nano", 0.0, 50e6),
    ("micro", 50e6, 300e6),
    ("small", 300e6, 2e9),
    ("mid", 2e9, 10e9),
    ("large", 10e9, 200e9),
    ("mega", 200e9, f64::INFINITY),
];

/// Which instruments a query scans.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Universe {
    /// Asset classes (`CRYPTO`, `EQUITY`, `FX`, `FUTURES`, `OPTIONS`); empty means all.
    pub asset_classes: BTreeSet<&'static str>,
    /// Venue slugs; empty means all.
    pub venues: Vec<String>,
    /// Only decentralized venues.
    pub dex: bool,
    /// Only US equity venues.
    pub us: bool,
    /// Only instruments with a funding rate (perpetual swaps).
    pub perpetual: bool,
    /// Market cap range `[low, high)`.
    pub market_cap: Option<(f64, f64)>,
}

/// Result ordering.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Sort {
    /// Sort key.
    pub metric: Metric,
    /// Largest first.
    pub descending: bool,
}

/// A parsed query.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Query {
    /// Instruments to scan.
    pub universe: Universe,
    /// Bar timeframe named in the query (`4h`), if any.
    pub timeframe: Option<String>,
    /// The filter; absent when the query only names a universe.
    pub condition: Option<Expr>,
    /// Ordering named in the query.
    pub sort: Option<Sort>,
    /// Row limit named in the query (`top 10`).
    pub limit: Option<usize>,
}

type Result<T> = std::result::Result<T, ScreenerError>;

/// A written number with its decorations, after scale words.
#[derive(Debug, Clone, Copy)]
struct Value {
    value: f64,
    percent: bool,
    times: bool,
    start: usize,
    end: usize,
}

/// A metric, or "the N-day average" of whatever the other side measures.
#[derive(Debug, Clone, Copy)]
enum Target {
    Metric(Metric),
    Average(Option<u32>),
}

/// The right side of a comparison before units are resolved.
#[derive(Debug, Clone, Copy)]
enum Rhs {
    Value(Value),
    Target(Target),
    Scaled(Value, Target),
}

const FILLERS: &[&str] = &[
    "show",
    "me",
    "find",
    "list",
    "get",
    "give",
    "scan",
    "screen",
    "search",
    "for",
    "all",
    "any",
    "the",
    "a",
    "an",
    "please",
    "which",
    "who",
    "whose",
    "currently",
    "now",
    "names",
    "tickers",
    "symbols",
    "instruments",
    "markets",
    "assets",
    "pairs",
    "making",
    "hitting",
    "setting",
    "printing",
    "is",
    "are",
    "has",
    "have",
    "of",
    "its",
    "their",
    "trading",
    "today",
    "right",
    "just",
    "seeing",
    "showing",
    "only",
    "those",
    "ones",
    "there",
    "what",
    "i",
    "want",
    "to",
    "see",
    "look",
    "looking",
    "at",
    "in",
];

const CONNECTORS: &[&str] = &[
    "and", "with", "where", "that", "having", "but", "plus", "while", "also", "whilst", "yet",
];

const METRICS: &[(&[&str], Kind)] = &[
    (&["relative", "strength", "index"], Kind::Rsi),
    (&["rsi"], Kind::Rsi),
    (&["simple", "moving", "average|avg"], Kind::Sma),
    (&["exponential", "moving", "average|avg"], Kind::Ema),
    (&["moving", "average|averages|avg"], Kind::Sma),
    (&["sma|ma|dma"], Kind::Sma),
    (&["ema"], Kind::Ema),
    (&["atr%|natr"], Kind::AtrPct),
    (&["atr", "%|percent|pct"], Kind::AtrPct),
    (&["average", "true", "range"], Kind::Atr),
    (&["atr"], Kind::Atr),
    (
        &["volume|vol", "spike|spikes|surge|surges|ratio"],
        Kind::RelVolume,
    ),
    (&["relative|rel|unusual", "volume|vol"], Kind::RelVolume),
    (&["rvol|relvol"], Kind::RelVolume),
    (
        &["average|avg|mean", "daily", "volume|vol"],
        Kind::AvgVolume,
    ),
    (&["average|avg|mean", "volume|vol"], Kind::AvgVolume),
    (&["adv"], Kind::AvgVolume),
    (
        &["dollar|quote|notional|usd", "volume|vol"],
        Kind::DollarVolume,
    ),
    (&["turnover"], Kind::DollarVolume),
    (&["traded", "value"], Kind::DollarVolume),
    (&["pre", "market", "volume|vol"], Kind::PremarketVolume),
    (&["premarket", "volume|vol"], Kind::PremarketVolume),
    (
        &["pre", "market", "change|move|gap|return|performance|%"],
        Kind::PremarketChange,
    ),
    (
        &["premarket", "change|move|gap|return|performance|%"],
        Kind::PremarketChange,
    ),
    (&["volume|vol|volumes"], Kind::Volume),
    (&["last|closing|share|current", "price"], Kind::Close),
    (&["price|prices|close|last|closing"], Kind::Close),
    (&["opening", "price"], Kind::Open),
    (&["open"], Kind::Open),
    (&["open", "interest"], Kind::OpenInterest),
    (&["oi"], Kind::OpenInterest),
    (&["high"], Kind::High),
    (&["low"], Kind::Low),
    (&["52", "week|weeks|wk", "high|highs"], Kind::High52w),
    (&["52w", "high|highs"], Kind::High52w),
    (&["1", "year|yr", "high|highs"], Kind::High52w),
    (&["yearly|annual", "high|highs"], Kind::High52w),
    (&["52", "week|weeks|wk", "low|lows"], Kind::Low52w),
    (&["52w", "low|lows"], Kind::Low52w),
    (&["1", "year|yr", "low|lows"], Kind::Low52w),
    (&["yearly|annual", "low|lows"], Kind::Low52w),
    (&["all", "time", "high|highs"], Kind::AllTimeHigh),
    (&["ath"], Kind::AllTimeHigh),
    (&["all", "time", "low|lows"], Kind::AllTimeLow),
    (&["atl"], Kind::AllTimeLow),
    (&["drawdown"], Kind::FromHigh52w),
    (
        &[
            "%|percent|pct|distance",
            "from|off|below",
            "52",
            "week|weeks|wk",
            "high|highs",
        ],
        Kind::FromHigh52w,
    ),
    (
        &[
            "%|percent|pct|distance",
            "from|off|below",
            "52w",
            "high|highs",
        ],
        Kind::FromHigh52w,
    ),
    (
        &[
            "%|percent|pct|distance",
            "from|off|above",
            "52",
            "week|weeks|wk",
            "low|lows",
        ],
        Kind::FromLow52w,
    ),
    (
        &[
            "%|percent|pct|distance",
            "from|off|above",
            "52w",
            "low|lows",
        ],
        Kind::FromLow52w,
    ),
    (
        &["change|chg|return|returns|performance|perf|move"],
        Kind::Change,
    ),
    (&["%|percent|pct|price", "change|chg|move"], Kind::Change),
    (&["gap|gaps"], Kind::Gap),
    (&["gap", "%|percent|pct|size"], Kind::Gap),
    (&["funding", "rate|rates"], Kind::Funding),
    (&["funding|fundings"], Kind::Funding),
    (
        &["market|mkt", "cap|caps|capitalization|capitalisation|value"],
        Kind::MarketCap,
    ),
    (&["mcap|mktcap|marketcap|cap"], Kind::MarketCap),
    (&["p/e|pe|per"], Kind::Pe),
    (&["p/e|pe", "ratio"], Kind::Pe),
    (&["price", "to", "earnings"], Kind::Pe),
    (&["price", "to", "earnings", "ratio"], Kind::Pe),
    (&["price", "earnings", "ratio"], Kind::Pe),
    (&["price/earnings"], Kind::Pe),
    (&["p/s|ps"], Kind::Ps),
    (&["p/s|ps", "ratio"], Kind::Ps),
    (&["price", "to", "sales"], Kind::Ps),
    (&["price", "to", "sales", "ratio"], Kind::Ps),
    (&["price/sales"], Kind::Ps),
    (&["volatility|hv"], Kind::Volatility),
    (
        &[
            "historical|realized|realised|annualized|annualised",
            "volatility",
        ],
        Kind::Volatility,
    ),
    (&["trades|trade"], Kind::Trades),
    (&["trade|trades", "count"], Kind::Trades),
    (&["number", "of", "trades"], Kind::Trades),
];

fn matches_word(pattern: &str, word: &str) -> bool {
    pattern.split('|').any(|p| p == word)
}

fn number_text(n: &Number) -> Option<String> {
    if n.percent || n.times || n.dollar || !n.integral || n.raw.fract() != 0.0 {
        return None;
    }
    let mut s = format!("{}", n.raw as i64);
    if let Some(c) = n.suffix {
        s.push(c);
    }
    Some(s)
}

/// Splits words like `rsi14`, `sma200`, `ema20` into a metric word and a period.
fn split_period_word(word: &str) -> Option<(&str, u32)> {
    let digits = word.trim_start_matches(|c: char| c.is_alphabetic());
    let letters = &word[..word.len() - digits.len()];
    if letters.is_empty() || digits.is_empty() || !digits.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let period = digits.parse().ok()?;
    matches!(letters, "rsi" | "sma" | "ema" | "ma" | "atr" | "rvol").then_some((letters, period))
}

struct Parser {
    toks: Vec<Token>,
    pos: usize,
    len: usize,
    universe: Universe,
    timeframe: Option<String>,
    sort: Option<Sort>,
    limit: Option<usize>,
    cap_word: bool,
    by_sort_pending: bool,
    implied: Vec<Expr>,
}

impl Parser {
    fn token(&self, k: usize) -> Option<&Token> {
        self.toks.get(self.pos + k)
    }

    fn word(&self, k: usize) -> Option<&str> {
        match &self.token(k)?.tok {
            Tok::Word(w) => Some(w.as_str()),
            _ => None,
        }
    }

    fn at_end(&self) -> bool {
        self.pos >= self.toks.len()
    }

    fn span(&self) -> (usize, usize) {
        match self.token(0) {
            Some(t) => (t.start, t.end),
            None => (self.len, self.len),
        }
    }

    fn error(&self, message: impl Into<String>) -> ScreenerError {
        let (s, e) = self.span();
        ScreenerError::at(message, s, e)
    }

    fn matches_at(&self, k: usize, pattern: &str) -> bool {
        match self.token(k).map(|t| &t.tok) {
            Some(Tok::Word(w)) => matches_word(pattern, w),
            Some(Tok::Num(n)) => number_text(n).is_some_and(|s| matches_word(pattern, &s)),
            _ => false,
        }
    }

    fn seq(&self, pats: &[&str]) -> bool {
        pats.iter().enumerate().all(|(k, p)| self.matches_at(k, p))
    }

    fn eat(&mut self, pats: &[&str]) -> bool {
        if self.seq(pats) {
            self.pos += pats.len();
            true
        } else {
            false
        }
    }

    fn is_tok(&self, k: usize, tok: &Tok) -> bool {
        self.token(k).is_some_and(|t| &t.tok == tok)
    }

    fn skip_fillers(&mut self) {
        while let Some(w) = self.word(0) {
            if FILLERS.contains(&w) {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    // ---- values ------------------------------------------------------------------------------

    fn value(&mut self) -> Option<Value> {
        let token = self.token(0)?.clone();
        let Tok::Num(n) = token.tok else {
            return None;
        };
        self.pos += 1;
        let mut v = Value {
            value: n.value,
            percent: n.percent,
            times: n.times,
            start: token.start,
            end: token.end,
        };
        // "15m" is fifteen million unless a timeframe context consumed it first.
        if n.suffix.is_some_and(|c| matches!(c, 'h' | 'd' | 'w' | 's')) {
            self.pos -= 1;
            return None;
        }
        loop {
            let scale = match self.word(0) {
                Some("thousand" | "thousands" | "k") => Some(1e3),
                Some("million" | "millions" | "mil" | "mln" | "mm" | "mn" | "m") => Some(1e6),
                Some("billion" | "billions" | "bn" | "bil" | "b") => Some(1e9),
                Some("trillion" | "trillions" | "tn" | "t") => Some(1e12),
                _ => None,
            };
            if let Some(scale) = scale {
                v.value *= scale;
            } else if self.matches_at(0, "percent|pct|%|percentage") {
                v.percent = true;
            } else if self.matches_at(0, "x|times|fold") {
                v.times = true;
            } else if self.matches_at(0, "usd|dollars|dollar|usdt|bucks") {
                // A currency name adds nothing to the value.
            } else {
                break;
            }
            v.end = self.token(0).map_or(v.end, |t| t.end);
            self.pos += 1;
        }
        Some(v)
    }

    fn convert(&self, v: Value, unit: Unit, label: &str) -> Result<f64> {
        let bad = |what: &str| {
            Err(ScreenerError::at(
                format!("{what} does not fit {label}"),
                v.start,
                v.end,
            ))
        };
        match unit {
            Unit::Percent => {
                if v.times {
                    bad("a multiple")
                } else {
                    Ok(v.value)
                }
            }
            Unit::Fraction => {
                if v.times {
                    bad("a multiple")
                } else if v.percent {
                    Ok(v.value / 100.0)
                } else {
                    Ok(v.value)
                }
            }
            Unit::Multiple => Ok(if v.percent { v.value / 100.0 } else { v.value }),
            Unit::Price | Unit::Quantity | Unit::Money | Unit::Index => {
                if v.percent {
                    bad("a percentage")
                } else if v.times {
                    bad("a multiple")
                } else {
                    Ok(v.value)
                }
            }
        }
    }

    // ---- metrics -----------------------------------------------------------------------------

    /// `N day|week|month|year` before a metric: `(bars, unit)`.
    fn period_prefix(&mut self) -> Option<(u32, char)> {
        let Some(Tok::Num(n)) = self.token(0).map(|t| t.tok.clone()) else {
            return None;
        };
        if n.percent || n.times || n.dollar || !n.integral || n.raw < 1.0 || n.raw.fract() != 0.0 {
            return None;
        }
        let count = n.raw as u32;
        let unit = match n.suffix {
            Some('d') => Some(('d', 1)),
            Some('w') => Some(('w', 1)),
            Some(_) => None,
            None => match self.word(1) {
                Some(
                    "day" | "days" | "bar" | "bars" | "period" | "periods" | "session" | "sessions"
                    | "candle" | "candles" | "d",
                ) => Some(('d', 2)),
                Some("week" | "weeks" | "wk" | "wks" | "w") => Some(('w', 2)),
                Some("month" | "months" | "mo") => Some(('M', 2)),
                Some("year" | "years" | "yr" | "yrs" | "y") => Some(('y', 2)),
                _ => None,
            },
        };
        let (unit, len) = unit?;
        self.pos += len;
        Some((count, unit))
    }

    fn bars_of(count: u32, unit: char) -> u32 {
        match unit {
            'w' => count * 5,
            'M' => count * 21,
            'y' => count * 252,
            _ => count,
        }
    }

    /// Longest metric phrase at the cursor: `(kind, tokens, period from a fused word)`.
    fn metric_phrase(&self) -> Option<(Kind, usize, Option<u32>)> {
        let mut best: Option<(Kind, usize, Option<u32>)> = None;
        for (pats, kind) in METRICS {
            if self.seq(pats) && best.is_none_or(|b| pats.len() > b.1) {
                best = Some((*kind, pats.len(), None));
            }
        }
        if best.is_none() {
            if let Some((letters, period)) = self.word(0).and_then(split_period_word) {
                let kind = match letters {
                    "rsi" => Kind::Rsi,
                    "sma" | "ma" => Kind::Sma,
                    "ema" => Kind::Ema,
                    "atr" => Kind::Atr,
                    _ => Kind::RelVolume,
                };
                best = Some((kind, 1, Some(period)));
            }
        }
        best
    }

    fn is_comparator_at(&self, k: usize) -> bool {
        match self.token(k).map(|t| &t.tok) {
            Some(Tok::Op(_)) => true,
            Some(Tok::Word(w)) => matches!(
                w.as_str(),
                "above"
                    | "below"
                    | "over"
                    | "under"
                    | "greater"
                    | "more"
                    | "less"
                    | "higher"
                    | "lower"
                    | "exceeds"
                    | "exceeding"
                    | "at"
                    | "is"
                    | "between"
                    | "crossing"
                    | "crossed"
                    | "crosses"
                    | "beneath"
                    | "bigger"
                    | "smaller"
                    | "fewer"
            ),
            _ => false,
        }
    }

    /// A metric (or "the N-day average") at the cursor, or `None` without consuming anything.
    fn target(&mut self) -> Result<Option<Target>> {
        let save = self.pos;
        while self.matches_at(0, "the|its|their|a|an|his|her") {
            self.pos += 1;
        }
        let prefix = self.period_prefix();
        let Some((mut kind, len, fused)) = self.metric_phrase() else {
            if self.matches_at(0, "average|avg|mean|averages") {
                self.pos += 1;
                return Ok(Some(Target::Average(
                    prefix.map(|(c, u)| Self::bars_of(c, u)),
                )));
            }
            self.pos = save;
            return Ok(None);
        };
        let phrase_start = self.pos;
        self.pos += len;
        let mut period = fused;
        if let Some((count, unit)) = prefix {
            match kind {
                Kind::High | Kind::Low => {
                    let yearly = (unit == 'w' && count == 52) || (unit == 'y' && count == 1);
                    kind = match (kind, yearly) {
                        (Kind::High, true) => Kind::High52w,
                        (Kind::Low, true) => Kind::Low52w,
                        (Kind::High, false) => Kind::HighN,
                        _ => Kind::LowN,
                    };
                    if !yearly {
                        period = Some(Self::bars_of(count, unit));
                    }
                }
                k if k.has_period() => period = Some(Self::bars_of(count, unit)),
                _ => {
                    let t = &self.toks[phrase_start];
                    return Err(ScreenerError::at(
                        format!("{} has no period", Metric::new(kind).label()),
                        t.start,
                        t.end,
                    ));
                }
            }
        }
        if kind.has_period() && period.is_none() {
            if self.is_tok(0, &Tok::LParen) {
                if let (Some(Tok::Num(n)), true) = (
                    self.token(1).map(|t| t.tok.clone()),
                    self.is_tok(2, &Tok::RParen),
                ) {
                    if n.integral && n.raw >= 1.0 && n.suffix.is_none() {
                        period = Some(n.raw as u32);
                        self.pos += 3;
                    }
                }
            } else if let Some(Tok::Num(n)) = self.token(0).map(|t| t.tok.clone()) {
                let bare =
                    n.integral && n.raw >= 1.0 && n.suffix.is_none() && number_text(&n).is_some();
                let ma = matches!(kind, Kind::Sma | Kind::Ema);
                if bare && (ma || self.is_comparator_at(1)) {
                    period = Some(n.raw as u32);
                    self.pos += 1;
                }
            }
            if kind == Kind::Change {
                if let Some(p) = self.change_period() {
                    period = Some(p);
                }
            }
        }
        let period = period.unwrap_or_else(|| kind.default_period());
        if kind.has_period() && !(1..=5000).contains(&period) {
            let (s, e) = (self.toks[phrase_start].start, self.toks[self.pos - 1].end);
            return Err(ScreenerError::at("periods run from 1 to 5000 bars", s, e));
        }
        Ok(Some(Target::Metric(Metric::with_period(kind, period))))
    }

    /// "today", "this week", "over the last 5 days", "in 3 weeks".
    fn change_period(&mut self) -> Option<u32> {
        if self.eat(&["today|daily"]) {
            return Some(1);
        }
        if self.eat(&["this|past|last", "week"]) {
            return Some(5);
        }
        if self.eat(&["this|past|last", "month"]) {
            return Some(21);
        }
        let save = self.pos;
        if self.eat(&["over|in|during|for|across|within"]) {
            while self.matches_at(0, "the|last|past|previous|prior") {
                self.pos += 1;
            }
            if let Some((count, unit)) = self.period_prefix() {
                return Some(Self::bars_of(count, unit));
            }
            if self.eat(&["day"]) {
                return Some(1);
            }
            if self.eat(&["week"]) {
                return Some(5);
            }
            if self.eat(&["month"]) {
                return Some(21);
            }
        }
        self.pos = save;
        None
    }

    fn require_metric(&mut self, what: &str) -> Result<Metric> {
        match self.target()? {
            Some(Target::Metric(m)) => Ok(m),
            Some(Target::Average(_)) => {
                Err(self.error(format!("say which average {what} (for example “SMA 50”)")))
            }
            None => Err(self.error(format!(
                "expected {what}: a metric such as price, RSI, SMA 50, volume or 52-week high"
            ))),
        }
    }

    // ---- comparisons -------------------------------------------------------------------------

    fn comparator(&mut self) -> Option<CmpOp> {
        while self.matches_at(
            0,
            "is|are|was|of|trading|sits|stays|remains|currently|now|still",
        ) {
            self.pos += 1;
        }
        if let Some(Tok::Op(op)) = self.token(0).map(|t| t.tok.clone()) {
            self.pos += 1;
            return Some(op);
        }
        const TABLE: &[(&[&str], CmpOp)] = &[
            (
                &["greater|more|higher|bigger|larger", "than|then"],
                CmpOp::Gt,
            ),
            (&["at", "least"], CmpOp::Ge),
            (&["no|not", "less|lower", "than"], CmpOp::Ge),
            (&["less|lower|smaller|fewer", "than|then"], CmpOp::Lt),
            (&["at", "most"], CmpOp::Le),
            (&["no|not", "more|higher|greater", "than"], CmpOp::Le),
            (&["up", "to"], CmpOp::Le),
            (&["equal", "to"], CmpOp::Eq),
            (
                &["above|over|exceeds|exceeding|exceed|gt|beyond|past"],
                CmpOp::Gt,
            ),
            (&["below|under|beneath|lt"], CmpOp::Lt),
            (&["gte|min|minimum"], CmpOp::Ge),
            (&["lte|max|maximum"], CmpOp::Le),
            (&["equals|equal|eq"], CmpOp::Eq),
        ];
        let mut best: Option<(usize, CmpOp)> = None;
        for (pats, op) in TABLE {
            if self.seq(pats) && best.is_none_or(|b| pats.len() > b.0) {
                best = Some((pats.len(), *op));
            }
        }
        let (len, op) = best?;
        self.pos += len;
        Some(op)
    }

    fn rhs(&mut self) -> Result<Rhs> {
        let save = self.pos;
        if let Some(v) = self.value() {
            // "3x the 30-day average", "2 times avg volume"
            let after_value = self.pos;
            self.eat(&["the|its|their|of"]);
            if v.times || self.matches_at(0, "times") {
                if let Some(t) = self.target()? {
                    return Ok(Rhs::Scaled(v, t));
                }
            }
            self.pos = after_value;
            return Ok(Rhs::Value(v));
        }
        self.pos = save;
        match self.target()? {
            Some(t) => Ok(Rhs::Target(t)),
            None => Err(self.error("expected a number or a metric to compare with")),
        }
    }

    fn resolve_average(&self, left: Metric, period: Option<u32>) -> Result<Metric> {
        match left.kind {
            Kind::Volume => Ok(Metric::with_period(
                Kind::AvgVolume,
                period.unwrap_or(Kind::AvgVolume.default_period()),
            )),
            Kind::Close => Ok(Metric::with_period(
                Kind::Sma,
                period.unwrap_or(Kind::Sma.default_period()),
            )),
            _ => Err(self.error(format!(
                "an unnamed average only works for price or volume; name it for {}",
                left.label()
            ))),
        }
    }

    fn build_cmp(&self, left: Metric, op: CmpOp, rhs: Rhs) -> Result<Expr> {
        let label = left.label();
        Ok(match rhs {
            Rhs::Value(v) => Expr::Cmp {
                left: Operand::Metric(left),
                op,
                right: Operand::Value(self.convert(v, left.kind.unit(), &label)?),
            },
            Rhs::Target(Target::Metric(m)) => Expr::Cmp {
                left: Operand::Metric(left),
                op,
                right: Operand::Metric(m),
            },
            Rhs::Target(Target::Average(p)) => Expr::Cmp {
                left: Operand::Metric(left),
                op,
                right: Operand::Metric(self.resolve_average(left, p)?),
            },
            Rhs::Scaled(v, target) => {
                let factor = if v.percent { v.value / 100.0 } else { v.value };
                match (left.kind, target) {
                    // "volume spike > 3x the 30-day average": the spike is the multiple.
                    (Kind::RelVolume, Target::Average(p)) => Expr::Cmp {
                        left: Operand::Metric(Metric {
                            period: p.unwrap_or(left.period),
                            ..left
                        }),
                        op,
                        right: Operand::Value(factor),
                    },
                    (_, Target::Average(p)) => Expr::Cmp {
                        left: Operand::Metric(left),
                        op,
                        right: Operand::Scaled(factor, self.resolve_average(left, p)?),
                    },
                    (_, Target::Metric(m)) => Expr::Cmp {
                        left: Operand::Metric(left),
                        op,
                        right: Operand::Scaled(factor, m),
                    },
                }
            }
        })
    }

    fn cross_direction(&mut self) -> Option<bool> {
        let save = self.pos;
        if self.eat(&["crossing|crossed|crosses|cross|crossover|breaking|broke|breaks"]) {
            if self.eat(&["above|over|up|through"]) {
                return Some(true);
            }
            if self.eat(&["below|under|down"]) {
                return Some(false);
            }
        }
        self.pos = save;
        None
    }

    fn check_history(&self, m: &Metric) -> Result<()> {
        if m.kind.has_history() {
            Ok(())
        } else {
            Err(self.error(format!(
                "{} cannot be crossed (it has no previous bar)",
                m.label()
            )))
        }
    }

    fn cross(&mut self, left: Metric, up: bool) -> Result<Expr> {
        let right = match self.rhs()? {
            Rhs::Value(v) => Operand::Value(self.convert(v, left.kind.unit(), &left.label())?),
            Rhs::Target(Target::Metric(m)) => Operand::Metric(m),
            Rhs::Target(Target::Average(p)) => Operand::Metric(self.resolve_average(left, p)?),
            Rhs::Scaled(v, Target::Metric(m)) => Operand::Scaled(v.value, m),
            Rhs::Scaled(v, Target::Average(p)) => {
                Operand::Scaled(v.value, self.resolve_average(left, p)?)
            }
        };
        self.check_history(&left)?;
        if let Operand::Metric(m) | Operand::Scaled(_, m) = &right {
            self.check_history(m)?;
        }
        Ok(Expr::Cross { left, right, up })
    }

    // ---- conditions --------------------------------------------------------------------------

    fn direction_word(&self) -> Option<bool> {
        if self.matches_at(
            0,
            "up|higher|gaining|rising|rallying|advancing|green|climbing",
        ) {
            Some(true)
        } else if self.matches_at(
            0,
            "down|lower|losing|falling|dropping|declining|red|sliding",
        ) {
            Some(false)
        } else {
            None
        }
    }

    /// `up > 5% today`, `gapping down more than 2%`: a signed percent move.
    fn signed_move(&mut self, metric: Metric, up: bool) -> Result<Expr> {
        let op = self.comparator();
        let value = self.value();
        let period = if metric.kind == Kind::Change {
            self.change_period()
        } else {
            None
        };
        let metric = match period {
            Some(p) => Metric::with_period(Kind::Change, p),
            None => metric,
        };
        let (op, threshold) = match value {
            Some(v) => (
                op.unwrap_or(CmpOp::Ge),
                self.convert(v, Unit::Percent, &metric.label())?,
            ),
            None if op.is_none() => (CmpOp::Gt, 0.0),
            None => return Err(self.error("expected a percentage")),
        };
        let threshold = threshold.abs();
        Ok(if up {
            Expr::Cmp {
                left: Operand::Metric(metric),
                op,
                right: Operand::Value(threshold),
            }
        } else {
            Expr::Cmp {
                left: Operand::Metric(metric),
                op: op.flipped(),
                right: Operand::Value(-threshold),
            }
        })
    }

    fn new_extreme(&mut self) -> Result<Expr> {
        let (high, reference) = if self.eat(&["all", "time"]) {
            let high = self.extreme_word()?;
            (
                high,
                if high {
                    Kind::AllTimeHigh
                } else {
                    Kind::AllTimeLow
                },
            )
        } else if self.eat(&["52", "week|weeks|wk"])
            || self.eat(&["52w"])
            || self.eat(&["1", "year|yr"])
            || self.eat(&["yearly|annual"])
        {
            let high = self.extreme_word()?;
            (high, if high { Kind::High52w } else { Kind::Low52w })
        } else if let Some((count, unit)) = self.period_prefix() {
            let high = self.extreme_word()?;
            let yearly = (unit == 'w' && count == 52) || (unit == 'y' && count == 1);
            if yearly {
                (high, if high { Kind::High52w } else { Kind::Low52w })
            } else {
                let bars = Self::bars_of(count, unit);
                let kind = if high { Kind::HighN } else { Kind::LowN };
                return Ok(Self::extreme_cmp(high, Metric::with_period(kind, bars)));
            }
        } else {
            let high = self.extreme_word()?;
            (high, if high { Kind::High52w } else { Kind::Low52w })
        };
        Ok(Self::extreme_cmp(high, Metric::new(reference)))
    }

    fn extreme_cmp(high: bool, reference: Metric) -> Expr {
        if high {
            Expr::Cmp {
                left: Operand::Metric(Metric::new(Kind::High)),
                op: CmpOp::Ge,
                right: Operand::Metric(reference),
            }
        } else {
            Expr::Cmp {
                left: Operand::Metric(Metric::new(Kind::Low)),
                op: CmpOp::Le,
                right: Operand::Metric(reference),
            }
        }
    }

    fn extreme_word(&mut self) -> Result<bool> {
        if self.eat(&["high|highs"]) {
            Ok(true)
        } else if self.eat(&["low|lows"]) {
            Ok(false)
        } else {
            Err(self.error("expected “high” or “low”"))
        }
    }

    fn condition(&mut self) -> Result<Expr> {
        self.skip_fillers();
        if self.at_end() {
            return Err(self.error("expected a condition"));
        }
        if self.eat(&["oversold"]) {
            return Ok(rsi(CmpOp::Lt, 30.0));
        }
        if self.eat(&["overbought"]) {
            return Ok(rsi(CmpOp::Gt, 70.0));
        }
        for (positive, op) in [("positive", CmpOp::Gt), ("negative", CmpOp::Lt)] {
            if self.matches_at(0, positive) {
                let save = self.pos;
                self.pos += 1;
                if let Some(Target::Metric(m)) = self.target()? {
                    return Ok(Expr::Cmp {
                        left: Operand::Metric(m),
                        op,
                        right: Operand::Value(0.0),
                    });
                }
                self.pos = save;
            }
        }
        if self.eat(&["golden", "cross|crosses|crossover"]) {
            return Ok(ma_cross(true));
        }
        if self.eat(&["death", "cross|crosses|crossover"]) {
            return Ok(ma_cross(false));
        }
        if self.matches_at(0, "gapping|gap|gapped|gaps|gaping") {
            let up = if self.matches_at(1, "up|higher") {
                true
            } else if self.matches_at(1, "down|lower") {
                false
            } else {
                return self.generic();
            };
            self.pos += 2;
            return self.signed_move(Metric::new(Kind::Gap), up);
        }
        if let Some(up) = self.direction_word() {
            self.pos += 1;
            return self.signed_move(Metric::new(Kind::Change), up);
        }
        if self.matches_at(0, "new|fresh|record") {
            self.pos += 1;
            return self.new_extreme();
        }
        if self.eat(&["near|around|approaching|nearing"]) || self.eat(&["close|near", "to"]) {
            let target = self.require_metric("a level to be near")?;
            return Ok(Expr::Within {
                left: Metric::new(Kind::Close),
                right: target,
                pct: 5.0,
            });
        }
        if self.matches_at(0, "within") {
            self.pos += 1;
            let v = self
                .value()
                .ok_or_else(|| self.error("expected a percentage after “within”"))?;
            if !v.percent {
                return Err(ScreenerError::at(
                    "write the distance as a percentage",
                    v.start,
                    v.end,
                ));
            }
            self.eat(&["of|from"]);
            let target = self.require_metric("a level")?;
            return Ok(Expr::Within {
                left: Metric::new(Kind::Close),
                right: target,
                pct: v.value.abs(),
            });
        }
        if let Some(up) = self.cross_direction() {
            return self.cross(Metric::new(Kind::Close), up);
        }
        if self.matches_at(0, "above|below|over|under") && !self.matches_at(1, "the")
            || self.seq(&["above|below|over|under", "the"])
        {
            let op = if self.matches_at(0, "above|over") {
                CmpOp::Gt
            } else {
                CmpOp::Lt
            };
            self.pos += 1;
            let rhs = self.rhs()?;
            return self.build_cmp(Metric::new(Kind::Close), op, rhs);
        }
        self.generic()
    }

    fn generic(&mut self) -> Result<Expr> {
        // "30 < RSI": a number first (but "14-day RSI" is a metric).
        let save = self.pos;
        let leading_metric = self.target()?.is_some();
        self.pos = save;
        if !leading_metric && matches!(self.token(0).map(|t| &t.tok), Some(Tok::Num(_))) {
            if let Some(v) = self.value() {
                if let Some(op) = self.comparator() {
                    let left = self.require_metric("a metric")?;
                    return self.build_cmp(left, op.flipped(), Rhs::Value(v));
                }
            }
            self.pos = save;
            return Err(self.error("a number needs a metric to compare with, as in “RSI < 30”"));
        }
        let start = self.span();
        let left = match self.target()? {
            Some(Target::Metric(m)) => m,
            Some(Target::Average(_)) => {
                return Err(
                    self.error("say which average (for example “average volume” or “SMA 50”)")
                );
            }
            None => {
                let what = match self.token(0).map(|t| &t.tok) {
                    Some(Tok::Word(w)) => format!("I don't know “{w}”"),
                    Some(Tok::Op(_)) => "a comparison needs a metric on its left".to_owned(),
                    _ => "unexpected text".to_owned(),
                };
                return Err(self.error(format!(
                    "{what}. Try RSI, volume, change, gap, funding, market cap, SMA 50, EMA 20, \
                     ATR%, 52-week high, relative volume or pre-market volume"
                )));
            }
        };
        if left.kind == Kind::Change {
            if let Some(up) = self.direction_word() {
                self.pos += 1;
                return self.signed_move(left, up);
            }
        }
        while self.matches_at(0, "is|are|was|of|has|trading|currently|now|still") {
            self.pos += 1;
        }
        if self.eat(&["between"]) {
            let low = self
                .value()
                .ok_or_else(|| self.error("expected a number"))?;
            if !self.eat(&["and|to"]) && !self.is_tok(0, &Tok::Amp) {
                return Err(self.error("expected “and” between the two bounds"));
            }
            if self.is_tok(0, &Tok::Amp) {
                self.pos += 1;
            }
            let high = self
                .value()
                .ok_or_else(|| self.error("expected a number"))?;
            let label = left.label();
            let (a, b) = (
                self.convert(low, left.kind.unit(), &label)?,
                self.convert(high, left.kind.unit(), &label)?,
            );
            return Ok(Expr::Between {
                left: Operand::Metric(left),
                low: a.min(b),
                high: a.max(b),
            });
        }
        if self.eat(&["positive|rising"]) {
            return Ok(Expr::Cmp {
                left: Operand::Metric(left),
                op: CmpOp::Gt,
                right: Operand::Value(0.0),
            });
        }
        if self.eat(&["negative"]) {
            return Ok(Expr::Cmp {
                left: Operand::Metric(left),
                op: CmpOp::Lt,
                right: Operand::Value(0.0),
            });
        }
        if let Some(up) = self.cross_direction() {
            return self.cross(left, up);
        }
        // "price 5% above SMA 200"
        if let Some(Tok::Num(n)) = self.token(0).map(|t| t.tok.clone()) {
            if n.percent && self.matches_at(1, "above|over|below|under") {
                let v = self
                    .value()
                    .ok_or_else(|| self.error("expected a percentage"))?;
                let above = self.matches_at(0, "above|over");
                self.pos += 1;
                let target = self.require_metric("a reference level")?;
                let factor = if above {
                    1.0 + v.value / 100.0
                } else {
                    1.0 - v.value / 100.0
                };
                return Ok(Expr::Cmp {
                    left: Operand::Metric(left),
                    op: if above { CmpOp::Ge } else { CmpOp::Le },
                    right: Operand::Scaled(factor, target),
                });
            }
        }
        let op = match self.comparator() {
            Some(op) => op,
            None if left.kind == Kind::RelVolume => {
                // "volume spike", "volume spike 3x": at least 2× unless a multiple is written.
                return Ok(match self.value() {
                    Some(v) => Expr::Cmp {
                        left: Operand::Metric(left),
                        op: CmpOp::Ge,
                        right: Operand::Value(self.convert(v, Unit::Multiple, &left.label())?),
                    },
                    None => Expr::Cmp {
                        left: Operand::Metric(left),
                        op: CmpOp::Ge,
                        right: Operand::Value(2.0),
                    },
                });
            }
            None if self.token(0).is_some_and(|t| matches!(t.tok, Tok::Num(_))) => CmpOp::Ge,
            None => {
                let (s, _) = start;
                let (_, e) = self.span();
                return Err(ScreenerError::at(
                    format!(
                        "expected a comparison after {} (for example “> 30”)",
                        left.label()
                    ),
                    s,
                    e.max(s + 1),
                ));
            }
        };
        let rhs = self.rhs()?;
        let expr = self.build_cmp(left, op, rhs)?;
        // "volume > 3x the average over 30 days"
        self.change_period();
        Ok(expr)
    }

    // ---- modifiers ---------------------------------------------------------------------------

    fn timeframe_token(&mut self) -> Option<String> {
        let Some(Tok::Num(n)) = self.token(0).map(|t| t.tok.clone()) else {
            return None;
        };
        if !n.integral || n.raw < 1.0 || n.raw.fract() != 0.0 || n.percent || n.times || n.dollar {
            return None;
        }
        let count = n.raw as u64;
        if let Some(unit) = n.suffix {
            if matches!(unit, 'm' | 'h' | 'd' | 'w' | 's') {
                self.pos += 1;
                return Some(format!("{count}{unit}"));
            }
            return None;
        }
        let unit = match self.word(1) {
            Some("minute" | "minutes" | "min" | "mins") => 'm',
            Some("hour" | "hours" | "hr" | "hrs" | "h") => 'h',
            Some("day" | "days" | "d") => 'd',
            Some("week" | "weeks" | "wk" | "w") => 'w',
            Some("second" | "seconds" | "sec" | "secs" | "s") => 's',
            _ => return None,
        };
        self.pos += 2;
        Some(format!("{count}{unit}"))
    }

    fn timeframe_clause(&mut self) -> bool {
        let save = self.pos;
        if self.eat(&["hourly"]) {
            self.timeframe = Some("1h".into());
            self.eat(&["chart|charts|timeframe|bars|candles"]);
            return true;
        }
        let before_metric = self.matches_at(0, "daily|weekly|monthly") && {
            self.pos += 1;
            let metric = self.metric_phrase().is_some();
            self.pos -= 1;
            metric
        };
        if self.seq(&[
            "daily|weekly|monthly",
            "chart|charts|timeframe|bars|candles",
        ]) || (self.matches_at(0, "daily|weekly|monthly") && self.pos + 1 >= self.toks.len())
            || before_metric
        {
            let tf = match self.word(0) {
                Some("daily") => "1d",
                Some("weekly") => "1w",
                _ => "1M",
            };
            self.timeframe = Some(tf.into());
            self.pos += 1;
            self.eat(&["chart|charts|timeframe|bars|candles"]);
            return true;
        }
        let lead = self.eat(&["on|using|in|for|from"]);
        self.eat(&["the|a"]);
        if let Some(tf) = self.timeframe_token() {
            let tail = self.eat(&["chart|charts|timeframe|tf|bars|bar|candles|candle"]);
            if lead || tail {
                self.timeframe = Some(tf);
                return true;
            }
        }
        if lead && self.eat(&["daily|weekly|hourly|monthly"]) {
            let tf = match self.toks[self.pos - 1].tok {
                Tok::Word(ref w) if w == "daily" => "1d",
                Tok::Word(ref w) if w == "weekly" => "1w",
                Tok::Word(ref w) if w == "hourly" => "1h",
                _ => "1M",
            };
            self.timeframe = Some(tf.into());
            self.eat(&["chart|charts|timeframe|bars|candles"]);
            return true;
        }
        self.pos = save;
        false
    }

    fn asset_word(&mut self) -> bool {
        const ASSETS: &[(&[&str], &str)] = &[
            (
                &[
                    "coins|coin|crypto|cryptos|cryptocurrency|cryptocurrencies|tokens|token|altcoins|altcoin|alts|memecoins|memecoin",
                ],
                "CRYPTO",
            ),
            (
                &["stocks|stock|equities|equity|shares|companies|company|etfs|etf"],
                "EQUITY",
            ),
            (&["forex|fx", "pairs|pair|crosses|majors"], "FX"),
            (&["forex|fx"], "FX"),
            (&["currency|currencies", "pairs|pair"], "FX"),
            (&["currencies"], "FX"),
            (&["futures|future", "contracts|contract"], "FUTURES"),
            (&["futures|future"], "FUTURES"),
            (
                &["options|option", "contracts|contract|chains|chain"],
                "OPTIONS",
            ),
            (&["options|option"], "OPTIONS"),
        ];
        if self.eat(&[
            "perps|perp|perpetuals|perpetual|swaps",
            "futures|swaps|contracts|swap",
        ]) || self.eat(&["perps|perp|perpetuals|perpetual|swaps"])
        {
            self.universe.asset_classes.insert("CRYPTO");
            self.universe.perpetual = true;
            return true;
        }
        if self.eat(&[
            "dex|dexes|defi|onchain",
            "pairs|pair|tokens|coins|markets|perps",
        ]) || self.eat(&["dex|dexes|defi|onchain"])
            || self.eat(&["on", "chain", "pairs|tokens|coins"])
        {
            self.universe.dex = true;
            return true;
        }
        let mut best: Option<(usize, &str)> = None;
        for (pats, class) in ASSETS {
            if self.seq(pats) && best.is_none_or(|b| pats.len() > b.0) {
                best = Some((pats.len(), class));
            }
        }
        if let Some((len, class)) = best {
            // "futures" after "perpetual" was handled above; "stock" inside "stock price" is
            // a filler before a metric.
            self.universe.asset_classes.insert(class);
            self.pos += len;
            return true;
        }
        false
    }

    fn cap_word(&mut self) -> bool {
        let fused = self.word(0).and_then(|w| {
            let w = w.trim_end_matches('s');
            CAP_CLASSES
                .iter()
                .find(|(name, ..)| w == format!("{name}cap"))
                .map(|c| (c.1, c.2, 1))
        });
        let split = CAP_CLASSES.iter().find_map(|(name, lo, hi)| {
            let big = *name == "large" && self.matches_at(0, "big|large");
            ((self.matches_at(0, name) || big) && self.matches_at(1, "cap|caps|capitalization"))
                .then_some((*lo, *hi, 2))
        });
        let Some((lo, hi, len)) = fused.or(split) else {
            return false;
        };
        self.pos += len;
        self.universe.market_cap = Some(match self.universe.market_cap {
            Some((a, b)) => (a.min(lo), b.max(hi)),
            None => (lo, hi),
        });
        self.cap_word = true;
        true
    }

    fn sort_clause(&mut self) -> Result<bool> {
        if self.matches_at(0, "top|first|best|bottom|worst|limit")
            && self.token(1).is_some_and(|t| matches!(t.tok, Tok::Num(ref n) if n.integral && n.raw >= 1.0 && number_text(n).is_some()))
        {
            let bottom = self.matches_at(0, "bottom|worst");
            if let Some(Tok::Num(n)) = self.token(1).map(|t| t.tok.clone()) {
                self.limit = Some(n.raw as usize);
            }
            self.pos += 2;
            self.by_sort_pending = true;
            if bottom {
                self.sort = Some(Sort {
                    metric: Metric::new(Kind::DollarVolume),
                    descending: false,
                });
            }
            return Ok(true);
        }
        if self.eat(&["top|biggest|largest|best", "gainers|winners|movers"])
            || self.eat(&["gainers|winners"])
        {
            self.sort = Some(Sort {
                metric: Metric::new(Kind::Change),
                descending: true,
            });
            self.implied.push(Expr::Cmp {
                left: Operand::Metric(Metric::new(Kind::Change)),
                op: CmpOp::Gt,
                right: Operand::Value(0.0),
            });
            return Ok(true);
        }
        if self.eat(&["top|biggest|largest|worst", "losers|decliners"])
            || self.eat(&["losers|decliners"])
        {
            self.sort = Some(Sort {
                metric: Metric::new(Kind::Change),
                descending: false,
            });
            self.implied.push(Expr::Cmp {
                left: Operand::Metric(Metric::new(Kind::Change)),
                op: CmpOp::Lt,
                right: Operand::Value(0.0),
            });
            return Ok(true);
        }
        if self.eat(&["most", "active|traded|liquid"]) {
            self.sort = Some(Sort {
                metric: Metric::new(Kind::DollarVolume),
                descending: true,
            });
            return Ok(true);
        }
        if self.eat(&["most", "volatile"]) {
            self.sort = Some(Sort {
                metric: Metric::new(Kind::Volatility),
                descending: true,
            });
            return Ok(true);
        }
        let save = self.pos;
        let explicit = self.eat(&["sorted|sort|order|ordered|ranked|rank|rated", "by"])
            || (self.by_sort_pending && self.eat(&["by"]));
        let highest = !explicit && self.matches_at(0, "highest|lowest|largest|smallest|biggest");
        if explicit || highest {
            let mut descending = true;
            if highest {
                descending = self.matches_at(0, "highest|largest|biggest");
                self.pos += 1;
            }
            let metric = match self.target()? {
                Some(Target::Metric(m)) => m,
                _ => {
                    self.pos = save;
                    if highest {
                        return Ok(false);
                    }
                    return Err(self.error("expected a metric to sort by"));
                }
            };
            if self.eat(&["desc|descending"])
                || self.eat(&["highest|largest|biggest", "first"])
                || self.eat(&["high", "to", "low"])
            {
                descending = true;
            } else if self.eat(&["asc|ascending"])
                || self.eat(&["lowest|smallest", "first"])
                || self.eat(&["low", "to", "high"])
            {
                descending = false;
            } else if explicit && self.by_sort_pending {
                descending = self.sort.is_none_or(|s| s.descending);
            }
            self.sort = Some(Sort { metric, descending });
            self.by_sort_pending = false;
            return Ok(true);
        }
        Ok(false)
    }

    fn venue_clause(&mut self) -> bool {
        if !self.matches_at(0, "on|at|via") {
            return false;
        }
        let Some(w) = self.word(1) else {
            return false;
        };
        let reserved = FILLERS.contains(&w)
            || CONNECTORS.contains(&w)
            || METRICS.iter().any(|(p, _)| matches_word(p[0], w))
            || matches!(
                w,
                "chain" | "daily" | "weekly" | "hourly" | "monthly" | "least" | "most"
            );
        if reserved {
            return false;
        }
        self.pos += 1;
        while let Some(w) = self.word(0) {
            let slug = w.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                && w.chars().next().is_some_and(|c| c.is_ascii_alphanumeric());
            if !slug {
                break;
            }
            let w = w.to_owned();
            self.universe.venues.push(w);
            self.pos += 1;
            // "on binance or bybit", "on binance, okx and bybit"
            let joined = (self.matches_at(0, "or|and") || self.is_tok(0, &Tok::Comma))
                && self.word(1).is_some_and(|n| {
                    !FILLERS.contains(&n)
                        && !CONNECTORS.contains(&n)
                        && !METRICS.iter().any(|(p, _)| matches_word(p[0], n))
                        && self.toks.get(self.pos + 2).is_none_or(|t| {
                            matches!(t.tok, Tok::Comma) || matches!(&t.tok, Tok::Word(x) if CONNECTORS.contains(&x.as_str()) || x == "or")
                        })
                });
            if joined {
                self.pos += 1;
            } else {
                break;
            }
        }
        true
    }

    fn modifier(&mut self) -> Result<bool> {
        if self.eat(&["penny", "stocks|stock|shares"]) {
            self.universe.asset_classes.insert("EQUITY");
            self.implied.push(Expr::Cmp {
                left: Operand::Metric(Metric::new(Kind::Close)),
                op: CmpOp::Lt,
                right: Operand::Value(5.0),
            });
            return Ok(true);
        }
        if self.eat(&["us|usa|american|america", "listed"]) || self.eat(&["us|usa|american"]) {
            self.universe.us = true;
            return Ok(true);
        }
        if self.cap_word() {
            return Ok(true);
        }
        if self.timeframe_clause() {
            return Ok(true);
        }
        if self.asset_word() {
            return Ok(true);
        }
        if self.sort_clause()? {
            return Ok(true);
        }
        if self.venue_clause() {
            return Ok(true);
        }
        Ok(false)
    }

    // ---- boolean structure -------------------------------------------------------------------

    fn unary(&mut self) -> Result<Expr> {
        self.skip_fillers();
        let start = self.span().0;
        if self.eat(&["not|no|without|exclude|excluding"]) {
            let inner = self.unary()?;
            if contains_modifier(&inner) {
                return Err(ScreenerError::at(
                    "“not” cannot apply to universe words",
                    start,
                    self.span().0,
                ));
            }
            return Ok(Expr::Not(Box::new(inner)));
        }
        if self.is_tok(0, &Tok::LParen) {
            self.pos += 1;
            let inner = self.or_expr()?;
            if !self.is_tok(0, &Tok::RParen) {
                return Err(self.error("expected “)”"));
            }
            self.pos += 1;
            return Ok(inner);
        }
        if self.modifier()? {
            // "stocks or coins", "forex, futures and options": a union of universe words.
            loop {
                let save = self.pos;
                if !(self.matches_at(0, "or|and")
                    || self.is_tok(0, &Tok::Comma)
                    || self.is_tok(0, &Tok::Amp))
                {
                    break;
                }
                self.pos += 1;
                self.eat(&["and|or"]);
                if !(self.asset_word() || self.cap_word()) {
                    self.pos = save;
                    break;
                }
            }
            let end = self
                .toks
                .get(self.pos.saturating_sub(1))
                .map_or(start, |t| t.end);
            return Ok(Expr::Modifier { start, end });
        }
        self.condition()
    }

    fn at_connector(&self) -> bool {
        self.is_tok(0, &Tok::Comma)
            || self.is_tok(0, &Tok::Amp)
            || self.word(0).is_some_and(|w| CONNECTORS.contains(&w))
    }

    fn and_expr(&mut self) -> Result<Expr> {
        let mut parts = vec![self.unary()?];
        loop {
            let mut joined = false;
            while self.at_connector() {
                self.pos += 1;
                joined = true;
            }
            self.skip_fillers();
            if self.at_end() || self.is_tok(0, &Tok::RParen) || self.matches_at(0, "or") {
                break;
            }
            // Conditions may also follow each other without a connector.
            let _ = joined;
            parts.push(self.unary()?);
        }
        Ok(if parts.len() == 1 {
            parts.remove(0)
        } else {
            Expr::And(parts)
        })
    }

    fn or_expr(&mut self) -> Result<Expr> {
        let mut parts = vec![self.and_expr()?];
        while self.eat(&["or"]) {
            parts.push(self.and_expr()?);
        }
        if parts.len() > 1 {
            // "forex with atr > 0.01 or rsi > 70 on the 4h chart": universe words before the
            // first alternative and after the last one scope the whole query, not one branch.
            let prefix = hoist_modifiers(&mut parts[0], true);
            let last = parts.len() - 1;
            let suffix = hoist_modifiers(&mut parts[last], false);
            for p in &parts {
                if let Some((s, e)) = modifier_span(p) {
                    return Err(ScreenerError::at(
                        "universe, timeframe and sort words cannot sit inside “or”",
                        s,
                        e,
                    ));
                }
            }
            if prefix.is_empty() && suffix.is_empty() {
                return Ok(Expr::Or(parts));
            }
            let mut all = prefix;
            all.push(Expr::Or(parts));
            all.extend(suffix);
            return Ok(Expr::And(all));
        }
        Ok(parts.remove(0))
    }
}

/// Moves the universe words at the start (`leading`) or end of an `and` out of it, as long as
/// a condition stays behind; returns them in query order.
fn hoist_modifiers(part: &mut Expr, leading: bool) -> Vec<Expr> {
    let Expr::And(items) = part else {
        return Vec::new();
    };
    let is_modifier = |e: &Expr| matches!(e, Expr::Modifier { .. });
    let count = if leading {
        items.iter().take_while(|e| is_modifier(e)).count()
    } else {
        items.iter().rev().take_while(|e| is_modifier(e)).count()
    };
    if count == 0 || count == items.len() {
        return Vec::new();
    }
    let hoisted: Vec<Expr> = if leading {
        items.drain(..count).collect()
    } else {
        let at = items.len() - count;
        items.drain(at..).collect()
    };
    if items.len() == 1 {
        *part = items.remove(0);
    }
    hoisted
}

fn rsi(op: CmpOp, level: f64) -> Expr {
    Expr::Cmp {
        left: Operand::Metric(Metric::new(Kind::Rsi)),
        op,
        right: Operand::Value(level),
    }
}

fn ma_cross(up: bool) -> Expr {
    Expr::Cross {
        left: Metric::with_period(Kind::Sma, 50),
        right: Operand::Metric(Metric::with_period(Kind::Sma, 200)),
        up,
    }
}

fn contains_modifier(e: &Expr) -> bool {
    modifier_span(e).is_some()
}

fn modifier_span(e: &Expr) -> Option<(usize, usize)> {
    match e {
        Expr::Modifier { start, end } => Some((*start, *end)),
        Expr::And(parts) | Expr::Or(parts) => parts.iter().find_map(modifier_span),
        Expr::Not(inner) => modifier_span(inner),
        _ => None,
    }
}

/// Drops modifier placeholders and flattens nested `and`s.
fn simplify(e: Expr) -> Option<Expr> {
    match e {
        Expr::Modifier { .. } => None,
        Expr::And(parts) => {
            let mut flat = Vec::new();
            for p in parts.into_iter().filter_map(simplify) {
                match p {
                    Expr::And(inner) => flat.extend(inner),
                    other => flat.push(other),
                }
            }
            match flat.len() {
                0 => None,
                1 => flat.pop(),
                _ => Some(Expr::And(flat)),
            }
        }
        Expr::Or(parts) => {
            let parts: Vec<Expr> = parts.into_iter().filter_map(simplify).collect();
            match parts.len() {
                0 => None,
                1 => parts.into_iter().next(),
                _ => Some(Expr::Or(parts)),
            }
        }
        Expr::Not(inner) => simplify(*inner).map(|i| Expr::Not(Box::new(i))),
        other => Some(other),
    }
}

/// Parses a query.
pub fn parse(query: &str) -> Result<Query> {
    let toks = lex(query)?;
    let len = query.chars().count();
    if toks.is_empty() {
        return Err(ScreenerError::at("the query is empty", 0, len));
    }
    let mut p = Parser {
        toks,
        pos: 0,
        len,
        universe: Universe::default(),
        timeframe: None,
        sort: None,
        limit: None,
        cap_word: false,
        by_sort_pending: false,
        implied: Vec::new(),
    };
    let expr = p.or_expr()?;
    if !p.at_end() {
        return Err(p.error("unexpected text here"));
    }
    if (p.cap_word || p.universe.us) && p.universe.asset_classes.is_empty() {
        p.universe.asset_classes.insert("EQUITY");
    }
    let mut parts: Vec<Expr> = simplify(expr).into_iter().collect();
    parts.append(&mut p.implied);
    let condition = match parts.len() {
        0 => None,
        1 => parts.pop(),
        _ => simplify(Expr::And(parts)),
    };
    Ok(Query {
        universe: p.universe,
        timeframe: p.timeframe,
        condition,
        sort: p.sort,
        limit: p.limit,
    })
}
