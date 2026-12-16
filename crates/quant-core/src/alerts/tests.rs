use super::*;

fn c(text: &str) -> AlertRule {
    compile(text, "1h").unwrap_or_else(|e| panic!("{text}: {e}"))
}

fn num(x: f64) -> Operand {
    Operand::Number(x)
}

fn s(series: Series) -> Operand {
    Operand::Series(series)
}

#[test]
fn the_example_rule() {
    let r =
        c("alert me if BTC reclaims 68k with volume > 2x 20-bar average and funding is positive");
    assert_eq!(r.symbol.as_deref(), Some("BTC"));
    assert_eq!(
        r.expr,
        Expr::And {
            args: vec![
                Expr::Cross {
                    left: s(Series::Close),
                    above: true,
                    right: num(68_000.0)
                },
                Expr::Compare {
                    left: s(Series::Volume),
                    cmp: Cmp::Gt,
                    right: Operand::Scaled {
                        factor: 2.0,
                        series: Series::AvgVolume { period: 20 }
                    }
                },
                Expr::Compare {
                    left: s(Series::Funding),
                    cmp: Cmp::Gt,
                    right: num(0.0)
                },
            ]
        }
    );
    assert_eq!(
        r.explain,
        "close crosses above 68000 AND volume > 2 × mean volume of the 20 prior bars AND funding rate > 0"
    );
    assert!(r.needs_derivatives);
    assert_eq!(r.warm_up, 20);
}

#[test]
fn precedence_and_sequences() {
    let r = c(
        "when ETHUSDT on the 4h chart loses 3,000 then reclaims 3,000 within 6 bars and RSI(14) < 40 or makes a new 50-bar low",
    );
    assert_eq!(r.symbol.as_deref(), Some("ETHUSDT"));
    assert_eq!(r.timeframe.as_deref(), Some("4h"));
    let Expr::Or { args } = &r.expr else {
        panic!("{:?}", r.expr)
    };
    let Expr::And { args: inner } = &args[0] else {
        panic!()
    };
    assert!(matches!(&inner[0], Expr::Sequence { steps, within: 6 } if steps.len() == 2));
    assert_eq!(
        inner[1],
        Expr::Compare {
            left: s(Series::Rsi { period: 14 }),
            cmp: Cmp::Lt,
            right: num(40.0)
        }
    );
    assert_eq!(
        args[1],
        Expr::Compare {
            left: s(Series::Close),
            cmp: Cmp::Lt,
            right: s(Series::PriorLow { period: 50 })
        }
    );
    // "within 12 hours" on a 4h chart is 3 bars.
    let r = c("SOL on 4h drops below 150 then crosses above 160 within 12 hours");
    assert!(matches!(r.expr, Expr::Sequence { within: 3, .. }));
    // A colon after the header and a comma before "then" read naturally.
    let r = c(
        "ETH on the 4h: RSI(14) crosses below 30, then close crosses above EMA(20) within 6 bars, and not volume < 1.5x average",
    );
    assert_eq!(
        (r.symbol.as_deref(), r.timeframe.as_deref()),
        (Some("ETH"), Some("4h"))
    );
    let Expr::And { args } = &r.expr else {
        panic!("{:?}", r.expr)
    };
    assert!(matches!(&args[0], Expr::Sequence { steps, within: 6 } if steps.len() == 2));
    assert!(matches!(&args[1], Expr::Not { .. }));
    let r = c("BTC: close > 70k, and then close < 69k");
    assert_eq!(r.symbol.as_deref(), Some("BTC"));
    assert!(matches!(r.expr, Expr::Sequence { within: 20, .. }));
}

#[test]
fn phrasings() {
    let cases: &[(&str, &str)] = &[
        ("notify me when price is above 70k", "close > 70000"),
        ("BTC > $68,500", "close > 68500"),
        (
            "ema 20 crosses above ema 50",
            "EMA(20) crosses above EMA(50)",
        ),
        ("close below the 200 sma", "close < SMA(200)"),
        ("RSI crosses below 30", "RSI(14) crosses below 30"),
        ("funding < -0.01%", "funding rate < -0.0001"),
        ("funding turns negative", "funding rate crosses below 0"),
        ("BTC rises 5% in 4 bars", "close change over 4 bars ≥ 0.05"),
        ("price drops 3%", "close change over 1 bars ≤ -0.03"),
        (
            "open interest rises 10% within 24 bars",
            "open interest change over 24 bars ≥ 0.1",
        ),
        ("relative volume > 3", "relative volume (20) > 3"),
        (
            "volume spikes 3x",
            "volume > 3 × mean volume of the 20 prior bars",
        ),
        (
            "volume > 2x average volume of the last 50 bars",
            "volume > 2 × mean volume of the 50 prior bars",
        ),
        (
            "makes a new high",
            "close > highest high of the 20 prior bars",
        ),
        ("funding is not positive", "NOT funding rate > 0"),
        (
            "not (rsi > 70 or rsi < 30)",
            "NOT (RSI(14) > 70 OR RSI(14) < 30)",
        ),
        (
            "ATR(14) > 500 and close above the 50 ema",
            "ATR(14) > 500 AND close > EMA(50)",
        ),
        (
            "price breaks out above 72k followed by rsi > 70",
            "SEQUENCE(close crosses above 72000 → RSI(14) > 70; within 20 bars)",
        ),
    ];
    for (text, want) in cases {
        assert_eq!(c(text).explain, *want, "{text}");
    }
}

#[test]
fn errors_point_at_the_text() {
    let e = compile("BTC reclaims", "1h").unwrap_err();
    assert!(e.message.starts_with("expected a level"), "{e}");
    let e = compile("BTC is above 5%", "1h").unwrap_err();
    assert_eq!((e.start, e.end), (13, 15));
    let e = compile("rsi > 70 within 5 bars", "1h").unwrap_err();
    assert!(e.message.contains("applies to a sequence"));
    let e = compile("BTC crosses 70k", "1h").unwrap_err();
    assert!(e.message.contains("above"));
    let e = compile("BTC reclaims 68k banana", "1h").unwrap_err();
    assert_eq!(e.start, 17);
    assert!(compile("", "1h").is_err());
}

fn bars(close: &[f64], volume: &[f64], funding: Option<&[f64]>) -> Evaluation {
    let ts: Vec<i64> = (0..close.len() as i64).map(|t| t * 3_600_000).collect();
    let rule = c("BTC reclaims 100 with volume > 2x 3-bar average and funding is positive");
    let b = AlertBars {
        ts: &ts,
        open: close,
        high: close,
        low: close,
        close,
        volume,
        funding,
        open_interest: None,
    };
    evaluate(&rule, &b, Trigger::Edge).unwrap()
}

#[test]
fn evaluates_the_example_in_three_valued_logic() {
    let close = [101.0, 99.0, 98.0, 99.0, 100.5, 99.0, 101.0];
    let volume = [10.0, 10.0, 10.0, 10.0, 30.0, 10.0, 15.0];
    let funding = [0.0001, 0.0001, 0.0001, 0.0001, 0.0001, f64::NAN, 0.0002];
    let e = bars(&close, &volume, Some(&funding));
    // Bar 4: crosses 100, volume 30 > 2 × 10, funding positive.
    assert_eq!(e.fired, [4]);
    // Bars 0..3 lack a 3-bar average or the cross is false: false beats unknown.
    assert_eq!(e.values, [-1, 0, 0, 0, 1, 0, 0]);
    let last = e.last.unwrap();
    assert_eq!(last.op, "and");
    assert_eq!(last.children[0].value, Some(true));
    assert_eq!(last.children[1].value, Some(false));
    // Without funding the rule is unknown where everything else holds, and never fires.
    let e = bars(&close, &volume, None);
    assert_eq!(e.values[4], -1);
    assert!(e.fired.is_empty());
    assert_eq!(e.missing, ["funding rate"]);
}

#[test]
fn edge_and_every_bar_triggers() {
    let rule = c("price > 10");
    let close = [9.0, 11.0, 12.0, 9.0, 13.0];
    let ts = [0, 1, 2, 3, 4];
    let b = AlertBars {
        ts: &ts,
        open: &close,
        high: &close,
        low: &close,
        close: &close,
        volume: &close,
        funding: None,
        open_interest: None,
    };
    assert_eq!(evaluate(&rule, &b, Trigger::Edge).unwrap().fired, [1, 4]);
    let every = evaluate(&rule, &b, Trigger::EveryBar).unwrap();
    assert_eq!(every.fired, [1, 2, 4]);
    assert!(every.fires_now);
}

#[test]
fn ast_round_trips_as_json() {
    let r = c("BTC loses 60k then reclaims 60k within 12 bars and not funding < 0");
    let json = serde_json::to_string(&r).unwrap();
    assert!(json.contains(r#"{"op":"sequence","steps":[{"op":"cross""#));
    let back: AlertRule = serde_json::from_str(&json).unwrap();
    assert_eq!(back, r);
}
