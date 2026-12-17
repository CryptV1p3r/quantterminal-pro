//! Smart conditional alerts: plain-English rules compiled to boolean expression trees and
//! evaluated bar by bar.
//!
//! `"alert me if BTC reclaims 68k with volume > 2x 20-bar average and funding is positive"`
//! compiles to
//!
//! ```text
//! AND(close crosses above 68000,
//!     volume > 2 × mean volume of the 20 prior bars,
//!     funding rate > 0)
//! ```
//!
//! # Grammar
//!
//! ```text
//! rule     := [alert me | notify me | tell me | ping me] [if | when | whenever | once]
//!             [SYMBOL] [on TIMEFRAME [chart]] expr [on TIMEFRAME [chart]]
//! expr     := and ("or" and)*
//! and      := sequence (("and" | "with" | "while" | "but" | "," | "&") sequence)*
//! sequence := unary (("then" | "followed by" | "and then") unary)* ["within" N (bars | minutes | hours | days)]
//! unary    := "not" unary | "(" expr ")" | condition
//! ```
//!
//! So `not` binds tightest, then sequences, then `and`, then `or`:
//! `A then B within 5 bars and C or D` is `OR(AND(SEQUENCE(A, B; 5), C), D)`.
//!
//! # Conditions
//!
//! | Written | Meaning at bar `t` |
//! | --- | --- |
//! | `reclaims X`, `crosses above X`, `breaks above X`, `breaks out above X` | close crosses above `X`: `close[t-1] <= X < close[t]` |
//! | `loses X`, `crosses below X`, `breaks below X`, `breaks down below X` | close crosses below `X` |
//! | `is above X`, `trades above X`, `> X` (and `below`, `<`, `>=`, `<=`) | close compared with `X` |
//! | `volume > Nx M-bar average`, `volume spike Nx` | volume against `N` times the mean volume of the `M` bars before `t` (20 by default) |
//! | `relative volume > N` | the same, written as a multiple |
//! | `funding is positive / negative`, `funding > 0.01%` | funding rate (a fraction: `0.01%` is `0.0001`) |
//! | `open interest rises / falls N% in M bars` | open interest change over `M` bars |
//! | `rises / gains / is up N% in M bars` (`falls`, `drops`, `is down`) | close change over `M` bars (1 by default) |
//! | `RSI(14) < 30`, `RSI crosses above 50` | TA-Lib RSI (period 14 by default) |
//! | `EMA 20 crosses above EMA 50`, `close above SMA 200`, `price below the 50 EMA` | TA-Lib moving averages of closes |
//! | `ATR(14) > X` | TA-Lib ATR |
//! | `makes a new 20-bar high / low` | close above the highest high (below the lowest low) of the 20 prior bars |
//!
//! Values: `68k`, `$68,000`, `1.2m`; percentages of prices are fractions of the price
//! (`price > 5%` is an error: write the level). Literals compare with the left-hand series.
//!
//! # Evaluation
//!
//! Every node has a value per bar in three-valued logic: true, false or unknown (a series still
//! warming up, or a missing funding rate). `AND` is false when any child is false, else unknown
//! when any is unknown; `OR` is true when any child is true, else unknown when any is unknown;
//! `NOT` keeps unknown. A `SEQUENCE(S1, ..., Sk; within W)` is true at bar `t` when `Sk` is true
//! at `t` and there are bars `t1 < t2 < ... < tk = t` with each `Si` true at `ti` and
//! `t - t1 <= W` (unknown steps count as false). An alert fires on the bars where the rule is
//! true and was not true on the bar before (edge trigger), or on every true bar when asked.

mod eval;
mod parse;

use serde::{Deserialize, Serialize};

pub use eval::{AlertBars, Evaluation, NodeState, evaluate};
pub use parse::compile;

/// A rule that could not be compiled, with the character span to highlight.
#[derive(Debug, Clone, PartialEq, Serialize, thiserror::Error)]
#[error("{message} (at {start}..{end})")]
pub struct AlertError {
    /// What went wrong, for people.
    pub message: String,
    /// First code point of the offending text.
    pub start: usize,
    /// One past its last code point.
    pub end: usize,
}

impl AlertError {
    /// An error over `start..end` (code point indices).
    pub fn at(message: impl Into<String>, start: usize, end: usize) -> Self {
        Self {
            message: message.into(),
            start,
            end: end.max(start),
        }
    }
}

/// A bar series a condition reads.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Series {
    /// Bar open.
    Open,
    /// Bar high.
    High,
    /// Bar low.
    Low,
    /// Bar close.
    Close,
    /// Base volume.
    Volume,
    /// Funding rate (fraction per funding interval).
    Funding,
    /// Open interest.
    OpenInterest,
    /// Simple moving average of closes (TA-Lib).
    Sma {
        /// Bars averaged.
        period: u32,
    },
    /// Exponential moving average of closes (TA-Lib seeding).
    Ema {
        /// Smoothing period.
        period: u32,
    },
    /// Wilder RSI (TA-Lib).
    Rsi {
        /// Smoothing period.
        period: u32,
    },
    /// Wilder ATR (TA-Lib).
    Atr {
        /// Smoothing period.
        period: u32,
    },
    /// Mean volume of the `period` bars before the bar.
    AvgVolume {
        /// Bars averaged.
        period: u32,
    },
    /// Volume over [`Series::AvgVolume`].
    RelVolume {
        /// Bars averaged.
        period: u32,
    },
    /// Fractional change of close over `bars` bars.
    Change {
        /// Bars back.
        bars: u32,
    },
    /// Fractional change of open interest over `bars` bars.
    OiChange {
        /// Bars back.
        bars: u32,
    },
    /// Highest high of the `period` bars before the bar.
    PriorHigh {
        /// Bars looked back.
        period: u32,
    },
    /// Lowest low of the `period` bars before the bar.
    PriorLow {
        /// Bars looked back.
        period: u32,
    },
}

impl Series {
    /// Label for people.
    pub fn label(&self) -> String {
        match self {
            Self::Open => "open".into(),
            Self::High => "high".into(),
            Self::Low => "low".into(),
            Self::Close => "close".into(),
            Self::Volume => "volume".into(),
            Self::Funding => "funding rate".into(),
            Self::OpenInterest => "open interest".into(),
            Self::Sma { period } => format!("SMA({period})"),
            Self::Ema { period } => format!("EMA({period})"),
            Self::Rsi { period } => format!("RSI({period})"),
            Self::Atr { period } => format!("ATR({period})"),
            Self::AvgVolume { period } => format!("mean volume of the {period} prior bars"),
            Self::RelVolume { period } => format!("relative volume ({period})"),
            Self::Change { bars } => format!("close change over {bars} bars"),
            Self::OiChange { bars } => format!("open interest change over {bars} bars"),
            Self::PriorHigh { period } => format!("highest high of the {period} prior bars"),
            Self::PriorLow { period } => format!("lowest low of the {period} prior bars"),
        }
    }

    /// Bars before the series is defined.
    pub fn warm_up(&self) -> usize {
        match *self {
            Self::Sma { period } | Self::Ema { period } => period as usize - 1,
            Self::Rsi { period } | Self::Atr { period } => period as usize,
            Self::AvgVolume { period }
            | Self::RelVolume { period }
            | Self::PriorHigh { period }
            | Self::PriorLow { period } => period as usize,
            Self::Change { bars } | Self::OiChange { bars } => bars as usize,
            _ => 0,
        }
    }
}

/// A condition operand: a series, a multiple of one, or a number.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum Operand {
    /// A number.
    Number(f64),
    /// A series.
    Series(Series),
    /// `factor` times a series.
    Scaled {
        /// Multiplier.
        factor: f64,
        /// The series.
        series: Series,
    },
}

impl Operand {
    fn label(&self) -> String {
        match self {
            Self::Number(x) => fmt_number(*x),
            Self::Series(s) => s.label(),
            Self::Scaled { factor, series } => {
                format!("{} × {}", fmt_number(*factor), series.label())
            }
        }
    }
}

fn fmt_number(x: f64) -> String {
    if x.fract() == 0.0 && x.abs() < 1e15 {
        format!("{}", x as i64)
    } else {
        format!("{x}")
    }
}

/// Comparison operators.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Cmp {
    /// `>`
    Gt,
    /// `>=`
    Ge,
    /// `<`
    Lt,
    /// `<=`
    Le,
}

impl Cmp {
    fn symbol(self) -> &'static str {
        match self {
            Self::Gt => ">",
            Self::Ge => "≥",
            Self::Lt => "<",
            Self::Le => "≤",
        }
    }

    fn holds(self, a: f64, b: f64) -> bool {
        match self {
            Self::Gt => a > b,
            Self::Ge => a >= b,
            Self::Lt => a < b,
            Self::Le => a <= b,
        }
    }
}

/// A boolean expression over bars.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Expr {
    /// Every child holds.
    And {
        /// Children.
        args: Vec<Expr>,
    },
    /// At least one child holds.
    Or {
        /// Children.
        args: Vec<Expr>,
    },
    /// The child does not hold.
    Not {
        /// Child.
        arg: Box<Expr>,
    },
    /// The steps held in order, the last one now, within `within` bars of the first.
    Sequence {
        /// Steps in order.
        steps: Vec<Expr>,
        /// Most bars from the first step to the last.
        within: u32,
    },
    /// `left cmp right` at the bar.
    Compare {
        /// Left side.
        left: Operand,
        /// Operator.
        cmp: Cmp,
        /// Right side.
        right: Operand,
    },
    /// `left` crosses `right` on the bar (`above`: from at-or-below to above).
    Cross {
        /// Crossing series.
        left: Operand,
        /// `true` for above, `false` for below.
        above: bool,
        /// Level or series crossed.
        right: Operand,
    },
}

impl Expr {
    /// The expression in words with explicit operators.
    pub fn explain(&self) -> String {
        match self {
            Self::And { args } => join(args, " AND "),
            Self::Or { args } => join(args, " OR "),
            Self::Not { arg } => format!("NOT {}", arg.explain_nested()),
            Self::Sequence { steps, within } => format!(
                "SEQUENCE({}; within {within} bars)",
                steps
                    .iter()
                    .map(Self::explain)
                    .collect::<Vec<_>>()
                    .join(" → ")
            ),
            Self::Compare { left, cmp, right } => {
                format!("{} {} {}", left.label(), cmp.symbol(), right.label())
            }
            Self::Cross { left, above, right } => format!(
                "{} crosses {} {}",
                left.label(),
                if *above { "above" } else { "below" },
                right.label()
            ),
        }
    }

    fn explain_nested(&self) -> String {
        match self {
            Self::And { .. } | Self::Or { .. } => format!("({})", self.explain()),
            _ => self.explain(),
        }
    }

    /// Every series the expression reads.
    pub fn series(&self, out: &mut Vec<Series>) {
        let mut add = |o: &Operand| match o {
            Operand::Series(s) | Operand::Scaled { series: s, .. } => {
                if !out.contains(s) {
                    out.push(s.clone());
                }
            }
            Operand::Number(_) => {}
        };
        match self {
            Self::And { args } | Self::Or { args } => args.iter().for_each(|a| a.series(out)),
            Self::Not { arg } => arg.series(out),
            Self::Sequence { steps, .. } => steps.iter().for_each(|a| a.series(out)),
            Self::Compare { left, right, .. } | Self::Cross { left, right, .. } => {
                add(left);
                add(right);
            }
        }
    }

    /// Bars before the expression can be true: the longest warm-up of its series, plus one for
    /// a cross, plus the window of a sequence.
    pub fn warm_up(&self) -> usize {
        let operand = |o: &Operand| match o {
            Operand::Series(s) | Operand::Scaled { series: s, .. } => s.warm_up(),
            Operand::Number(_) => 0,
        };
        match self {
            Self::And { args } | Self::Or { args } => {
                args.iter().map(Self::warm_up).max().unwrap_or(0)
            }
            Self::Not { arg } => arg.warm_up(),
            Self::Sequence { steps, .. } => steps.iter().map(Self::warm_up).max().unwrap_or(0),
            Self::Compare { left, right, .. } => operand(left).max(operand(right)),
            Self::Cross { left, right, .. } => operand(left).max(operand(right)) + 1,
        }
    }

    /// Nodes in the tree.
    pub fn size(&self) -> usize {
        1 + match self {
            Self::And { args } | Self::Or { args } => args.iter().map(Self::size).sum(),
            Self::Not { arg } => arg.size(),
            Self::Sequence { steps, .. } => steps.iter().map(Self::size).sum(),
            _ => 0,
        }
    }
}

fn join(args: &[Expr], sep: &str) -> String {
    args.iter()
        .map(Expr::explain_nested)
        .collect::<Vec<_>>()
        .join(sep)
}

/// When an alert fires.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Trigger {
    /// On bars where the rule turns true.
    #[default]
    Edge,
    /// On every bar where the rule is true.
    EveryBar,
}

/// A compiled alert rule.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AlertRule {
    /// The English text.
    pub text: String,
    /// Symbol named in the text (as written, upper-cased), if any.
    pub symbol: Option<String>,
    /// Timeframe named in the text, if any.
    pub timeframe: Option<String>,
    /// The expression.
    pub expr: Expr,
    /// The expression with explicit operators.
    pub explain: String,
    /// Series the expression reads.
    pub series: Vec<Series>,
    /// Bars before the rule can be true.
    pub warm_up: usize,
    /// Whether funding or open interest is read (bars must carry them).
    pub needs_derivatives: bool,
}

/// Bars a host loads to evaluate a rule at its latest bar: ten warm-ups (at least 300 bars) so
/// TA-Lib's recursive averages (EMA, RSI, ATR) have forgotten their seed, plus the longest
/// sequence window. A host that always loads this many bars evaluates the latest bar the same
/// way every time.
pub fn history_bars(rule: &AlertRule) -> usize {
    fn window(e: &Expr) -> usize {
        match e {
            Expr::Sequence { steps, within } => {
                *within as usize + steps.iter().map(window).max().unwrap_or(0)
            }
            Expr::And { args } | Expr::Or { args } => args.iter().map(window).max().unwrap_or(0),
            Expr::Not { arg } => window(arg),
            _ => 0,
        }
    }
    (rule.warm_up * 10).max(300) + window(&rule.expr) + 2
}

#[cfg(test)]
mod tests;
