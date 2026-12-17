//! Distribution views: the volume profile and cumulative volume delta.

use serde::Serialize;

use super::{IndicatorError, Result, check_inputs, check_period, check_range};
use crate::columnar::views::TickColumns;

/// Volume traded at each price row of a range, with its point of control and value area.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct VolumeProfile {
    /// Lowest price covered (the lowest low).
    pub bottom: f64,
    /// Highest price covered (the highest high).
    pub top: f64,
    /// Volume per row, from the bottom row up; every row is `(top - bottom) / rows` tall.
    pub row_volumes: Vec<f64>,
    /// Row with the most volume (the lowest such row on a tie).
    pub poc_row: usize,
    /// Lowest row of the value area.
    pub value_area_low_row: usize,
    /// Highest row of the value area.
    pub value_area_high_row: usize,
}

impl VolumeProfile {
    /// Height of one row.
    pub fn row_height(&self) -> f64 {
        (self.top - self.bottom) / self.row_volumes.len() as f64
    }

    /// `(low, high)` price bounds of a row.
    pub fn row_bounds(&self, row: usize) -> (f64, f64) {
        let h = self.row_height();
        let low = self.bottom + row as f64 * h;
        let high = if row + 1 == self.row_volumes.len() {
            self.top
        } else {
            self.bottom + (row + 1) as f64 * h
        };
        (low, high)
    }

    /// Total volume in the profile.
    pub fn total_volume(&self) -> f64 {
        self.row_volumes.iter().sum()
    }
}

/// Builds a volume profile with `rows` equal-height rows between the lowest low and the
/// highest high. A bar's volume is spread over its `[low, high]` range in proportion to the
/// overlap with each row; a bar without range (or a trade, passed with `high = low = price`)
/// puts all of it in the row holding its price. The value area grows from the point of
/// control one row at a time towards the side with more volume (both sides on a tie) until it
/// holds `value_area` of the total (0.7 is the usual 70%).
pub fn volume_profile(
    high: &[f64],
    low: &[f64],
    volume: &[f64],
    rows: usize,
    value_area: f64,
) -> Result<VolumeProfile> {
    check_period("rows", rows, 1)?;
    check_range("value_area", value_area, 0.0, 1.0)?;
    check_inputs(&[("high", high), ("low", low), ("volume", volume)])?;
    if let Some(index) = high.iter().zip(low).position(|(h, l)| h < l) {
        return Err(IndicatorError::InvalidParameter {
            name: "high",
            value: format!("{} at index {index}", high[index]),
            expected: format!("high >= low ({})", low[index]),
        });
    }
    let (Some(top), Some(bottom)) = (
        high.iter().copied().reduce(f64::max),
        low.iter().copied().reduce(f64::min),
    ) else {
        return Ok(VolumeProfile {
            bottom: f64::NAN,
            top: f64::NAN,
            row_volumes: vec![0.0; rows],
            poc_row: 0,
            value_area_low_row: 0,
            value_area_high_row: 0,
        });
    };
    let width = (top - bottom) / rows as f64;
    let last = rows - 1;
    let mut vols = vec![0.0; rows];
    for ((&hi, &lo), &vol) in high.iter().zip(low).zip(volume) {
        if hi == lo {
            let row = if width == 0.0 {
                0
            } else {
                ((hi - bottom) / width) as usize
            };
            vols[row.min(last)] += vol;
            continue;
        }
        for (k, slot) in vols.iter_mut().enumerate() {
            let b_lo = bottom + k as f64 * width;
            let b_hi = if k == last {
                top
            } else {
                bottom + (k + 1) as f64 * width
            };
            let overlap = hi.min(b_hi) - lo.max(b_lo);
            if overlap > 0.0 {
                *slot += vol * overlap / (hi - lo);
            }
        }
    }
    let (poc, lo_row, hi_row) = value_area_rows(&vols, value_area);
    Ok(VolumeProfile {
        bottom,
        top,
        row_volumes: vols,
        poc_row: poc,
        value_area_low_row: lo_row,
        value_area_high_row: hi_row,
    })
}

/// Point of control and value area of a row distribution: `(poc, low_row, high_row)`.
///
/// The point of control is the row with the most volume (the lowest such row on a tie). The
/// value area grows from it one row at a time towards the side with more volume (both sides on
/// a tie) until it holds `value_area` of the total. An empty slice gives `(0, 0, 0)`.
pub fn value_area_rows(vols: &[f64], value_area: f64) -> (usize, usize, usize) {
    if vols.is_empty() {
        return (0, 0, 0);
    }
    let last = vols.len() - 1;
    let mut poc = 0;
    for (k, &v) in vols.iter().enumerate() {
        if v > vols[poc] {
            poc = k;
        }
    }
    let target = value_area * vols.iter().sum::<f64>();
    let (mut lo_row, mut hi_row) = (poc, poc);
    let mut acc = vols[poc];
    while acc < target && (lo_row > 0 || hi_row < last) {
        let above = if hi_row < last {
            vols[hi_row + 1]
        } else {
            -1.0
        };
        let below = if lo_row > 0 { vols[lo_row - 1] } else { -1.0 };
        if above >= below {
            hi_row += 1;
            acc += above;
        }
        if below >= above {
            lo_row -= 1;
            acc += below;
        }
    }
    (poc, lo_row, hi_row)
}

/// Running sum of aggressor-signed trade sizes (`+size` for buys, `-size` for sells).
pub fn cumulative_volume_delta(signed_sizes: &[f64]) -> Result<Vec<f64>> {
    check_inputs(&[("signed_sizes", signed_sizes)])?;
    let mut total = 0.0;
    Ok(signed_sizes
        .iter()
        .map(|s| {
            total += s;
            total
        })
        .collect())
}

/// Cumulative volume delta of canonical ticks, in row order.
pub fn cumulative_volume_delta_ticks(ticks: &TickColumns<'_>) -> Result<Vec<f64>> {
    let signed = (0..ticks.len())
        .map(|row| {
            ticks
                .signed_size(row)
                .ok_or_else(|| IndicatorError::InvalidParameter {
                    name: "aggressor_side",
                    value: format!("{:?} at row {row}", ticks.aggressor_side.value(row)),
                    expected: "BUY or SELL".to_owned(),
                })
        })
        .collect::<Result<Vec<f64>>>()?;
    cumulative_volume_delta(&signed)
}
