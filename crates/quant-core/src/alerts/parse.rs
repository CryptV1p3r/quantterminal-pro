//! Recursive-descent parser of alert rules over the screener's tokens.

use super::{AlertError, AlertRule, Cmp, Expr, Operand, Series};
use crate::screener::lexer::{CmpOp, Number, Tok, Token, lex};

/// Default lookback of volume averages and new highs or lows.
const DEFAULT_AVERAGE: u32 = 20;
/// Default window of a sequence without `within`.
pub const DEFAULT_WITHIN: u32 = 20;
const MAX_PERIOD: f64 = 10_000.0;

struct Parser<'a> {
    text: &'a str,
    chars: Vec<char>,
    toks: Vec<Token>,
    pos: usize,
    timeframe: Option<String>,
    timeframe_ms: i64,
}

type R<T> = Result<T, AlertError>;

/// Words that start a condition, so the word after `if` is a symbol only when it is not one.
const KEYWORDS: &[&str] = &[
    "price", "close", "closes", "closing", "it", "the", "volume", "vol", "funding", "open", "oi",
    "rsi", "ema", "sma", "atr", "high", "low", "reclaims", "reclaim", "crosses", "cross", "breaks",
    "break", "loses", "lose", "is", "trades", "rises", "rise", "falls", "fall", "gains", "drops",
    "drop", "up", "down", "makes", "make", "relative", "rel", "rvol", "not", "new", "moves",
    "jumps", "pumps", "dumps", "stays", "spikes", "a", "an", "on", "there",
];

impl<'a> Parser<'a> {
    fn peek(&self) -> Option<&Tok> {
        self.toks.get(self.pos).map(|t| &t.tok)
    }

    fn peek_at(&self, k: usize) -> Option<&Tok> {
        self.toks.get(self.pos + k).map(|t| &t.tok)
    }

    fn word_at(&self, k: usize) -> Option<&str> {
        match self.peek_at(k) {
            Some(Tok::Word(w)) => Some(w.as_str()),
            _ => None,
        }
    }

    fn word(&self) -> Option<&str> {
        self.word_at(0)
    }

    fn is_word(&self, w: &str) -> bool {
        self.word() == Some(w)
    }

    fn eat(&mut self, w: &str) -> bool {
        if self.is_word(w) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn eat_any(&mut self, words: &[&str]) -> Option<String> {
        let w = self.word()?.to_owned();
        if words.contains(&w.as_str()) {
            self.pos += 1;
            Some(w)
        } else {
            None
        }
    }

    /// Consumes `words` in order when they all follow.
    fn eat_seq(&mut self, words: &[&str]) -> bool {
        if words
            .iter()
            .enumerate()
            .all(|(k, w)| self.word_at(k) == Some(*w))
        {
            self.pos += words.len();
            true
        } else {
            false
        }
    }

    fn span(&self) -> (usize, usize) {
        match self.toks.get(self.pos) {
            Some(t) => (t.start, t.end),
            None => (self.chars.len(), self.chars.len()),
        }
    }

    fn err<T>(&self, message: impl Into<String>) -> R<T> {
        let (s, e) = self.span();
        Err(AlertError::at(message, s, e))
    }

    fn number(&mut self) -> Option<Number> {
        if let Some(Tok::Num(n)) = self.peek() {
            let n = n.clone();
            self.pos += 1;
            Some(n)
        } else {
            None
        }
    }

    fn period(&mut self) -> R<Option<u32>> {
        let start = self.pos;
        let paren = matches!(self.peek(), Some(Tok::LParen));
        if paren {
            self.pos += 1;
        }
        let Some(n) = self.number() else {
            self.pos = start;
            return Ok(None);
        };
        if paren {
            if !matches!(self.peek(), Some(Tok::RParen)) {
                return self.err("expected “)”");
            }
            self.pos += 1;
        }
        self.whole(&n).map(Some)
    }

    fn whole(&self, n: &Number) -> R<u32> {
        let v = n.raw;
        if v.fract() != 0.0 || !(1.0..=MAX_PERIOD).contains(&v) || n.suffix.is_some() {
            let t = &self.toks[self.pos.saturating_sub(1)];
            return Err(AlertError::at(
                "a period must be a whole number of bars from 1 to 10000",
                t.start,
                t.end,
            ));
        }
        Ok(v as u32)
    }

    /// `N bars`, `N candles`, `N minutes/hours/days`, `4h`, converted to bars.
    fn bars_after(&mut self, n: &Number) -> R<u32> {
        let unit_ms: Option<i64> = match n.suffix {
            Some('h') => Some(3_600_000),
            Some('d') => Some(86_400_000),
            Some('w') => Some(604_800_000),
            Some('m') => Some(60_000),
            _ => None,
        };
        let unit_ms = match unit_ms {
            Some(u) => Some(u),
            None => match self.eat_any(&[
                "bar", "bars", "candle", "candles", "period", "periods", "minute", "minutes",
                "min", "mins", "hour", "hours", "hr", "hrs", "day", "days", "week", "weeks",
            ]) {
                Some(w)
                    if w.starts_with("bar")
                        || w.starts_with("candle")
                        || w.starts_with("period") =>
                {
                    None
                }
                Some(w) if w.starts_with("min") => Some(60_000),
                Some(w) if w.starts_with('h') => Some(3_600_000),
                Some(w) if w.starts_with("day") => Some(86_400_000),
                Some(_) => Some(604_800_000),
                None => None,
            },
        };
        let raw = n.raw;
        match unit_ms {
            None => {
                if raw.fract() != 0.0 || !(1.0..=MAX_PERIOD).contains(&raw) {
                    return self.err("a bar count must be a whole number from 1 to 10000");
                }
                Ok(raw as u32)
            }
            Some(u) => {
                let bars = (raw * u as f64 / self.timeframe_ms as f64).ceil();
                if !(1.0..=MAX_PERIOD).contains(&bars) {
                    return self.err("that span is not 1 to 10000 bars of the alert's timeframe");
                }
                Ok(bars as u32)
            }
        }
    }

    fn timeframe_phrase(&mut self) -> R<bool> {
        let save = self.pos;
        if !self.eat("on") && !self.eat("using") {
            return Ok(false);
        }
        self.eat("the");
        let tf = if let Some(n) = self.number() {
            let unit = match n.suffix {
                Some(c @ ('h' | 'd' | 'w')) => Some(c),
                Some('m') => Some('m'),
                _ => self
                    .eat_any(&["minute", "min", "hour", "hr", "day", "week"])
                    .map(|w| match w.as_str() {
                        "minute" | "min" => 'm',
                        "hour" | "hr" => 'h',
                        "day" => 'd',
                        _ => 'w',
                    }),
            };
            match unit {
                Some(u) if n.raw.fract() == 0.0 && n.raw >= 1.0 => format!("{}{u}", n.raw as i64),
                _ => {
                    self.pos = save;
                    return Ok(false);
                }
            }
        } else if let Some(w) = self.eat_any(&["hourly", "daily", "weekly"]) {
            match w.as_str() {
                "hourly" => "1h".into(),
                "daily" => "1d".into(),
                _ => "1w".into(),
            }
        } else {
            self.pos = save;
            return Ok(false);
        };
        self.eat_any(&[
            "chart",
            "timeframe",
            "candles",
            "candle",
            "bars",
            "close",
            "closes",
        ]);
        let Some(ms) = crate::screener::timeframe_ms(&tf) else {
            return self.err("unknown timeframe");
        };
        self.timeframe_ms = ms;
        self.timeframe = Some(tf);
        Ok(true)
    }

    fn expr(&mut self) -> R<Expr> {
        let mut args = vec![self.and()?];
        while self.eat("or") {
            args.push(self.and()?);
        }
        Ok(if args.len() == 1 {
            args.remove(0)
        } else {
            Expr::Or { args }
        })
    }

    fn and_separator(&mut self) -> bool {
        if self.word() == Some("and") && self.word_at(1) == Some("then") {
            return false;
        }
        if matches!(self.peek(), Some(Tok::Comma | Tok::Amp)) {
            // ", then" / ", or" belong to the next operator.
            if matches!(self.word_at(1), Some("then" | "or")) {
                self.pos += 1;
                return false;
            }
            self.pos += 1;
            self.eat("and");
            return true;
        }
        self.eat_any(&["and", "with", "while", "but", "plus", "as"])
            .is_some()
    }

    fn and(&mut self) -> R<Expr> {
        let mut args = vec![self.sequence()?];
        loop {
            let save = self.pos;
            if !self.and_separator() {
                break;
            }
            if self.peek().is_none() || self.timeframe_phrase()? {
                // A trailing "on the 4h chart" after a separator.
                if self.peek().is_none() {
                    break;
                }
                self.pos = save;
                break;
            }
            args.push(self.sequence()?);
        }
        Ok(if args.len() == 1 {
            args.remove(0)
        } else {
            Expr::And { args }
        })
    }

    /// Consumes a sequence operator: `then`, `and then` or `followed by`, after an optional
    /// comma ("A, then B").
    fn then_separator(&mut self) -> bool {
        let k = usize::from(matches!(self.peek(), Some(Tok::Comma)));
        let words = match (self.word_at(k), self.word_at(k + 1)) {
            (Some("then"), _) => 1,
            (Some("and"), Some("then")) | (Some("followed"), Some("by")) => 2,
            _ => 0,
        };
        if words == 0 {
            return false;
        }
        self.pos += k + words;
        true
    }

    fn sequence(&mut self) -> R<Expr> {
        let mut steps = vec![self.unary()?];
        while self.then_separator() {
            steps.push(self.unary()?);
        }
        let within_at = self.span();
        let within = if self.eat("within") || self.eat_seq(&["in", "under"]) {
            self.eat("the");
            self.eat("next");
            let Some(n) = self.number() else {
                return self.err("“within” needs a count, like “within 12 bars”");
            };
            Some(self.bars_after(&n)?)
        } else {
            None
        };
        if steps.len() == 1 {
            if within.is_some() {
                return Err(AlertError::at(
                    "“within” applies to a sequence (“A then B within 12 bars”)",
                    within_at.0,
                    within_at.1,
                ));
            }
            return Ok(steps.remove(0));
        }
        Ok(Expr::Sequence {
            steps,
            within: within.unwrap_or(DEFAULT_WITHIN),
        })
    }

    fn unary(&mut self) -> R<Expr> {
        if self.eat("not") || self.eat_seq(&["it", "is", "not", "true", "that"]) {
            return Ok(Expr::Not {
                arg: Box::new(self.unary()?),
            });
        }
        if matches!(self.peek(), Some(Tok::LParen)) {
            self.pos += 1;
            let inner = self.expr()?;
            if !matches!(self.peek(), Some(Tok::RParen)) {
                return self.err("expected “)”");
            }
            self.pos += 1;
            return Ok(inner);
        }
        self.condition()
    }

    /// A moving average or oscillator named by its words: `ema 20`, `ema(20)`, `the 50 ema`,
    /// `20-period ema`.
    fn indicator(&mut self) -> R<Option<Series>> {
        let save = self.pos;
        self.eat("the");
        let lead = if let Some(Tok::Num(_)) = self.peek() {
            let n = self.number().unwrap_or_else(|| unreachable!());
            if n.times || n.percent || n.dollar {
                self.pos = save;
                return Ok(None);
            }
            self.eat_any(&["bar", "period", "day"]);
            Some(n)
        } else {
            None
        };
        let Some(kind) = self.eat_any(&["ema", "sma", "ma", "rsi", "atr"]) else {
            self.pos = save;
            return Ok(None);
        };
        let period = match &lead {
            Some(n) => Some(self.whole(n)?),
            None => self.period()?,
        };
        Ok(Some(match kind.as_str() {
            "ema" => Series::Ema {
                period: period.unwrap_or(20),
            },
            "sma" | "ma" => Series::Sma {
                period: period.unwrap_or(20),
            },
            "rsi" => Series::Rsi {
                period: period.unwrap_or(14),
            },
            _ => Series::Atr {
                period: period.unwrap_or(14),
            },
        }))
    }

    /// The thing a condition talks about; `None` means the close.
    fn subject(&mut self) -> R<Option<Series>> {
        if self.eat_seq(&["relative", "volume"])
            || self.eat_seq(&["rel", "volume"])
            || self.eat("rvol")
        {
            let period = self.period()?.unwrap_or(DEFAULT_AVERAGE);
            return Ok(Some(Series::RelVolume { period }));
        }
        if self.eat("volume") || self.eat("vol") {
            return Ok(Some(Series::Volume));
        }
        if self.eat("funding") {
            self.eat("rate");
            return Ok(Some(Series::Funding));
        }
        if self.eat_seq(&["open", "interest"]) || self.eat("oi") {
            return Ok(Some(Series::OpenInterest));
        }
        if let Some(s) = self.indicator()? {
            return Ok(Some(s));
        }
        let save = self.pos;
        self.eat("the");
        if self.eat_any(&["price", "close", "closing", "it"]).is_some() {
            self.eat("price");
            return Ok(None);
        }
        if let Some(w) = self.eat_any(&["high", "low"]) {
            return Ok(Some(if w == "high" {
                Series::High
            } else {
                Series::Low
            }));
        }
        self.pos = save;
        Ok(None)
    }

    /// A right-hand side: a number (`68k`, `$68,000`, `0.01%`), a multiple of a series
    /// (`2x 20-bar average`) or a series (`EMA 50`).
    fn operand(&mut self, subject: &Series) -> R<Operand> {
        self.eat("the");
        self.eat_any(&["level", "price"]);
        if let Some(s) = self.indicator()? {
            return Ok(Operand::Series(s));
        }
        if let Some(n) = self.number() {
            if n.times {
                return Ok(Operand::Scaled {
                    factor: n.value,
                    series: self.average_of(subject)?,
                });
            }
            // "2 times the average"
            if self.eat("times") || self.eat_seq(&["x"]) {
                return Ok(Operand::Scaled {
                    factor: n.value,
                    series: self.average_of(subject)?,
                });
            }
            if n.percent {
                return match subject {
                    Series::Funding => Ok(Operand::Number(n.value / 100.0)),
                    _ => self.err_prev(
                        "a percentage needs a change (“rises 5% in 4 bars”); write the level itself",
                    ),
                };
            }
            if matches!(subject, Series::Funding) && n.value.abs() >= 1.0 {
                return self
                    .err_prev("funding is a small fraction; write it as a percentage like 0.01%");
            }
            return Ok(Operand::Number(n.value));
        }
        if self.eat_any(&["zero", "0"]).is_some() {
            return Ok(Operand::Number(0.0));
        }
        if self.is_word("average") || self.is_word("avg") || self.is_word("mean") {
            return Ok(Operand::Series(self.average_of(subject)?));
        }
        self.err(
            "expected a level like 68k, a multiple like 2x average, or an indicator like EMA 50",
        )
    }

    fn err_prev<T>(&self, message: &str) -> R<T> {
        let t = &self.toks[self.pos.saturating_sub(1)];
        Err(AlertError::at(message, t.start, t.end))
    }

    /// `[the] [20-bar | 20 bar | 20-period] average [volume]` after a multiple.
    fn average_of(&mut self, subject: &Series) -> R<Series> {
        if !matches!(subject, Series::Volume) {
            return self.err("multiples of an average are supported for volume only");
        }
        self.eat("the");
        self.eat("its");
        let mut period = None;
        if let Some(n) = self.number() {
            period = Some(self.whole(&n)?);
            self.eat_any(&["bar", "bars", "period", "candle", "day"]);
        }
        if self.eat_any(&["average", "avg", "mean"]).is_none() {
            if period.is_some() {
                return self.err("expected “average”");
            }
            // "volume > 2x" alone: twice the default average.
            return Ok(Series::AvgVolume {
                period: DEFAULT_AVERAGE,
            });
        }
        self.eat_any(&["volume", "vol"]);
        if period.is_none() && (self.eat("of") || self.eat("over")) {
            self.eat("the");
            self.eat_any(&["last", "past", "prior", "previous"]);
            let Some(n) = self.number() else {
                return self.err("expected a bar count");
            };
            period = Some(self.whole(&n)?);
            self.eat_any(&["bars", "bar", "candles", "periods"]);
        }
        Ok(Series::AvgVolume {
            period: period.unwrap_or(DEFAULT_AVERAGE),
        })
    }

    fn comparison_word(&mut self) -> Option<Cmp> {
        if let Some(Tok::Op(op)) = self.peek() {
            let cmp = match op {
                CmpOp::Gt => Some(Cmp::Gt),
                CmpOp::Ge => Some(Cmp::Ge),
                CmpOp::Lt => Some(Cmp::Lt),
                CmpOp::Le => Some(Cmp::Le),
                _ => None,
            };
            if cmp.is_some() {
                self.pos += 1;
            }
            return cmp;
        }
        let pairs: &[(&[&str], Cmp)] = &[
            (&["greater", "than", "or", "equal", "to"], Cmp::Ge),
            (&["less", "than", "or", "equal", "to"], Cmp::Le),
            (&["greater", "than"], Cmp::Gt),
            (&["more", "than"], Cmp::Gt),
            (&["higher", "than"], Cmp::Gt),
            (&["less", "than"], Cmp::Lt),
            (&["lower", "than"], Cmp::Lt),
            (&["fewer", "than"], Cmp::Lt),
            (&["at", "least"], Cmp::Ge),
            (&["at", "most"], Cmp::Le),
            (&["above"], Cmp::Gt),
            (&["over"], Cmp::Gt),
            (&["exceeds"], Cmp::Gt),
            (&["below"], Cmp::Lt),
            (&["under"], Cmp::Lt),
        ];
        for (words, cmp) in pairs {
            if self.eat_seq(words) {
                return Some(*cmp);
            }
        }
        None
    }

    /// `crosses above`, `breaks out above`, `falls below`, `moves back above`, `turns
    /// positive`. `Some(Some(above))` for a level cross, `Some(None)` for a sign flip (the last
    /// word consumed is `positive` or `negative`), `None` when no cross follows (the words are
    /// left alone, so "falls 5%" can still read as a change).
    fn cross_phrase(&mut self) -> R<Option<Option<bool>>> {
        const STRICT: &[&str] = &["crosses", "cross", "crossed", "breaks", "break", "broke"];
        const LOOSE: &[&str] = &[
            "moves", "pushes", "falls", "drops", "dips", "slips", "jumps", "turns", "flips",
            "goes", "climbs", "sinks", "rallies",
        ];
        let Some(verb) = self.word().map(str::to_owned) else {
            return Ok(None);
        };
        if !STRICT.contains(&verb.as_str()) && !LOOSE.contains(&verb.as_str()) {
            return Ok(None);
        }
        let mut k = 1;
        while matches!(self.word_at(k), Some("out" | "down" | "back" | "up")) {
            k += 1;
        }
        let dir = self.word_at(k).map(str::to_owned);
        let result = match dir.as_deref() {
            Some("above" | "over") => Some(Some(true)),
            Some("below" | "under") => Some(Some(false)),
            Some("positive" | "negative") => Some(None),
            _ => None,
        };
        match result {
            Some(r) => {
                self.pos += k + 1;
                Ok(Some(r))
            }
            None if STRICT.contains(&verb.as_str()) => {
                self.pos += k;
                self.err("expected “above” or “below”")
            }
            None => Ok(None),
        }
    }

    fn condition(&mut self) -> R<Expr> {
        let start = self.span().0;
        let subject = self.subject()?;
        let left_series = subject.clone().unwrap_or(Series::Close);
        let left = Operand::Series(left_series.clone());
        // Crosses.
        let cross = if self
            .eat_any(&["reclaims", "reclaim", "reclaimed", "regains"])
            .is_some()
        {
            Some(true)
        } else if self.eat_any(&["loses", "lose", "lost"]).is_some() {
            Some(false)
        } else if let Some(above) = self.cross_phrase()? {
            if let Some(level) = above {
                Some(level)
            } else {
                return Ok(Expr::Cross {
                    left,
                    above: self.toks[self.pos - 1].tok == Tok::Word("positive".into()),
                    right: Operand::Number(0.0),
                });
            }
        } else {
            None
        };
        if let Some(above) = cross {
            let right = self.operand(&left_series)?;
            return Ok(Expr::Cross { left, above, right });
        }
        // Changes.
        let rising = if self
            .eat_any(&[
                "rises",
                "rise",
                "gains",
                "gain",
                "jumps",
                "pumps",
                "rallies",
                "climbs",
                "grows",
                "increases",
            ])
            .is_some()
            || self.eat_seq(&["is", "up"])
            || self.eat("up")
        {
            Some(true)
        } else if self
            .eat_any(&[
                "falls",
                "fall",
                "drops",
                "drop",
                "dumps",
                "dips",
                "slides",
                "declines",
                "decreases",
                "shrinks",
            ])
            .is_some()
            || self.eat_seq(&["is", "down"])
            || self.eat("down")
        {
            Some(false)
        } else {
            None
        };
        if let Some(up) = rising {
            self.eat("by");
            self.eat_any(&["more", "over"]);
            self.eat("than");
            let Some(n) = self.number() else {
                return self.err("expected a percentage like 5%");
            };
            if !n.percent || n.value <= 0.0 {
                return self.err_prev("expected a positive percentage like 5%");
            }
            let bars = if self.eat_any(&["in", "within", "over"]).is_some() {
                self.eat("the");
                self.eat_any(&["last", "past"]);
                match self.number() {
                    Some(b) => self.bars_after(&b)?,
                    None => {
                        // "in a bar", "in one bar"
                        self.eat_any(&["a", "one", "1"]);
                        self.bars_after(&Number {
                            value: 1.0,
                            raw: 1.0,
                            suffix: None,
                            percent: false,
                            times: false,
                            dollar: false,
                            integral: true,
                        })?
                    }
                }
            } else {
                1
            };
            let series = match left_series {
                Series::Close => Series::Change { bars },
                Series::OpenInterest => Series::OiChange { bars },
                _ => {
                    return Err(AlertError::at(
                        "changes are supported for price and open interest",
                        start,
                        self.span().0,
                    ));
                }
            };
            let v = n.value / 100.0;
            return Ok(Expr::Compare {
                left: Operand::Series(series),
                cmp: if up { Cmp::Ge } else { Cmp::Le },
                right: Operand::Number(if up { v } else { -v }),
            });
        }
        // New highs and lows.
        if self
            .eat_any(&["makes", "make", "prints", "sets", "hits"])
            .is_some()
            || self.is_word("new")
            || self.is_word("a")
        {
            self.eat("a");
            self.eat("fresh");
            if self.eat("new") {
                let mut period = DEFAULT_AVERAGE;
                if let Some(n) = self.number() {
                    period = self.whole(&n)?;
                    self.eat_any(&["bar", "period", "day", "candle"]);
                }
                if let Some(w) = self.eat_any(&["high", "low"]) {
                    return Ok(if w == "high" {
                        Expr::Compare {
                            left: Operand::Series(Series::Close),
                            cmp: Cmp::Gt,
                            right: Operand::Series(Series::PriorHigh { period }),
                        }
                    } else {
                        Expr::Compare {
                            left: Operand::Series(Series::Close),
                            cmp: Cmp::Lt,
                            right: Operand::Series(Series::PriorLow { period }),
                        }
                    });
                }
            }
            return self.err("expected “new high” or “new low”");
        }
        // Volume spikes: "volume spikes 3x", "volume spike > 2x".
        if matches!(left_series, Series::Volume)
            && self
                .eat_any(&["spikes", "spike", "surges", "surge"])
                .is_some()
        {
            let cmp = self.comparison_word().unwrap_or(Cmp::Gt);
            self.eat_any(&["by", "to", "of"]);
            let right = self.operand(&left_series)?;
            return Ok(Expr::Compare { left, cmp, right });
        }
        // Comparisons and signs.
        let negate = self.eat_seq(&["is", "not"]) || self.eat("isn") || {
            self.eat_any(&[
                "is", "stays", "remains", "trades", "holds", "closes", "prints", "sits",
            ]);
            self.eat("not")
        };
        let cmp_expr = if self.eat("positive") {
            Expr::Compare {
                left,
                cmp: Cmp::Gt,
                right: Operand::Number(0.0),
            }
        } else if self.eat("negative") {
            Expr::Compare {
                left,
                cmp: Cmp::Lt,
                right: Operand::Number(0.0),
            }
        } else if let Some(cmp) = self.comparison_word() {
            let right = self.operand(&left_series)?;
            Expr::Compare { left, cmp, right }
        } else {
            let (s, e) = self.span();
            return Err(AlertError::at(
                "expected a condition such as “reclaims 68k”, “volume > 2x 20-bar average”, \
                 “funding is positive” or “RSI < 30”",
                start.min(s),
                e,
            ));
        };
        Ok(if negate {
            Expr::Not {
                arg: Box::new(cmp_expr),
            }
        } else {
            cmp_expr
        })
    }
}

fn is_symbol_word(raw: &str) -> bool {
    raw.chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '/' | '_' | '.' | ':'))
        && raw.chars().any(|c| c.is_ascii_alphabetic())
        && raw.len() <= 24
}

/// Compiles an alert rule. `default_timeframe` sizes spans written in time units (`within 4
/// hours`) when the rule names no timeframe.
pub fn compile(text: &str, default_timeframe: &str) -> Result<AlertRule, AlertError> {
    let toks = lex(text).map_err(|e| AlertError::at(e.message, e.start, e.end))?;
    let chars: Vec<char> = text.chars().collect();
    let timeframe_ms = crate::screener::timeframe_ms(default_timeframe)
        .ok_or_else(|| AlertError::at(format!("“{default_timeframe}” is not a timeframe"), 0, 0))?;
    let mut p = Parser {
        text,
        chars,
        toks,
        pos: 0,
        timeframe: None,
        timeframe_ms,
    };
    if p.toks.is_empty() {
        return Err(AlertError::at("the rule is empty", 0, 0));
    }
    // Lead-in.
    p.eat_any(&["alert", "notify", "tell", "ping", "message", "warn", "send"]);
    p.eat("me");
    p.eat_seq(&["an", "alert"]);
    p.eat_seq(&["as", "soon", "as"]);
    p.eat_any(&["if", "when", "whenever", "once"]);
    // Symbol: a word that does not start a condition.
    let mut symbol = None;
    if let Some(t) = p.toks.get(p.pos).cloned()
        && let Tok::Word(w) = &t.tok
        && !KEYWORDS.contains(&w.as_str())
    {
        let raw: String = p.chars[t.start..]
            .iter()
            .take_while(|c| !c.is_whitespace() && **c != ',')
            .collect();
        // "ETH: RSI < 30": the colon ends the header, it is not part of the symbol.
        let raw = raw.trim_end_matches(':').to_owned();
        if is_symbol_word(&raw) {
            let end = t.start + raw.chars().count();
            while p.toks.get(p.pos).is_some_and(|k| k.start < end) {
                p.pos += 1;
            }
            symbol = Some(raw.to_uppercase());
        } else {
            return p.err(format!("“{raw}” is not a symbol or a condition"));
        }
    }
    p.timeframe_phrase()?;
    // "ETH on the 4h: RSI < 30", "BTC, close > 70k".
    if matches!(p.peek(), Some(Tok::Comma)) && (symbol.is_some() || p.timeframe.is_some()) {
        p.pos += 1;
    }
    let expr = p.expr()?;
    p.timeframe_phrase()?;
    if p.pos < p.toks.len() {
        let rest = &p.toks[p.pos];
        let raw: String = p
            .text
            .chars()
            .skip(rest.start)
            .take(rest.end - rest.start)
            .collect();
        return Err(AlertError::at(
            format!("cannot read “{raw}” here; join conditions with and, or, then"),
            rest.start,
            p.chars.len(),
        ));
    }
    let mut series = Vec::new();
    expr.series(&mut series);
    let needs_derivatives = series.iter().any(|s| {
        matches!(
            s,
            Series::Funding | Series::OpenInterest | Series::OiChange { .. }
        )
    });
    Ok(AlertRule {
        text: text.to_owned(),
        symbol,
        timeframe: p.timeframe.clone(),
        explain: expr.explain(),
        warm_up: expr.warm_up(),
        series,
        needs_derivatives,
        expr,
    })
}
