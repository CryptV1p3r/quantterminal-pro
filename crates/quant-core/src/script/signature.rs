//! Reads the signatures of the [`library`](super::library), which are written as text.

use std::rc::Rc;
use std::sync::OnceLock;

use super::library::FUNCTIONS;
use super::types::Ty;
use super::value::Value;

/// The type a parameter takes or a function gives.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Shape {
    /// Anything.
    Any,
    /// Nothing.
    Void,
    /// `int` or `float`; a function that gives one keeps `int` when it only got `int`.
    Number,
    /// A type found out from the arguments: `T` and `K` are 0, `V` is 1.
    Open(usize),
    /// A type by name.
    Plain(&'static str),
    /// `array<…>`
    Array(Box<Shape>),
    /// `map<…, …>`
    Map(Box<Shape>, Box<Shape>),
    /// `[…, …]`
    Tuple(Vec<Shape>),
}

impl Shape {
    /// The default written in the function table.
    pub fn read(text: &'static str) -> Self {
        let text = text.trim();
        if let Some(inside) = text
            .strip_prefix("array<")
            .and_then(|t| t.strip_suffix('>'))
        {
            return Self::Array(Box::new(Self::read(inside)));
        }
        if let Some((key, value)) = text
            .strip_prefix("map<")
            .and_then(|t| t.strip_suffix('>'))
            .and_then(|t| t.split_once(','))
        {
            return Self::Map(Box::new(Self::read(key)), Box::new(Self::read(value)));
        }
        if let Some(inside) = text.strip_prefix('[').and_then(|t| t.strip_suffix(']')) {
            return Self::Tuple(inside.split(',').map(Self::read).collect());
        }
        match text {
            "any" => Self::Any,
            "void" => Self::Void,
            "num" => Self::Number,
            "T" | "K" => Self::Open(0),
            "V" => Self::Open(1),
            name => Self::Plain(name),
        }
    }

    /// The type itself. `open` holds what the open types turned out to be.
    pub fn ty(&self, open: &[Option<Ty>; 2]) -> Ty {
        match self {
            Self::Any => Ty::Unknown,
            Self::Void => Ty::Void,
            Self::Number => Ty::Float,
            Self::Open(i) => open[*i].clone().unwrap_or(Ty::Unknown),
            Self::Plain(name) => plain(name).unwrap_or(Ty::Unknown),
            Self::Array(of) => Ty::Array(Rc::new(of.ty(open))),
            Self::Map(key, value) => Ty::Map(Rc::new((key.ty(open), value.ty(open)))),
            Self::Tuple(items) => Ty::Tuple(items.iter().map(|item| item.ty(open)).collect()),
        }
    }
}

/// A type of the language by name.
pub fn plain(name: &str) -> Option<Ty> {
    Some(match name {
        "int" => Ty::Int,
        "float" => Ty::Float,
        "bool" => Ty::Bool,
        "color" => Ty::Color,
        "string" => Ty::Str,
        "plot" => Ty::Plot,
        "hline" => Ty::Hline,
        "line" => Ty::Line,
        "label" => Ty::Label,
        "box" => Ty::Box,
        "table" => Ty::Table,
        "linefill" => Ty::Linefill,
        "polyline" => Ty::Polyline,
        "chart.point" => Ty::Point,
        _ => return None,
    })
}

/// The type of a variable that holds an array, written `array<line>`.
pub fn array_of(text: &'static str) -> Ty {
    Shape::read(text).ty(&[None, None])
}

/// What a parameter is when a call leaves it out.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Default {
    /// It cannot be left out.
    Required,
    /// `na`
    Na,
    /// A number.
    Num(f64),
    /// `true` or `false`.
    Bool(bool),
    /// Text.
    Str(&'static str),
    /// `0xRRGGBBAA`
    Color(u32),
}

impl Default {
    /// The default written in the function table.
    pub fn read(text: &'static str) -> Self {
        let text = text.trim();
        if let Some(inside) = text.strip_prefix('"').and_then(|t| t.strip_suffix('"')) {
            return Self::Str(inside);
        }
        if let Some(rgb) = text
            .strip_prefix('#')
            .and_then(|hex| u32::from_str_radix(hex, 16).ok())
        {
            return Self::Color(rgb << 8 | 0xff);
        }
        match text {
            "true" => Self::Bool(true),
            "false" => Self::Bool(false),
            _ => text.parse().map_or(Self::Na, Self::Num),
        }
    }

    /// As a value.
    pub fn value(self) -> Value {
        match self {
            Self::Required | Self::Na => Value::Na,
            Self::Num(x) => Value::Num(x),
            Self::Bool(b) => Value::Bool(b),
            Self::Str(text) => Value::text(text),
            Self::Color(rgba) => Value::Color(rgba),
        }
    }
}

/// A parameter.
#[derive(Debug, Clone, PartialEq)]
pub struct Param {
    /// Its name.
    pub name: &'static str,
    /// What it takes.
    pub shape: Shape,
    /// What it is when left out.
    pub default: Default,
}

/// The parameters and the answer of a function.
#[derive(Debug, Clone, PartialEq)]
pub struct Signature {
    /// Parameters, in order.
    pub params: Vec<Param>,
    /// What any further arguments are, when it takes them.
    pub rest: Option<Shape>,
    /// What it gives.
    pub returns: Shape,
}

/// Splits at commas that are not inside `<…>` or quotes.
pub fn split(text: &'static str) -> Vec<&'static str> {
    let (mut parts, mut start, mut depth, mut quoted) = (Vec::new(), 0, 0, false);
    for (i, c) in text.char_indices() {
        match c {
            '"' => quoted = !quoted,
            '<' if !quoted => depth += 1,
            '>' if !quoted => depth -= 1,
            ',' if !quoted && depth == 0 => {
                parts.push(&text[start..i]);
                start = i + 1;
            }
            _ => {}
        }
    }
    if !text[start..].trim().is_empty() {
        parts.push(&text[start..]);
    }
    parts
}

fn read(params: &'static str, returns: &'static str) -> Signature {
    let mut signature = Signature {
        params: Vec::new(),
        rest: None,
        returns: Shape::read(returns),
    };
    for part in split(params) {
        let (name, ty) = part.split_once(':').unwrap_or((part, "any"));
        let (ty, default) = match ty.split_once(" = ") {
            Some((ty, default)) => (ty, Default::read(default)),
            None => (ty, Default::Required),
        };
        let (name, shape) = (name.trim(), Shape::read(ty));
        if name == "..." {
            signature.rest = Some(shape);
        } else {
            signature.params.push(Param {
                name,
                shape,
                default,
            });
        }
    }
    signature
}

/// The signature of `FUNCTIONS[index]`.
pub fn signature(index: usize) -> &'static Signature {
    static ALL: OnceLock<Vec<Signature>> = OnceLock::new();
    &ALL.get_or_init(|| {
        FUNCTIONS
            .iter()
            .map(|f| read(f.params, f.returns))
            .collect()
    })[index]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_types_defaults_and_the_rest() {
        let s = read(
            "id: map<K, V>, separator: string = \",\", color: color = #2962FF, n: int = na, ...: num",
            "[float, bool]",
        );
        assert_eq!(s.params.len(), 4);
        assert_eq!(
            s.params[0].shape,
            Shape::Map(Box::new(Shape::Open(0)), Box::new(Shape::Open(1)))
        );
        assert_eq!(s.params[0].default, Default::Required);
        assert_eq!(s.params[1].default, Default::Str(","));
        assert_eq!(s.params[2].default, Default::Color(0x2962_FFFF));
        assert_eq!(s.params[3].default, Default::Na);
        assert_eq!(s.rest, Some(Shape::Number));
        assert_eq!(
            s.returns,
            Shape::Tuple(vec![Shape::Plain("float"), Shape::Plain("bool")])
        );
    }

    #[test]
    fn every_signature_names_known_types() {
        fn check(shape: &Shape, name: &str) {
            match shape {
                Shape::Plain(ty) => assert!(plain(ty).is_some(), "{name}: {ty}"),
                Shape::Array(of) => check(of, name),
                Shape::Map(k, v) => {
                    check(k, name);
                    check(v, name);
                }
                Shape::Tuple(items) => items.iter().for_each(|item| check(item, name)),
                _ => {}
            }
        }
        for (i, function) in FUNCTIONS.iter().enumerate() {
            let s = signature(i);
            check(&s.returns, function.name);
            let mut optional = false;
            for param in &s.params {
                check(&param.shape, function.name);
                assert!(
                    param.default != Default::Required || !optional,
                    "{}: {} must come before the optional ones",
                    function.name,
                    param.name
                );
                optional |= param.default != Default::Required;
            }
        }
    }
}
