//! Session analytics: session-anchored VWAP with standard deviation bands, initial balance,
//! per-session volume profiles and the session events alerts subscribe to.
//!
//! Sessions arrive as UTC intervals `[start_ms, end_ms)`. Expanding a template ("London/NY
//! overlap, 08:00–11:30 America/New_York, Mon–Fri") into intervals needs the IANA time zone
//! database, so the hosts do it (TypeScript `Intl`, Python `zoneinfo`) and the core stays free
//! of a bundled zone table. A bar belongs to the session that contains its open time.

use serde::{Deserialize, Serialize};

use crate::indicators::{VolumeProfile, volume_profile};

/// Why session analytics rejected their input.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum SessionError {
    /// Columns disagree in length, times go backwards, or settings are out of range.
    #[error("invalid input: {0}")]
    InvalidInput(String),
}

type Result<T> = std::result::Result<T, SessionError>;

fn invalid(message: impl Into<String>) -> SessionError {
    SessionError::InvalidInput(message.into())
}

/// One session occurrence in UTC.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionWindow {
    /// Start, epoch ms (inclusive).
    pub start_ms: i64,
    /// End, epoch ms (exclusive).
    pub end_ms: i64,
}

/// Session analytics settings. Every field has a default.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct SessionConfig {
    /// Initial balance length in minutes from the session start.
    pub ib_minutes: f64,
    /// Standard deviation multiples of the VWAP bands.
    pub bands: Vec<f64>,
    /// Rows of each session volume profile.
    pub profile_rows: usize,
    /// Share of volume in the value area.
    pub value_area: f64,
}

impl Default for SessionConfig {
    fn default() -> Self {
        Self {
            ib_minutes: 60.0,
            bands: vec![1.0, 2.0, 3.0],
            profile_rows: 24,
            value_area: 0.7,
        }
    }
}

/// Bars as columns with their open times.
#[derive(Debug, Clone, Copy)]
pub struct SessionBars<'a> {
    /// Bar open times, epoch ms, strictly increasing.
    pub ts_open_ms: &'a [i64],
    /// Highs.
    pub high: &'a [f64],
    /// Lows.
    pub low: &'a [f64],
    /// Closes.
    pub close: &'a [f64],
    /// Volumes.
    pub volume: &'a [f64],
}

/// VWAP plus and minus `multiplier` standard deviations.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Band {
    /// The multiple.
    pub multiplier: f64,
    /// VWAP + multiplier × σ per bar (`NaN` outside sessions).
    pub upper: Vec<f64>,
    /// VWAP − multiplier × σ per bar.
    pub lower: Vec<f64>,
}

/// Totals of one session.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SessionSummary {
    /// The session window.
    #[serde(flatten)]
    pub window: SessionWindow,
    /// Index of its first bar (absent when no bar falls inside).
    pub first_bar: Option<usize>,
    /// Index of its last bar.
    pub last_bar: Option<usize>,
    /// Highest high.
    pub high: f64,
    /// Lowest low.
    pub low: f64,
    /// Last close.
    pub close: f64,
    /// Total volume.
    pub volume: f64,
    /// Final VWAP.
    pub vwap: f64,
    /// Final volume-weighted standard deviation of the typical price.
    pub stdev: f64,
    /// Initial balance high.
    pub ib_high: f64,
    /// Initial balance low.
    pub ib_low: f64,
    /// Whether a bar after the initial balance period exists.
    pub ib_complete: bool,
    /// Point of control (middle of the busiest row).
    pub poc: f64,
    /// Top of the value area.
    pub value_area_high: f64,
    /// Bottom of the value area.
    pub value_area_low: f64,
    /// The volume profile itself.
    pub profile: VolumeProfile,
}

/// What happened on a bar.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionEventKind {
    /// First bar of a session.
    SessionOpen,
    /// Last bar of a session.
    SessionClose,
    /// Close crossed above the VWAP.
    VwapCrossUp,
    /// Close crossed below the VWAP.
    VwapCrossDown,
    /// Close crossed above an upper band.
    UpperBandCrossUp,
    /// Close crossed below a lower band.
    LowerBandCrossDown,
    /// The initial balance period ended.
    IbComplete,
    /// First close above the initial balance high.
    IbBreakUp,
    /// First close below the initial balance low.
    IbBreakDown,
}

/// A session event.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SessionEvent {
    /// Bar index.
    pub bar: usize,
    /// Bar open time.
    pub ts_ms: i64,
    /// Session index.
    pub session: usize,
    /// What happened.
    pub kind: SessionEventKind,
    /// The band multiple for band crosses.
    pub band: Option<f64>,
    /// The level involved (VWAP, band, IB edge) or the close for opens and closes.
    pub price: f64,
}

/// Session analytics of a bar series.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SessionAnalytics {
    /// Session index per bar (`-1` outside every session).
    pub session: Vec<i64>,
    /// Session VWAP of the typical price `(high + low + close) / 3` per bar.
    pub vwap: Vec<f64>,
    /// Standard deviation bands.
    pub bands: Vec<Band>,
    /// Initial balance high: running during the period, fixed after it.
    pub ib_high: Vec<f64>,
    /// Initial balance low.
    pub ib_low: Vec<f64>,
    /// One summary per session window, in order.
    pub sessions: Vec<SessionSummary>,
    /// Events in bar order.
    pub events: Vec<SessionEvent>,
}

fn check(bars: &SessionBars<'_>, windows: &[SessionWindow], config: &SessionConfig) -> Result<()> {
    let n = bars.ts_open_ms.len();
    for (name, len) in [
        ("high", bars.high.len()),
        ("low", bars.low.len()),
        ("close", bars.close.len()),
        ("volume", bars.volume.len()),
    ] {
        if len != n {
            return Err(invalid(format!("{name} has {len} rows, expected {n}")));
        }
    }
    if let Some(i) = bars.ts_open_ms.windows(2).position(|w| w[1] <= w[0]) {
        return Err(invalid(format!("bar times must increase (row {})", i + 1)));
    }
    for i in 0..n {
        let v = [bars.high[i], bars.low[i], bars.close[i], bars.volume[i]];
        if v.iter().any(|x| !x.is_finite()) {
            return Err(invalid(format!("bar {i} has a non-finite value")));
        }
        if bars.volume[i] < 0.0 || bars.high[i] < bars.low[i] {
            return Err(invalid(format!(
                "bar {i} has negative volume or high < low"
            )));
        }
    }
    for (k, w) in windows.iter().enumerate() {
        if w.end_ms <= w.start_ms {
            return Err(invalid(format!("session {k} ends before it starts")));
        }
        if k > 0 && w.start_ms < windows[k - 1].end_ms {
            return Err(invalid(format!(
                "session {k} overlaps the previous one (sessions must be sorted and disjoint)"
            )));
        }
    }
    if !(config.ib_minutes.is_finite() && config.ib_minutes > 0.0) {
        return Err(invalid("ib_minutes must be positive"));
    }
    if config.bands.iter().any(|b| !(b.is_finite() && *b > 0.0)) {
        return Err(invalid("band multiples must be positive"));
    }
    if config.profile_rows == 0 {
        return Err(invalid("profile_rows must be at least 1"));
    }
    if !(config.value_area > 0.0 && config.value_area <= 1.0) {
        return Err(invalid("value_area must be in (0, 1]"));
    }
    Ok(())
}

/// Computes session VWAP and bands, initial balance, profiles and events.
pub fn session_analytics(
    bars: &SessionBars<'_>,
    windows: &[SessionWindow],
    config: &SessionConfig,
) -> Result<SessionAnalytics> {
    check(bars, windows, config)?;
    let n = bars.ts_open_ms.len();
    let ib_ms = config.ib_minutes * 60_000.0;
    let mut session = vec![-1_i64; n];
    let mut vwap = vec![f64::NAN; n];
    let mut stdev = vec![f64::NAN; n];
    let mut ib_high = vec![f64::NAN; n];
    let mut ib_low = vec![f64::NAN; n];
    let mut ib_done = vec![false; n];
    let mut sessions = Vec::with_capacity(windows.len());
    // Bars are sorted, so one cursor walks both lists.
    let mut cursor = 0;
    for (s, w) in windows.iter().enumerate() {
        while cursor < n && bars.ts_open_ms[cursor] < w.start_ms {
            cursor += 1;
        }
        let first = cursor;
        let (mut pv, mut pv2, mut v) = (0.0, 0.0, 0.0);
        let (mut hi, mut lo) = (f64::NEG_INFINITY, f64::INFINITY);
        let (mut ib_hi, mut ib_lo) = (f64::NEG_INFINITY, f64::INFINITY);
        let mut ib_complete = false;
        while cursor < n && bars.ts_open_ms[cursor] < w.end_ms {
            let i = cursor;
            session[i] = s as i64;
            let tp = (bars.high[i] + bars.low[i] + bars.close[i]) / 3.0;
            pv += tp * bars.volume[i];
            pv2 += tp * tp * bars.volume[i];
            v += bars.volume[i];
            if v > 0.0 {
                let mean = pv / v;
                vwap[i] = mean;
                stdev[i] = libm::sqrt((pv2 / v - mean * mean).max(0.0));
            }
            hi = hi.max(bars.high[i]);
            lo = lo.min(bars.low[i]);
            if ((bars.ts_open_ms[i] - w.start_ms) as f64) < ib_ms {
                ib_hi = ib_hi.max(bars.high[i]);
                ib_lo = ib_lo.min(bars.low[i]);
            } else {
                ib_complete = true;
                ib_done[i] = true;
            }
            if ib_hi.is_finite() {
                ib_high[i] = ib_hi;
                ib_low[i] = ib_lo;
            }
            cursor += 1;
        }
        let last = cursor;
        let range = first..last;
        let profile = volume_profile(
            &bars.high[range.clone()],
            &bars.low[range.clone()],
            &bars.volume[range.clone()],
            config.profile_rows,
            config.value_area,
        )
        .map_err(|e| invalid(e.to_string()))?;
        let (poc, value_area_high, value_area_low) = if range.is_empty() {
            (f64::NAN, f64::NAN, f64::NAN)
        } else {
            let (p_lo, p_hi) = profile.row_bounds(profile.poc_row);
            (
                0.5 * (p_lo + p_hi),
                profile.row_bounds(profile.value_area_high_row).1,
                profile.row_bounds(profile.value_area_low_row).0,
            )
        };
        let nonempty = !range.is_empty();
        sessions.push(SessionSummary {
            window: *w,
            first_bar: nonempty.then_some(first),
            last_bar: nonempty.then(|| last - 1),
            high: if nonempty { hi } else { f64::NAN },
            low: if nonempty { lo } else { f64::NAN },
            close: if nonempty {
                bars.close[last - 1]
            } else {
                f64::NAN
            },
            volume: v,
            vwap: if nonempty { vwap[last - 1] } else { f64::NAN },
            stdev: if nonempty { stdev[last - 1] } else { f64::NAN },
            ib_high: if ib_hi.is_finite() { ib_hi } else { f64::NAN },
            ib_low: if ib_lo.is_finite() { ib_lo } else { f64::NAN },
            ib_complete,
            poc,
            value_area_high,
            value_area_low,
            profile,
        });
    }
    let bands: Vec<Band> = config
        .bands
        .iter()
        .map(|&m| Band {
            multiplier: m,
            upper: vwap.iter().zip(&stdev).map(|(a, s)| a + m * s).collect(),
            lower: vwap.iter().zip(&stdev).map(|(a, s)| a - m * s).collect(),
        })
        .collect();
    let events = events(
        bars, windows, &session, &vwap, &bands, &ib_high, &ib_low, &ib_done,
    );
    Ok(SessionAnalytics {
        session,
        vwap,
        bands,
        ib_high,
        ib_low,
        sessions,
        events,
    })
}

#[allow(clippy::too_many_arguments)]
fn events(
    bars: &SessionBars<'_>,
    windows: &[SessionWindow],
    session: &[i64],
    vwap: &[f64],
    bands: &[Band],
    ib_high: &[f64],
    ib_low: &[f64],
    ib_done: &[bool],
) -> Vec<SessionEvent> {
    let n = session.len();
    // The bar spacing decides whether the series' last bar closes its session.
    let spacing = bars
        .ts_open_ms
        .windows(2)
        .map(|w| w[1] - w[0])
        .min()
        .unwrap_or(0);
    let mut out = Vec::new();
    let mut broke_up = false;
    let mut broke_down = false;
    for i in 0..n {
        let Ok(s) = usize::try_from(session[i]) else {
            continue;
        };
        let ts = bars.ts_open_ms[i];
        let close = bars.close[i];
        let mut push = |kind, band, price| {
            out.push(SessionEvent {
                bar: i,
                ts_ms: ts,
                session: s,
                kind,
                band,
                price,
            })
        };
        let continues = i > 0 && session[i - 1] == session[i];
        if !continues {
            push(SessionEventKind::SessionOpen, None, close);
            broke_up = false;
            broke_down = false;
        } else {
            let (pc, pv) = (bars.close[i - 1], vwap[i - 1]);
            if pc <= pv && close > vwap[i] {
                push(SessionEventKind::VwapCrossUp, None, vwap[i]);
            }
            if pc >= pv && close < vwap[i] {
                push(SessionEventKind::VwapCrossDown, None, vwap[i]);
            }
            for b in bands {
                if pc <= b.upper[i - 1] && close > b.upper[i] {
                    push(
                        SessionEventKind::UpperBandCrossUp,
                        Some(b.multiplier),
                        b.upper[i],
                    );
                }
                if pc >= b.lower[i - 1] && close < b.lower[i] {
                    push(
                        SessionEventKind::LowerBandCrossDown,
                        Some(b.multiplier),
                        b.lower[i],
                    );
                }
            }
        }
        if ib_done[i] {
            if !(continues && ib_done[i - 1]) {
                push(SessionEventKind::IbComplete, None, ib_high[i]);
            }
            if !broke_up && close > ib_high[i] {
                broke_up = true;
                push(SessionEventKind::IbBreakUp, None, ib_high[i]);
            }
            if !broke_down && close < ib_low[i] {
                broke_down = true;
                push(SessionEventKind::IbBreakDown, None, ib_low[i]);
            }
        }
        let ends = if i + 1 < n {
            session[i + 1] != session[i]
        } else {
            spacing > 0 && ts + spacing >= windows[s].end_ms
        };
        if ends {
            push(SessionEventKind::SessionClose, None, close);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vwap_bands_ib_and_events() {
        // Five 30-minute bars; the session covers the first four, IB = first hour.
        let ts: Vec<i64> = (0..5).map(|k| k * 1_800_000).collect();
        let high = [11.0, 12.0, 12.5, 14.0, 20.0];
        let low = [9.0, 10.0, 11.0, 12.5, 19.0];
        let close = [10.0, 11.0, 12.0, 13.75, 19.5];
        let volume = [100.0, 200.0, 100.0, 300.0, 50.0];
        let bars = SessionBars {
            ts_open_ms: &ts,
            high: &high,
            low: &low,
            close: &close,
            volume: &volume,
        };
        let windows = [SessionWindow {
            start_ms: 0,
            end_ms: 4 * 1_800_000,
        }];
        let a = session_analytics(&bars, &windows, &SessionConfig::default()).unwrap();
        assert_eq!(a.session, vec![0, 0, 0, 0, -1]);
        // Typical prices 10, 11, 11.833.., 13.4166..
        let tp = [10.0, 11.0, 35.5 / 3.0, 40.25 / 3.0];
        let mut pv = 0.0;
        let mut pv2 = 0.0;
        let mut v = 0.0;
        for i in 0..4 {
            pv += tp[i] * volume[i];
            pv2 += tp[i] * tp[i] * volume[i];
            v += volume[i];
            let mean = pv / v;
            assert!((a.vwap[i] - mean).abs() < 1e-12);
            let sd = (pv2 / v - mean * mean).max(0.0).sqrt();
            assert!((a.bands[1].upper[i] - (mean + 2.0 * sd)).abs() < 1e-12);
            assert!((a.bands[2].lower[i] - (mean - 3.0 * sd)).abs() < 1e-12);
        }
        assert!(a.vwap[4].is_nan());
        // IB = bars 0 and 1: high 12, low 9.
        assert_eq!(&a.ib_high[..4], &[11.0, 12.0, 12.0, 12.0]);
        assert_eq!(&a.ib_low[..4], &[9.0, 9.0, 9.0, 9.0]);
        let s = &a.sessions[0];
        assert_eq!((s.first_bar, s.last_bar), (Some(0), Some(3)));
        assert_eq!((s.high, s.low, s.volume), (14.0, 9.0, 700.0));
        assert!(s.ib_complete);
        let kinds: Vec<_> = a.events.iter().map(|e| (e.bar, e.kind)).collect();
        assert!(kinds.contains(&(0, SessionEventKind::SessionOpen)));
        assert!(kinds.contains(&(2, SessionEventKind::IbComplete)));
        assert!(kinds.contains(&(3, SessionEventKind::IbBreakUp)));
        assert!(kinds.contains(&(3, SessionEventKind::SessionClose)));
        assert!(
            !kinds
                .iter()
                .any(|(_, k)| *k == SessionEventKind::IbBreakDown)
        );
        // Close 11 vs VWAP 10.667 at bar 1 after 10 <= 10 at bar 0: a cross up.
        assert!(kinds.contains(&(1, SessionEventKind::VwapCrossUp)));
        // The profile covers the session's range.
        assert_eq!(s.profile.bottom, 9.0);
        assert_eq!(s.profile.top, 14.0);
        assert!(s.value_area_low <= s.poc && s.poc <= s.value_area_high);
    }

    #[test]
    fn rejects_overlapping_sessions_and_bad_bars() {
        let ts = [0_i64, 1];
        let x = [1.0, 1.0];
        let bars = SessionBars {
            ts_open_ms: &ts,
            high: &x,
            low: &x,
            close: &x,
            volume: &x,
        };
        let overlapping = [
            SessionWindow {
                start_ms: 0,
                end_ms: 10,
            },
            SessionWindow {
                start_ms: 5,
                end_ms: 20,
            },
        ];
        assert!(session_analytics(&bars, &overlapping, &SessionConfig::default()).is_err());
        let empty = [SessionWindow {
            start_ms: 100,
            end_ms: 200,
        }];
        let a = session_analytics(&bars, &empty, &SessionConfig::default()).unwrap();
        assert_eq!(a.sessions[0].first_bar, None);
        assert!(a.sessions[0].poc.is_nan());
        let ts = [1_i64, 0];
        let bars = SessionBars {
            ts_open_ms: &ts,
            ..bars
        };
        assert!(session_analytics(&bars, &empty, &SessionConfig::default()).is_err());
    }
}
