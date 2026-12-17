//! Tokens of a screener query.

use super::ScreenerError;

/// Comparison operators.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub enum CmpOp {
    /// `>`
    Gt,
    /// `>=`
    Ge,
    /// `<`
    Lt,
    /// `<=`
    Le,
    /// `=`
    Eq,
    /// `!=`
    Ne,
}

impl CmpOp {
    /// SQL spelling.
    pub fn sql(self) -> &'static str {
        match self {
            Self::Gt => ">",
            Self::Ge => ">=",
            Self::Lt => "<",
            Self::Le => "<=",
            Self::Eq => "=",
            Self::Ne => "<>",
        }
    }

    /// The operator with its sides swapped (`a < b` is `b > a`).
    pub fn flipped(self) -> Self {
        match self {
            Self::Gt => Self::Lt,
            Self::Ge => Self::Le,
            Self::Lt => Self::Gt,
            Self::Le => Self::Ge,
            other => other,
        }
    }
}

/// A number as written: value with any `k`/`m`/`b`/`t` scale applied, plus its decorations.
#[derive(Debug, Clone, PartialEq)]
pub struct Number {
    /// Value after scaling.
    pub value: f64,
    /// Value as written, before a letter suffix.
    pub raw: f64,
    /// Letter written right after the digits (`k`, `m`, `b`, `t`, `h`, `d`, `w`, `s`), if any.
    pub suffix: Option<char>,
    /// Followed by `%`.
    pub percent: bool,
    /// Followed by `x` (a multiple).
    pub times: bool,
    /// Preceded by `$`.
    pub dollar: bool,
    /// Written with a decimal point or a sign.
    pub integral: bool,
}

/// A token kind.
#[derive(Debug, Clone, PartialEq)]
pub enum Tok {
    /// A number.
    Num(Number),
    /// A lower-cased word.
    Word(String),
    /// A comparison operator.
    Op(CmpOp),
    /// `,`, `;` or `:`.
    Comma,
    /// `(`
    LParen,
    /// `)`
    RParen,
    /// `&`
    Amp,
}

/// A token with its character span in the query.
#[derive(Debug, Clone, PartialEq)]
pub struct Token {
    /// Kind and payload.
    pub tok: Tok,
    /// First character index.
    pub start: usize,
    /// One past the last character index.
    pub end: usize,
}

fn scale_of(c: char) -> Option<f64> {
    match c.to_ascii_lowercase() {
        'k' => Some(1e3),
        'm' => Some(1e6),
        'b' => Some(1e9),
        't' => Some(1e12),
        _ => None,
    }
}

/// Splits a query into tokens.
pub fn lex(query: &str) -> Result<Vec<Token>, ScreenerError> {
    let chars: Vec<char> = query.chars().collect();
    let n = chars.len();
    let mut out: Vec<Token> = Vec::new();
    let mut i = 0;
    let is_word = |c: char| c.is_alphanumeric() || c == '_' || c == '\'';
    while i < n {
        let c = chars[i];
        if c.is_whitespace() || c == '?' || c == '!' && chars.get(i + 1) != Some(&'=') {
            i += 1;
            continue;
        }
        let start = i;
        let single = |tok: Tok| Token {
            tok,
            start,
            end: start + 1,
        };
        match c {
            ',' | ';' | ':' => {
                out.push(single(Tok::Comma));
                i += 1;
                continue;
            }
            '(' | '[' => {
                out.push(single(Tok::LParen));
                i += 1;
                continue;
            }
            ')' | ']' => {
                out.push(single(Tok::RParen));
                i += 1;
                continue;
            }
            '&' => {
                let len = if chars.get(i + 1) == Some(&'&') { 2 } else { 1 };
                out.push(Token {
                    tok: Tok::Amp,
                    start,
                    end: start + len,
                });
                i += len;
                continue;
            }
            '≥' | '≤' | '≠' => {
                out.push(single(Tok::Op(match c {
                    '≥' => CmpOp::Ge,
                    '≤' => CmpOp::Le,
                    _ => CmpOp::Ne,
                })));
                i += 1;
                continue;
            }
            '>' | '<' | '=' | '!' => {
                let next = chars.get(i + 1).copied();
                let (op, len) = match (c, next) {
                    ('>', Some('=')) => (CmpOp::Ge, 2),
                    ('<', Some('=')) => (CmpOp::Le, 2),
                    ('<', Some('>')) | ('!', Some('=')) => (CmpOp::Ne, 2),
                    ('=', Some('=')) => (CmpOp::Eq, 2),
                    ('>', _) => (CmpOp::Gt, 1),
                    ('<', _) => (CmpOp::Lt, 1),
                    _ => (CmpOp::Eq, 1),
                };
                out.push(Token {
                    tok: Tok::Op(op),
                    start,
                    end: start + len,
                });
                i += len;
                continue;
            }
            '.' if !chars.get(i + 1).is_some_and(char::is_ascii_digit) => {
                i += 1;
                continue;
            }
            _ => {}
        }
        // A sign belongs to a number when it does not join two words ("30-day").
        let joins = i > 0 && is_word(chars[i - 1]);
        let signed = (c == '-' || c == '+' || c == '−')
            && !joins
            && chars
                .get(i + 1)
                .is_some_and(|d| d.is_ascii_digit() || *d == '.' || *d == '$');
        if matches!(c, '-' | '+' | '−' | '–' | '—') && !signed {
            i += 1;
            continue;
        }
        let dollar_first = c == '$';
        if c.is_ascii_digit() || signed || (c == '.' && i + 1 < n) || dollar_first {
            let mut j = i;
            let mut negative = false;
            let mut dollar = false;
            let mut integral = true;
            if chars[j] == '-' || chars[j] == '−' {
                negative = true;
                integral = false;
                j += 1;
            } else if chars[j] == '+' {
                integral = false;
                j += 1;
            }
            if chars.get(j) == Some(&'$') {
                dollar = true;
                j += 1;
            }
            let mut digits = String::new();
            while j < n {
                let d = chars[j];
                if d.is_ascii_digit() {
                    digits.push(d);
                    j += 1;
                } else if d == ','
                    && !digits.is_empty()
                    && !digits.contains('.')
                    && j + 3 < n + 1
                    && chars[j + 1..].iter().take(3).all(char::is_ascii_digit)
                    && chars[j + 1..].len() >= 3
                    && !chars.get(j + 4).is_some_and(char::is_ascii_digit)
                {
                    j += 1;
                } else if d == '.'
                    && !digits.contains('.')
                    && chars.get(j + 1).is_some_and(char::is_ascii_digit)
                {
                    digits.push('.');
                    integral = false;
                    j += 1;
                } else {
                    break;
                }
            }
            if digits.is_empty() {
                return Err(ScreenerError::at(
                    "expected a number",
                    start,
                    (j + 1).min(n).max(start + 1),
                ));
            }
            let raw: f64 = digits.parse().map_err(|_| {
                ScreenerError::at(format!("cannot read the number {digits}"), start, j)
            })?;
            let raw = if negative { -raw } else { raw };
            let mut number = Number {
                value: raw,
                raw,
                suffix: None,
                percent: false,
                times: false,
                dollar,
                integral,
            };
            // A letter right after the digits: scale (k, m, mm, mn, b, bn, t), multiple (x) or a
            // timeframe unit (s, m, h, d, w). Longer words ("15min", "2days") stay words.
            let letters: String = chars[j..]
                .iter()
                .take_while(|c| c.is_alphabetic())
                .collect();
            let lower = letters.to_lowercase();
            match lower.as_str() {
                "k" | "m" | "b" | "t" | "mm" | "mn" | "bn" | "tn" => {
                    let first = lower.chars().next().unwrap_or('k');
                    number.suffix = Some(first);
                    number.value = raw * scale_of(first).unwrap_or(1.0);
                    j += letters.chars().count();
                }
                "x" => {
                    number.times = true;
                    j += 1;
                }
                "h" | "d" | "w" | "s" => {
                    number.suffix = lower.chars().next();
                    j += 1;
                }
                _ => {}
            }
            if chars.get(j) == Some(&'%') {
                number.percent = true;
                j += 1;
            }
            out.push(Token {
                tok: Tok::Num(number),
                start,
                end: j,
            });
            i = j;
            continue;
        }
        if is_word(c) {
            let mut j = i;
            let mut word = String::new();
            while j < n {
                let d = chars[j];
                if d == '\'' {
                    // "today's" -> "today"; other apostrophes are dropped.
                    let possessive = chars.get(j + 1).is_some_and(|s| *s == 's' || *s == 'S')
                        && !chars.get(j + 2).is_some_and(|c| is_word(*c));
                    j += if possessive { 2 } else { 1 };
                    if possessive {
                        break;
                    }
                } else if is_word(d) {
                    word.extend(d.to_lowercase());
                    j += 1;
                } else if (d == '/' || d == '.')
                    && j + 1 < n
                    && chars[j + 1].is_alphabetic()
                    && !word.is_empty()
                {
                    // "p/e", "u.s.": keep slashes, drop dots.
                    if d == '/' {
                        word.push('/');
                    }
                    j += 1;
                } else if d == '%' && !word.is_empty() {
                    // "atr%"
                    word.push('%');
                    j += 1;
                    break;
                } else {
                    break;
                }
            }
            out.push(Token {
                tok: Tok::Word(word),
                start,
                end: j,
            });
            i = j;
            continue;
        }
        if c == '%' {
            out.push(Token {
                tok: Tok::Word("%".into()),
                start,
                end: start + 1,
            });
            i += 1;
            continue;
        }
        return Err(ScreenerError::at(
            format!("unexpected character “{c}”"),
            start,
            start + 1,
        ));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(q: &str) -> Vec<String> {
        lex(q)
            .unwrap()
            .into_iter()
            .map(|t| match t.tok {
                Tok::Word(w) => w,
                Tok::Num(n) => format!(
                    "{}{}{}{}",
                    if n.dollar { "$" } else { "" },
                    n.value,
                    if n.times { "x" } else { "" },
                    if n.percent { "%" } else { "" }
                ),
                Tok::Op(op) => op.sql().to_owned(),
                Tok::Comma => ",".into(),
                Tok::LParen => "(".into(),
                Tok::RParen => ")".into(),
                Tok::Amp => "&".into(),
            })
            .collect()
    }

    #[test]
    fn numbers_scales_and_hyphens() {
        assert_eq!(
            words("coins with volume spike > 3x 30-day average, RSI < 30, and positive funding"),
            vec![
                "coins", "with", "volume", "spike", ">", "3x", "30", "day", "average", ",", "rsi",
                "<", "30", ",", "and", "positive", "funding"
            ]
        );
        assert_eq!(
            words("US small-caps gapping up > 2% with pre-market volume > 500k"),
            vec![
                "us", "small", "caps", "gapping", "up", ">", "2%", "with", "pre", "market",
                "volume", ">", "500000"
            ]
        );
        assert_eq!(
            words("change < -2.5% and mcap >= $1.5B"),
            vec!["change", "<", "-2.5%", "and", "mcap", ">=", "$1500000000"]
        );
        assert_eq!(
            words("volume > 1,250,000 & P/E<15"),
            vec!["volume", ">", "1250000", "&", "p/e", "<", "15"]
        );
        assert_eq!(
            words("RSI(14)≤30 on the 4h"),
            vec!["rsi", "(", "14", ")", "<=", "30", "on", "the", "4"]
        );
        assert_eq!(words("today's ATR% > 3"), vec!["today", "atr%", ">", "3"]);
        assert!(lex("rsi < 30 #").is_err());
    }
}
