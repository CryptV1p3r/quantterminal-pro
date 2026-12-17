//! Rolling z-score of the close: `z = (close - mean) / sd` over the last `period` closes, with
//! the population standard deviation (`z = 0` when the window is flat). Outputs `z` and `mean`;
//! both are `NaN` for the first `period - 1` bars.
#![no_std]

use qt_module_sdk as sdk;

sdk::manifest!(
    br#"{"abi":1,"kind":"indicator","name":"Close z-score","version":"1.0.0","description":"How many standard deviations the close sits from its rolling mean.","params":{"period":{"default":20,"min":5,"max":200,"step":1,"integer":true}},"outputs":["z","mean"]}"#
);

#[unsafe(no_mangle)]
pub extern "C" fn qt_alloc(bytes: i32) -> i32 {
    sdk::alloc(bytes as usize) as i32
}

#[unsafe(no_mangle)]
pub extern "C" fn qt_indicator(n: i32, params: i32, bars: i32, out: i32) -> i32 {
    let n = n as usize;
    let period = unsafe { sdk::column(params as usize, 1) }[0];
    if !(2.0..=100_000.0).contains(&period) || period != (period as u32) as f64 {
        return 1;
    }
    let p = period as usize;
    let bars = unsafe { sdk::bars(bars as usize, n, n) };
    let z = unsafe { sdk::column_mut(out as usize, n) };
    let mean_out = unsafe { sdk::column_mut(out as usize + n * 8, n) };
    for t in 0..n {
        if t + 1 < p {
            z[t] = f64::NAN;
            mean_out[t] = f64::NAN;
            continue;
        }
        let window = &bars.close[t + 1 - p..=t];
        let mean = window.iter().sum::<f64>() / period;
        let var = window.iter().map(|x| (x - mean) * (x - mean)).sum::<f64>() / period;
        let sd = sdk::sqrt(var);
        mean_out[t] = mean;
        z[t] = if sd == 0.0 {
            0.0
        } else {
            (bars.close[t] - mean) / sd
        };
    }
    0
}
