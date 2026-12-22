//! Types of values, as the compiler tells them apart.

use std::cell::RefCell;
use std::fmt;
use std::rc::Rc;

/// A type of the script with its fields.
#[derive(Debug)]
pub struct Record {
    /// Its name.
    pub name: String,
    /// Fields, in order.
    /// Emptied when compiling ends, because a type can hold itself.
    pub fields: RefCell<Vec<(String, Ty)>>,
}

/// An enumeration of the script.
#[derive(Debug)]
pub struct Enumeration {
    /// Its name.
    pub name: String,
    /// Members with their titles.
    pub members: Vec<(String, String)>,
}

/// The type of a value.
#[derive(Debug, Clone)]
pub enum Ty {
    /// Not known, because of an error reported already. Fits anything.
    Unknown,
    /// Nothing.
    Void,
    /// `na` before its type is known.
    Na,
    /// Whole numbers.
    Int,
    /// Numbers.
    Float,
    /// `true` or `false`.
    Bool,
    /// A colour.
    Color,
    /// Text.
    Str,
    /// What `plot` gives.
    Plot,
    /// What `hline` gives.
    Hline,
    /// `line`
    Line,
    /// `label`
    Label,
    /// `box`
    Box,
    /// `table`
    Table,
    /// `linefill`
    Linefill,
    /// `polyline`
    Polyline,
    /// `chart.point`
    Point,
    /// `array<T>`
    Array(Rc<Ty>),
    /// `map<K, V>`
    Map(Rc<(Ty, Ty)>),
    /// A type of the script.
    Record(Rc<Record>),
    /// An enumeration of the script.
    Enum(Rc<Enumeration>),
    /// Several values.
    Tuple(Rc<[Ty]>),
}

impl PartialEq for Ty {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Array(a), Self::Array(b)) => a == b,
            (Self::Map(a), Self::Map(b)) => a == b,
            (Self::Record(a), Self::Record(b)) => Rc::ptr_eq(a, b),
            (Self::Enum(a), Self::Enum(b)) => Rc::ptr_eq(a, b),
            (Self::Tuple(a), Self::Tuple(b)) => a == b,
            _ => std::mem::discriminant(self) == std::mem::discriminant(other),
        }
    }
}

impl Ty {
    /// `int` or `float`.
    pub fn is_number(&self) -> bool {
        matches!(self, Self::Int | Self::Float)
    }

    /// Kept in the runtime's store and handled by reference.
    pub fn is_reference(&self) -> bool {
        matches!(
            self,
            Self::Line
                | Self::Label
                | Self::Box
                | Self::Table
                | Self::Linefill
                | Self::Polyline
                | Self::Point
                | Self::Array(_)
                | Self::Map(_)
                | Self::Record(_)
        )
    }

    /// Whether a value of this type is held as a number.
    pub fn is_numeric_value(&self) -> bool {
        matches!(self, Self::Int | Self::Float | Self::Enum(_))
    }

    /// Whether `value` can be given to something of this type.
    pub fn accepts(&self, value: &Self) -> bool {
        match (self, value) {
            (Self::Unknown, _) | (_, Self::Unknown | Self::Na) => {
                !matches!((self, value), (Self::Bool | Self::Void, Self::Na))
            }
            (Self::Float, Self::Int) => true,
            (Self::Array(a), Self::Array(b)) => a.accepts(b),
            (Self::Map(a), Self::Map(b)) => a.0.accepts(&b.0) && a.1.accepts(&b.1),
            (Self::Tuple(a), Self::Tuple(b)) => {
                a.len() == b.len() && a.iter().zip(b.iter()).all(|(a, b)| a.accepts(b))
            }
            _ => self == value,
        }
    }

    /// The type both branches of a choice have, if any.
    pub fn join(&self, other: &Self) -> Option<Self> {
        if self.accepts(other) {
            return Some(self.clone());
        }
        if other.accepts(self) {
            return Some(other.clone());
        }
        match (self, other) {
            (Self::Bool, Self::Na) | (Self::Na, Self::Bool) => Some(Self::Bool),
            (Self::Tuple(a), Self::Tuple(b)) if a.len() == b.len() => {
                let items: Option<Vec<Self>> =
                    a.iter().zip(b.iter()).map(|(a, b)| a.join(b)).collect();
                items.map(|items| Self::Tuple(items.into()))
            }
            _ => None,
        }
    }
}

impl fmt::Display for Ty {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let name = match self {
            Self::Unknown => "unknown",
            Self::Void => "nothing",
            Self::Na => "na",
            Self::Int => "int",
            Self::Float => "float",
            Self::Bool => "bool",
            Self::Color => "color",
            Self::Str => "string",
            Self::Plot => "plot",
            Self::Hline => "hline",
            Self::Line => "line",
            Self::Label => "label",
            Self::Box => "box",
            Self::Table => "table",
            Self::Linefill => "linefill",
            Self::Polyline => "polyline",
            Self::Point => "chart.point",
            Self::Array(of) => return write!(f, "array<{of}>"),
            Self::Map(of) => return write!(f, "map<{}, {}>", of.0, of.1),
            Self::Record(r) => &r.name,
            Self::Enum(e) => &e.name,
            Self::Tuple(items) => {
                f.write_str("[")?;
                for (i, item) in items.iter().enumerate() {
                    write!(f, "{}{item}", if i == 0 { "" } else { ", " })?;
                }
                return f.write_str("]");
            }
        };
        f.write_str(name)
    }
}
