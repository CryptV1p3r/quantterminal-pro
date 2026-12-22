//! Values while a script runs.

use std::rc::Rc;

/// A value. Whole numbers and enumeration members are numbers too: the compiler knows which is
/// which.
#[derive(Debug, Clone, PartialEq, Default)]
pub enum Value {
    /// `na` of anything that is not a number.
    #[default]
    Na,
    /// A number; `NaN` is `na`.
    Num(f64),
    /// `true` or `false`.
    Bool(bool),
    /// `0xRRGGBBAA`
    Color(u32),
    /// Text.
    Str(Rc<str>),
    /// Something in the store.
    Ref(u32),
    /// Several values.
    Tuple(Rc<[Value]>),
}

impl Value {
    /// A text value.
    pub fn text(text: impl Into<Rc<str>>) -> Self {
        Self::Str(text.into())
    }

    /// Whether it is `na`.
    pub fn is_na(&self) -> bool {
        match self {
            Self::Na => true,
            Self::Num(x) => x.is_nan(),
            _ => false,
        }
    }

    /// The number, `NaN` when it is not one.
    pub fn num(&self) -> f64 {
        match self {
            Self::Num(x) => *x,
            Self::Bool(b) => f64::from(u8::from(*b)),
            _ => f64::NAN,
        }
    }

    /// Whether a condition holds: `na` and zero do not.
    pub fn truth(&self) -> bool {
        match self {
            Self::Bool(b) => *b,
            Self::Num(x) => !x.is_nan() && *x != 0.0,
            _ => false,
        }
    }

    /// The colour, transparent when there is none.
    pub fn color(&self) -> u32 {
        match self {
            Self::Color(rgba) => *rgba,
            _ => 0,
        }
    }

    /// The text, empty when there is none.
    pub fn str(&self) -> Rc<str> {
        match self {
            Self::Str(text) => text.clone(),
            _ => "".into(),
        }
    }

    /// `==` of the language: `na` equals nothing.
    pub fn same(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Num(a), Self::Num(b)) => a == b,
            (Self::Na, _) | (_, Self::Na) => false,
            _ => self == other,
        }
    }
}

/// `rgba` with its opacity from a transparency of 0 (solid) to 100 (invisible).
pub fn with_transparency(rgba: u32, transparency: f64) -> u32 {
    let t = if transparency.is_nan() {
        0.0
    } else {
        transparency.clamp(0.0, 100.0)
    };
    rgba & 0xffff_ff00 | channel(255.0 * (100.0 - t) / 100.0)
}

/// A colour channel, rounded and kept within 0–255.
pub fn channel(value: f64) -> u32 {
    // In range after the clamp; NaN becomes 0.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let byte = libm::round(value.clamp(0.0, 255.0)) as u32;
    byte
}
