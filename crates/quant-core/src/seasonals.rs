//! Seasonality of returns: a year × month return matrix with per-month statistics, and
//! day-of-week statistics of daily returns.
//!
//! Bars of any timeframe are first reduced to the last close of each UTC calendar day. A month's
//! return is its last daily close over the previous month's last daily close, minus one, so the
//! first month of the data (which has no previous close) has no return; the same holds for years
//! and days. Calendar fields come from proleptic Gregorian UTC dates.

use serde::Serialize;

const MS_PER_DAY: i64 = 86_400_000;

/// Why seasonals could not be computed.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum SeasonalsError {
    /// Columns disagree in length, times are not ascending, or a close is not positive.
    #[error("invalid input: {0}")]
    InvalidInput(String),
}

/// A UTC calendar date.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct CivilDate {
    /// Year.
    pub year: i32,
    /// Month, 1–12.
    pub month: u32,
    /// Day of the month, 1–31.
    pub day: u32,
}

/// Days since 1970-01-01 to a calendar date (Howard Hinnant's `civil_from_days`).
pub fn civil_from_days(days: i64) -> CivilDate {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = (yoe + era * 400 + i64::from(month <= 2)) as i32;
    CivilDate { year, month, day }
}

/// Day of the week of `days` since 1970-01-01: 0 = Monday … 6 = Sunday.
pub fn weekday(days: i64) -> usize {
    // 1970-01-01 was a Thursday (3).
    (days + 3).rem_euclid(7) as usize
}

/// Summary of the returns that fall in one bucket (a month or a weekday).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BucketStats {
    /// Number of returns.
    pub count: usize,
    /// Mean return (`NaN` when empty).
    pub mean: f64,
    /// Median return (`NaN` when empty).
    pub median: f64,
    /// Share of returns above zero (`NaN` when empty).
    pub positive_ratio: f64,
    /// Best return.
    pub best: f64,
    /// Worst return.
    pub worst: f64,
}

impl BucketStats {
    fn of(values: &[f64]) -> Self {
        if values.is_empty() {
            return Self {
                count: 0,
                mean: f64::NAN,
                median: f64::NAN,
                positive_ratio: f64::NAN,
                best: f64::NAN,
                worst: f64::NAN,
            };
        }
        let mut sorted = values.to_vec();
        sorted.sort_by(f64::total_cmp);
        Self {
            count: values.len(),
            mean: crate::stats::mean(values),
            median: crate::stats::percentile_sorted(&sorted, 50.0),
            positive_ratio: values.iter().filter(|v| **v > 0.0).count() as f64
                / values.len() as f64,
            best: sorted[sorted.len() - 1],
            worst: sorted[0],
        }
    }
}

/// One year of the matrix.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SeasonalYear {
    /// Calendar year.
    pub year: i32,
    /// Return of each month, January first (`None` where the month has no return).
    pub months: [Option<f64>; 12],
    /// Return of the whole year over the previous year's last close (`None` for the first
    /// year).
    pub total: Option<f64>,
}

/// What [`seasonals`] found.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Seasonals {
    /// Years in ascending order.
    pub years: Vec<SeasonalYear>,
    /// Statistics of each calendar month across years, January first.
    pub month_stats: Vec<BucketStats>,
    /// Statistics of daily returns by weekday, Monday first.
    pub weekday_stats: Vec<BucketStats>,
    /// Number of calendar days with a close.
    pub days: usize,
}

/// Computes seasonals from bar open times (epoch ms, ascending) and closes.
pub fn seasonals(ts_open_ms: &[i64], close: &[f64]) -> Result<Seasonals, SeasonalsError> {
    if ts_open_ms.len() != close.len() {
        return Err(SeasonalsError::InvalidInput(
            "ts_open_ms and close must have the same length".into(),
        ));
    }
    if ts_open_ms.windows(2).any(|w| w[1] <= w[0]) {
        return Err(SeasonalsError::InvalidInput(
            "times must be strictly ascending".into(),
        ));
    }
    if let Some(bad) = close.iter().find(|c| !(c.is_finite() && **c > 0.0)) {
        return Err(SeasonalsError::InvalidInput(format!(
            "close {bad} is not a positive price"
        )));
    }
    // Last close of every UTC day.
    let mut daily: Vec<(i64, f64)> = Vec::new();
    for (&ts, &c) in ts_open_ms.iter().zip(close) {
        let day = ts.div_euclid(MS_PER_DAY);
        match daily.last_mut() {
            Some(last) if last.0 == day => last.1 = c,
            _ => daily.push((day, c)),
        }
    }

    let mut weekday_returns: Vec<Vec<f64>> = vec![Vec::new(); 7];
    for w in daily.windows(2) {
        weekday_returns[weekday(w[1].0)].push(w[1].1 / w[0].1 - 1.0);
    }

    // Last close of every month and every year.
    let mut monthly: Vec<((i32, u32), f64)> = Vec::new();
    let mut yearly: Vec<(i32, f64)> = Vec::new();
    for &(day, c) in &daily {
        let d = civil_from_days(day);
        match monthly.last_mut() {
            Some(last) if last.0 == (d.year, d.month) => last.1 = c,
            _ => monthly.push(((d.year, d.month), c)),
        }
        match yearly.last_mut() {
            Some(last) if last.0 == d.year => last.1 = c,
            _ => yearly.push((d.year, c)),
        }
    }

    let mut years: Vec<SeasonalYear> = yearly
        .iter()
        .enumerate()
        .map(|(k, &(year, c))| SeasonalYear {
            year,
            months: [None; 12],
            total: (k > 0).then(|| c / yearly[k - 1].1 - 1.0),
        })
        .collect();
    let mut month_returns: Vec<Vec<f64>> = vec![Vec::new(); 12];
    for w in monthly.windows(2) {
        let ((year, month), c) = w[1];
        let r = c / w[0].1 - 1.0;
        month_returns[(month - 1) as usize].push(r);
        if let Some(y) = years.iter_mut().find(|y| y.year == year) {
            y.months[(month - 1) as usize] = Some(r);
        }
    }

    Ok(Seasonals {
        years,
        month_stats: month_returns.iter().map(|r| BucketStats::of(r)).collect(),
        weekday_stats: weekday_returns.iter().map(|r| BucketStats::of(r)).collect(),
        days: daily.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn days_from_civil(y: i32, m: u32, d: u32) -> i64 {
        // Inverse of civil_from_days, for building test inputs.
        let y = i64::from(y) - i64::from(m <= 2);
        let era = y.div_euclid(400);
        let yoe = y.rem_euclid(400);
        let mp = (i64::from(m) + 9) % 12;
        let doy = (153 * mp + 2) / 5 + i64::from(d) - 1;
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
        era * 146_097 + doe - 719_468
    }

    #[test]
    fn civil_dates_round_trip() {
        for days in (-800_000..800_000).step_by(997) {
            let d = civil_from_days(days);
            assert_eq!(days_from_civil(d.year, d.month, d.day), days);
        }
        assert_eq!(
            civil_from_days(0),
            CivilDate {
                year: 1970,
                month: 1,
                day: 1
            }
        );
        // 2024-02-29 (leap day) and 2000-03-01.
        assert_eq!(
            civil_from_days(19_782),
            CivilDate {
                year: 2024,
                month: 2,
                day: 29
            }
        );
        assert_eq!(days_from_civil(2000, 3, 1), 11_017);
        assert_eq!(weekday(0), 3); // Thursday
        assert_eq!(weekday(days_from_civil(2026, 12, 10)), 3); // Thursday
        assert_eq!(weekday(days_from_civil(2026, 12, 7)), 0); // Monday
    }

    #[test]
    fn monthly_returns_use_the_previous_month_end() {
        // Daily bars from 2023-12-30 to 2024-03-31; close doubles at each month end.
        let start = days_from_civil(2023, 12, 30);
        let end = days_from_civil(2024, 3, 31);
        let mut ts = Vec::new();
        let mut close = Vec::new();
        for day in start..=end {
            let d = civil_from_days(day);
            let month_index = (d.year - 2023) * 12 + d.month as i32; // Dec 2023 = 12
            ts.push(day * MS_PER_DAY + 3_600_000);
            close.push(100.0 * 2f64.powi(month_index - 12));
        }
        let s = seasonals(&ts, &close).unwrap();
        assert_eq!(s.days, close.len());
        assert_eq!(s.years.len(), 2);
        assert_eq!(s.years[0].year, 2023);
        assert_eq!(s.years[0].total, None);
        assert!(s.years[0].months.iter().all(Option::is_none));
        let y = &s.years[1];
        assert_eq!(y.months[0], Some(1.0)); // Jan: 200 / 100
        assert_eq!(y.months[1], Some(1.0));
        assert_eq!(y.months[2], Some(1.0));
        assert_eq!(y.months[3], None);
        assert_eq!(y.total, Some(7.0)); // 800 / 100 - 1
        assert_eq!(s.month_stats[0].count, 1);
        assert_eq!(s.month_stats[0].positive_ratio, 1.0);
        assert_eq!(s.month_stats[5].count, 0);
        assert!(s.month_stats[5].mean.is_nan());
        // Daily returns: only the first day of each month moves (by +100 %).
        let all: usize = s.weekday_stats.iter().map(|w| w.count).sum();
        assert_eq!(all, close.len() - 1);
        let total_up: f64 = s
            .weekday_stats
            .iter()
            .map(|w| w.positive_ratio * w.count as f64)
            .filter(|v| v.is_finite())
            .sum();
        assert!((total_up - 3.0).abs() < 1e-12);
    }

    #[test]
    fn intraday_bars_reduce_to_the_last_close_of_the_day() {
        let day = days_from_civil(2024, 1, 31);
        let ts = vec![
            day * MS_PER_DAY,
            day * MS_PER_DAY + 3_600_000,
            (day + 1) * MS_PER_DAY,
            (day + 1) * MS_PER_DAY + 7_200_000,
        ];
        let close = vec![10.0, 20.0, 15.0, 30.0];
        let s = seasonals(&ts, &close).unwrap();
        assert_eq!(s.days, 2);
        // Feb 1 is a Thursday: 30 / 20 - 1.
        assert_eq!(s.weekday_stats[3].count, 1);
        assert!((s.weekday_stats[3].mean - 0.5).abs() < 1e-15);
        assert_eq!(s.years[0].months[1], Some(0.5));
    }

    #[test]
    fn rejects_bad_input() {
        assert!(seasonals(&[1, 2], &[1.0]).is_err());
        assert!(seasonals(&[2, 1], &[1.0, 1.0]).is_err());
        assert!(seasonals(&[1, 2], &[1.0, 0.0]).is_err());
        let empty = seasonals(&[], &[]).unwrap();
        assert!(empty.years.is_empty());
        assert_eq!(empty.month_stats.len(), 12);
        assert_eq!(empty.weekday_stats.len(), 7);
    }
}
