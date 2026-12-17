//! The parsed form of a screener query.

use serde::Serialize;

use super::lexer::CmpOp;

/// What a metric measures, which decides how written values convert.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Unit {
    /// A price in quote currency.
    Price,
    /// A percentage (`2` means 2 %).
    Percent,
    /// A fraction shown as a percentage (funding: `0.0001` is 0.01 %).
    Fraction,
    /// A base-asset quantity (volume, open interest, trades).
    Quantity,
    /// A quote-currency amount (dollar volume, market cap).
    Money,
    /// A plain multiple (relative volume, valuation ratios).
    Multiple,
    /// An oscillator from 0 to 100.
    Index,
}

/// Metric families.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    /// Close of the bar.
    Close,
    /// Open of the bar.
    Open,
    /// High of the bar.
    High,
    /// Low of the bar.
    Low,
    /// Base volume of the bar.
    Volume,
    /// Quote volume (close × volume when the venue reports none).
    DollarVolume,
    /// Trades in the bar.
    Trades,
    /// Percent change over `period` bars.
    Change,
    /// Open against the previous close, percent.
    Gap,
    /// Simple moving average of closes.
    Sma,
    /// Exponential moving average of closes (TA-Lib seeding).
    Ema,
    /// Wilder RSI (TA-Lib).
    Rsi,
    /// Wilder ATR (TA-Lib).
    Atr,
    /// ATR as a percent of the close.
    AtrPct,
    /// Mean volume of the `period` bars before the bar.
    AvgVolume,
    /// Volume ÷ mean volume of the `period` bars before it.
    RelVolume,
    /// Highest high of the last `period` bars.
    HighN,
    /// Lowest low of the last `period` bars.
    LowN,
    /// Highest high of the last 52 weeks.
    High52w,
    /// Lowest low of the last 52 weeks.
    Low52w,
    /// Highest high in the lake.
    AllTimeHigh,
    /// Lowest low in the lake.
    AllTimeLow,
    /// Close against the 52-week high, percent (zero or negative).
    FromHigh52w,
    /// Close against the 52-week low, percent (zero or positive).
    FromLow52w,
    /// Funding rate of the bar (fraction per funding interval).
    Funding,
    /// Open interest of the bar.
    OpenInterest,
    /// Market capitalization.
    MarketCap,
    /// Price ÷ latest annual diluted EPS.
    Pe,
    /// Market cap ÷ latest annual revenue.
    Ps,
    /// Annualized standard deviation of log returns over `period` bars, percent.
    Volatility,
    /// Volume in today's US pre-market (04:00–09:30 New York).
    PremarketVolume,
    /// Last pre-market price against the previous regular close, percent.
    PremarketChange,
}

impl Kind {
    /// Unit of the metric.
    pub fn unit(self) -> Unit {
        use Kind::*;
        match self {
            Close | Open | High | Low | Sma | Ema | Atr | HighN | LowN | High52w | Low52w
            | AllTimeHigh | AllTimeLow => Unit::Price,
            Change | Gap | AtrPct | FromHigh52w | FromLow52w | Volatility | PremarketChange => {
                Unit::Percent
            }
            Funding => Unit::Fraction,
            Volume | AvgVolume | PremarketVolume | OpenInterest | Trades => Unit::Quantity,
            DollarVolume | MarketCap => Unit::Money,
            RelVolume | Pe | Ps => Unit::Multiple,
            Rsi => Unit::Index,
        }
    }

    /// Default period for metrics that take one.
    pub fn default_period(self) -> u32 {
        use Kind::*;
        match self {
            Rsi | Atr | AtrPct => 14,
            Sma | Ema => 50,
            AvgVolume | RelVolume | Volatility => 30,
            HighN | LowN => 20,
            Change => 1,
            _ => 0,
        }
    }

    /// Whether the metric takes a period.
    pub fn has_period(self) -> bool {
        self.default_period() > 0
    }

    /// Whether the metric can be read one bar back (needed by crosses).
    pub fn has_history(self) -> bool {
        use Kind::*;
        !matches!(
            self,
            High52w
                | Low52w
                | AllTimeHigh
                | AllTimeLow
                | FromHigh52w
                | FromLow52w
                | MarketCap
                | Pe
                | Ps
                | PremarketVolume
                | PremarketChange
                | Volatility
        )
    }
}

/// A metric with its period and how many bars back it is read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
pub struct Metric {
    /// Family.
    pub kind: Kind,
    /// Period in bars (0 for metrics without one).
    pub period: u32,
    /// Bars back: 0 is the latest bar.
    pub offset: u32,
}

impl Metric {
    /// A metric at the latest bar with its default period.
    pub fn new(kind: Kind) -> Self {
        Self {
            kind,
            period: kind.default_period(),
            offset: 0,
        }
    }

    /// The same metric with a period.
    pub fn with_period(kind: Kind, period: u32) -> Self {
        Self {
            kind,
            period,
            offset: 0,
        }
    }

    /// The same metric one bar back.
    pub fn previous(self) -> Self {
        Self {
            offset: self.offset + 1,
            ..self
        }
    }

    /// Column name in the result.
    pub fn column(&self) -> String {
        use Kind::*;
        let p = self.period;
        let base = match self.kind {
            Close => "close".to_owned(),
            Open => "open".to_owned(),
            High => "high".to_owned(),
            Low => "low".to_owned(),
            Volume => "volume".to_owned(),
            DollarVolume => "dollar_volume".to_owned(),
            Trades => "trades".to_owned(),
            Change if p == 1 => "change_pct".to_owned(),
            Change => format!("change_pct_{p}"),
            Gap => "gap_pct".to_owned(),
            Sma => format!("sma_{p}"),
            Ema => format!("ema_{p}"),
            Rsi => format!("rsi_{p}"),
            Atr => format!("atr_{p}"),
            AtrPct => format!("atr_pct_{p}"),
            AvgVolume => format!("avg_volume_{p}"),
            RelVolume => format!("rel_volume_{p}"),
            HighN => format!("high_{p}"),
            LowN => format!("low_{p}"),
            High52w => "high_52w".to_owned(),
            Low52w => "low_52w".to_owned(),
            AllTimeHigh => "all_time_high".to_owned(),
            AllTimeLow => "all_time_low".to_owned(),
            FromHigh52w => "from_high_52w_pct".to_owned(),
            FromLow52w => "from_low_52w_pct".to_owned(),
            Funding => "funding_rate".to_owned(),
            OpenInterest => "open_interest".to_owned(),
            MarketCap => "market_cap".to_owned(),
            Pe => "pe".to_owned(),
            Ps => "ps".to_owned(),
            Volatility => format!("volatility_{p}"),
            PremarketVolume => "premarket_volume".to_owned(),
            PremarketChange => "premarket_change_pct".to_owned(),
        };
        match self.offset {
            0 => base,
            1 => format!("{base}_prev"),
            k => format!("{base}_prev{k}"),
        }
    }

    /// Human label.
    pub fn label(&self) -> String {
        use Kind::*;
        let p = self.period;
        let base = match self.kind {
            Close => "Close".to_owned(),
            Open => "Open".to_owned(),
            High => "High".to_owned(),
            Low => "Low".to_owned(),
            Volume => "Volume".to_owned(),
            DollarVolume => "Dollar volume".to_owned(),
            Trades => "Trades".to_owned(),
            Change if p == 1 => "Change %".to_owned(),
            Change => format!("Change % ({p} bars)"),
            Gap => "Gap %".to_owned(),
            Sma => format!("SMA({p})"),
            Ema => format!("EMA({p})"),
            Rsi => format!("RSI({p})"),
            Atr => format!("ATR({p})"),
            AtrPct => format!("ATR % ({p})"),
            AvgVolume => format!("Avg volume ({p})"),
            RelVolume => format!("Rel. volume ({p})"),
            HighN => format!("{p}-bar high"),
            LowN => format!("{p}-bar low"),
            High52w => "52-week high".to_owned(),
            Low52w => "52-week low".to_owned(),
            AllTimeHigh => "All-time high".to_owned(),
            AllTimeLow => "All-time low".to_owned(),
            FromHigh52w => "% from 52-week high".to_owned(),
            FromLow52w => "% from 52-week low".to_owned(),
            Funding => "Funding rate".to_owned(),
            OpenInterest => "Open interest".to_owned(),
            MarketCap => "Market cap".to_owned(),
            Pe => "P/E".to_owned(),
            Ps => "P/S".to_owned(),
            Volatility => format!("Volatility ({p})"),
            PremarketVolume => "Pre-market volume".to_owned(),
            PremarketChange => "Pre-market change %".to_owned(),
        };
        match self.offset {
            0 => base,
            1 => format!("{base} (previous bar)"),
            k => format!("{base} ({k} bars back)"),
        }
    }
}

/// One side of a comparison.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Operand {
    /// A metric.
    Metric(Metric),
    /// A number in the unit of the other side.
    Value(f64),
    /// `factor × metric`.
    Scaled(f64, Metric),
}

/// A boolean condition.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Expr {
    /// Every part holds.
    And(Vec<Expr>),
    /// Any part holds.
    Or(Vec<Expr>),
    /// The part does not hold.
    Not(Box<Expr>),
    /// `left op right`.
    Cmp {
        /// Left side.
        left: Operand,
        /// Operator.
        op: CmpOp,
        /// Right side.
        right: Operand,
    },
    /// `low <= left <= high`.
    Between {
        /// The tested side.
        left: Operand,
        /// Lower bound.
        low: f64,
        /// Upper bound.
        high: f64,
    },
    /// `left` crossed `right` on the latest bar (up: from at-or-below to above).
    Cross {
        /// Crossing side.
        left: Metric,
        /// Crossed side.
        right: Operand,
        /// Upward cross.
        up: bool,
    },
    /// `|left / right - 1| <= pct / 100`.
    Within {
        /// Tested side.
        left: Metric,
        /// Reference.
        right: Metric,
        /// Tolerance in percent.
        pct: f64,
    },
    /// A universe, timeframe or ordering word (no condition of its own).
    Modifier {
        /// Character span.
        start: usize,
        /// Character span end.
        end: usize,
    },
}

impl Expr {
    /// Every metric the expression reads.
    pub fn metrics(&self, out: &mut Vec<Metric>) {
        let operand = |o: &Operand, out: &mut Vec<Metric>| match o {
            Operand::Metric(m) | Operand::Scaled(_, m) => out.push(*m),
            Operand::Value(_) => {}
        };
        match self {
            Expr::And(parts) | Expr::Or(parts) => parts.iter().for_each(|p| p.metrics(out)),
            Expr::Not(inner) => inner.metrics(out),
            Expr::Cmp { left, right, .. } => {
                operand(left, out);
                operand(right, out);
            }
            Expr::Between { left, .. } => operand(left, out),
            Expr::Cross { left, right, .. } => {
                out.push(*left);
                out.push(left.previous());
                operand(right, out);
                if let Operand::Metric(m) | Operand::Scaled(_, m) = right {
                    out.push(m.previous());
                }
            }
            Expr::Within { left, right, .. } => {
                out.push(*left);
                out.push(*right);
            }
            Expr::Modifier { .. } => {}
        }
    }
}
