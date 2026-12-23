//! The syntax tree the parser builds and the compiler reads.

use std::rc::Rc;

use super::Span;

/// A type as written: `float`, `array<int>`, `map<string, float>`, `int[]`, or a name of the script's own.
#[derive(Debug, Clone, PartialEq)]
pub struct TypeRef {
    /// Its name.
    pub name: String,
    /// The types between `<` and `>`.
    pub args: Vec<TypeRef>,
    /// Where it stands.
    pub span: Span,
}

/// A binary operator.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BinOp {
    /// `+`
    Add,
    /// `-`
    Sub,
    /// `*`
    Mul,
    /// `/`
    Div,
    /// `%`
    Rem,
    /// `==`
    Eq,
    /// `!=`
    Ne,
    /// `<`
    Lt,
    /// `<=`
    Le,
    /// `>`
    Gt,
    /// `>=`
    Ge,
    /// `and`
    And,
    /// `or`
    Or,
}

impl BinOp {
    /// As it is written.
    pub fn text(self) -> &'static str {
        match self {
            Self::Add => "+",
            Self::Sub => "-",
            Self::Mul => "*",
            Self::Div => "/",
            Self::Rem => "%",
            Self::Eq => "==",
            Self::Ne => "!=",
            Self::Lt => "<",
            Self::Le => "<=",
            Self::Gt => ">",
            Self::Ge => ">=",
            Self::And => "and",
            Self::Or => "or",
        }
    }
}

/// An argument of a call.
#[derive(Debug, Clone)]
pub struct Arg {
    /// `name` of `name = value`.
    pub name: Option<(String, Span)>,
    /// The value.
    pub value: Expr,
}

/// One case of a `switch`.
#[derive(Debug, Clone)]
pub struct Arm {
    /// What it matches; `None` for the default.
    pub when: Option<Expr>,
    /// What it does.
    pub body: Block,
}

/// An expression with its place in the script.
#[derive(Debug, Clone)]
pub struct Expr {
    /// What it is.
    pub kind: ExprKind,
    /// The text it covers.
    pub span: Span,
}

/// The kinds of expressions. Structures such as `if` give a value too.
#[derive(Debug, Clone)]
pub enum ExprKind {
    /// A number, and whether it is whole.
    Num(f64, bool),
    /// A string.
    Str(String),
    /// `true` or `false`.
    Bool(bool),
    /// A colour as `0xRRGGBBAA`.
    Color(u32),
    /// A name.
    Name(String),
    /// `of.name`
    Member(Box<Expr>, String, Span),
    /// `callee<types>(args)`
    Call {
        /// What is called.
        callee: Box<Expr>,
        /// Types between `<` and `>`.
        types: Vec<TypeRef>,
        /// The arguments.
        args: Vec<Arg>,
    },
    /// `of[back]`
    Index(Box<Expr>, Box<Expr>),
    /// `-x`
    Neg(Box<Expr>),
    /// `+x`
    Plus(Box<Expr>),
    /// `not x`
    Not(Box<Expr>),
    /// `a op b`
    Binary(BinOp, Box<Expr>, Box<Expr>),
    /// `a ? b : c`
    Ternary(Box<Expr>, Box<Expr>, Box<Expr>),
    /// `[a, b]`
    Tuple(Vec<Expr>),
    /// `if`, with what follows `else`.
    If(Box<Expr>, Block, Option<Block>),
    /// `switch`
    Switch(Option<Box<Expr>>, Vec<Arm>),
    /// `for name = from to end by step`
    For {
        /// The counter.
        name: (String, Span),
        /// First value.
        from: Box<Expr>,
        /// Last value.
        to: Box<Expr>,
        /// Step.
        by: Option<Box<Expr>>,
        /// The body.
        body: Block,
    },
    /// `for [index, item] in of`
    ForIn {
        /// The index or key, when asked for.
        index: Option<(String, Span)>,
        /// The element.
        item: (String, Span),
        /// The collection.
        of: Box<Expr>,
        /// The body.
        body: Block,
    },
    /// `while`
    While(Box<Expr>, Block),
}

/// Statements that run together.
pub type Block = Vec<Stmt>;

/// How a declared variable is kept.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Keep {
    /// Set again on every bar.
    Bar,
    /// `var` or `varip`: set once and carried from bar to bar.
    Var,
}

/// A statement with its place in the script.
#[derive(Debug, Clone)]
pub struct Stmt {
    /// What it is.
    pub kind: StmtKind,
    /// The text it covers.
    pub span: Span,
}

/// The kinds of statements.
#[derive(Debug, Clone)]
pub enum StmtKind {
    /// `var float x = value`
    Declare {
        /// `var` or not.
        keep: Keep,
        /// The type, when written.
        ty: Option<TypeRef>,
        /// The name.
        name: (String, Span),
        /// First value.
        value: Expr,
    },
    /// `[a, b] = value`; `_` leaves one out.
    Unpack(Vec<(String, Span)>, Expr),
    /// `target := value`, or `target += value` with the operator.
    Assign(Expr, Option<BinOp>, Expr),
    /// An expression on its own.
    Expr(Expr),
    /// `break`
    Break,
    /// `continue`
    Continue,
    /// A function or method of the script.
    Function(Rc<Function>),
    /// `type`
    Type(Rc<TypeDecl>),
    /// `enum`
    Enum(Rc<EnumDecl>),
    /// `import`, which is refused.
    Import,
}

/// A parameter of a function, or a field of a type.
#[derive(Debug, Clone)]
pub struct Param {
    /// Its name.
    pub name: (String, Span),
    /// Its type, when written.
    pub ty: Option<TypeRef>,
    /// Its default.
    pub default: Option<Expr>,
}

/// A function of the script.
#[derive(Debug)]
pub struct Function {
    /// Its name.
    pub name: (String, Span),
    /// Called on its first parameter: `x.name()`.
    pub method: bool,
    /// Its parameters.
    pub params: Vec<Param>,
    /// Its body.
    pub body: Block,
}

/// A type of the script.
#[derive(Debug)]
pub struct TypeDecl {
    /// Its name.
    pub name: (String, Span),
    /// Its fields.
    pub fields: Vec<Param>,
}

/// An enumeration of the script.
#[derive(Debug)]
pub struct EnumDecl {
    /// Its name.
    pub name: (String, Span),
    /// Members with their titles.
    pub members: Vec<(String, String)>,
}
