//! Trade aggressor classification for feeds that do not report the aggressor.
//!
//! Lee and Ready (1991), "Inferring Trade Direction from Intraday Data": a trade above the
//! prevailing quote midpoint is buyer-initiated and one below it seller-initiated; a trade at
//! the midpoint, or without a valid prevailing quote, is classified by the tick test: a price
//! above the last different price is a buy (up-tick or zero-up-tick), below it a sell. A trade
//! that neither rule can sign (the first trades of a series at one price, with no quote) is `0`.

use super::{Result, check_lengths, invalid};

/// Which rule signed a trade.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Rule {
    /// Price against the prevailing quote midpoint.
    Quote,
    /// Price against the last different price.
    Tick,
    /// Not classifiable.
    None,
}

/// Signs each trade: `+1` buy, `-1` sell, `0` unknown, with the rule that decided.
///
/// `bid` and `ask` are the quotes prevailing just before each trade; pass empty slices when no
/// quotes exist (tick test only). A quote is used when both sides are finite and `bid <= ask`.
pub fn classify_trades(price: &[f64], bid: &[f64], ask: &[f64]) -> Result<(Vec<i8>, Vec<Rule>)> {
    if !(bid.is_empty() && ask.is_empty()) {
        check_lengths(price.len(), &[("bid", bid.len()), ("ask", ask.len())])?;
    }
    if let Some(i) = price.iter().position(|p| !p.is_finite()) {
        return Err(invalid(format!("price[{i}] is not finite")));
    }
    let mut sides = Vec::with_capacity(price.len());
    let mut rules = Vec::with_capacity(price.len());
    // Sign of the last price change, carried through zero ticks.
    let mut last_change: i8 = 0;
    for i in 0..price.len() {
        if i > 0 {
            let d = price[i] - price[i - 1];
            if d > 0.0 {
                last_change = 1;
            } else if d < 0.0 {
                last_change = -1;
            }
        }
        let quote = if bid.is_empty() {
            None
        } else {
            let (b, a) = (bid[i], ask[i]);
            (b.is_finite() && a.is_finite() && b <= a).then_some(0.5 * (b + a))
        };
        let (side, rule) = match quote {
            Some(mid) if price[i] > mid => (1, Rule::Quote),
            Some(mid) if price[i] < mid => (-1, Rule::Quote),
            _ if last_change != 0 => (last_change, Rule::Tick),
            _ => (0, Rule::None),
        };
        sides.push(side);
        rules.push(rule);
    }
    Ok((sides, rules))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quote_rule_then_tick_test() {
        let price = [100.0, 100.5, 100.5, 100.25, 100.25, 100.0];
        let bid = [99.5, 100.0, 100.0, 100.0, f64::NAN, 99.75];
        let ask = [100.5, 101.0, 101.0, 100.5, f64::NAN, 100.25];
        let (sides, rules) = classify_trades(&price, &bid, &ask).unwrap();
        // 100 = mid(99.5, 100.5): no change yet -> unknown. 100.5 = mid(100, 101) -> up-tick buy.
        // 100.5 at mid again -> zero-up-tick buy. 100.25 = mid -> down-tick sell.
        // No quote -> zero-down-tick sell. 100 = mid -> down-tick sell.
        assert_eq!(sides, vec![0, 1, 1, -1, -1, -1]);
        assert_eq!(rules[0], Rule::None);
        assert!(rules[1..].iter().all(|r| *r == Rule::Tick));
        let (sides, rules) =
            classify_trades(&[100.4, 99.6], &[99.5, 99.5], &[100.5, 100.5]).unwrap();
        assert_eq!(sides, vec![1, -1]);
        assert_eq!(rules, vec![Rule::Quote, Rule::Quote]);
    }

    #[test]
    fn tick_test_without_quotes_and_crossed_quotes() {
        let (sides, _) = classify_trades(&[10.0, 10.0, 11.0, 11.0, 10.5], &[], &[]).unwrap();
        assert_eq!(sides, vec![0, 0, 1, 1, -1]);
        // A crossed quote (bid > ask) is ignored.
        let (sides, rules) = classify_trades(&[10.0, 10.2], &[10.5, 10.5], &[10.0, 10.0]).unwrap();
        assert_eq!(sides, vec![0, 1]);
        assert_eq!(rules, vec![Rule::None, Rule::Tick]);
        assert!(classify_trades(&[1.0], &[1.0, 2.0], &[1.0]).is_err());
        assert!(classify_trades(&[f64::NAN], &[], &[]).is_err());
    }
}
