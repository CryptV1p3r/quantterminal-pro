//! SQL generation for parsed screener queries.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;

use serde::Serialize;

use super::ast::{Expr, Kind, Metric, Operand, Unit};
use super::lexer::CmpOp;
use super::parse::{CAP_CLASSES, Query, Universe};
use super::{CompileOptions, ScreenerError, timeframe_ms};

/// A query parameter, bound in order as `$1`, `$2`, ...
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Param {
    /// A text value.
    Text {
        /// What it is.
        name: &'static str,
        /// The value.
        value: String,
    },
    /// An integer value (milliseconds).
    Integer {
        /// What it is.
        name: &'static str,
        /// The value.
        value: i64,
    },
    /// Start of the named session on the anchor date, epoch ms (host-resolved).
    SessionStart {
        /// Session id in `sessions`.
        session: String,
    },
    /// End of the named session on the anchor date, epoch ms.
    SessionEnd {
        /// Session id.
        session: String,
    },
    /// The regular close before the named session, epoch ms.
    PreviousClose {
        /// Session id.
        session: String,
    },
}

/// A session the host resolves into UTC epoch milliseconds.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SessionRef {
    /// Id the parameters refer to.
    pub id: &'static str,
    /// IANA time zone of the wall-clock times.
    pub time_zone: &'static str,
    /// Session start, `HH:MM` local.
    pub start: &'static str,
    /// Session end, `HH:MM` local.
    pub end: &'static str,
    /// Local time of the previous regular close (on the previous weekday).
    pub previous_close: &'static str,
    /// ISO weekdays the session runs (1 = Monday).
    pub weekdays: Vec<u8>,
    /// SQL returning the anchor time (epoch ms of the latest intraday bar); the session is the
    /// one on the anchor's local date.
    pub anchor_sql: String,
    /// Parameters of `anchor_sql`.
    pub anchor_params: Vec<Param>,
}

/// A result column.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Column {
    /// Column name.
    pub name: String,
    /// Header for people.
    pub label: String,
    /// How to format it.
    pub unit: Unit,
}

/// A compiled query.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Plan {
    /// The English query.
    pub query: String,
    /// Bar timeframe scanned.
    pub timeframe: String,
    /// Instruments scanned.
    pub universe: Universe,
    /// One line per filter and definition, for people.
    pub explain: Vec<String>,
    /// The scan.
    pub sql: String,
    /// Its parameters, `$1` first.
    pub params: Vec<Param>,
    /// Result columns after `symbol`, `venue`, `asset_class` and `ts_ms`.
    pub columns: Vec<Column>,
    /// Tables read.
    pub tables: Vec<&'static str>,
    /// Sessions the host resolves.
    pub sessions: Vec<SessionRef>,
    /// Sort column.
    pub sort_column: String,
    /// Largest first.
    pub descending: bool,
    /// Row limit, if the query named one.
    pub limit: Option<usize>,
    /// Bars of history each symbol needs (absent: all of it).
    pub lookback_bars: Option<u32>,
}

const PREMARKET: &str = "us_premarket";

fn num(v: f64) -> String {
    if v == 0.0 {
        "0".to_owned()
    } else if (1e-6..1e15).contains(&v.abs()) {
        let s = format!("{v}");
        if s.contains('.') || s.contains('e') {
            s
        } else {
            format!("{s}.0")
        }
    } else {
        format!("{v:e}")
    }
}

fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

fn is_slug(s: &str) -> bool {
    !s.is_empty()
        && s.chars()
            .next()
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && s.chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '_' | '.' | '-'))
}

/// Ordered, de-duplicated named SQL fragments.
#[derive(Debug, Default)]
struct Cols {
    order: Vec<String>,
    exprs: BTreeMap<String, String>,
}

impl Cols {
    fn add(&mut self, name: String, expr: String) -> String {
        if !self.exprs.contains_key(&name) {
            self.order.push(name.clone());
            self.exprs.insert(name.clone(), expr);
        }
        name
    }

    fn render(&self, indent: &str) -> String {
        self.order
            .iter()
            .map(|n| format!(",\n{indent}{} AS {n}", self.exprs[n]))
            .collect()
    }
}

/// A bar column kept as a list, latest bar first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Series {
    Close,
    Open,
    High,
    Low,
    Volume,
    DollarVolume,
    Trades,
    Funding,
    OpenInterest,
}

impl Series {
    fn name(self) -> &'static str {
        match self {
            Self::Close => "cl",
            Self::Open => "op",
            Self::High => "hi",
            Self::Low => "lo",
            Self::Volume => "vo",
            Self::DollarVolume => "dv",
            Self::Trades => "tc",
            Self::Funding => "fr",
            Self::OpenInterest => "oi",
        }
    }

    /// The aggregated value. Nullable columns carry NaN so every list keeps one entry per bar.
    fn value(self) -> &'static str {
        match self {
            Self::Close => "close",
            Self::Open => "open",
            Self::High => "high",
            Self::Low => "low",
            Self::Volume => "volume",
            Self::DollarVolume => {
                "CASE WHEN quote_volume > 0 THEN quote_volume ELSE close * volume END"
            }
            Self::Trades => "trades_count",
            Self::Funding => "coalesce(funding_rate, 'NaN'::DOUBLE)",
            Self::OpenInterest => "coalesce(open_interest, 'NaN'::DOUBLE)",
        }
    }

    fn nullable(self) -> bool {
        matches!(self, Self::Funding | Self::OpenInterest)
    }
}

struct Gen<'a> {
    timeframe: String,
    options: &'a CompileOptions,
    /// Bars kept per series (the top-N of each group by time).
    series: BTreeMap<Series, u32>,
    /// Plain aggregates of the `g` stage.
    g: Cols,
    /// List expressions of the `h` stage.
    h: Cols,
    /// Metric columns of the `m` stage.
    m: Cols,
    joins: BTreeMap<&'static str, String>,
    ctes: BTreeMap<&'static str, String>,
    tables: BTreeSet<&'static str>,
    params: Vec<Param>,
    tf_param: String,
    premarket: bool,
    unbounded: bool,
    definitions: BTreeSet<String>,
    /// Set while compiling a metric that reads the `h` stage, a join, a CTE or a list lambda.
    late: bool,
    /// Metric columns that need more than the `g` stage's lists and aggregates.
    late_cols: BTreeSet<String>,
    /// Metrics compile to their expressions (for filters applied before the `h` stage).
    inline: bool,
}

/// Bars after which a weight `base^k` falls below e^-30 (≈ 1e-13): older history cannot move a
/// recursive indicator in double precision, so lists stop there.
fn decay_bars(base: f64) -> u32 {
    if base <= 0.0 {
        return 0;
    }
    (30.0 / -libm::log(base)).ceil().min(1e6) as u32
}

impl Gen<'_> {
    fn param(&mut self, p: Param) -> String {
        self.params.push(p);
        format!("${}", self.params.len())
    }

    fn h_add(&mut self, name: String, expr: String) -> String {
        self.late = true;
        self.h.add(name, expr)
    }

    fn join(&mut self, key: &'static str, sql: String) {
        self.late = true;
        self.joins.insert(key, sql);
    }

    fn cte(&mut self, key: &'static str, sql: String) {
        self.late = true;
        self.ctes.insert(key, sql);
    }

    /// Keeps the latest `bars` values of a series and returns its list column.
    fn list(&mut self, s: Series, bars: u32) -> &'static str {
        let depth = self.series.entry(s).or_insert(0);
        *depth = (*depth).max(bars.max(1));
        s.name()
    }

    /// Value of a series `k` bars back.
    fn at(&mut self, s: Series, k: u32) -> String {
        let l = self.list(s, k + 1);
        if s.nullable() {
            format!("nullif({l}[{}], 'NaN'::DOUBLE)", k + 1)
        } else {
            format!("{l}[{}]", k + 1)
        }
    }

    /// Wilder-weighted sum of a per-change term, the closed form of
    /// `avg_t = avg_{t-1} × (n−1)/n + term_t / n` seeded with the mean of the first `n` terms:
    /// the change `i` bars back (1 = latest) weighs `α^(min(i, N−n) − 1 − o)`, times `n`.
    fn wilder_sum(&mut self, name: String, n: u32, o: u32, term: &str) -> String {
        let alpha = (f64::from(n) - 1.0) / f64::from(n);
        let depth = decay_bars(alpha) + n + o + 1;
        let cl = self.list(Series::Close, depth);
        let _ = cl;
        self.h_add(
            name,
            format!(
                "list_transform(range({}, len(cl)), lambda i: pow({}, least(i, n_bars - {n}) - {}) * ({term}))",
                o + 1,
                num(alpha),
                o + 1
            ),
        )
    }

    fn enough(n_bars: u32, expr: &str) -> String {
        format!("CASE WHEN n_bars >= {n_bars} THEN {expr} END")
    }

    /// A metric's column in the `m` stage (registering everything it needs), or its expression
    /// over the `g` stage while compiling early filters.
    fn metric(&mut self, m: Metric) -> Result<String, ScreenerError> {
        let name = m.column();
        if !self.m.exprs.contains_key(&name) {
            let outer = std::mem::replace(&mut self.late, false);
            let expr = self.metric_expr(m)?;
            if self.late || expr.contains("lambda") {
                self.late_cols.insert(name.clone());
            }
            self.late = outer;
            self.m.add(name.clone(), expr);
        }
        self.late |= self.late_cols.contains(&name);
        Ok(if self.inline {
            format!("({})", self.m.exprs[&name])
        } else {
            name
        })
    }

    /// SQL of a metric over the `g`, `h` and joined columns.
    fn metric_expr(&mut self, m: Metric) -> Result<String, ScreenerError> {
        let o = m.offset;
        let n = m.period;
        let expr = match m.kind {
            Kind::Close => self.at(Series::Close, o),
            Kind::Open => self.at(Series::Open, o),
            Kind::High => self.at(Series::High, o),
            Kind::Low => self.at(Series::Low, o),
            Kind::Volume => self.at(Series::Volume, o),
            Kind::Trades => self.at(Series::Trades, o),
            Kind::Funding => {
                self.definitions.insert("Funding rate: the bar's funding rate as stored (a fraction per funding interval; 0.01% = 0.0001).".into());
                self.at(Series::Funding, o)
            }
            Kind::OpenInterest => self.at(Series::OpenInterest, o),
            Kind::DollarVolume => {
                self.definitions.insert("Dollar volume: the bar's quote volume, or close × volume where the venue reports none.".into());
                self.at(Series::DollarVolume, o)
            }
            Kind::Change => {
                let a = self.at(Series::Close, o);
                let b = self.at(Series::Close, o + n);
                format!("({a} / NULLIF({b}, 0) - 1) * 100")
            }
            Kind::Gap => {
                self.definitions
                    .insert("Gap %: the bar's open against the previous bar's close.".into());
                let a = self.at(Series::Open, o);
                let b = self.at(Series::Close, o + 1);
                format!("({a} / NULLIF({b}, 0) - 1) * 100")
            }
            Kind::Sma => {
                let cl = self.list(Series::Close, n + o);
                self.definitions
                    .insert(format!("SMA({n}): mean of the last {n} closes."));
                Self::enough(n + o, &format!("list_avg({cl}[{}:{}])", o + 1, n + o))
            }
            Kind::Ema => {
                let k = 2.0 / (f64::from(n) + 1.0);
                let beta = 1.0 - k;
                let cl = self.list(Series::Close, decay_bars(beta) + n + o);
                self.definitions.insert(format!(
                    "EMA({n}): TA-Lib EMA (seeded with the SMA of the first {n} closes, then k = 2/({n}+1)), \
                     summed in closed form."
                ));
                // Close j bars into the slice (1 = the bar at the offset) weighs k·β^(j−1), and
                // the n seed closes weigh β^(N−o−n)/n each.
                let sum = format!(
                    "list_sum(list_transform({cl}[{o1}:], lambda x, j: x * CASE WHEN j + {o} <= n_bars - {n} \
                     THEN {k} * pow({beta}, j - 1) ELSE pow({beta}, n_bars - {no}) / {n} END))",
                    o1 = o + 1,
                    k = num(k),
                    beta = num(beta),
                    no = n + o,
                );
                Self::enough(n + o, &sum)
            }
            Kind::Rsi => {
                let w = self.wilder_sum(format!("rsi_w_{n}_{o}"), n, o, "cl[i] - cl[i + 1]");
                let g = self.h_add(
                    format!("rsi_g_{n}_{o}"),
                    format!("list_sum(list_filter({w}, lambda x: x > 0))"),
                );
                let s = self
                    .h
                    .add(format!("rsi_s_{n}_{o}"), format!("list_sum({w})"));
                self.definitions.insert(format!(
                    "RSI({n}): Wilder RSI as TA-Lib computes it (average gain and loss seeded with the mean of \
                     the first {n} changes), summed in closed form."
                ));
                // gain + loss = 2·gain − (gain − loss)
                Self::enough(
                    n + 1 + o,
                    &format!(
                        "CASE WHEN 2 * coalesce({g}, 0) - {s} = 0 THEN 50 ELSE 100 * coalesce({g}, 0) / (2 * coalesce({g}, 0) - {s}) END"
                    ),
                )
            }
            Kind::Atr | Kind::AtrPct => {
                self.list(Series::High, 1);
                self.list(Series::Low, 1);
                let w = self.wilder_sum(
                    format!("atr_w_{n}_{o}"),
                    n,
                    o,
                    "greatest(hi[i], cl[i + 1]) - least(lo[i], cl[i + 1])",
                );
                let depth = self.series[&Series::Close];
                self.list(Series::High, depth);
                self.list(Series::Low, depth);
                let atr = self.h_add(
                    format!("atr_{n}_{o}"),
                    Self::enough(n + 1 + o, &format!("list_sum({w}) / {n}")),
                );
                self.definitions.insert(format!(
                    "ATR({n}): Wilder average of true range as TA-Lib computes it, summed in closed form."
                ));
                if m.kind == Kind::Atr {
                    atr
                } else {
                    let c = self.at(Series::Close, o);
                    format!("{atr} / NULLIF({c}, 0) * 100")
                }
            }
            Kind::AvgVolume | Kind::RelVolume => {
                let vo = self.list(Series::Volume, n + o + 1);
                let avg = Self::enough(
                    n + o + 1,
                    &format!("list_avg({vo}[{}:{}])", o + 2, n + o + 1),
                );
                if m.kind == Kind::AvgVolume {
                    self.definitions.insert(format!(
                        "Avg volume ({n}): mean volume of the {n} bars before the latest one."
                    ));
                    avg
                } else {
                    self.definitions.insert(format!(
                        "Rel. volume ({n}): the bar's volume divided by the mean volume of the {n} bars before it."
                    ));
                    let v = self.at(Series::Volume, o);
                    format!("{v} / NULLIF({avg}, 0)")
                }
            }
            Kind::HighN | Kind::LowN => {
                let (series, agg, word) = if m.kind == Kind::HighN {
                    (Series::High, "list_max", "highest high")
                } else {
                    (Series::Low, "list_min", "lowest low")
                };
                let l = self.list(series, n + o);
                self.definitions
                    .insert(format!("{}: {word} of the last {n} bars.", m.label()));
                Self::enough(n + o, &format!("{agg}({l}[{}:{}])", o + 1, n + o))
            }
            Kind::High52w | Kind::Low52w | Kind::FromHigh52w | Kind::FromLow52w => {
                let tf = self.tf_param.clone();
                self.cte(
                    "y",
                    format!(
                        "y AS (\n  SELECT b.symbol, b.venue, max(b.high) AS high_52w, min(b.low) AS low_52w\n  \
                         FROM normalized_bars b JOIN g ON b.symbol = g.symbol AND b.venue = g.venue\n  \
                         WHERE b.timeframe = {tf} AND b.ts_open > g.ts_open - INTERVAL 364 DAY\n  \
                         GROUP BY b.symbol, b.venue\n)"
                    ),
                );
                self.join(
                    "y",
                    "LEFT JOIN y ON y.symbol = h.symbol AND y.venue = h.venue".into(),
                );
                let high = matches!(m.kind, Kind::High52w | Kind::FromHigh52w);
                let col = if high { "high" } else { "low" };
                self.definitions.insert(format!(
                    "52-week {col}: {} of {col}s over the 364 days up to the latest bar.",
                    if high { "highest" } else { "lowest" }
                ));
                let ext = format!("y.{col}_52w");
                if matches!(m.kind, Kind::High52w | Kind::Low52w) {
                    ext
                } else {
                    let c = self.at(Series::Close, 0);
                    format!("({c} / NULLIF({ext}, 0) - 1) * 100")
                }
            }
            Kind::AllTimeHigh => {
                self.unbounded = true;
                self.g.add("ath".into(), "max(high)".into())
            }
            Kind::AllTimeLow => {
                self.unbounded = true;
                self.g.add("atl".into(), "min(low)".into())
            }
            Kind::Volatility => {
                let ppy = match self.timeframe.as_str() {
                    "1d" => "CASE WHEN h.asset_class = 'CRYPTO' THEN 365 ELSE 252 END",
                    "1w" => "52",
                    _ => {
                        return Err(ScreenerError::at(
                            "volatility is annualized from daily (1d) or weekly (1w) bars",
                            0,
                            0,
                        ));
                    }
                };
                self.list(Series::Close, n + 1);
                let lr = self.h_add(
                    format!("lr_{n}"),
                    format!(
                        "list_transform(range(1, least(len(cl), {}) ), lambda i: CASE WHEN cl[i] > 0 AND cl[i + 1] > 0 \
                         THEN ln(cl[i] / cl[i + 1]) END)",
                        n + 1
                    ),
                );
                self.definitions.insert(format!(
                    "Volatility ({n}): sample standard deviation of the last {n} log returns, annualized \
                     (365 bars a year for crypto, 252 otherwise on daily bars; 52 on weekly), in percent."
                ));
                Self::enough(
                    n + 1,
                    &format!("list_stddev_samp({lr}) * sqrt({ppy}) * 100"),
                )
            }
            Kind::MarketCap | Kind::Ps => {
                let c = self.at(Series::Close, 0);
                self.tables.insert("fundamentals");
                self.tables.insert("market_snapshot");
                self.join(
                    "sh",
                    "LEFT JOIN (SELECT symbol, arg_max(value, period_end) AS shares FROM fundamentals \
                     WHERE metric = 'shares_outstanding' GROUP BY symbol) sh ON sh.symbol = h.symbol"
                        .into(),
                );
                self.join(
                    "cc",
                    "LEFT JOIN (SELECT upper(symbol) AS base, arg_max(weight, as_of) AS cap FROM market_snapshot \
                     WHERE source = 'coingecko' GROUP BY 1) cc ON cc.base = regexp_replace(upper(h.symbol), \
                     '([-_/:]?(USDT|USDC|BUSD|FDUSD|TUSD|USD|EUR|PERP|SWAP))+$', '')"
                        .into(),
                );
                self.definitions.insert(
                    "Market cap: close × latest shares outstanding (SEC) for equities; the latest CoinGecko \
                     market cap for crypto (matched on the base asset, BTCUSDT → BTC)."
                        .into(),
                );
                let cap = format!(
                    "CASE WHEN h.asset_class = 'EQUITY' THEN {c} * sh.shares ELSE cc.cap END"
                );
                if m.kind == Kind::MarketCap {
                    cap
                } else {
                    self.join(
                        "rev",
                        "LEFT JOIN (SELECT symbol, arg_max(value, period_end) AS revenue FROM fundamentals \
                         WHERE metric = 'revenue' AND fiscal_period = 'FY' GROUP BY symbol) rev ON rev.symbol = h.symbol"
                            .into(),
                    );
                    self.definitions.insert(
                        "P/S: market cap ÷ latest annual revenue (positive revenue only).".into(),
                    );
                    format!("CASE WHEN rev.revenue > 0 THEN ({cap}) / rev.revenue END")
                }
            }
            Kind::Pe => {
                let c = self.at(Series::Close, 0);
                self.tables.insert("fundamentals");
                self.join(
                    "eps",
                    "LEFT JOIN (SELECT symbol, arg_max(value, period_end) AS eps FROM fundamentals \
                     WHERE metric = 'eps_diluted' AND fiscal_period = 'FY' GROUP BY symbol) eps ON eps.symbol = h.symbol"
                        .into(),
                );
                self.definitions.insert(
                    "P/E: close ÷ latest annual diluted EPS (positive earnings only).".into(),
                );
                format!("CASE WHEN eps.eps > 0 THEN {c} / eps.eps END")
            }
            Kind::PremarketVolume | Kind::PremarketChange => {
                self.premarket_joins();
                if m.kind == Kind::PremarketVolume {
                    self.definitions.insert(
                        "Pre-market volume: volume of intraday bars opening 04:00–09:30 New York time on the \
                         latest trading date in the lake."
                            .into(),
                    );
                    "coalesce(pm.volume, 0)".to_owned()
                } else {
                    self.definitions.insert(
                        "Pre-market change % (also used for gaps when the query mentions the pre-market): last \
                         pre-market price against the last close before 16:00 New York time on the previous \
                         weekday."
                            .into(),
                    );
                    "(pm.last / NULLIF(pc.close, 0) - 1) * 100".to_owned()
                }
            }
        };
        Ok(expr)
    }

    /// Top-level conjuncts of a filter, split into those the `g` stage can answer (compiled to
    /// expressions over its columns, applied before the `h` stage computes list lambdas) and
    /// the rest (compiled to `m` columns).
    fn split_condition(&mut self, e: &Expr) -> Result<(Vec<String>, Vec<String>), ScreenerError> {
        fn conjuncts<'e>(e: &'e Expr, out: &mut Vec<&'e Expr>) {
            match e {
                Expr::And(parts) => parts.iter().for_each(|p| conjuncts(p, out)),
                Expr::Modifier { .. } => {}
                other => out.push(other),
            }
        }
        let mut parts = Vec::new();
        conjuncts(e, &mut parts);
        let (mut early, mut late) = (Vec::new(), Vec::new());
        for part in parts {
            self.late = false;
            let named = self.condition(part)?;
            if self.late {
                late.push(named);
            } else {
                self.inline = true;
                let inline = self.condition(part);
                self.inline = false;
                early.push(inline?);
            }
        }
        self.late = false;
        Ok((early, late))
    }

    fn premarket_joins(&mut self) {
        self.late = true;
        if self.premarket {
            return;
        }
        self.premarket = true;
        let tf = self.param(Param::Text {
            name: "intraday_timeframe",
            value: self.options.intraday_timeframe.clone(),
        });
        let start = self.param(Param::SessionStart {
            session: PREMARKET.into(),
        });
        let end = self.param(Param::SessionEnd {
            session: PREMARKET.into(),
        });
        let prev = self.param(Param::PreviousClose {
            session: PREMARKET.into(),
        });
        self.join(
            "pm",
            format!(
                "LEFT JOIN (SELECT symbol, venue, sum(volume) AS volume, arg_max(close, ts_open) AS last \
                 FROM normalized_bars WHERE timeframe = {tf} AND ts_open >= make_timestamp({start}::BIGINT * 1000) \
                 AND ts_open < make_timestamp({end}::BIGINT * 1000) GROUP BY symbol, venue) pm \
                 ON pm.symbol = h.symbol AND pm.venue = h.venue"
            ),
        );
        self.join(
            "pc",
            format!(
                "LEFT JOIN (SELECT symbol, venue, arg_max(close, ts_open) AS close FROM normalized_bars \
                 WHERE timeframe = {tf} AND ts_open < make_timestamp({prev}::BIGINT * 1000) \
                 AND ts_open >= make_timestamp(({prev}::BIGINT - 604800000) * 1000) GROUP BY symbol, venue) pc \
                 ON pc.symbol = h.symbol AND pc.venue = h.venue"
            ),
        );
    }

    fn operand(&mut self, o: &Operand) -> Result<String, ScreenerError> {
        Ok(match o {
            Operand::Metric(m) => self.metric(*m)?,
            Operand::Value(v) => num(*v),
            Operand::Scaled(f, m) => format!("{} * {}", num(*f), self.metric(*m)?),
        })
    }

    fn condition(&mut self, e: &Expr) -> Result<String, ScreenerError> {
        Ok(match e {
            Expr::And(parts) => {
                let parts: Result<Vec<_>, _> = parts.iter().map(|p| self.condition(p)).collect();
                format!("({})", parts?.join(" AND "))
            }
            Expr::Or(parts) => {
                let parts: Result<Vec<_>, _> = parts.iter().map(|p| self.condition(p)).collect();
                format!("({})", parts?.join(" OR "))
            }
            Expr::Not(inner) => format!("(NOT {})", self.condition(inner)?),
            Expr::Cmp { left, op, right } => {
                format!(
                    "({} {} {})",
                    self.operand(left)?,
                    op.sql(),
                    self.operand(right)?
                )
            }
            Expr::Between { left, low, high } => {
                format!(
                    "({} BETWEEN {} AND {})",
                    self.operand(left)?,
                    num(*low),
                    num(*high)
                )
            }
            Expr::Cross { left, right, up } => {
                let (l0, l1) = (self.metric(*left)?, self.metric(left.previous())?);
                let (r0, r1) = match right {
                    Operand::Value(v) => (num(*v), num(*v)),
                    Operand::Metric(m) => (self.metric(*m)?, self.metric(m.previous())?),
                    Operand::Scaled(f, m) => (
                        format!("{} * {}", num(*f), self.metric(*m)?),
                        format!("{} * {}", num(*f), self.metric(m.previous())?),
                    ),
                };
                if *up {
                    format!("({l0} > {r0} AND {l1} <= {r1})")
                } else {
                    format!("({l0} < {r0} AND {l1} >= {r1})")
                }
            }
            Expr::Within { left, right, pct } => {
                let (l, r) = (self.metric(*left)?, self.metric(*right)?);
                format!("(abs({l} / NULLIF({r}, 0) - 1) * 100 <= {})", num(*pct))
            }
            Expr::Modifier { .. } => "TRUE".to_owned(),
        })
    }
}

fn operand_text(o: &Operand, unit: Unit) -> String {
    match o {
        Operand::Metric(m) => m.label(),
        Operand::Value(v) => value_text(*v, unit),
        Operand::Scaled(f, m) => format!("{} × {}", trim(*f), m.label()),
    }
}

fn trim(v: f64) -> String {
    let s = format!("{v:.6}");
    let s = s.trim_end_matches('0').trim_end_matches('.');
    if s == "-0" {
        "0".to_owned()
    } else {
        s.to_owned()
    }
}

fn value_text(v: f64, unit: Unit) -> String {
    let big = |v: f64| {
        let a = v.abs();
        if a >= 1e12 {
            format!("{}T", trim(v / 1e12))
        } else if a >= 1e9 {
            format!("{}B", trim(v / 1e9))
        } else if a >= 1e6 {
            format!("{}M", trim(v / 1e6))
        } else if a >= 1e3 {
            format!("{}k", trim(v / 1e3))
        } else {
            trim(v)
        }
    };
    match unit {
        Unit::Percent => format!("{}%", trim(v)),
        Unit::Fraction => format!("{}%", trim(v * 100.0)),
        Unit::Multiple => format!("{}×", trim(v)),
        Unit::Money => format!("${}", big(v)),
        Unit::Quantity => big(v),
        Unit::Price | Unit::Index => trim(v),
    }
}

fn op_text(op: CmpOp) -> &'static str {
    match op {
        CmpOp::Gt => ">",
        CmpOp::Ge => "≥",
        CmpOp::Lt => "<",
        CmpOp::Le => "≤",
        CmpOp::Eq => "=",
        CmpOp::Ne => "≠",
    }
}

fn unit_of(o: &Operand) -> Option<Unit> {
    match o {
        Operand::Metric(m) | Operand::Scaled(_, m) => Some(m.kind.unit()),
        Operand::Value(_) => None,
    }
}

fn describe(e: &Expr) -> String {
    match e {
        Expr::And(parts) => parts.iter().map(describe).collect::<Vec<_>>().join(" and "),
        Expr::Or(parts) => format!(
            "({})",
            parts.iter().map(describe).collect::<Vec<_>>().join(" or ")
        ),
        Expr::Not(inner) => format!("not ({})", describe(inner)),
        Expr::Cmp { left, op, right } => {
            let unit = unit_of(left).or(unit_of(right)).unwrap_or(Unit::Price);
            format!(
                "{} {} {}",
                operand_text(left, unit),
                op_text(*op),
                operand_text(right, unit)
            )
        }
        Expr::Between { left, low, high } => {
            let unit = unit_of(left).unwrap_or(Unit::Price);
            format!(
                "{} between {} and {}",
                operand_text(left, unit),
                value_text(*low, unit),
                value_text(*high, unit)
            )
        }
        Expr::Cross { left, right, up } => format!(
            "{} crossed {} {} on the latest bar",
            left.label(),
            if *up { "above" } else { "below" },
            operand_text(right, left.kind.unit())
        ),
        Expr::Within { left, right, pct } => format!(
            "{} within {}% of {}",
            left.label(),
            trim(*pct),
            right.label()
        ),
        Expr::Modifier { .. } => String::new(),
    }
}

/// Replaces bar gaps by the pre-market change when the query talks about the pre-market.
fn premarket_gaps(e: &mut Expr) {
    let swap = |m: &mut Metric| {
        if m.kind == Kind::Gap && m.offset == 0 {
            *m = Metric::new(Kind::PremarketChange);
        }
    };
    let operand = |o: &mut Operand| match o {
        Operand::Metric(m) | Operand::Scaled(_, m) => swap(m),
        Operand::Value(_) => {}
    };
    match e {
        Expr::And(parts) | Expr::Or(parts) => parts.iter_mut().for_each(premarket_gaps),
        Expr::Not(inner) => premarket_gaps(inner),
        Expr::Cmp { left, right, .. } => {
            operand(left);
            operand(right);
        }
        Expr::Between { left, .. } => operand(left),
        _ => {}
    }
}

fn universe_text(u: &Universe) -> String {
    let mut parts: Vec<String> = Vec::new();
    if u.asset_classes.is_empty() {
        parts.push("all asset classes".into());
    } else {
        parts.push(
            u.asset_classes
                .iter()
                .map(|c| c.to_lowercase())
                .collect::<Vec<_>>()
                .join(" + "),
        );
    }
    if u.us {
        parts.push("US venues".into());
    }
    if u.dex {
        parts.push("DEX venues".into());
    }
    if u.perpetual {
        parts.push("perpetuals (bars with a funding rate)".into());
    }
    if !u.venues.is_empty() {
        parts.push(format!("venues {}", u.venues.join(", ")));
    }
    if let Some((lo, hi)) = u.market_cap {
        let class = CAP_CLASSES
            .iter()
            .filter(|c| c.1 >= lo && c.2 <= hi)
            .map(|c| c.0)
            .collect::<Vec<_>>()
            .join("/");
        let range = if hi.is_finite() {
            format!(
                "{} to {}",
                value_text(lo, Unit::Money),
                value_text(hi, Unit::Money)
            )
        } else {
            format!("at least {}", value_text(lo, Unit::Money))
        };
        parts.push(format!("{class} caps (market cap {range})"));
    }
    parts.join(", ")
}

/// Compiles a parsed query.
pub fn compile_query(
    text: &str,
    query: &Query,
    options: &CompileOptions,
) -> Result<Plan, ScreenerError> {
    let timeframe = query
        .timeframe
        .clone()
        .unwrap_or_else(|| options.timeframe.clone());
    if timeframe_ms(&timeframe).is_none() {
        return Err(ScreenerError::at(
            format!("“{timeframe}” is not a timeframe like 15m, 4h or 1d"),
            0,
            0,
        ));
    }
    if timeframe_ms(&options.intraday_timeframe).is_none() {
        return Err(ScreenerError::at(
            format!(
                "“{}” is not an intraday timeframe",
                options.intraday_timeframe
            ),
            0,
            0,
        ));
    }
    for v in options
        .dex_venues
        .iter()
        .chain(&options.us_venues)
        .chain(&query.universe.venues)
    {
        if !is_slug(v) {
            return Err(ScreenerError::at(
                format!("“{v}” is not a venue slug"),
                0,
                0,
            ));
        }
    }
    let mut condition = query.condition.clone();
    let mut used = Vec::new();
    if let Some(c) = &condition {
        c.metrics(&mut used);
    }
    if used
        .iter()
        .any(|m| matches!(m.kind, Kind::PremarketVolume | Kind::PremarketChange))
    {
        if let Some(c) = condition.as_mut() {
            premarket_gaps(c);
        }
    }
    let mut g = Gen {
        timeframe: timeframe.clone(),
        options,
        series: BTreeMap::new(),
        g: Cols::default(),
        h: Cols::default(),
        m: Cols::default(),
        joins: BTreeMap::new(),
        ctes: BTreeMap::new(),
        tables: BTreeSet::from(["normalized_bars"]),
        params: Vec::new(),
        tf_param: String::new(),
        premarket: false,
        unbounded: false,
        definitions: BTreeSet::new(),
        late: false,
        late_cols: BTreeSet::new(),
        inline: false,
    };
    g.tf_param = g.param(Param::Text {
        name: "timeframe",
        value: timeframe.clone(),
    });
    // Conjuncts over the `g` stage alone filter before the `h` stage, so list lambdas (Wilder
    // sums, EMAs, log returns) only run on symbols that pass the cheap tests.
    let (mut early, mut outer) = match &condition {
        Some(c) => g.split_condition(c)?,
        None => (Vec::new(), Vec::new()),
    };
    // Every result shows the latest close, change, volume and dollar volume, then each metric
    // the filter read, then the sort key.
    let mut shown: Vec<Metric> = vec![
        Metric::new(Kind::Close),
        Metric::new(Kind::Change),
        Metric::new(Kind::Volume),
        Metric::new(Kind::DollarVolume),
    ];
    let mut cond_metrics = Vec::new();
    if let Some(c) = &condition {
        c.metrics(&mut cond_metrics);
    }
    for m in cond_metrics {
        if m.offset == 0 && !shown.contains(&m) {
            shown.push(m);
        }
    }
    let sort = query.sort.unwrap_or(super::Sort {
        metric: Metric::new(Kind::DollarVolume),
        descending: true,
    });
    if !shown.contains(&sort.metric) {
        shown.push(sort.metric);
    }
    let mut columns = Vec::new();
    for m in &shown {
        g.metric(*m)?;
        columns.push(Column {
            name: m.column(),
            label: m.label(),
            unit: m.kind.unit(),
        });
    }
    let u = &query.universe;
    let venue_list = |v: &[String]| v.iter().map(|s| quote(s)).collect::<Vec<_>>().join(", ");
    let mut filters = vec![format!("timeframe = {}", g.tf_param)];
    if !u.asset_classes.is_empty() {
        filters.push(format!(
            "asset_class IN ({})",
            u.asset_classes
                .iter()
                .map(|c| quote(c))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    if !u.venues.is_empty() {
        filters.push(format!("venue IN ({})", venue_list(&u.venues)));
    }
    if u.dex {
        filters.push(format!("venue IN ({})", venue_list(&options.dex_venues)));
    }
    if u.us {
        filters.push(format!(
            "(venue IN ({}) OR upper(symbol) LIKE '%.US')",
            venue_list(&options.us_venues)
        ));
    }
    if u.perpetual {
        g.g.add("has_funding".into(), "count(funding_rate) > 0".into());
        early.insert(0, "has_funding".into());
        g.m.add("has_funding".into(), "h.has_funding".into());
    }
    if let Some((lo, hi)) = u.market_cap {
        let cap = g.metric(Metric::new(Kind::MarketCap))?;
        outer.push(format!("{cap} >= {}", num(lo)));
        if hi.is_finite() {
            outer.push(format!("{cap} < {}", num(hi)));
        }
        if !columns.iter().any(|c| c.name == cap) {
            columns.push(Column {
                name: cap,
                label: "Market cap".into(),
                unit: Unit::Money,
            });
        }
    }
    let lists: String = g
        .series
        .iter()
        .map(|(s, depth)| {
            // The scalar aggregate is cheaper than a one-entry heap; the list keeps `x[1]` valid.
            if *depth == 1 {
                format!(",\n    [arg_max({}, ts_open)] AS {}", s.value(), s.name())
            } else {
                format!(
                    ",\n    arg_max({}, ts_open, {depth}) AS {}",
                    s.value(),
                    s.name()
                )
            }
        })
        .collect();
    let mut sql = format!(
        "WITH g AS (\n  SELECT symbol, venue, any_value(asset_class) AS asset_class, max(ts_open) AS ts_open, \
         count(*) AS n_bars{lists}{}\n  FROM normalized_bars\n  WHERE {}\n  GROUP BY symbol, venue\n)",
        g.g.render("    "),
        filters.join(" AND ")
    );
    for cte in g.ctes.values() {
        let _ = write!(sql, ",\n{cte}");
    }
    let _ = write!(
        sql,
        ",\nh AS (\n  SELECT *{}\n  FROM g{}\n)",
        g.h.render("    "),
        if early.is_empty() {
            String::new()
        } else {
            format!("\n  WHERE {}", early.join("\n    AND "))
        }
    );
    let joins: String = g.joins.values().map(|j| format!("\n  {j}")).collect();
    let _ = write!(
        sql,
        ",\nm AS (\n  SELECT h.symbol, h.venue, h.asset_class, epoch_ms(h.ts_open) AS ts_ms{}\n  FROM h{joins}\n)\n",
        g.m.render("    ")
    );
    let names: Vec<String> = columns.iter().map(|c| c.name.clone()).collect();
    let _ = write!(
        sql,
        "SELECT symbol, venue, asset_class, ts_ms, {}\nFROM m",
        names.join(", ")
    );
    if !outer.is_empty() {
        let _ = write!(sql, "\nWHERE {}", outer.join("\n  AND "));
    }
    let _ = write!(
        sql,
        "\nORDER BY {} {} NULLS LAST, symbol, venue",
        sort.metric.column(),
        if sort.descending { "DESC" } else { "ASC" }
    );
    if let Some(limit) = query.limit {
        let _ = write!(sql, "\nLIMIT {limit}");
    }
    let mut explain = vec![
        format!("Universe: {}.", universe_text(u)),
        format!(
            "Bars: {timeframe} from normalized_bars; each symbol and venue is judged on its latest bar."
        ),
    ];
    if let Some(c) = &condition {
        explain.push(format!("Filter: {}.", describe(c)));
    }
    explain.push(format!(
        "Order: {} {}{}.",
        sort.metric.label(),
        if sort.descending {
            "largest first"
        } else {
            "smallest first"
        },
        query
            .limit
            .map(|l| format!(", first {l}"))
            .unwrap_or_default()
    ));
    explain.extend(g.definitions.iter().cloned());
    let sessions = if g.premarket {
        let mut anchor_filters = vec!["timeframe = $1".to_owned()];
        if !u.asset_classes.is_empty() {
            anchor_filters.push(format!(
                "asset_class IN ({})",
                u.asset_classes
                    .iter()
                    .map(|c| quote(c))
                    .collect::<Vec<_>>()
                    .join(", ")
            ));
        }
        vec![SessionRef {
            id: PREMARKET,
            time_zone: "America/New_York",
            start: "04:00",
            end: "09:30",
            previous_close: "16:00",
            weekdays: vec![1, 2, 3, 4, 5],
            anchor_sql: format!(
                "SELECT epoch_ms(max(ts_open)) AS anchor_ms FROM normalized_bars WHERE {}",
                anchor_filters.join(" AND ")
            ),
            anchor_params: vec![Param::Text {
                name: "intraday_timeframe",
                value: options.intraday_timeframe.clone(),
            }],
        }]
    } else {
        Vec::new()
    };
    let lookback = (!g.unbounded).then(|| g.series.values().copied().max().unwrap_or(1));
    Ok(Plan {
        query: text.to_owned(),
        timeframe,
        universe: u.clone(),
        explain,
        sql,
        params: g.params,
        columns,
        tables: g.tables.into_iter().collect(),
        sessions,
        sort_column: sort.metric.column(),
        descending: sort.descending,
        limit: query.limit,
        lookback_bars: lookback,
    })
}
