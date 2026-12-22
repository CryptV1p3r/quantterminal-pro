//! Numbers as text, and `str.format`.

use super::calendar::{Zone, write_date};
use super::value::Value;

/// `x` rounded half away from zero to `decimals`, as text without an exponent.
fn fixed(x: f64, decimals: usize) -> String {
    let text = format!("{x:.decimals$}");
    // Halfway cases round up here, not to even: 0.125 is 0.13.
    let scale = libm::pow(10.0, decimals as f64);
    let scaled = x * scale;
    let near = libm::round(scaled);
    if near.abs() < 9e15 && ((scaled - libm::trunc(scaled)).abs() - 0.5).abs() < 1e-9 {
        return format!("{:.decimals$}", near / scale);
    }
    text
}

fn trimmed(text: &str) -> &str {
    if text.contains('.') {
        text.trim_end_matches('0').trim_end_matches('.')
    } else {
        text
    }
}

fn unsigned_zero(text: String) -> String {
    if text.starts_with('-')
        && text
            .chars()
            .all(|c| matches!(c, '-' | '0' | '.' | ',' | '%'))
    {
        text[1..].to_owned()
    } else {
        text
    }
}

fn grouped(whole: &str) -> String {
    let mut out = String::new();
    for (i, c) in whole.chars().enumerate() {
        if i > 0 && (whole.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// A number by a pattern of `#` and `0`: `#.##`, `0.000`, `#,###.00`, `#.#%`.
pub fn by_pattern(x: f64, pattern: &str) -> String {
    if x.is_nan() {
        return "NaN".into();
    }
    let is_digit = |c: char| matches!(c, '#' | '0' | ',' | '.');
    let start = pattern.find(is_digit).unwrap_or(pattern.len());
    let end = pattern.rfind(is_digit).map_or(start, |i| i + 1);
    let (prefix, digits, suffix) = (&pattern[..start], &pattern[start..end], &pattern[end..]);
    let x = if suffix.contains('%') || prefix.contains('%') {
        x * 100.0
    } else {
        x
    };
    let (whole, part) = digits.split_once('.').unwrap_or((digits, ""));
    let least = part.chars().filter(|c| *c == '0').count();
    let text = fixed(x.abs(), part.len());
    let (mut left, right) = text
        .split_once('.')
        .map_or((text.clone(), String::new()), |(l, r)| {
            (l.to_owned(), r.to_owned())
        });
    let mut right = right;
    while right.len() > least && right.ends_with('0') {
        right.pop();
    }
    let zeros = whole.chars().filter(|c| *c == '0').count();
    if left.len() < zeros {
        left = format!("{left:0>zeros$}");
    }
    if zeros == 0 && left == "0" && !right.is_empty() && !whole.is_empty() && !whole.contains('#') {
        left.clear();
    }
    if whole.contains(',') {
        left = grouped(&left);
    }
    let sign = if x < 0.0 { "-" } else { "" };
    let dot = if right.is_empty() { "" } else { "." };
    unsigned_zero(format!("{sign}{prefix}{left}{dot}{right}{suffix}"))
}

/// Decimals of a price step: 2 for 0.01, 5 for 0.00005.
pub fn step_decimals(step: f64) -> usize {
    (0..=12)
        .find(|d| {
            let scaled = step * libm::pow(10.0, *d as f64);
            (scaled - libm::round(scaled)).abs() < 1e-6 && scaled >= 1.0 - 1e-6
        })
        .unwrap_or(8)
}

/// `1.24M`, as volumes are written.
fn volume(x: f64) -> String {
    let (size, letter) = match x.abs() {
        a if a >= 1e12 => (1e12, "T"),
        a if a >= 1e9 => (1e9, "B"),
        a if a >= 1e6 => (1e6, "M"),
        a if a >= 1e3 => (1e3, "K"),
        _ => (1.0, ""),
    };
    format!("{}{letter}", trimmed(&fixed(x / size, 3)))
}

/// `str.tostring(number, format)`.
pub fn number(x: f64, format: Option<&str>, step: f64) -> String {
    if x.is_nan() {
        return "NaN".into();
    }
    match format {
        None => unsigned_zero(trimmed(&fixed(x, 10)).to_owned()),
        Some("mintick") => fixed(libm::round(x / step) * step, step_decimals(step)),
        Some("percent") => format!("{}%", fixed(x, 2)),
        Some("volume") => volume(x),
        Some(pattern) => by_pattern(x, pattern),
    }
}

/// Any value as text.
pub fn plain(value: &Value) -> String {
    match value {
        Value::Na => "NaN".into(),
        Value::Num(x) => number(*x, None, 1.0),
        Value::Bool(b) => b.to_string(),
        Value::Str(text) => text.to_string(),
        Value::Color(rgba) => format!("#{rgba:08X}"),
        Value::Ref(id) => format!("#{id}"),
        Value::Tuple(items) => {
            let items: Vec<String> = items.iter().map(plain).collect();
            format!("[{}]", items.join(", "))
        }
    }
}

/// `str.format("{0} at {1,number,#.##}", …)`.
pub fn format(
    pattern: &str,
    args: &[Value],
    text_of: impl Fn(&Value) -> String,
) -> Result<String, String> {
    let chars: Vec<char> = pattern.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '\'' => {
                // `''` is an apostrophe; text between single ones stands as it is.
                let close = chars[i + 1..]
                    .iter()
                    .position(|c| *c == '\'')
                    .map(|p| i + 1 + p);
                match close {
                    Some(close) if close == i + 1 => out.push('\''),
                    Some(close) => out.extend(&chars[i + 1..close]),
                    None => out.extend(&chars[i + 1..]),
                }
                i = close.unwrap_or(chars.len()) + 1;
            }
            '{' => {
                let close = chars[i..]
                    .iter()
                    .position(|c| *c == '}')
                    .ok_or("A \"{\" has no \"}\"")?
                    + i;
                let inside: String = chars[i + 1..close].iter().collect();
                let mut parts = inside.splitn(3, ',').map(str::trim);
                let index: usize = parts.next().and_then(|n| n.parse().ok()).ok_or_else(|| {
                    format!("\"{{{inside}}}\" does not name a value: write {{0}} for the first")
                })?;
                let value = args.get(index).ok_or_else(|| {
                    format!("{{{index}}} has no value: {} were given", args.len())
                })?;
                let (kind, style) = (parts.next(), parts.next());
                out.push_str(&match (kind, value) {
                    (Some("number"), Value::Num(x)) => match style {
                        None => by_pattern(*x, "#,##0.###"),
                        Some("integer") => by_pattern(*x, "#,##0"),
                        Some("percent") => by_pattern(*x, "#,##0%"),
                        Some("currency") => by_pattern(*x, "$#,##0.00"),
                        Some(pattern) => by_pattern(*x, pattern),
                    },
                    (Some("date" | "time"), Value::Num(x)) if !x.is_nan() => {
                        let default = if kind == Some("date") {
                            "yyyy-MM-dd"
                        } else {
                            "HH:mm:ss"
                        };
                        // Milliseconds since 1970 are far inside i64.
                        #[allow(clippy::cast_possible_truncation)]
                        write_date(&Zone::Fixed(0).at(*x as i64), style.unwrap_or(default))
                    }
                    (None, Value::Num(x)) => by_pattern(*x, "#,##0.###"),
                    _ => text_of(value),
                });
                i = close + 1;
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_without_a_format() {
        let text = |x| number(x, None, 0.01);
        assert_eq!(text(5.0), "5");
        assert_eq!(text(0.1 + 0.2), "0.3");
        assert_eq!(text(-0.0), "0");
        assert_eq!(text(1e-7), "0.0000001");
        assert_eq!(text(123_456_789_012.5), "123456789012.5");
        assert_eq!(text(f64::NAN), "NaN");
    }

    #[test]
    fn patterns_and_named_formats() {
        assert_eq!(by_pattern(1234.5, "#.##"), "1234.5");
        assert_eq!(by_pattern(1234.5, "#.00"), "1234.50");
        assert_eq!(by_pattern(1_234_567.891, "#,###.##"), "1,234,567.89");
        assert_eq!(by_pattern(7.0, "000"), "007");
        assert_eq!(by_pattern(0.125, "#.##%"), "12.5%");
        assert_eq!(by_pattern(0.125, "#.##"), "0.13");
        assert_eq!(by_pattern(-0.001, "#.##"), "0");
        assert_eq!(number(68_123.456, Some("mintick"), 0.05), "68123.45");
        assert_eq!(number(12.345, Some("percent"), 0.01), "12.35%");
        assert_eq!(number(1_240_000.0, Some("volume"), 0.01), "1.24M");
        assert_eq!(step_decimals(0.25), 2);
        assert_eq!(step_decimals(1.0), 0);
    }

    #[test]
    fn templates() {
        let args = [
            Value::Num(1_340_000.25),
            Value::text("BTC"),
            Value::Num(1.0),
        ];
        let text = |pattern: &str| format(pattern, &args, plain);
        assert_eq!(text("{1}: {0}").unwrap(), "BTC: 1,340,000.25");
        assert_eq!(
            text("{0,number,#.#} it''s '{0}'").unwrap(),
            "1340000.3 it's {0}"
        );
        assert!(text("{4}").is_err());
    }
}
