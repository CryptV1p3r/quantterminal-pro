//! Tokens to syntax tree.
//!
//! A statement that cannot be read is reported and skipped, so one mistake does not hide the
//! ones after it.

use std::rc::Rc;

use super::ast::{
    Arg, Arm, BinOp, Block, EnumDecl, Expr, ExprKind, Function, Keep, Param, Stmt, StmtKind,
    TypeDecl, TypeRef,
};
use super::lexer::{Tok, Token};
use super::{Diagnostic, Span};

/// Nested expressions and blocks beyond this are refused instead of overflowing the stack.
const MAX_DEPTH: usize = 64;
/// Links of a chain such as `a + b + …`, `a[1][1]…` or `else if … else if …`, which nest as well.
const MAX_LINKS: usize = 128;

/// Words that cannot name a variable.
pub const KEYWORDS: [&str; 18] = [
    "and", "or", "not", "if", "else", "for", "to", "by", "in", "while", "switch", "var", "varip",
    "true", "false", "break", "continue", "import",
];

/// Words that mean something only where a statement starts.
pub const STARTERS: [&str; 5] = ["export", "method", "type", "enum", "once"];

/// Whether a word cannot name anything. `to` and `by` mean something only in the head of a loop.
fn is_reserved(word: &str) -> bool {
    KEYWORDS.contains(&word) && !matches!(word, "to" | "by")
}

const QUALIFIERS: [&str; 4] = ["const", "input", "simple", "series"];

type Parsed<T> = Result<T, Diagnostic>;

struct Parser<'a> {
    tokens: &'a [Token],
    at: usize,
    /// Level of the line being read.
    level: u32,
    depth: usize,
    /// How many `else if` are open.
    branches: usize,
    errors: Vec<Diagnostic>,
}

/// Reads a whole script.
pub fn parse(tokens: &[Token]) -> (Block, Vec<Diagnostic>) {
    let mut parser = Parser {
        tokens,
        at: 0,
        level: 0,
        depth: 0,
        branches: 0,
        errors: Vec::new(),
    };
    let mut script = Vec::new();
    while !matches!(parser.tok(), Tok::End) {
        if let Tok::Line(level) = *parser.tok() {
            if level > 0 {
                let span = parser.tokens[parser.at + 1].span;
                parser.errors.push(Diagnostic::error(
                    "This line is indented, but no block is open. A line that continues the one before it must not start on a multiple of four spaces",
                    span,
                ));
            }
        }
        let level = parser.line_level().unwrap_or(0);
        parser.statements(level, &mut script);
    }
    (script, parser.errors)
}

impl<'a> Parser<'a> {
    fn tok(&self) -> &'a Tok {
        &self.tokens[self.at.min(self.tokens.len() - 1)].tok
    }

    fn ahead(&self, n: usize) -> &'a Tok {
        &self.tokens[(self.at + n).min(self.tokens.len() - 1)].tok
    }

    fn span(&self) -> Span {
        self.tokens[self.at.min(self.tokens.len() - 1)].span
    }

    /// Where the last token read ends.
    fn end(&self) -> u32 {
        self.at
            .checked_sub(1)
            .map_or(0, |i| self.tokens[i].span.end)
    }

    fn since(&self, start: u32) -> Span {
        Span {
            start,
            end: self.end().max(start),
        }
    }

    fn next(&mut self) {
        if self.at + 1 < self.tokens.len() {
            self.at += 1;
        }
    }

    fn line_level(&self) -> Option<u32> {
        match self.tok() {
            Tok::Line(level) => Some(*level),
            _ => None,
        }
    }

    fn is_op(&self, op: &str) -> bool {
        matches!(self.tok(), Tok::Op(o) if *o == op)
    }

    fn is_word(&self, word: &str) -> bool {
        matches!(self.tok(), Tok::Name(n) if n == word)
    }

    fn eat(&mut self, op: &str) -> bool {
        let found = self.is_op(op);
        if found {
            self.next();
        }
        found
    }

    fn eat_word(&mut self, word: &str) -> bool {
        let found = self.is_word(word);
        if found {
            self.next();
        }
        found
    }

    fn expect(&mut self, op: &'static str) -> Parsed<()> {
        if self.eat(op) {
            return Ok(());
        }
        Err(self.unexpected(&format!("\"{op}\"")))
    }

    /// The next token named for people, against what was `wanted`.
    fn unexpected(&self, wanted: &str) -> Diagnostic {
        let found = match self.tok() {
            Tok::Line(_) => "the line ends".to_owned(),
            Tok::End => "the script ends".to_owned(),
            Tok::Num(..) => "found a number".to_owned(),
            Tok::Str(_) => "found a text".to_owned(),
            Tok::Color(_) => "found a color".to_owned(),
            Tok::Name(name) => format!("found \"{name}\""),
            Tok::Op(op) => format!("found \"{op}\""),
        };
        let mut span = self.span();
        // The end of a line is pointed at by the last thing on it.
        if matches!(self.tok(), Tok::Line(_) | Tok::End) && self.at > 0 {
            span = self.tokens[self.at - 1].span;
        }
        Diagnostic::error(format!("Expected {wanted} here, but {found}"), span)
    }

    fn name(&mut self, what: &str) -> Parsed<(String, Span)> {
        match self.tok() {
            Tok::Name(name) if !is_reserved(name) => {
                let span = self.span();
                self.next();
                Ok((name.clone(), span))
            }
            Tok::Name(name) => Err(Diagnostic::error(
                format!("\"{name}\" is a word of the language and cannot be {what}"),
                self.span(),
            )),
            _ => Err(self.unexpected(what)),
        }
    }

    // Statements ---------------------------------------------------------------------------

    /// Reads the statements of one line that starts at `level`, and the blocks under it.
    fn statements(&mut self, level: u32, out: &mut Block) {
        self.level = level;
        if self.line_level().is_some() {
            self.next();
        }
        loop {
            match self.statement() {
                Ok(stmt) => out.push(stmt),
                Err(error) => {
                    self.errors.push(error);
                    self.skip(level);
                    return;
                }
            }
            self.level = level;
            if !(self.eat(",") || self.eat(";")) || self.line_level().is_some() {
                break;
            }
        }
        if self.line_level().is_none() && !matches!(self.tok(), Tok::End) {
            let error = self.unexpected("the end of the line");
            self.errors.push(error);
            self.skip(level);
        }
    }

    /// Skips to the next line at `level` or further out.
    fn skip(&mut self, level: u32) {
        while !matches!(self.tok(), Tok::End) && self.line_level().is_none_or(|l| l > level) {
            self.next();
        }
    }

    /// The block after a header: indented lines, or for `=>` statements on the same line.
    fn block(&mut self, inline: bool) -> Parsed<Block> {
        let level = self.level;
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            self.depth -= 1;
            return Err(Diagnostic::error(
                "Too many blocks inside each other",
                self.span(),
            ));
        }
        let mut body = Vec::new();
        match self.line_level() {
            Some(l) if l > level => {
                if l != level + 1 {
                    self.errors.push(Diagnostic::error(
                        "A block is indented by four spaces or one tab",
                        self.tokens[(self.at + 1).min(self.tokens.len() - 1)].span,
                    ));
                }
                while self.line_level() == Some(l) {
                    self.statements(l, &mut body);
                    if let Some(deeper) = self.line_level().filter(|d| *d > l) {
                        self.errors.push(Diagnostic::error(
                            "This line is indented, but no block is open. A line that continues the one before it must not start on a multiple of four spaces",
                            self.tokens[(self.at + 1).min(self.tokens.len() - 1)].span,
                        ));
                        self.skip(deeper - 1);
                    }
                }
            }
            None if inline && !matches!(self.tok(), Tok::End) => loop {
                body.push(self.statement()?);
                self.level = level;
                // `f(x) => a = 1, a + x`: but a comma in a call's arguments never gets here.
                if !self.eat(",") {
                    break;
                }
            },
            _ => {
                self.depth -= 1;
                let mut error = self.unexpected("an indented block");
                error.message = "This needs a block below it, indented by four spaces".to_owned();
                return Err(error);
            }
        }
        self.level = level;
        self.depth -= 1;
        Ok(body)
    }

    fn statement(&mut self) -> Parsed<Stmt> {
        let start = self.span().start;
        let kind = self.statement_kind()?;
        Ok(Stmt {
            kind,
            span: self.since(start),
        })
    }

    fn statement_kind(&mut self) -> Parsed<StmtKind> {
        if let Tok::Name(word) = self.tok() {
            match word.as_str() {
                "break" => {
                    self.next();
                    return Ok(StmtKind::Break);
                }
                "continue" => {
                    self.next();
                    return Ok(StmtKind::Continue);
                }
                "import" => {
                    while self.line_level().is_none() && !matches!(self.tok(), Tok::End) {
                        self.next();
                    }
                    return Ok(StmtKind::Import);
                }
                "export" if matches!(self.ahead(1), Tok::Name(_)) => {
                    self.next();
                    return self.statement_kind();
                }
                "var" | "varip" => {
                    self.next();
                    return self.declaration(Keep::Var);
                }
                "method" if matches!(self.ahead(1), Tok::Name(_)) => {
                    self.next();
                    return self.function(true);
                }
                "type" if matches!(self.ahead(1), Tok::Name(_)) => {
                    self.next();
                    return self.type_declaration();
                }
                "enum" if matches!(self.ahead(1), Tok::Name(_)) => {
                    self.next();
                    return self.enum_declaration();
                }
                _ => {}
            }
            if self.is_function() {
                return self.function(false);
            }
        }
        if self.is_op("[") && self.unpacks() {
            return self.unpack();
        }
        if self.declares() {
            return self.declaration(Keep::Bar);
        }
        let target = self.expr()?;
        let op = match self.tok() {
            Tok::Op(":=") => None,
            Tok::Op("+=") => Some(BinOp::Add),
            Tok::Op("-=") => Some(BinOp::Sub),
            Tok::Op("*=") => Some(BinOp::Mul),
            Tok::Op("/=") => Some(BinOp::Div),
            Tok::Op("%=") => Some(BinOp::Rem),
            _ => return Ok(StmtKind::Expr(target)),
        };
        if !matches!(target.kind, ExprKind::Name(_) | ExprKind::Member(..)) {
            return Err(Diagnostic::error(
                "Only a variable or a field can be given a value",
                target.span,
            ));
        }
        self.next();
        let value = self.value()?;
        Ok(StmtKind::Assign(target, op, value))
    }

    /// Whether the parentheses after a name close before a `=>`.
    fn is_function(&self) -> bool {
        if !matches!(self.ahead(1), Tok::Op("(")) {
            return false;
        }
        let mut depth = 0;
        for i in 1.. {
            match self.ahead(i) {
                Tok::Op("(") => depth += 1,
                Tok::Op(")") => {
                    depth -= 1;
                    if depth == 0 {
                        return matches!(self.ahead(i + 1), Tok::Op("=>"));
                    }
                }
                Tok::Line(_) | Tok::End => return false,
                _ => {}
            }
        }
        false
    }

    /// Whether a `[` starts `[a, b] = …`.
    fn unpacks(&self) -> bool {
        for i in 1.. {
            match self.ahead(i) {
                Tok::Name(_) | Tok::Op(",") => {}
                Tok::Op("]") => return matches!(self.ahead(i + 1), Tok::Op("=")),
                _ => return false,
            }
        }
        false
    }

    /// Whether a declaration starts here: `x = …`, or a type before the name.
    fn declares(&mut self) -> bool {
        if matches!((self.tok(), self.ahead(1)), (Tok::Name(_), Tok::Op("="))) {
            return true;
        }
        if !matches!(
            (self.tok(), self.ahead(1)),
            (Tok::Name(_), Tok::Name(_) | Tok::Op("<" | "[" | "."))
        ) {
            return false;
        }
        let back = self.at;
        let found = self.type_ref().is_ok()
            && matches!((self.tok(), self.ahead(1)), (Tok::Name(_), Tok::Op("=")));
        self.at = back;
        found
    }

    fn declaration(&mut self, keep: Keep) -> Parsed<StmtKind> {
        let ty = if matches!(self.ahead(1), Tok::Op("=")) {
            None
        } else {
            Some(self.type_ref()?)
        };
        let name = self.name("the name of a variable")?;
        if !self.eat("=") {
            return Err(self.unexpected("\"=\" and a first value"));
        }
        let value = self.value()?;
        Ok(StmtKind::Declare {
            keep,
            ty,
            name,
            value,
        })
    }

    fn unpack(&mut self) -> Parsed<StmtKind> {
        self.expect("[")?;
        let mut names = Vec::new();
        loop {
            names.push(self.name("the name of a variable")?);
            if !self.eat(",") {
                break;
            }
        }
        self.expect("]")?;
        self.expect("=")?;
        Ok(StmtKind::Unpack(names, self.value()?))
    }

    /// `simple array<map<string, float>>`, `float[]`, `chart.point`.
    fn type_ref(&mut self) -> Parsed<TypeRef> {
        let start = self.span();
        while matches!((self.tok(), self.ahead(1)), (Tok::Name(q), Tok::Name(_)) if QUALIFIERS.contains(&q.as_str()))
        {
            self.next();
        }
        let (mut name, _) = self.name("a type")?;
        while self.is_op(".") {
            self.next();
            let (part, _) = self.name("a type")?;
            name = format!("{name}.{part}");
        }
        let args = if self.is_op("<") {
            self.type_args()?
        } else {
            Vec::new()
        };
        let mut ty = TypeRef {
            name,
            args,
            span: self.since(start.start),
        };
        while matches!((self.tok(), self.ahead(1)), (Tok::Op("["), Tok::Op("]"))) {
            self.next();
            self.next();
            ty = TypeRef {
                name: "array".into(),
                args: vec![ty],
                span: self.since(start.start),
            };
        }
        Ok(ty)
    }

    fn type_args(&mut self) -> Parsed<Vec<TypeRef>> {
        self.expect("<")?;
        let mut args = Vec::new();
        loop {
            args.push(self.type_ref()?);
            if !self.eat(",") {
                break;
            }
        }
        self.expect(">")?;
        Ok(args)
    }

    fn param(&mut self, what: &str) -> Parsed<Param> {
        let ty = if matches!(self.ahead(1), Tok::Name(_) | Tok::Op("<" | "[" | ".")) {
            Some(self.type_ref()?)
        } else {
            None
        };
        let name = self.name(what)?;
        let default = if self.eat("=") {
            Some(self.expr()?)
        } else {
            None
        };
        Ok(Param { name, ty, default })
    }

    fn function(&mut self, method: bool) -> Parsed<StmtKind> {
        let name = self.name("the name of a function")?;
        self.expect("(")?;
        let mut params = Vec::new();
        while !self.is_op(")") {
            params.push(self.param("the name of a parameter")?);
            if !self.eat(",") {
                break;
            }
        }
        self.expect(")")?;
        self.expect("=>")?;
        let body = self.block(true)?;
        Ok(StmtKind::Function(Rc::new(Function {
            name,
            method,
            params,
            body,
        })))
    }

    /// The indented lines under a `type` or `enum`, one member each.
    fn members<T>(&mut self, mut read: impl FnMut(&mut Self) -> Parsed<T>) -> Parsed<Vec<T>> {
        let level = self.level;
        let mut members = Vec::new();
        while self.line_level().is_some_and(|l| l > level) {
            self.next();
            members.push(read(self)?);
            if self.line_level().is_none() && !matches!(self.tok(), Tok::End) {
                return Err(self.unexpected("the end of the line"));
            }
        }
        if members.is_empty() {
            return Err(self.unexpected("its members on the lines below"));
        }
        Ok(members)
    }

    fn type_declaration(&mut self) -> Parsed<StmtKind> {
        let name = self.name("the name of a type")?;
        let fields = self.members(|p| {
            if p.is_word("varip") {
                p.next();
            }
            p.param("the name of a field")
        })?;
        Ok(StmtKind::Type(Rc::new(TypeDecl { name, fields })))
    }

    fn enum_declaration(&mut self) -> Parsed<StmtKind> {
        let name = self.name("the name of an enum")?;
        let members = self.members(|p| {
            let (member, _) = p.name("the name of a member")?;
            let title = if p.eat("=") {
                match p.tok() {
                    Tok::Str(text) => {
                        p.next();
                        text.clone()
                    }
                    _ => return Err(p.unexpected("a text")),
                }
            } else {
                member.clone()
            };
            Ok((member, title))
        })?;
        Ok(StmtKind::Enum(Rc::new(EnumDecl { name, members })))
    }

    // Expressions --------------------------------------------------------------------------

    /// The right-hand side of a statement, which can be a structure such as `if`.
    fn value(&mut self) -> Parsed<Expr> {
        self.expr()
    }

    fn expr(&mut self) -> Parsed<Expr> {
        self.depth += 1;
        let result = if self.depth > MAX_DEPTH {
            Err(Diagnostic::error(
                "This expression has too many levels",
                self.span(),
            ))
        } else {
            self.ternary()
        };
        self.depth -= 1;
        result
    }

    fn ternary(&mut self) -> Parsed<Expr> {
        let cond = self.binary(0)?;
        if !self.eat("?") {
            return Ok(cond);
        }
        let yes = self.expr()?;
        self.expect(":")?;
        let no = self.expr()?;
        let span = Span {
            start: cond.span.start,
            end: no.span.end,
        };
        Ok(Expr {
            kind: ExprKind::Ternary(Box::new(cond), Box::new(yes), Box::new(no)),
            span,
        })
    }

    fn operator(&self) -> Option<(BinOp, u8)> {
        Some(match self.tok() {
            Tok::Name(n) if n == "or" => (BinOp::Or, 1),
            Tok::Name(n) if n == "and" => (BinOp::And, 2),
            Tok::Op("==") => (BinOp::Eq, 3),
            Tok::Op("!=") => (BinOp::Ne, 3),
            Tok::Op("<") => (BinOp::Lt, 4),
            Tok::Op("<=") => (BinOp::Le, 4),
            Tok::Op(">") => (BinOp::Gt, 4),
            Tok::Op(">=") => (BinOp::Ge, 4),
            Tok::Op("+") => (BinOp::Add, 5),
            Tok::Op("-") => (BinOp::Sub, 5),
            Tok::Op("*") => (BinOp::Mul, 6),
            Tok::Op("/") => (BinOp::Div, 6),
            Tok::Op("%") => (BinOp::Rem, 6),
            _ => return None,
        })
    }

    fn binary(&mut self, above: u8) -> Parsed<Expr> {
        let mut left = self.unary()?;
        let mut links = 0;
        while let Some((op, rank)) = self.operator().filter(|(_, rank)| *rank > above) {
            links += 1;
            if links > MAX_LINKS {
                return Err(Diagnostic::error(
                    "This expression is too long. Give parts of it a name of their own",
                    self.span(),
                ));
            }
            self.next();
            let right = self.binary(rank)?;
            let span = Span {
                start: left.span.start,
                end: right.span.end,
            };
            left = Expr {
                kind: ExprKind::Binary(op, Box::new(left), Box::new(right)),
                span,
            };
        }
        Ok(left)
    }

    fn unary(&mut self) -> Parsed<Expr> {
        let start = self.span().start;
        let wrap: fn(Box<Expr>) -> ExprKind = match self.tok() {
            Tok::Op("-") => ExprKind::Neg,
            Tok::Op("+") => ExprKind::Plus,
            Tok::Name(n) if n == "not" => ExprKind::Not,
            _ => return self.postfix(),
        };
        self.next();
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            self.depth -= 1;
            return Err(Diagnostic::error(
                "This expression has too many levels",
                self.span(),
            ));
        }
        let of = self.unary();
        self.depth -= 1;
        Ok(Expr {
            kind: wrap(Box::new(of?)),
            span: self.since(start),
        })
    }

    fn postfix(&mut self) -> Parsed<Expr> {
        let start = self.span().start;
        let mut expr = self.primary()?;
        for _ in 0..MAX_LINKS {
            let kind = match self.tok() {
                Tok::Op(".") => {
                    self.next();
                    let span = self.span();
                    // `x.type` and the like are fields, so keywords are names here.
                    let Tok::Name(name) = self.tok() else {
                        return Err(self.unexpected("a name after the dot"));
                    };
                    self.next();
                    ExprKind::Member(Box::new(expr), name.clone(), span)
                }
                Tok::Op("[") => {
                    self.next();
                    let back = self.expr()?;
                    self.expect("]")?;
                    ExprKind::Index(Box::new(expr), Box::new(back))
                }
                Tok::Op("(") => ExprKind::Call {
                    callee: Box::new(expr),
                    types: Vec::new(),
                    args: self.args()?,
                },
                // Only `array.new<float>(…)` and its like: `f(a < b, c > (d))` compares.
                Tok::Op("<") if matches!(&expr.kind, ExprKind::Member(_, name, _) if name == "new") =>
                {
                    let types = self.type_args()?;
                    ExprKind::Call {
                        callee: Box::new(expr),
                        types,
                        args: self.args()?,
                    }
                }
                _ => return Ok(expr),
            };
            expr = Expr {
                kind,
                span: self.since(start),
            };
        }
        Err(Diagnostic::error(
            "This expression is too long. Give parts of it a name of their own",
            self.span(),
        ))
    }

    fn args(&mut self) -> Parsed<Vec<Arg>> {
        self.expect("(")?;
        let mut args = Vec::new();
        while !self.is_op(")") {
            let name = match (self.tok(), self.ahead(1)) {
                (Tok::Name(name), Tok::Op("=")) => {
                    let span = self.span();
                    self.next();
                    self.next();
                    Some((name.clone(), span))
                }
                _ => None,
            };
            args.push(Arg {
                name,
                value: self.expr()?,
            });
            if !self.eat(",") {
                break;
            }
        }
        if !self.eat(")") {
            return Err(self.unexpected("\",\" or \")\""));
        }
        Ok(args)
    }

    fn primary(&mut self) -> Parsed<Expr> {
        let start = self.span().start;
        let kind = match self.tok() {
            Tok::Num(value, whole) => ExprKind::Num(*value, *whole),
            Tok::Str(text) => ExprKind::Str(text.clone()),
            Tok::Color(rgba) => ExprKind::Color(*rgba),
            Tok::Name(name) => match name.as_str() {
                "true" => ExprKind::Bool(true),
                "false" => ExprKind::Bool(false),
                "if" => return self.structure(Self::if_),
                "switch" => return self.structure(Self::switch),
                "for" => return self.structure(Self::for_),
                "while" => return self.structure(Self::while_),
                "once" if !matches!(self.ahead(1), Tok::Op(_)) => {
                    return Err(Diagnostic::error(
                        "\"once\" is not available here yet",
                        self.span(),
                    ));
                }
                word if is_reserved(word) => {
                    return Err(self.unexpected("a value"));
                }
                _ => ExprKind::Name(name.clone()),
            },
            Tok::Op("(") => {
                self.next();
                let mut inner = self.expr()?;
                self.expect(")")?;
                inner.span = self.since(start);
                return Ok(inner);
            }
            Tok::Op("[") => {
                self.next();
                let mut items = Vec::new();
                while !self.is_op("]") {
                    items.push(self.expr()?);
                    if !self.eat(",") {
                        break;
                    }
                }
                self.expect("]")?;
                return Ok(Expr {
                    kind: ExprKind::Tuple(items),
                    span: self.since(start),
                });
            }
            _ => return Err(self.unexpected("a value")),
        };
        self.next();
        Ok(Expr {
            kind,
            span: self.since(start),
        })
    }

    fn structure(&mut self, read: fn(&mut Self) -> Parsed<ExprKind>) -> Parsed<Expr> {
        let start = self.span().start;
        self.next();
        let kind = read(self)?;
        Ok(Expr {
            kind,
            span: self.since(start),
        })
    }

    fn if_(&mut self) -> Parsed<ExprKind> {
        let cond = self.expr()?;
        let then = self.block(false)?;
        let mut otherwise = None;
        if self.line_level() == Some(self.level)
            && matches!(self.ahead(1), Tok::Name(n) if n == "else")
        {
            self.next();
            self.next();
            otherwise = Some(if self.is_word("if") {
                let start = self.span();
                self.branches += 1;
                if self.branches > MAX_LINKS {
                    self.branches -= 1;
                    return Err(Diagnostic::error("Too many branches. Use a switch", start));
                }
                let chained = self.structure(Self::if_);
                self.branches -= 1;
                let chained = chained?;
                vec![Stmt {
                    span: self.since(start.start),
                    kind: StmtKind::Expr(chained),
                }]
            } else {
                self.block(false)?
            });
        }
        Ok(ExprKind::If(Box::new(cond), then, otherwise))
    }

    fn switch(&mut self) -> Parsed<ExprKind> {
        let subject = match self.line_level() {
            Some(_) => None,
            None => Some(Box::new(self.expr()?)),
        };
        let level = self.level;
        let mut arms = Vec::new();
        while let Some(l) = self.line_level().filter(|l| *l > level) {
            self.next();
            self.level = l;
            let when = if self.is_op("=>") {
                None
            } else {
                Some(self.expr()?)
            };
            self.expect("=>")?;
            let body = self.block(true)?;
            arms.push(Arm { when, body });
            if self.line_level().is_none() && !matches!(self.tok(), Tok::End) {
                return Err(self.unexpected("the end of the line"));
            }
        }
        self.level = level;
        if arms.is_empty() {
            return Err(self.unexpected("cases on the lines below"));
        }
        Ok(ExprKind::Switch(subject, arms))
    }

    fn for_(&mut self) -> Parsed<ExprKind> {
        if self.eat("[") {
            let index = self.name("the name of the index")?;
            self.expect(",")?;
            let item = self.name("the name of the element")?;
            self.expect("]")?;
            return self.for_in(Some(index), item);
        }
        // `for int i = 0 to 10`
        if matches!((self.tok(), self.ahead(1)), (Tok::Name(t), Tok::Name(n)) if n != "in" && (t == "int" || t == "float"))
        {
            self.next();
        }
        let name = self.name("the name of the counter")?;
        if !self.is_op("=") {
            return self.for_in(None, name);
        }
        self.next();
        let from = Box::new(self.expr()?);
        if !self.eat_word("to") {
            return Err(self.unexpected("\"to\" and the last value"));
        }
        let to = Box::new(self.expr()?);
        let by = if self.eat_word("by") {
            Some(Box::new(self.expr()?))
        } else {
            None
        };
        let body = self.block(false)?;
        Ok(ExprKind::For {
            name,
            from,
            to,
            by,
            body,
        })
    }

    fn for_in(&mut self, index: Option<(String, Span)>, item: (String, Span)) -> Parsed<ExprKind> {
        if !self.eat_word("in") {
            return Err(self.unexpected("\"in\" or \"=\""));
        }
        let of = Box::new(self.expr()?);
        let body = self.block(false)?;
        Ok(ExprKind::ForIn {
            index,
            item,
            of,
            body,
        })
    }

    fn while_(&mut self) -> Parsed<ExprKind> {
        let cond = Box::new(self.expr()?);
        let body = self.block(false)?;
        Ok(ExprKind::While(cond, body))
    }
}
