//! Tokens of a script, and the lines they stand on.
//!
//! Blocks are made by indentation: four spaces or one tab is one level. A line whose indentation
//! is not a whole number of levels continues the line before it, and so does every line inside
//! open parentheses or square brackets.

use super::{Diagnostic, Span};

/// A token kind.
#[derive(Debug, Clone, PartialEq)]
pub enum Tok {
    /// A statement starts here, this many levels in.
    Line(u32),
    /// A number, and whether it was written without a decimal point or an exponent.
    Num(f64, bool),
    /// A string, its escapes resolved.
    Str(String),
    /// A colour as `0xRRGGBBAA`.
    Color(u32),
    /// A name or a keyword.
    Name(String),
    /// Punctuation or an operator.
    Op(&'static str),
    /// The end of the script.
    End,
}

/// A token with its place in the script.
#[derive(Debug, Clone, PartialEq)]
pub struct Token {
    /// Kind and payload.
    pub tok: Tok,
    /// Code points it covers.
    pub span: Span,
}

/// What [`lex`] found.
#[derive(Debug, Default)]
pub struct Lexed {
    /// The tokens, ended by [`Tok::End`].
    pub tokens: Vec<Token>,
    /// The number after `//@version=`, if any.
    pub version: Option<u32>,
    /// Characters and strings that could not be read.
    pub errors: Vec<Diagnostic>,
}

/// Longest first, so `:=` is not read as `:`.
const OPS: [&str; 28] = [
    "==", "!=", "<=", ">=", ":=", "+=", "-=", "*=", "/=", "%=", "=>", "+", "-", "*", "/", "%", "<",
    ">", "=", "?", ":", ",", ".", "(", ")", "[", "]", ";",
];

fn is_name_start(c: char) -> bool {
    c.is_ascii_alphabetic() || c == '_'
}

fn is_name(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

struct Lexer<'a> {
    chars: &'a [char],
    at: usize,
    depth: usize,
    out: Lexed,
}

/// Splits a script into tokens. Always returns every token it could read.
pub fn lex(chars: &[char]) -> Lexed {
    let mut lexer = Lexer {
        chars,
        at: 0,
        depth: 0,
        out: Lexed::default(),
    };
    while lexer.at < chars.len() {
        lexer.line();
    }
    let end = chars.len();
    lexer.push(Tok::End, end, end);
    lexer.out
}

impl Lexer<'_> {
    fn peek(&self, ahead: usize) -> Option<char> {
        self.chars.get(self.at + ahead).copied()
    }

    fn push(&mut self, tok: Tok, start: usize, end: usize) {
        self.out.tokens.push(Token {
            tok,
            span: Span::new(start, end),
        });
    }

    fn error(&mut self, message: impl Into<String>, start: usize, end: usize) {
        self.out
            .errors
            .push(Diagnostic::error(message, Span::new(start, end)));
    }

    /// Whether the last token asks for more: an operator that needs a right-hand side.
    fn unfinished(&self) -> bool {
        match self.out.tokens.last().map(|t| &t.tok) {
            Some(Tok::Op(op)) => !matches!(*op, ")" | "]" | "=>"),
            Some(Tok::Name(name)) => matches!(name.as_str(), "and" | "or" | "not"),
            _ => false,
        }
    }

    /// Reads one physical line.
    fn line(&mut self) {
        let start = self.at;
        let mut width = 0;
        while let Some(c) = self.peek(0) {
            match c {
                ' ' | '\u{a0}' => width += 1,
                '\t' => width += 4,
                '\r' | '\u{feff}' => {}
                _ => break,
            }
            self.at += 1;
        }
        match self.peek(0) {
            None => return,
            Some('\n') => {
                self.at += 1;
                return;
            }
            Some('/') if self.peek(1) == Some('/') => {
                self.comment();
                return;
            }
            Some(_) => {}
        }
        let wrapped = self.depth > 0
            || (!self.out.tokens.is_empty() && (width % 4 != 0 || self.unfinished()));
        if !wrapped {
            let level = u32::try_from(width / 4).unwrap_or(u32::MAX);
            self.push(Tok::Line(level), start, self.at);
        }
        while let Some(c) = self.peek(0) {
            match c {
                '\n' => {
                    self.at += 1;
                    return;
                }
                '/' if self.peek(1) == Some('/') => {
                    self.comment();
                    return;
                }
                c if c.is_whitespace() || c == '\u{feff}' => self.at += 1,
                _ => self.token(c),
            }
        }
    }

    /// Skips a comment up to and including the end of its line, reading `//@version=`.
    fn comment(&mut self) {
        let start = self.at;
        while self.peek(0).is_some_and(|c| c != '\n') {
            self.at += 1;
        }
        let text: String = self.chars[start..self.at].iter().collect();
        let annotation = text.trim_start_matches('/').trim_start();
        if let Some(rest) = annotation.strip_prefix("@version") {
            let number = rest.trim_start().trim_start_matches('=').trim();
            self.out.version = number.parse().ok().or(self.out.version);
        }
        if self.at < self.chars.len() {
            self.at += 1;
        }
    }

    fn token(&mut self, c: char) {
        let start = self.at;
        if c.is_ascii_digit() || (c == '.' && self.peek(1).is_some_and(|d| d.is_ascii_digit())) {
            return self.number();
        }
        if is_name_start(c) {
            while self.peek(0).is_some_and(is_name) {
                self.at += 1;
            }
            let name = self.chars[start..self.at].iter().collect();
            return self.push(Tok::Name(name), start, self.at);
        }
        match c {
            '"' | '\'' => return self.string(c),
            '#' => return self.color(),
            _ => {}
        }
        let two = [Some(c), self.peek(1)];
        for op in OPS {
            let mut symbols = op.chars();
            let fits = two.iter().take(op.len()).all(|c| *c == symbols.next());
            if fits {
                match op {
                    "(" | "[" => self.depth += 1,
                    ")" | "]" => self.depth = self.depth.saturating_sub(1),
                    _ => {}
                }
                self.at += op.len();
                return self.push(Tok::Op(op), start, self.at);
            }
        }
        self.at += 1;
        self.error(
            format!("The character \"{c}\" has no meaning here"),
            start,
            self.at,
        );
    }

    fn number(&mut self) {
        let start = self.at;
        let mut whole = true;
        while self.peek(0).is_some_and(|c| c.is_ascii_digit()) {
            self.at += 1;
        }
        if self.peek(0) == Some('.') && !self.peek(1).is_some_and(is_name_start) {
            whole = false;
            self.at += 1;
            while self.peek(0).is_some_and(|c| c.is_ascii_digit()) {
                self.at += 1;
            }
        }
        if matches!(self.peek(0), Some('e' | 'E')) {
            let sign = usize::from(matches!(self.peek(1), Some('+' | '-')));
            if self.peek(1 + sign).is_some_and(|c| c.is_ascii_digit()) {
                whole = false;
                self.at += 1 + sign;
                while self.peek(0).is_some_and(|c| c.is_ascii_digit()) {
                    self.at += 1;
                }
            }
        }
        let text: String = self.chars[start..self.at].iter().collect();
        match text.parse::<f64>() {
            Ok(value) => self.push(Tok::Num(value, whole), start, self.at),
            Err(_) => self.error(format!("{text} is not a number"), start, self.at),
        }
    }

    fn color(&mut self) {
        let start = self.at;
        self.at += 1;
        while self.peek(0).is_some_and(|c| c.is_ascii_alphanumeric()) {
            self.at += 1;
        }
        let digits: String = self.chars[start + 1..self.at].iter().collect();
        let value = u32::from_str_radix(&digits, 16).ok();
        match (value, digits.len()) {
            (Some(rgb), 6) => self.push(Tok::Color(rgb << 8 | 0xff), start, self.at),
            (Some(rgba), 8) => self.push(Tok::Color(rgba), start, self.at),
            _ => self.error(
                "A color is written with six digits, or eight with its opacity: #2962FF or #2962FF80",
                start,
                self.at,
            ),
        }
    }

    fn string(&mut self, quote: char) {
        let start = self.at;
        let long = self.peek(1) == Some(quote) && self.peek(2) == Some(quote);
        self.at += if long { 3 } else { 1 };
        let mut text = String::new();
        loop {
            match self.peek(0) {
                None => break,
                Some('\n') if !long => break,
                Some('\\') => {
                    match self.peek(1) {
                        Some('n') => text.push('\n'),
                        Some('t') => text.push('\t'),
                        Some('\n') | None => {}
                        Some(other) => text.push(other),
                    }
                    self.at = (self.at + 2).min(self.chars.len());
                }
                Some(c) if c == quote => {
                    if !long {
                        self.at += 1;
                        return self.push(Tok::Str(text), start, self.at);
                    }
                    if self.peek(1) == Some(quote) && self.peek(2) == Some(quote) {
                        self.at += 3;
                        return self.push(Tok::Str(text), start, self.at);
                    }
                    text.push(c);
                    self.at += 1;
                }
                Some(c) => {
                    text.push(c);
                    self.at += 1;
                }
            }
        }
        self.error("This text has no closing quote", start, self.at);
        self.push(Tok::Str(text), start, self.at);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(text: &str) -> Vec<Tok> {
        let chars: Vec<char> = text.chars().collect();
        lex(&chars).tokens.into_iter().map(|t| t.tok).collect()
    }

    fn name(text: &str) -> Tok {
        Tok::Name(text.into())
    }

    #[test]
    fn numbers_colors_and_strings() {
        assert_eq!(
            kinds("1 .5 2. 1e3 #ff000080 'it\\'s' \"a\""),
            vec![
                Tok::Line(0),
                Tok::Num(1.0, true),
                Tok::Num(0.5, false),
                Tok::Num(2.0, false),
                Tok::Num(1000.0, false),
                Tok::Color(0xff00_0080),
                Tok::Str("it's".into()),
                Tok::Str("a".into()),
                Tok::End
            ]
        );
    }

    #[test]
    fn a_line_off_the_grid_continues_the_one_before() {
        let lines = |text: &str| {
            kinds(text)
                .into_iter()
                .filter(|t| matches!(t, Tok::Line(_)))
                .collect::<Vec<_>>()
        };
        assert_eq!(lines("a = b +\n  c\nd"), vec![Tok::Line(0), Tok::Line(0)]);
        assert_eq!(lines("f(a,\n    b)\nc"), vec![Tok::Line(0), Tok::Line(0)]);
        assert_eq!(
            lines("if a\n    b\n\tc\n\n// note\nd"),
            [0, 1, 1, 0].map(Tok::Line)
        );
    }

    #[test]
    fn versions_and_comments() {
        let chars: Vec<char> = "//@version=5\nx // y\n// @version = 9x".chars().collect();
        let lexed = lex(&chars);
        assert_eq!(lexed.version, Some(5));
        assert_eq!(lexed.tokens[1].tok, name("x"));
        assert_eq!(lexed.tokens.len(), 3);
    }

    #[test]
    fn an_open_string_is_an_error_and_the_rest_is_read() {
        let chars: Vec<char> = "a = \"b\nc".chars().collect();
        let lexed = lex(&chars);
        assert_eq!(lexed.errors.len(), 1);
        assert_eq!(
            lexed.tokens.iter().filter(|t| t.tok == name("c")).count(),
            1
        );
    }
}
