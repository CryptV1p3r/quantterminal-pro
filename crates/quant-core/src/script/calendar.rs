//! Dates, time zones, timeframes and sessions.
//!
//! The core holds no time zone database. `UTC`, `GMT+3` and the like are read here; for names
//! such as `America/New_York` the host passes the offsets that apply over the chart's bars.

use std::rc::Rc;

const DAY: i64 = 86_400_000;
const MINUTE: i64 = 60_000;

/// A date and a time of day.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Moment {
    /// Year.
    pub year: i64,
    /// Month, 1–12.
    pub month: i64,
    /// Day of the month, 1–31.
    pub day: i64,
    /// Hour, 0–23.
    pub hour: i64,
    /// Minute, 0–59.
    pub minute: i64,
    /// Second, 0–59.
    pub second: i64,
    /// 1 on Sundays to 7 on Saturdays.
    pub weekday: i64,
    /// Offset from UTC in minutes.
    pub offset: i32,
}

/// `(year, month, day)` of a day counted from 1970-01-01 (H. Hinnant's `civil_from_days`).
fn civil(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (
        yoe + era * 400 + i64::from(month <= 2),
        month,
        doy - (153 * mp + 2) / 5 + 1,
    )
}

/// Days from 1970-01-01 to a date; months and days outside their range carry over.
fn days(year: i64, month: i64, day: i64) -> i64 {
    let months = year * 12 + month - 1;
    let (year, month) = (months.div_euclid(12), months.rem_euclid(12) + 1);
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468 + day - 1
}

/// Offsets of a time zone.
#[derive(Debug, Clone, PartialEq)]
pub enum Zone {
    /// The same all year, in minutes.
    Fixed(i32),
    /// Offsets in minutes and the times they start at, oldest first.
    Table(Rc<[(i64, i32)]>),
}

impl Zone {
    /// `UTC`, `Etc/UTC`, `GMT-3`, `UTC+05:30`; `None` for names that need a table.
    pub fn parse(name: &str) -> Option<Self> {
        let name = name.trim();
        let rest = ["Etc/UTC", "Etc/GMT", "UTC", "GMT"]
            .iter()
            .find_map(|p| name.strip_prefix(p));
        let Some(rest) = rest else {
            return name.is_empty().then_some(Self::Fixed(0));
        };
        if rest.is_empty() {
            return Some(Self::Fixed(0));
        }
        // POSIX names count the other way: `Etc/GMT+5` is five hours behind UTC.
        let flip = if name.starts_with("Etc/") { -1 } else { 1 };
        let sign = match rest.chars().next()? {
            '+' => 1,
            '-' => -1,
            _ => return None,
        };
        let digits = &rest[1..];
        let (hours, minutes) = match digits.split_once(':') {
            Some((h, m)) => (h.parse::<i32>().ok()?, m.parse::<i32>().ok()?),
            None if digits.len() == 4 => (digits[..2].parse().ok()?, digits[2..].parse().ok()?),
            None => (digits.parse::<i32>().ok()?, 0),
        };
        (hours <= 14 && minutes < 60).then_some(Self::Fixed(flip * sign * (hours * 60 + minutes)))
    }

    /// Minutes ahead of UTC at `ts`.
    pub fn offset(&self, ts: i64) -> i32 {
        match self {
            Self::Fixed(minutes) => *minutes,
            Self::Table(steps) => {
                let after = steps.partition_point(|(from, _)| *from <= ts);
                steps
                    .get(after.saturating_sub(1))
                    .map_or(0, |(_, minutes)| *minutes)
            }
        }
    }

    /// The clock of the zone at `ts`.
    pub fn at(&self, ts: i64) -> Moment {
        let offset = self.offset(ts);
        let local = ts + i64::from(offset) * MINUTE;
        let day_number = local.div_euclid(DAY);
        let (year, month, day) = civil(day_number);
        let seconds = local.rem_euclid(DAY) / 1000;
        Moment {
            year,
            month,
            day,
            hour: seconds / 3600,
            minute: seconds / 60 % 60,
            second: seconds % 60,
            // 1970-01-01 was a Thursday.
            weekday: (day_number + 4).rem_euclid(7) + 1,
            offset,
        }
    }

    /// The time at which the zone's clock shows a date and time.
    pub fn time(&self, [year, month, day, hour, minute, second]: [i64; 6]) -> i64 {
        let local =
            days(year, month, day) * DAY + hour * 60 * MINUTE + minute * MINUTE + second * 1000;
        let guess = local - i64::from(self.offset(local)) * MINUTE;
        local - i64::from(self.offset(guess)) * MINUTE
    }
}

/// ISO week number of a date.
pub fn week_of_year(m: &Moment) -> i64 {
    let day_number = days(m.year, m.month, m.day);
    // The week belongs to the year its Thursday is in.
    let thursday = day_number - (day_number + 3).rem_euclid(7) + 3;
    let (year, _, _) = civil(thursday);
    (thursday - days(year, 1, 1)) / 7 + 1
}

/// The unit of a timeframe.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unit {
    /// Seconds.
    Second,
    /// Minutes.
    Minute,
    /// Days.
    Day,
    /// Weeks, from Monday.
    Week,
    /// Months.
    Month,
}

/// A timeframe: how many of which unit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Timeframe {
    /// How many.
    pub count: i64,
    /// Of what.
    pub unit: Unit,
}

impl Timeframe {
    /// As scripts write it: `5`, `240`, `1D`, `D`, `W`, `3M`, `15S`.
    pub fn parse(text: &str) -> Option<Self> {
        let text = text.trim();
        let digits = text.trim_end_matches(|c: char| c.is_ascii_alphabetic());
        let count = if digits.is_empty() {
            1
        } else {
            digits.parse().ok().filter(|n| (1..=1440).contains(n))?
        };
        let unit = match &text[digits.len()..] {
            "" if !digits.is_empty() => Unit::Minute,
            "S" => Unit::Second,
            "D" => Unit::Day,
            "W" => Unit::Week,
            "M" => Unit::Month,
            _ => return None,
        };
        Some(Self { count, unit })
    }

    /// As the bars of the app name it: `5m`, `4h`, `1d`, `1w`, `1M`.
    pub fn of_bars(text: &str) -> Option<Self> {
        let digits = text.trim_end_matches(|c: char| c.is_ascii_alphabetic());
        let count: i64 = digits.parse().ok().filter(|n| (1..=1440).contains(n))?;
        let (count, unit) = match &text[digits.len()..] {
            "s" => (count, Unit::Second),
            "m" => (count, Unit::Minute),
            "h" => (count * 60, Unit::Minute),
            "d" => (count, Unit::Day),
            "w" => (count, Unit::Week),
            "M" => (count, Unit::Month),
            _ => return None,
        };
        Some(Self { count, unit })
    }

    /// As scripts read it: `5`, `240`, and `1D` or, before version 6, `D`.
    pub fn text(self, version: u32) -> String {
        let unit = match self.unit {
            Unit::Minute => return self.count.to_string(),
            Unit::Second => "S",
            Unit::Day => "D",
            Unit::Week => "W",
            Unit::Month => "M",
        };
        if self.count == 1 && version < 6 {
            unit.to_owned()
        } else {
            format!("{}{unit}", self.count)
        }
    }

    /// Its length in seconds; a month counts as a twelfth of a year.
    pub fn seconds(self) -> i64 {
        self.count
            * match self.unit {
                Unit::Second => 1,
                Unit::Minute => 60,
                Unit::Day => 86_400,
                Unit::Week => 604_800,
                Unit::Month => 2_628_003,
            }
    }

    /// The timeframe of this many seconds, rounded up to one that can be written.
    pub fn of_seconds(seconds: i64) -> Self {
        let up = |unit: i64| (seconds + unit - 1) / unit;
        let (count, unit) = match seconds {
            i64::MIN..60 => (seconds.max(1), Unit::Second),
            60..86_400 => (up(60), Unit::Minute),
            86_400..604_800 => (up(86_400), Unit::Day),
            604_800..2_628_003 => (up(604_800), Unit::Week),
            _ => (up(2_628_003).min(12), Unit::Month),
        };
        Self { count, unit }
    }

    /// When the bar of this timeframe that contains `ts` opens and closes. Bars inside a day
    /// count from its midnight, weeks from Monday.
    pub fn bar(self, ts: i64, zone: &Zone) -> (i64, i64) {
        let shift = i64::from(zone.offset(ts)) * MINUTE;
        let local = ts + shift;
        let day = local.div_euclid(DAY);
        let (open, close) = match self.unit {
            Unit::Second | Unit::Minute => {
                let step = self.seconds() * 1000;
                let midnight = day * DAY;
                let open = midnight + (local - midnight).div_euclid(step) * step;
                (open, (open + step).min(midnight + DAY.max(step)))
            }
            Unit::Day => {
                let first = day.div_euclid(self.count) * self.count;
                (first * DAY, (first + self.count) * DAY)
            }
            Unit::Week => {
                let week = (day + 3).div_euclid(7).div_euclid(self.count) * self.count;
                ((week * 7 - 3) * DAY, ((week + self.count) * 7 - 3) * DAY)
            }
            Unit::Month => {
                let (year, month, _) = civil(day);
                let first = (year * 12 + month - 1).div_euclid(self.count) * self.count;
                let start =
                    |months: i64| days(months.div_euclid(12), months.rem_euclid(12) + 1, 1) * DAY;
                (start(first), start(first + self.count))
            }
        };
        (open - shift, close - shift)
    }
}

/// Times of day on days of the week: `0930-1600:23456`, several separated by commas.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Session {
    /// Minutes of the day from and to.
    ranges: Vec<(i64, i64)>,
    /// Days, 1 for Sunday.
    days: Vec<i64>,
}

impl Session {
    /// Reads it; `None` when it is not one.
    pub fn parse(text: &str) -> Option<Self> {
        let text = text.trim();
        if text == "24x7" {
            return Some(Self {
                ranges: vec![(0, 1440)],
                days: (1..=7).collect(),
            });
        }
        let (times, day_part) = text.split_once(':').unwrap_or((text, "1234567"));
        let clock = |t: &str| {
            let t = t.trim();
            if t.len() != 4 {
                return None;
            }
            let (h, m): (i64, i64) = (t.get(..2)?.parse().ok()?, t.get(2..)?.parse().ok()?);
            (h <= 24 && m < 60).then_some(h * 60 + m)
        };
        let ranges = times
            .split(',')
            .map(|range| {
                let (from, to) = range.split_once('-')?;
                Some((clock(from)?, clock(to)?))
            })
            .collect::<Option<Vec<_>>>()?;
        let days = day_part
            .chars()
            .map(|c| {
                c.to_digit(10)
                    .map(i64::from)
                    .filter(|d| (1..=7).contains(d))
            })
            .collect::<Option<Vec<_>>>()?;
        Some(Self { ranges, days })
    }

    /// Whether a bar that opens at `m` belongs to it. A range over midnight belongs to the day
    /// it ends on.
    pub fn holds(&self, m: &Moment) -> bool {
        let minute = m.hour * 60 + m.minute;
        self.ranges.iter().any(|&(from, to)| {
            let (inside, day) = if from < to {
                ((from..to).contains(&minute), m.weekday)
            } else if minute >= from {
                (true, m.weekday % 7 + 1)
            } else {
                (minute < to, m.weekday)
            };
            inside && self.days.contains(&day)
        })
    }
}

const MONTHS: [&str; 12] = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];
const WEEKDAYS: [&str; 7] = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
];

/// `HHMM` or `HH:MM` after a sign.
fn read_offset(text: &str) -> Option<i32> {
    match text {
        "Z" | "GMT" | "UTC" => Some(0),
        _ => match Zone::parse(&format!("UTC{text}"))? {
            Zone::Fixed(minutes) => Some(minutes),
            Zone::Table(_) => None,
        },
    }
}

/// Reads `2024-02-29`, `2024-02-29T14:30:00+01:00`, `29 Feb 2024 14:30 +0000`, `Feb 29 2024`.
/// Without an offset the time is UTC.
pub fn read_date(text: &str) -> Option<i64> {
    let text = text.trim().replace(',', " ");
    let mut parts: Vec<&str> = text.split_whitespace().collect();
    if let [first, ..] = parts.as_slice()
        && WEEKDAYS
            .iter()
            .any(|d| d[..3].eq_ignore_ascii_case(first) || d.eq_ignore_ascii_case(first))
    {
        parts.remove(0);
    }
    let mut date: Option<(i64, i64, i64)> = None;
    let mut clock = [0_i64; 3];
    let mut offset = 0;
    let mut numbers: Vec<i64> = Vec::new();
    let mut month = None;
    let read_clock = |text: &str| -> Option<[i64; 3]> {
        let mut out = [0; 3];
        for (i, part) in text.split(':').enumerate() {
            *out.get_mut(i)? = part.split('.').next()?.parse().ok()?;
        }
        Some(out)
    };
    for part in parts {
        if part.len() >= 10 && part.as_bytes()[4] == b'-' {
            let (day_part, rest) = part.split_once('T').unwrap_or((part, ""));
            let ymd: Vec<i64> = day_part
                .split('-')
                .map(|x| x.parse().ok())
                .collect::<Option<_>>()?;
            let [y, m, d] = ymd[..] else { return None };
            date = Some((y, m, d));
            if !rest.is_empty() {
                let split = rest.find(['Z', '+', '-']).unwrap_or(rest.len());
                clock = read_clock(&rest[..split])?;
                if split < rest.len() {
                    offset = read_offset(&rest[split..])?;
                }
            }
        } else if part.contains(':') && !part.starts_with(['+', '-']) {
            clock = read_clock(part)?;
        } else if let Some(i) = MONTHS.iter().position(|m| {
            part.len() >= 3
                && m.to_ascii_lowercase()
                    .starts_with(&part.to_ascii_lowercase())
        }) {
            month = Some(i64::try_from(i).ok()? + 1);
        } else if let Ok(number) = part.trim_start_matches('+').parse::<i64>()
            && !part.starts_with(['+', '-'])
        {
            numbers.push(number);
        } else {
            offset = read_offset(part)?;
        }
    }
    let (y, m, d) = match (date, month, &numbers[..]) {
        (Some(date), _, _) => date,
        (None, Some(m), [d, y]) => (*y, m, *d),
        _ => return None,
    };
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    Some(Zone::Fixed(offset).time([y, m, d, clock[0], clock[1], clock[2]]))
}

/// Writes a time by a pattern of letters: `yyyy-MM-dd HH:mm`, `EEE d MMM`, `h:mm a`. Text
/// between apostrophes stands as it is.
pub fn write_date(m: &Moment, pattern: &str) -> String {
    let chars: Vec<char> = pattern.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '\'' {
            let close = chars[i + 1..]
                .iter()
                .position(|c| *c == '\'')
                .map_or(chars.len(), |p| i + 1 + p);
            if close == i + 1 {
                out.push('\'');
            } else {
                out.extend(&chars[i + 1..close]);
            }
            i = close + 1;
            continue;
        }
        let run = chars[i..].iter().take_while(|x| **x == c).count();
        let mut number = |n: i64| out.push_str(&format!("{n:0run$}"));
        let name = |names: &[&str], n: i64| {
            usize::try_from(n - 1)
                .ok()
                .and_then(|n| names.get(n))
                .copied()
                .unwrap_or("")
                .to_owned()
        };
        match c {
            'y' if run == 2 => number(m.year.rem_euclid(100)),
            'y' => number(m.year),
            'M' if run >= 4 => out.push_str(&name(&MONTHS, m.month)),
            'M' if run == 3 => out.push_str(&name(&MONTHS, m.month)[..3]),
            'M' => number(m.month),
            'd' => number(m.day),
            'H' => number(m.hour),
            'h' => number((m.hour + 11) % 12 + 1),
            'm' => number(m.minute),
            's' => number(m.second),
            'S' => number(0),
            'w' => number(week_of_year(m)),
            'a' => out.push_str(if m.hour < 12 { "AM" } else { "PM" }),
            'E' if run >= 4 => out.push_str(&name(&WEEKDAYS, m.weekday)),
            'E' => out.push_str(&name(&WEEKDAYS, m.weekday)[..3]),
            'Z' | 'z' | 'X' => {
                let sign = if m.offset < 0 { '-' } else { '+' };
                out.push_str(&format!(
                    "{sign}{:02}{:02}",
                    m.offset.abs() / 60,
                    m.offset.abs() % 60
                ));
            }
            _ => out.extend(&chars[i..i + run]),
        }
        i += run;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const LEAP: i64 = 1_709_217_000_000; // 2024-02-29T14:30:00Z, a Thursday

    #[test]
    fn dates_round_trip() {
        let m = Zone::Fixed(0).at(LEAP);
        assert_eq!(
            (m.year, m.month, m.day, m.hour, m.minute, m.weekday),
            (2024, 2, 29, 14, 30, 5)
        );
        assert_eq!(Zone::Fixed(0).time([2024, 2, 29, 14, 30, 0]), LEAP);
        assert_eq!(Zone::Fixed(0).time([2023, 14, 29, 14, 30, 0]), LEAP);
        assert_eq!(week_of_year(&m), 9);
        assert_eq!(
            week_of_year(&Zone::Fixed(0).at(Zone::Fixed(0).time([2021, 1, 3, 0, 0, 0]))),
            53
        );
    }

    #[test]
    fn zones_by_offset_and_by_table() {
        assert_eq!(Zone::parse("GMT-3"), Some(Zone::Fixed(-180)));
        assert_eq!(Zone::parse("UTC+05:30"), Some(Zone::Fixed(330)));
        assert_eq!(Zone::parse("Etc/GMT+5"), Some(Zone::Fixed(-300)));
        assert_eq!(Zone::parse("America/New_York"), None);
        let new_york = Zone::Table([(0, -300), (1_710_054_000_000, -240)].into());
        assert_eq!(new_york.at(LEAP).hour, 9);
        // The night the clocks change: 03:00 on March 10 is 07:00 UTC.
        assert_eq!(new_york.time([2024, 3, 10, 3, 0, 0]), 1_710_054_000_000);
    }

    #[test]
    fn date_texts() {
        for text in [
            "2024-02-29T14:30:00Z",
            "2024-02-29T15:30:00+01:00",
            "29 Feb 2024 14:30 +0000",
            "Thu, 29 Feb 2024 14:30:00 GMT",
            "Feb 29 2024 14:30",
        ] {
            assert_eq!(read_date(text), Some(LEAP), "{text}");
        }
        assert_eq!(
            read_date("2024-02-29"),
            Some(LEAP - 14 * 3_600_000 - 30 * MINUTE)
        );
        assert_eq!(read_date("soon"), None);
    }

    #[test]
    fn patterns() {
        let m = Zone::Fixed(-90).at(LEAP);
        assert_eq!(
            write_date(&m, "yyyy-MM-dd'T'HH:mm:ssZ"),
            "2024-02-29T13:00:00-0130"
        );
        assert_eq!(
            write_date(&m, "EEE d MMM yy, h:mm a"),
            "Thu 29 Feb 24, 1:00 PM"
        );
    }

    #[test]
    fn timeframes() {
        assert_eq!(Timeframe::parse("240"), Timeframe::of_bars("4h"));
        assert_eq!(Timeframe::parse("D").map(|t| t.text(6)), Some("1D".into()));
        assert_eq!(Timeframe::parse("D").map(|t| t.text(5)), Some("D".into()));
        assert_eq!(Timeframe::parse("4h"), None);
        let bar = |tf: &str| Timeframe::parse(tf).unwrap().bar(LEAP, &Zone::Fixed(0));
        assert_eq!(bar("60").0, LEAP - 30 * MINUTE);
        assert_eq!(bar("1M"), (1_706_745_600_000, 1_709_251_200_000));
        assert_eq!(Zone::Fixed(0).at(bar("1W").0).weekday, 2);
        assert_eq!(
            Timeframe::of_seconds(14_400),
            Timeframe {
                count: 240,
                unit: Unit::Minute
            }
        );
    }

    #[test]
    fn sessions() {
        let at = |text: &str, zone: i32| {
            Session::parse(text)
                .unwrap()
                .holds(&Zone::Fixed(zone).at(LEAP))
        };
        assert!(at("0930-1600:23456", 0));
        assert!(!at("0930-1430", 0));
        assert!(!at("0930-1600:17", 0));
        // Over midnight: Thursday afternoon belongs to Friday.
        assert!(at("1400-0200:6", 0));
        assert!(!at("1400-0200:5", 0));
        assert!(Session::parse("9:30-16:00").is_none());
    }
}
