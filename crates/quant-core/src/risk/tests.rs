use super::*;

fn series(name: &str, start: i64, closes: &[f64]) -> PriceSeries {
    PriceSeries {
        name: name.into(),
        ts: (0..closes.len() as i64)
            .map(|i| (start + i) * 86_400_000)
            .collect(),
        close: closes.to_vec(),
    }
}

fn walk(seed: u64, n: usize, vol: f64, link: Option<&[f64]>) -> Vec<f64> {
    let mut rng = crate::rng::Xoshiro256::new(seed);
    let mut p = 100.0;
    let mut out = vec![p];
    for t in 1..n {
        let own = (rng.unit() - 0.5) * vol;
        let common = link.map_or(0.0, |l| l[t] / l[t - 1] - 1.0);
        p *= 1.0 + own + common;
        out.push(p);
    }
    out
}

fn input() -> RiskInput {
    let spy = walk(1, 300, 0.02, None);
    let btc = walk(2, 300, 0.06, None);
    let coin = walk(3, 300, 0.03, Some(&btc));
    let qqq = walk(4, 300, 0.01, Some(&spy));
    RiskInput {
        holdings: vec![
            Holding {
                symbol: "BTCUSDT".into(),
                asset_class: "CRYPTO".into(),
                quantity: 2.0,
                price: None,
                duration: None,
                convexity: None,
            },
            Holding {
                symbol: "COIN".into(),
                asset_class: "EQUITY".into(),
                quantity: 10.0,
                price: None,
                duration: None,
                convexity: None,
            },
            Holding {
                symbol: "TLT".into(),
                asset_class: "BOND".into(),
                quantity: -5.0,
                price: Some(90.0),
                duration: Some(16.5),
                convexity: Some(3.6),
            },
        ],
        prices: vec![
            series("BTCUSDT", 0, &btc),
            series("COIN", 0, &coin),
            // TLT starts 10 days later: the holdings align on the shared dates.
            series("TLT", 10, &walk(5, 290, 0.012, None)),
        ],
        factors: vec![
            series("SPY", 0, &spy),
            series("QQQ", 0, &qqq),
            series("BTC", 0, &btc),
        ],
    }
}

#[test]
fn report_is_consistent() {
    let r = analyze(&input(), &RiskConfig::default()).unwrap();
    assert_eq!(r.observations, 289);
    assert_eq!(r.ts[0], 10 * 86_400_000);
    for v in &r.var {
        let sum: f64 = v.components.iter().map(|c| c.component).sum();
        let z = crate::stats::norm_ppf(v.confidence);
        let share: f64 = v.components.iter().map(|c| c.share).sum();
        assert!((share - 1.0).abs() < 1e-12);
        assert!(sum > 0.0 && v.parametric_es > v.parametric_var);
        assert!(v.historical_es >= v.historical_var);
        assert!(v.monte_carlo_es >= v.monte_carlo_var);
        // Monte Carlo agrees with the parametric figure to sampling error.
        assert!(
            (v.monte_carlo_var / v.parametric_var - 1.0).abs() < 0.05,
            "{v:?}"
        );
        assert!(z > 1.6);
    }
    let f = r.factors.as_ref().unwrap();
    assert_eq!(f.factors, ["SPY", "QQQ", "BTC"]);
    assert_eq!(f.orthogonal_labels, ["SPY", "QQQ ex SPY", "BTC ex SPY+QQQ"]);
    let total: f64 = f.variance_share.iter().sum::<f64>() + f.idiosyncratic_share;
    assert!((total - 1.0).abs() < 1e-12);
    assert!(f.variance_share.iter().all(|s| *s >= 0.0));
    // BTCUSDT is BTC: its BTC beta is 1 and it is fully explained.
    assert!((f.holdings[0].betas[2] - 1.0).abs() < 1e-12);
    assert!(f.holdings[0].r_squared > 1.0 - 1e-12);
    let c = r.correlation.as_ref().unwrap();
    assert_eq!(c.order.len(), 3);
    assert_eq!(c.snapshots.len(), 12);
    assert_eq!(c.snapshots.last().unwrap().0, *r.ts.last().unwrap());
    let d = &r.drawdown;
    let sum: f64 = d.contributions.iter().sum();
    assert!((sum - d.drawdown).abs() < 1e-9 * d.drawdown.abs().max(1.0));
    assert!(d.peak_ts <= d.trough_ts);
}

#[test]
fn stress_scenarios_map_holdings() {
    let r = analyze(&input(), &RiskConfig::default()).unwrap();
    let ids: Vec<&str> = r.stress.iter().map(|s| s.scenario.id.as_str()).collect();
    assert_eq!(
        ids,
        [
            "gfc_2008",
            "covid_2020",
            "rates_up_100bp",
            "crypto_winter_60"
        ]
    );
    let covid = &r.stress[1];
    assert_eq!(covid.holdings[0].method, "direct");
    assert!((covid.holdings[0].price_return + 0.424_140_550_736_520_35).abs() < 1e-15);
    assert_eq!(covid.holdings[1].method, "factor");
    // TLT gains on the 80 bp fall in yields (it is short, so the position loses).
    let dy = -0.008;
    let want = -16.5 * dy + 0.5 * 3.6 * dy * dy;
    assert!((covid.holdings[2].rates_return - want).abs() < 1e-15);
    assert!(covid.holdings[2].pnl < 0.0 || covid.holdings[2].price_return.abs() > want);
    let rates = &r.stress[2];
    assert!(
        rates
            .factor_shocks
            .iter()
            .all(|f| f.shock == 0.0 && f.implied)
    );
    assert!((rates.holdings[2].pnl - (-5.0 * 90.0) * (-0.165 + 0.5 * 3.6 * 1e-4)).abs() < 1e-9);
    let winter = &r.stress[3];
    let spy = winter
        .factor_shocks
        .iter()
        .find(|f| f.name == "SPY")
        .unwrap();
    assert!(spy.implied);
    assert!((winter.holdings[0].price_return + 0.6).abs() < 1e-15);
    let sum: f64 = winter.holdings.iter().map(|h| h.pnl).sum();
    assert!((sum - winter.pnl).abs() < 1e-9);
    assert_eq!(winter.coverage, 1.0);
}

#[test]
fn conditional_shocks_follow_the_covariance() {
    let m = FactorReport {
        factors: vec!["SPY".into(), "QQQ".into()],
        orthogonal_labels: vec![],
        missing: vec![],
        observations: 0,
        gamma: vec![vec![], vec![1.2]],
        covariance: vec![vec![1e-4, 1.2e-4], vec![1.2e-4, 2e-4]],
        holdings: vec![],
        portfolio: Loadings {
            name: "portfolio".into(),
            betas: vec![],
            orthogonal: vec![],
            alpha: 0.0,
            r_squared: 0.0,
        },
        variance_share: vec![],
        idiosyncratic_share: 0.0,
    };
    let s = Scenario {
        id: "x".into(),
        name: "x".into(),
        kind: "custom".into(),
        start: None,
        end: None,
        shocks: [("SPY".to_owned(), -0.1)].into(),
        rates_bp: None,
        description: String::new(),
        source: String::new(),
    };
    let f = stress::factor_shocks(&s, Some(&m));
    assert!((f[1].shock + 0.12).abs() < 1e-15 && f[1].implied);
    assert!(stress::is_factor("BTC-USD", "BTC") && stress::is_factor("btcusdt", "BTC"));
    assert!(!stress::is_factor("BTCDOM", "BTC"));
}

#[test]
fn rejects_bad_input() {
    let mut i = input();
    i.prices[0].close[5] = f64::NAN;
    assert!(analyze(&i, &RiskConfig::default()).is_err());
    let i = input();
    let c = RiskConfig {
        lookback: 10,
        ..RiskConfig::default()
    };
    assert!(
        analyze(&i, &c)
            .unwrap_err()
            .to_string()
            .contains("at least 30")
    );
}
