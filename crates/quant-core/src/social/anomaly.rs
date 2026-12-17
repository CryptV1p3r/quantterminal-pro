//! Spam and pump-and-dump screening of a call before it reaches the feed.
//!
//! Each finding has a weight `w` in `(0, 1)`; the score combines them as independent
//! evidence, `1 − Π(1 − w)`, so one strong finding or several weak ones raise it and the
//! verdict says which ones did. Findings:
//!
//! | Code | When | Weight |
//! | --- | --- | --- |
//! | `SHILL_LANGUAGE` | hype phrases ("guaranteed", "100x", "to the moon", 🚀, ...): one / two or more | 0.15 / 0.35 |
//! | `SHOUTING` | over 60 % of at least 12 letters upper case | 0.15 |
//! | `EXCESSIVE_PUNCTUATION` | 3+ `!` or 4+ emoji | 0.10 |
//! | `PROMOTION` | links, chat invites, "DM me", referral or promo codes | 0.45 |
//! | `DUPLICATE` | word 3-shingle Jaccard similarity to a recent post ≥ 0.6 / ≥ 0.8 | 0.25 / 0.50 |
//! | `FLOODING` | 5+ / 10+ posts in the last hour, or 50+ in a day | 0.20 / 0.50 / 0.40 |
//! | `NO_THESIS` | fewer than 3 words | 0.10 |
//! | `THIN_LIQUIDITY` | median quote volume of the last 30 bars under the floor | 0.25 |
//! | `PRIOR_RUN_UP` | a long after the close rose 30 %+ over 24 bars | 0.25 |
//! | `VOLUME_SPIKE` | last bar's volume 5x+ the median of the 30 before | 0.20 |
//! | `EXTREME_TARGET` | target 50 %+ from entry, or reward/risk above 15 | 0.30 / 0.20 |
//! | `TARGET_BEYOND_ATR` | target over 20 ATR(14) from entry | 0.20 |
//! | `PILE_ON` | 5+ authors on the symbol in the last hour in a thin market, or 10+ in any | 0.35 / 0.20 |
//! | `PUMP_PATTERN` | a long with hype into a thin market after a run-up or volume spike | 0.60 |
//!
//! Score 0.7 or more blocks the call; 0.4 or more publishes it with its findings shown.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use crate::indicators;
use crate::stats;

/// Recent bars of the called market, oldest first; the last one is the latest closed bar.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MarketWindow {
    /// Highs.
    pub high: Vec<f64>,
    /// Lows.
    pub low: Vec<f64>,
    /// Closes.
    pub close: Vec<f64>,
    /// Base volume.
    pub volume: Vec<f64>,
    /// Quote volume.
    pub quote_volume: Vec<f64>,
}

/// A call about to be published and its context.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PostInput {
    /// The author's thesis.
    pub text: String,
    /// `LONG` or `SHORT`.
    pub direction: String,
    /// Planned entry.
    pub entry_price: f64,
    /// Planned stop.
    pub stop_price: f64,
    /// Planned target.
    pub target_price: f64,
    /// The author's recent posts, newest first.
    #[serde(default)]
    pub recent_texts: Vec<String>,
    /// The author's posts in the last hour.
    #[serde(default)]
    pub posts_last_hour: u32,
    /// The author's posts in the last day.
    #[serde(default)]
    pub posts_last_day: u32,
    /// Distinct other authors who called the same symbol in the last hour.
    #[serde(default)]
    pub symbol_authors_last_hour: u32,
    /// Recent bars of the market, when the screen has them.
    #[serde(default)]
    pub market: Option<MarketWindow>,
}

/// Thresholds of the verdict and the market features.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct AnomalyConfig {
    /// Score at which a call is published with a warning.
    pub flag_at: f64,
    /// Score at which a call is refused.
    pub block_at: f64,
    /// Median quote volume per bar under which a market counts as thin.
    pub min_quote_volume: f64,
}

impl Default for AnomalyConfig {
    fn default() -> Self {
        Self {
            flag_at: 0.4,
            block_at: 0.7,
            min_quote_volume: 100_000.0,
        }
    }
}

/// What the screen decided.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Verdict {
    /// Publish.
    Publish,
    /// Publish, showing the findings.
    Flag,
    /// Refuse.
    Block,
}

/// One reason the score went up.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Finding {
    /// Stable code (see the module table).
    pub code: &'static str,
    /// Weight it added as evidence.
    pub weight: f64,
    /// What was measured.
    pub detail: String,
}

/// The screen's result.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AnomalyReport {
    /// `1 − Π(1 − weight)` over the findings, in `[0, 1)`.
    pub score: f64,
    /// Publish, flag or block.
    pub verdict: Verdict,
    /// Why.
    pub findings: Vec<Finding>,
    /// Hype phrases found.
    pub hype_terms: Vec<String>,
    /// Highest similarity to a recent post.
    pub max_similarity: f64,
}

const HYPE: &[&str] = &[
    "guaranteed",
    "guarantee",
    "100x",
    "1000x",
    "10x",
    "moon",
    "mooning",
    "lambo",
    "can't lose",
    "cant lose",
    "cannot lose",
    "risk-free",
    "free money",
    "pump",
    "pumping",
    "next big thing",
    "gem",
    "don't miss",
    "dont miss",
    "last chance",
    "get in now",
    "easy money",
    "millionaire",
];

const PROMO: &[&str] = &[
    "http://",
    "https://",
    "www.",
    "t.me/",
    "discord.gg",
    "telegram",
    "whatsapp",
    "dm me",
    "join my",
    "my channel",
    "my group",
    "promo code",
    "use code",
    "referral",
    "ref=",
    "signup bonus",
];

/// Lowercase alphanumeric words (apostrophes kept inside words).
fn words(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    for c in text.chars() {
        if c.is_alphanumeric() || (c == '\'' && !cur.is_empty()) {
            cur.extend(c.to_lowercase());
        } else if !cur.is_empty() {
            out.push(std::mem::take(&mut cur).trim_end_matches('\'').to_owned());
        }
    }
    if !cur.is_empty() {
        out.push(cur.trim_end_matches('\'').to_owned());
    }
    out
}

fn shingles(text: &str) -> BTreeSet<String> {
    let w = words(text);
    if w.len() < 3 {
        return w.into_iter().collect();
    }
    w.windows(3).map(|s| s.join(" ")).collect()
}

/// Jaccard similarity of the word 3-shingles of two texts (`0` when both are empty).
pub fn similarity(a: &str, b: &str) -> f64 {
    let (x, y) = (shingles(a), shingles(b));
    let union = x.union(&y).count();
    if union == 0 {
        return 0.0;
    }
    x.intersection(&y).count() as f64 / union as f64
}

fn is_emoji(c: char) -> bool {
    matches!(c as u32, 0x1F300..=0x1FAFF | 0x2600..=0x27BF)
}

fn hype_terms(text: &str) -> Vec<String> {
    let joined = format!(" {} ", words(text).join(" "));
    let mut found: Vec<String> = HYPE
        .iter()
        .filter(|term| joined.contains(&format!(" {} ", words(term).join(" "))))
        .map(|t| (*t).to_owned())
        .collect();
    if text.contains('\u{1F680}') {
        found.push("\u{1F680}".to_owned());
    }
    found
}

/// Screens a call (see the module documentation).
pub fn screen(post: &PostInput, config: &AnomalyConfig) -> Result<AnomalyReport, String> {
    if !(0.0..=1.0).contains(&config.flag_at)
        || !(0.0..=1.0).contains(&config.block_at)
        || config.flag_at > config.block_at
    {
        return Err("flag_at and block_at must be in [0, 1] with flag_at <= block_at".into());
    }
    let long = match post.direction.as_str() {
        "LONG" => true,
        "SHORT" => false,
        other => return Err(format!("direction must be LONG or SHORT, not {other:?}")),
    };
    let prices = [post.entry_price, post.stop_price, post.target_price];
    if prices.iter().any(|p| !p.is_finite()) {
        return Err("entry, stop and target must be finite".into());
    }
    let mut findings: Vec<Finding> = Vec::new();
    let mut add = |code: &'static str, weight: f64, detail: String| {
        findings.push(Finding {
            code,
            weight,
            detail,
        });
    };

    // -- the text ---------------------------------------------------------------------------
    let text = post.text.as_str();
    let hype = hype_terms(text);
    match hype.len() {
        0 => {}
        1 => add("SHILL_LANGUAGE", 0.15, format!("hype: {}", hype.join(", "))),
        _ => add("SHILL_LANGUAGE", 0.35, format!("hype: {}", hype.join(", "))),
    }
    let letters: Vec<char> = text.chars().filter(|c| c.is_alphabetic()).collect();
    let upper = letters.iter().filter(|c| c.is_uppercase()).count();
    if letters.len() >= 12 && upper as f64 / letters.len() as f64 > 0.6 {
        add(
            "SHOUTING",
            0.15,
            format!("{upper} of {} letters upper case", letters.len()),
        );
    }
    let bangs = text.chars().filter(|c| *c == '!').count();
    let emoji = text.chars().filter(|c| is_emoji(*c)).count();
    if bangs >= 3 || emoji >= 4 {
        add(
            "EXCESSIVE_PUNCTUATION",
            0.10,
            format!("{bangs} exclamation marks, {emoji} emoji"),
        );
    }
    let lower = text.to_lowercase();
    let promo: Vec<&str> = PROMO
        .iter()
        .copied()
        .filter(|p| lower.contains(p))
        .collect();
    if !promo.is_empty() {
        add(
            "PROMOTION",
            0.45,
            format!("promotion: {}", promo.join(", ")),
        );
    }
    let max_similarity = post
        .recent_texts
        .iter()
        .map(|t| similarity(text, t))
        .fold(0.0_f64, f64::max);
    if max_similarity >= 0.8 {
        add(
            "DUPLICATE",
            0.50,
            format!("{max_similarity:.2} similar to a recent post"),
        );
    } else if max_similarity >= 0.6 {
        add(
            "DUPLICATE",
            0.25,
            format!("{max_similarity:.2} similar to a recent post"),
        );
    }
    if post.posts_last_hour >= 10 {
        add(
            "FLOODING",
            0.50,
            format!("{} posts in the last hour", post.posts_last_hour),
        );
    } else if post.posts_last_day >= 50 {
        add(
            "FLOODING",
            0.40,
            format!("{} posts in the last day", post.posts_last_day),
        );
    } else if post.posts_last_hour >= 5 {
        add(
            "FLOODING",
            0.20,
            format!("{} posts in the last hour", post.posts_last_hour),
        );
    }
    if words(text).len() < 3 {
        add("NO_THESIS", 0.10, "fewer than 3 words of thesis".into());
    }

    // -- the call -----------------------------------------------------------------------------
    let risk = (post.entry_price - post.stop_price).abs();
    let reward = (post.target_price - post.entry_price).abs();
    let target_move = if post.entry_price != 0.0 {
        reward / post.entry_price.abs()
    } else {
        f64::INFINITY
    };
    if target_move >= 0.5 {
        add(
            "EXTREME_TARGET",
            0.30,
            format!("target {:.0} % from entry", target_move * 100.0),
        );
    } else if risk > 0.0 && reward / risk > 15.0 {
        add(
            "EXTREME_TARGET",
            0.20,
            format!("reward/risk {:.1}", reward / risk),
        );
    }

    // -- the market ----------------------------------------------------------------------------
    let mut thin = false;
    let mut run_up = false;
    let mut spike = false;
    if let Some(m) = &post.market {
        let n = m.close.len();
        if [
            m.high.len(),
            m.low.len(),
            m.volume.len(),
            m.quote_volume.len(),
        ]
        .iter()
        .any(|l| *l != n)
        {
            return Err("market columns differ in length".into());
        }
        if m.close
            .iter()
            .chain(&m.high)
            .chain(&m.low)
            .chain(&m.volume)
            .chain(&m.quote_volume)
            .any(|v| !v.is_finite())
        {
            return Err("market values must be finite".into());
        }
        if n >= 1 {
            let recent = &m.quote_volume[n.saturating_sub(30)..];
            let median = stats::percentile(recent, 50.0);
            if median < config.min_quote_volume {
                thin = true;
                add(
                    "THIN_LIQUIDITY",
                    0.25,
                    format!("median quote volume {median:.0} per bar"),
                );
            }
        }
        if long && n >= 25 && m.close[n - 25] > 0.0 {
            let change = m.close[n - 1] / m.close[n - 25] - 1.0;
            if change >= 0.3 {
                run_up = true;
                add(
                    "PRIOR_RUN_UP",
                    0.25,
                    format!("close up {:.0} % over 24 bars", change * 100.0),
                );
            }
        }
        if n >= 31 {
            let median = stats::percentile(&m.volume[n - 31..n - 1], 50.0);
            if median > 0.0 && m.volume[n - 1] / median >= 5.0 {
                spike = true;
                add(
                    "VOLUME_SPIKE",
                    0.20,
                    format!("volume {:.1}x the 30-bar median", m.volume[n - 1] / median),
                );
            }
        }
        if n >= 15 {
            let atr =
                indicators::atr(&m.high, &m.low, &m.close, 14).map_err(|e| e.to_string())?[n - 1];
            if atr > 0.0 && reward / atr > 20.0 {
                add(
                    "TARGET_BEYOND_ATR",
                    0.20,
                    format!("target {:.0} ATR(14) away", reward / atr),
                );
            }
        }
    }
    if post.symbol_authors_last_hour >= 5 && thin {
        add(
            "PILE_ON",
            0.35,
            format!(
                "{} other authors on this thin market in the last hour",
                post.symbol_authors_last_hour
            ),
        );
    } else if post.symbol_authors_last_hour >= 10 {
        add(
            "PILE_ON",
            0.20,
            format!(
                "{} other authors on this market in the last hour",
                post.symbol_authors_last_hour
            ),
        );
    }
    if long && thin && (run_up || spike) && !hype.is_empty() {
        add(
            "PUMP_PATTERN",
            0.60,
            "hyped long into a thin market after a run-up or volume spike".into(),
        );
    }

    let score = 1.0 - findings.iter().map(|f| 1.0 - f.weight).product::<f64>();
    let verdict = if score >= config.block_at {
        Verdict::Block
    } else if score >= config.flag_at {
        Verdict::Flag
    } else {
        Verdict::Publish
    };
    Ok(AnomalyReport {
        score,
        verdict,
        findings,
        hype_terms: hype,
        max_similarity,
    })
}
