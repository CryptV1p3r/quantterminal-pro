use super::ast::{Expr, Kind, Metric, Operand};
use super::lexer::CmpOp;
use super::*;

fn cmp(kind: Kind, period: u32, op: CmpOp, value: f64) -> Expr {
    Expr::Cmp {
        left: Operand::Metric(Metric::with_period(kind, period)),
        op,
        right: Operand::Value(value),
    }
}

fn parts(q: &str) -> Vec<Expr> {
    match parse(q).unwrap().condition {
        Some(Expr::And(p)) => p,
        Some(other) => vec![other],
        None => vec![],
    }
}

#[test]
fn the_crypto_example() {
    let q = parse("coins with volume spike > 3x 30-day average, RSI < 30, and positive funding")
        .unwrap();
    assert_eq!(
        q.universe.asset_classes.iter().copied().collect::<Vec<_>>(),
        vec!["CRYPTO"]
    );
    assert_eq!(
        parts("coins with volume spike > 3x 30-day average, RSI < 30, and positive funding"),
        vec![
            cmp(Kind::RelVolume, 30, CmpOp::Gt, 3.0),
            cmp(Kind::Rsi, 14, CmpOp::Lt, 30.0),
            cmp(Kind::Funding, 0, CmpOp::Gt, 0.0),
        ]
    );
}

#[test]
fn the_small_cap_example() {
    let text = "US small-caps gapping up > 2% with pre-market volume > 500k";
    let q = parse(text).unwrap();
    assert!(q.universe.us);
    assert_eq!(q.universe.market_cap, Some((300e6, 2e9)));
    assert_eq!(
        q.universe.asset_classes.iter().copied().collect::<Vec<_>>(),
        vec!["EQUITY"]
    );
    assert_eq!(
        parts(text),
        vec![
            cmp(Kind::Gap, 0, CmpOp::Gt, 2.0),
            cmp(Kind::PremarketVolume, 0, CmpOp::Gt, 500_000.0),
        ]
    );
    let plan = compile(text, &CompileOptions::default()).unwrap();
    // The gap becomes the pre-market move, and the host resolves the session.
    assert!(
        plan.columns
            .iter()
            .any(|c| c.name == "premarket_change_pct")
    );
    assert!(plan.columns.iter().any(|c| c.name == "market_cap"));
    assert_eq!(plan.sessions.len(), 1);
    assert_eq!(plan.sessions[0].time_zone, "America/New_York");
    assert!(
        plan.params
            .iter()
            .any(|p| matches!(p, Param::SessionStart { .. }))
    );
    assert!(plan.sql.contains("make_timestamp"));
    assert!(plan.tables.contains(&"fundamentals"));
}

#[test]
fn phrasings() {
    assert_eq!(
        parts("RSI(7) below 25"),
        vec![cmp(Kind::Rsi, 7, CmpOp::Lt, 25.0)]
    );
    assert_eq!(
        parts("14-day rsi is at least 70"),
        vec![cmp(Kind::Rsi, 14, CmpOp::Ge, 70.0)]
    );
    assert_eq!(
        parts("rsi14 >= 70"),
        vec![cmp(Kind::Rsi, 14, CmpOp::Ge, 70.0)]
    );
    assert_eq!(parts("oversold"), vec![cmp(Kind::Rsi, 14, CmpOp::Lt, 30.0)]);
    assert_eq!(
        parts("up more than 5% today"),
        vec![cmp(Kind::Change, 1, CmpOp::Gt, 5.0)]
    );
    assert_eq!(
        parts("down 3% over the last 5 days"),
        vec![cmp(Kind::Change, 5, CmpOp::Le, -3.0)]
    );
    assert_eq!(
        parts("5-day change > 10%"),
        vec![cmp(Kind::Change, 5, CmpOp::Gt, 10.0)]
    );
    assert_eq!(
        parts("gapping down more than 2%"),
        vec![cmp(Kind::Gap, 0, CmpOp::Lt, -2.0)]
    );
    assert_eq!(
        parts("funding rate > 0.01%"),
        vec![cmp(Kind::Funding, 0, CmpOp::Gt, 0.0001)]
    );
    assert_eq!(
        parts("market cap over $10B"),
        vec![cmp(Kind::MarketCap, 0, CmpOp::Gt, 1e10)]
    );
    assert_eq!(
        parts("volume > 1.5 million"),
        vec![cmp(Kind::Volume, 0, CmpOp::Gt, 1.5e6)]
    );
    assert_eq!(parts("30 > rsi"), vec![cmp(Kind::Rsi, 14, CmpOp::Lt, 30.0)]);
    assert_eq!(
        parts("p/e between 5 and 15"),
        vec![Expr::Between {
            left: Operand::Metric(Metric::new(Kind::Pe)),
            low: 5.0,
            high: 15.0,
        }]
    );
    assert_eq!(
        parts("price above the 200-day moving average"),
        vec![Expr::Cmp {
            left: Operand::Metric(Metric::new(Kind::Close)),
            op: CmpOp::Gt,
            right: Operand::Metric(Metric::with_period(Kind::Sma, 200)),
        }]
    );
    assert_eq!(
        parts("volume > 2x average volume"),
        vec![Expr::Cmp {
            left: Operand::Metric(Metric::new(Kind::Volume)),
            op: CmpOp::Gt,
            right: Operand::Scaled(2.0, Metric::with_period(Kind::AvgVolume, 30)),
        }]
    );
    assert_eq!(
        parts("ema 20 crossed above ema 50"),
        vec![Expr::Cross {
            left: Metric::with_period(Kind::Ema, 20),
            right: Operand::Metric(Metric::with_period(Kind::Ema, 50)),
            up: true,
        }]
    );
    assert_eq!(
        parts("new 52-week high"),
        vec![Expr::Cmp {
            left: Operand::Metric(Metric::new(Kind::High)),
            op: CmpOp::Ge,
            right: Operand::Metric(Metric::new(Kind::High52w)),
        }]
    );
    assert_eq!(
        parts("within 3% of the 52 week high"),
        vec![Expr::Within {
            left: Metric::new(Kind::Close),
            right: Metric::new(Kind::High52w),
            pct: 3.0,
        }]
    );
    assert_eq!(
        parts("price 5% above sma 50"),
        vec![Expr::Cmp {
            left: Operand::Metric(Metric::new(Kind::Close)),
            op: CmpOp::Ge,
            right: Operand::Scaled(1.05, Metric::with_period(Kind::Sma, 50)),
        }]
    );
    assert_eq!(
        parts("relative volume of at least 300%"),
        vec![cmp(Kind::RelVolume, 30, CmpOp::Ge, 3.0)]
    );
}

#[test]
fn boolean_structure_and_modifiers() {
    let q = parse("top 10 perps on hyperliquid by funding with (rsi < 30 or rsi > 70) and not oversold on the 4h chart").unwrap();
    assert_eq!(q.limit, Some(10));
    assert_eq!(q.timeframe.as_deref(), Some("4h"));
    assert!(q.universe.perpetual);
    assert_eq!(q.universe.venues, vec!["hyperliquid"]);
    let sort = q.sort.unwrap();
    assert_eq!(sort.metric.kind, Kind::Funding);
    assert!(sort.descending);
    let Some(Expr::And(p)) = q.condition else {
        panic!("expected a conjunction");
    };
    assert!(matches!(p[0], Expr::Or(ref o) if o.len() == 2));
    assert!(matches!(p[1], Expr::Not(_)));

    let q = parse("stocks or coins with rsi < 30").unwrap();
    assert_eq!(q.universe.asset_classes.len(), 2);
    let q = parse("forex, futures and options with change > 1%").unwrap();
    assert_eq!(q.universe.asset_classes.len(), 3);
    let q = parse("dex pairs with volume spike").unwrap();
    assert!(q.universe.dex);
    assert_eq!(
        parts("dex pairs with volume spike"),
        vec![cmp(Kind::RelVolume, 30, CmpOp::Ge, 2.0)]
    );
    let q = parse("top gainers").unwrap();
    assert_eq!(q.sort.unwrap().metric.kind, Kind::Change);
    let q = parse("large-cap coins sorted by rsi ascending").unwrap();
    assert_eq!(q.universe.market_cap, Some((10e9, 200e9)));
    assert_eq!(
        q.universe.asset_classes.iter().copied().collect::<Vec<_>>(),
        vec!["CRYPTO"]
    );
    assert!(!q.sort.unwrap().descending);
    assert_eq!(
        parse("weekly change > 10%").unwrap().timeframe.as_deref(),
        Some("1w")
    );
}

#[test]
fn errors_point_at_the_text() {
    let e = parse("coins with frobnicate > 3").unwrap_err();
    assert_eq!((e.start, e.end), (11, 21));
    assert!(e.message.contains("frobnicate"));
    let e = parse("rsi <").unwrap_err();
    assert_eq!(e.start, 5);
    let e = parse("price > 5%").unwrap_err();
    assert!(e.message.contains("percentage"));
    assert!(parse("(rsi < 30").is_err());
    assert!(parse("rsi < 30 or coins").is_err());
    let e = parse("rsi < 30 or stocks with rsi > 70").unwrap_err();
    assert!(e.message.contains("“or”"));
    assert!(parse("not (forex with rsi < 30 or rsi > 70)").is_err());
    assert!(parse("").is_err());
    assert!(compile("market cap crossed above 1b", &CompileOptions::default()).is_err());
    assert!(
        compile(
            "volatility > 50",
            &CompileOptions {
                timeframe: "1h".into(),
                ..CompileOptions::default()
            }
        )
        .is_err()
    );
}

#[test]
fn sql_shape() {
    let plan = compile(
        "coins with volume spike > 3x 30-day average, RSI < 30, and positive funding",
        &CompileOptions::default(),
    )
    .unwrap();
    assert_eq!(plan.timeframe, "1d");
    assert!(plan.sql.contains("asset_class IN ('CRYPTO')"));
    // Volume spike and funding only need the `g` stage's lists, so they filter before the RSI's
    // list lambda runs; the RSI test stays on the `m` column.
    let (before_h, after_h) = plan.sql.split_once("\nm AS (").unwrap();
    assert!(before_h.contains(
        "  WHERE ((vo[1] / NULLIF(CASE WHEN n_bars >= 31 THEN list_avg(vo[2:31]) END, 0)) > 3.0)\n    \
         AND ((nullif(fr[1], 'NaN'::DOUBLE)) > 0)\n)"
    ));
    assert!(after_h.contains("\nWHERE (rsi_14 < 30.0)\nORDER BY"));
    // One-bar series use the scalar aggregate.
    assert!(
        plan.sql
            .contains("[arg_max(coalesce(funding_rate, 'NaN'::DOUBLE), ts_open)] AS fr")
    );
    assert!(plan.sql.contains("arg_max(volume, ts_open, 31) AS vo"));
    // A disjunction with a list-lambda branch is filtered after the `h` stage as a whole, and a
    // query of cheap tests has no outer filter.
    let either = compile(
        "coins with rsi < 30 or change > 5%",
        &CompileOptions::default(),
    )
    .unwrap();
    assert!(either.sql.contains("  FROM g\n),"));
    assert!(
        either
            .sql
            .contains("\nWHERE ((rsi_14 < 30.0) OR (change_pct > 5.0))\n")
    );
    let cheap = compile(
        "perpetuals with change > 5% and price > 1",
        &CompileOptions::default(),
    )
    .unwrap();
    assert!(cheap.sql.contains("  WHERE has_funding\n    AND "));
    assert!(!cheap.sql.contains("\nFROM m\nWHERE"));
    assert_eq!(
        plan.params[0],
        Param::Text {
            name: "timeframe",
            value: "1d".into()
        }
    );
    // RSI(14) needs history until 13/14^k < e^-30: 405 bars plus the seed.
    assert_eq!(plan.lookback_bars, Some(405 + 14 + 1));
    let names: Vec<_> = plan.columns.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(
        names,
        vec![
            "close",
            "change_pct",
            "volume",
            "dollar_volume",
            "rel_volume_30",
            "rsi_14",
            "funding_rate"
        ]
    );
    assert!(
        plan.explain
            .iter()
            .any(|l| l.contains("Rel. volume (30) > 3×"))
    );
    let ath = compile("new all time high", &CompileOptions::default()).unwrap();
    assert_eq!(ath.lookback_bars, None);
    assert!(!ath.sql.contains("latest AS"));
    assert_eq!(timeframe_ms("4h"), Some(14_400_000));
    assert_eq!(timeframe_ms("0m"), None);
}

#[test]
fn universe_words_around_an_or_scope_the_whole_query() {
    let q = parse("forex with atr 14 > 0.01 or rsi > 70 on the 4h chart").unwrap();
    assert_eq!(
        q.universe.asset_classes.iter().copied().collect::<Vec<_>>(),
        vec!["FX"]
    );
    assert_eq!(q.timeframe.as_deref(), Some("4h"));
    let Some(Expr::Or(alternatives)) = q.condition else {
        panic!("expected one disjunction, got {:?}", q.condition);
    };
    assert_eq!(alternatives.len(), 2);
    assert_eq!(alternatives[1], cmp(Kind::Rsi, 14, CmpOp::Gt, 70.0));
    // The same query with the alternatives in parentheses compiles to the same SQL.
    let options = CompileOptions::default();
    assert_eq!(
        compile(
            "forex with atr 14 > 0.01 or rsi > 70 on the 4h chart",
            &options
        )
        .unwrap()
        .sql,
        compile(
            "forex with (atr 14 > 0.01 or rsi > 70) on the 4h chart",
            &options
        )
        .unwrap()
        .sql
    );
}
