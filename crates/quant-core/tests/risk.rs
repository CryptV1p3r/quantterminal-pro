//! The risk report against the NumPy/SciPy reference in `fixtures/risk/risk.json`
//! (`scripts/reference/risk_fixtures.py`).

use std::path::PathBuf;

use quant_core::risk::{RiskConfig, RiskInput, analyze};
use serde_json::Value;

fn fixture() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/risk/risk.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn close(a: f64, b: &Value, tol: f64, what: &str) {
    let b = b
        .as_f64()
        .unwrap_or_else(|| panic!("{what}: expected a number, got {b}"));
    let scale = a.abs().max(b.abs()).max(1e-12);
    assert!((a - b).abs() <= tol * scale, "{what}: {a} vs {b}");
}

fn close_all(a: &[f64], b: &Value, tol: f64, what: &str) {
    let b = b.as_array().unwrap();
    assert_eq!(a.len(), b.len(), "{what}: lengths");
    for (i, (x, y)) in a.iter().zip(b).enumerate() {
        if y.is_null() {
            assert!(x.is_nan(), "{what}[{i}]: {x} vs null");
        } else {
            close(*x, y, tol, &format!("{what}[{i}]"));
        }
    }
}

#[test]
fn matches_the_reference() {
    let f = fixture();
    let input: RiskInput = serde_json::from_value(f["input"].clone()).unwrap();
    let config: RiskConfig = serde_json::from_value(f["config"].clone()).unwrap();
    let e = &f["expected"];
    let r = analyze(&input, &config).unwrap();

    assert_eq!(r.observations as u64, e["observations"].as_u64().unwrap());
    assert_eq!(r.ts[0], e["ts_first"].as_i64().unwrap());
    assert_eq!(*r.ts.last().unwrap(), e["ts_last"].as_i64().unwrap());
    close(r.value, &e["value"], 1e-12, "value");
    close(r.gross, &e["gross"], 1e-12, "gross");
    close(r.volatility, &e["volatility"], 1e-10, "volatility");

    for (v, ev) in r.var.iter().zip(e["var"].as_array().unwrap()) {
        let a = v.confidence;
        close(
            v.parametric_var,
            &ev["parametric_var"],
            1e-10,
            &format!("parametric VaR {a}"),
        );
        close(
            v.parametric_es,
            &ev["parametric_es"],
            1e-10,
            &format!("parametric ES {a}"),
        );
        close(
            v.historical_var,
            &ev["historical_var"],
            1e-10,
            &format!("historical VaR {a}"),
        );
        close(
            v.historical_es,
            &ev["historical_es"],
            1e-10,
            &format!("historical ES {a}"),
        );
        close(
            v.monte_carlo_var,
            &ev["monte_carlo_var"],
            1e-9,
            &format!("MC VaR {a}"),
        );
        close(
            v.monte_carlo_es,
            &ev["monte_carlo_es"],
            1e-9,
            &format!("MC ES {a}"),
        );
        let comps: Vec<f64> = v.components.iter().map(|c| c.component).collect();
        close_all(&comps, &ev["components"], 1e-10, "components");
        let shares: Vec<f64> = v.components.iter().map(|c| c.share).collect();
        close_all(&shares, &ev["shares"], 1e-10, "shares");
    }

    let fr = r.factors.as_ref().unwrap();
    let ef = &e["factors"];
    assert_eq!(fr.observations as u64, ef["observations"].as_u64().unwrap());
    for (j, g) in fr.gamma.iter().enumerate() {
        close_all(g, &ef["gamma"][j], 1e-9, "gamma");
    }
    for (l, el) in fr.holdings.iter().zip(ef["holdings"].as_array().unwrap()) {
        close_all(&l.betas, &el["betas"], 1e-9, &format!("{} betas", l.name));
        close_all(
            &l.orthogonal,
            &el["orthogonal"],
            1e-9,
            &format!("{} loadings", l.name),
        );
        close(l.alpha, &el["alpha"], 1e-6, &format!("{} alpha", l.name));
        close(
            l.r_squared,
            &el["r_squared"],
            1e-9,
            &format!("{} R²", l.name),
        );
    }
    close_all(
        &fr.portfolio.betas,
        &ef["portfolio"]["betas"],
        1e-9,
        "portfolio betas",
    );
    close_all(
        &fr.portfolio.orthogonal,
        &ef["portfolio"]["orthogonal"],
        1e-9,
        "portfolio loadings",
    );
    close_all(
        &fr.variance_share,
        &ef["variance_share"],
        1e-9,
        "variance shares",
    );

    let c = r.correlation.as_ref().unwrap();
    let ec = &e["correlation"];
    for (row, er) in c.matrix.iter().zip(ec["matrix"].as_array().unwrap()) {
        close_all(row, er, 1e-12, "correlation");
    }
    for (m, em) in c.linkage.iter().zip(ec["linkage"].as_array().unwrap()) {
        assert_eq!(
            (m.a as u64, m.b as u64),
            (em[0].as_u64().unwrap(), em[1].as_u64().unwrap())
        );
        close(m.distance, &em[2], 1e-12, "linkage distance");
        assert_eq!(m.size as u64, em[3].as_u64().unwrap());
    }
    let order: Vec<u64> = ec["order"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_u64().unwrap())
        .collect();
    assert_eq!(c.order.iter().map(|v| *v as u64).collect::<Vec<_>>(), order);
    let clusters: Vec<u64> = ec["clusters"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_u64().unwrap())
        .collect();
    assert_eq!(
        c.clusters.iter().map(|v| *v as u64).collect::<Vec<_>>(),
        clusters
    );
    close_all(
        &c.rolling_mean,
        &ec["rolling_mean"],
        1e-10,
        "rolling mean correlation",
    );
    let snaps = ec["snapshots"].as_array().unwrap();
    assert_eq!(c.snapshots.len(), snaps.len());
    for ((t, m), es) in c.snapshots.iter().zip(snaps) {
        assert_eq!(*t, es[0].as_i64().unwrap());
        for (row, er) in m.iter().zip(es[1].as_array().unwrap()) {
            close_all(row, er, 1e-10, "snapshot");
        }
    }

    let d = &r.drawdown;
    let ed = &e["drawdown"];
    assert_eq!(d.peak_ts, ed["peak_ts"].as_i64().unwrap());
    assert_eq!(d.trough_ts, ed["trough_ts"].as_i64().unwrap());
    close(d.drawdown, &ed["drawdown"], 1e-10, "drawdown");
    close_all(
        &d.contributions,
        &ed["contributions"],
        1e-10,
        "drawdown contributions",
    );

    for (s, es) in r.stress.iter().zip(e["stress"].as_array().unwrap()) {
        let id = s.scenario.id.as_str();
        assert_eq!(id, es["id"].as_str().unwrap());
        let shocks: Vec<f64> = s.factor_shocks.iter().take(3).map(|f| f.shock).collect();
        close_all(
            &shocks,
            &es["factor_shocks"],
            1e-9,
            &format!("{id} factor shocks"),
        );
        for (h, eh) in s.holdings.iter().zip(es["holdings"].as_array().unwrap()) {
            assert_eq!(
                h.method,
                eh["method"].as_str().unwrap(),
                "{id} {}",
                h.symbol
            );
            close(
                h.price_return,
                &eh["price_return"],
                1e-9,
                &format!("{id} {} return", h.symbol),
            );
            close(
                h.rates_return + 1.0,
                &(eh["rates_return"].as_f64().unwrap() + 1.0).into(),
                1e-12,
                "rates",
            );
            close(h.pnl, &eh["pnl"], 1e-8, &format!("{id} {} pnl", h.symbol));
        }
        close(s.pnl, &es["pnl"], 1e-8, &format!("{id} pnl"));
    }
}
