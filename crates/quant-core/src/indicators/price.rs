//! Price transforms: one representative price per bar.

use super::{Result, check_inputs};

/// `(open + high + low + close) / 4`. *TA-Lib `AVGPRICE`.*
pub fn avgprice(open: &[f64], high: &[f64], low: &[f64], close: &[f64]) -> Result<Vec<f64>> {
    check_inputs(&[
        ("open", open),
        ("high", high),
        ("low", low),
        ("close", close),
    ])?;
    Ok(ohlc4(open, high, low, close))
}

/// `(high + low) / 2`. *TA-Lib `MEDPRICE`.*
pub fn medprice(high: &[f64], low: &[f64]) -> Result<Vec<f64>> {
    check_inputs(&[("high", high), ("low", low)])?;
    Ok(hl2(high, low))
}

/// `(high + low + close) / 3`. *TA-Lib `TYPPRICE`.*
pub fn typprice(high: &[f64], low: &[f64], close: &[f64]) -> Result<Vec<f64>> {
    check_inputs(&[("high", high), ("low", low), ("close", close)])?;
    Ok(hlc3(high, low, close))
}

/// `(high + low + 2 close) / 4`. *TA-Lib `WCLPRICE`.*
pub fn wclprice(high: &[f64], low: &[f64], close: &[f64]) -> Result<Vec<f64>> {
    check_inputs(&[("high", high), ("low", low), ("close", close)])?;
    Ok(high
        .iter()
        .zip(low)
        .zip(close)
        .map(|((h, l), c)| (h + l + c * 2.0) / 4.0)
        .collect())
}

// Unchecked element-wise forms (callers have checked lengths and finiteness).

pub(crate) fn hl2(high: &[f64], low: &[f64]) -> Vec<f64> {
    high.iter().zip(low).map(|(h, l)| (h + l) / 2.0).collect()
}

pub(crate) fn hlc3(high: &[f64], low: &[f64], close: &[f64]) -> Vec<f64> {
    high.iter()
        .zip(low)
        .zip(close)
        .map(|((h, l), c)| (h + l + c) / 3.0)
        .collect()
}

pub(crate) fn ohlc4(open: &[f64], high: &[f64], low: &[f64], close: &[f64]) -> Vec<f64> {
    open.iter()
        .zip(high)
        .zip(low)
        .zip(close)
        .map(|(((o, h), l), c)| (o + h + l + c) / 4.0)
        .collect()
}

pub(crate) fn hlcc4(high: &[f64], low: &[f64], close: &[f64]) -> Vec<f64> {
    high.iter()
        .zip(low)
        .zip(close)
        .map(|((h, l), c)| (h + l + c + c) / 4.0)
        .collect()
}
