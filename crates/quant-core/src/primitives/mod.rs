//! The five canonical data primitives.
//!
//! Field names, optionality and enumerations mirror the TypeScript interfaces in SPEC.md
//! exactly; the JSON wire format is shared with `@quantterminal/sdk` and the `quantterminal`
//! Python package and is pinned by `schemas/conformance/*.json`.

mod bar;
mod bracket;
mod position;
mod signal;
mod tick;

pub use bar::{NormalizedBar, Timeframe, TimeframeUnit};
pub use bracket::{
    BracketOrder, BracketState, EntryType, LegStatus, StopLossLeg, StopTriggerType, TakeProfitLeg,
    TrailType, TrailingConfig,
};
pub use position::PortfolioPosition;
pub use signal::VerifiedSignal;
pub use tick::{Level2Delta, NormalizedTick};

use crate::error::CoreError;

/// Declares a closed string enumeration whose wire form is its SCREAMING_SNAKE text.
macro_rules! string_enum {
    ($(#[$meta:meta])* $name:ident { $($(#[$vmeta:meta])* $variant:ident => $text:literal),+ $(,)? }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, serde::Serialize, serde::Deserialize)]
        pub enum $name {
            $($(#[$vmeta])* #[serde(rename = $text)] $variant),+
        }

        impl $name {
            /// Every variant, in declaration order.
            pub const ALL: &'static [$name] = &[$($name::$variant),+];

            /// Canonical wire text.
            pub const fn as_str(self) -> &'static str {
                match self { $($name::$variant => $text),+ }
            }
        }

        impl ::std::str::FromStr for $name {
            type Err = $crate::error::CoreError;

            fn from_str(text: &str) -> Result<Self, Self::Err> {
                match text {
                    $($text => Ok($name::$variant),)+
                    other => Err($crate::error::CoreError::UnknownVariant {
                        enum_name: stringify!($name),
                        value: other.to_owned(),
                    }),
                }
            }
        }

        impl ::std::fmt::Display for $name {
            fn fmt(&self, f: &mut ::std::fmt::Formatter<'_>) -> ::std::fmt::Result {
                f.write_str(self.as_str())
            }
        }
    };
}
pub(crate) use string_enum;

string_enum! {
    /// Asset class of an instrument.
    AssetClass {
        /// Spot, perpetual and dated crypto instruments, CEX or DEX.
        Crypto => "CRYPTO",
        /// Cash equities and ETFs.
        Equity => "EQUITY",
        /// Spot foreign exchange.
        Fx => "FX",
        /// Exchange-traded futures.
        Futures => "FUTURES",
        /// Listed options.
        Options => "OPTIONS",
    }
}

string_enum! {
    /// Buy or sell. Used for order sides and for the aggressor of a trade.
    Side {
        /// Buy side.
        Buy => "BUY",
        /// Sell side.
        Sell => "SELL",
    }
}

impl Side {
    /// `+1.0` for buys, `-1.0` for sells: multiply a price move by this to get PnL direction.
    pub const fn sign(self) -> f64 {
        match self {
            Side::Buy => 1.0,
            Side::Sell => -1.0,
        }
    }
}

string_enum! {
    /// Direction of a published trade idea.
    Direction {
        /// Profits when price rises.
        Long => "LONG",
        /// Profits when price falls.
        Short => "SHORT",
    }
}

/// Names one of the five primitives, for dynamic APIs (WASM bridge, CLI, fixtures).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PrimitiveKind {
    /// [`NormalizedBar`]
    Bar,
    /// [`NormalizedTick`]
    Tick,
    /// [`BracketOrder`]
    BracketOrder,
    /// [`PortfolioPosition`]
    PortfolioPosition,
    /// [`VerifiedSignal`]
    VerifiedSignal,
}

impl PrimitiveKind {
    /// All five, in canonical order.
    pub const ALL: [PrimitiveKind; 5] = [
        PrimitiveKind::Bar,
        PrimitiveKind::Tick,
        PrimitiveKind::BracketOrder,
        PrimitiveKind::PortfolioPosition,
        PrimitiveKind::VerifiedSignal,
    ];

    /// Type name used in SPEC.md and every SDK.
    pub const fn type_name(self) -> &'static str {
        match self {
            PrimitiveKind::Bar => "NormalizedBar",
            PrimitiveKind::Tick => "NormalizedTick",
            PrimitiveKind::BracketOrder => "BracketOrder",
            PrimitiveKind::PortfolioPosition => "PortfolioPosition",
            PrimitiveKind::VerifiedSignal => "VerifiedSignal",
        }
    }

    /// DuckDB table (and Parquet dataset) name.
    pub const fn table_name(self) -> &'static str {
        match self {
            PrimitiveKind::Bar => "normalized_bars",
            PrimitiveKind::Tick => "normalized_ticks",
            PrimitiveKind::BracketOrder => "bracket_orders",
            PrimitiveKind::PortfolioPosition => "portfolio_positions",
            PrimitiveKind::VerifiedSignal => "verified_signals",
        }
    }

    /// Accepts either the type name or the table name.
    pub fn parse(name: &str) -> Result<Self, CoreError> {
        PrimitiveKind::ALL
            .into_iter()
            .find(|k| k.type_name() == name || k.table_name() == name)
            .ok_or_else(|| CoreError::UnknownPrimitive(name.to_owned()))
    }
}
