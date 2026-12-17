//! EMA cross with an ATR stop, written as a sandboxed strategy. It trades exactly like the
//! `ema_cross` sample specification: long when EMA(fast) crosses above EMA(slow) and the
//! ATR(14) stop is ready, flat when it crosses back below, stop `stop_atr` ATRs from the fill.
//! EMAs are seeded with the SMA of their first `period` closes and ATR is Wilder's average of
//! the true range from bar 1 (TA-Lib), updated one bar at a time.
#![no_std]

use core::sync::atomic::{AtomicUsize, Ordering};

use qt_module_sdk as sdk;

sdk::manifest!(
    br#"{"abi":1,"kind":"strategy","name":"EMA Cross (sandboxed)","version":"1.0.0","description":"Long on a fast/slow EMA cross above, flat on the cross below, ATR stop.","params":{"fast":{"default":12,"min":6,"max":30,"step":2,"integer":true},"slow":{"default":26,"min":20,"max":80,"step":5,"integer":true},"stop_atr":{"default":3,"min":2,"max":4,"step":0.5}},"constraints":[{"lt":["fast","slow"]}]}"#
);

const ATR_PERIOD: usize = 14;

struct State {
    bars: usize,
    capacity: usize,
    intent: usize,
    fast: usize,
    slow: usize,
    stop_atr: f64,
    fast_ema: f64,
    slow_ema: f64,
    atr: f64,
}

static STATE: AtomicUsize = AtomicUsize::new(0);

fn state() -> &'static mut State {
    // SAFETY: qt_init stores the address of a State it allocated and wrote.
    unsafe { &mut *(STATE.load(Ordering::Relaxed) as *mut State) }
}

#[unsafe(no_mangle)]
pub extern "C" fn qt_alloc(bytes: i32) -> i32 {
    sdk::alloc(bytes as usize) as i32
}

#[unsafe(no_mangle)]
pub extern "C" fn qt_init(params: i32, bars: i32, capacity: i32, intent: i32) -> i32 {
    // Parameters in name order: fast, slow, stop_atr.
    let p = unsafe { sdk::column(params as usize, 3) };
    let whole = |x: f64| (1.0..=100_000.0).contains(&x) && x == (x as u32) as f64;
    if !(whole(p[0]) && whole(p[1]) && p[2] > 0.0 && p[2].is_finite()) {
        return 1;
    }
    let at = sdk::alloc(core::mem::size_of::<State>());
    if at == 0 {
        return 2;
    }
    let s = State {
        bars: bars as usize,
        capacity: capacity as usize,
        intent: intent as usize,
        fast: p[0] as usize,
        slow: p[1] as usize,
        stop_atr: p[2],
        fast_ema: f64::NAN,
        slow_ema: f64::NAN,
        atr: f64::NAN,
    };
    // SAFETY: `at` is fresh memory of State's size, page aligned.
    unsafe { (at as *mut State).write(s) };
    STATE.store(at, Ordering::Relaxed);
    0
}

/// EMA after bar `i` (`NaN` until the seed bar `n - 1`).
fn ema_step(x: &[f64], i: usize, n: usize, prev: f64) -> f64 {
    if i + 1 < n {
        f64::NAN
    } else if i + 1 == n {
        x[..n].iter().sum::<f64>() / n as f64
    } else {
        (x[i] - prev) * (2.0 / (n as f64 + 1.0)) + prev
    }
}

fn true_range(high: f64, low: f64, prev_close: f64) -> f64 {
    let mut tr = high - low;
    let up = (high - prev_close).abs();
    if up > tr {
        tr = up;
    }
    let down = (low - prev_close).abs();
    if down > tr {
        tr = down;
    }
    tr
}

fn crossed(prev: (f64, f64), now: (f64, f64), above: bool) -> bool {
    let finite = prev.0.is_finite() && prev.1.is_finite() && now.0.is_finite() && now.1.is_finite();
    finite
        && if above {
            prev.0 <= prev.1 && now.0 > now.1
        } else {
            prev.0 >= prev.1 && now.0 < now.1
        }
}

#[unsafe(no_mangle)]
pub extern "C" fn qt_on_bar(index: i32, position: i32) -> i32 {
    let s = state();
    let i = index as usize;
    let b = unsafe { sdk::bars(s.bars, s.capacity, i + 1) };
    let prev = (s.fast_ema, s.slow_ema);
    s.fast_ema = ema_step(b.close, i, s.fast, s.fast_ema);
    s.slow_ema = ema_step(b.close, i, s.slow, s.slow_ema);
    if i >= ATR_PERIOD {
        if i == ATR_PERIOD {
            let window: f64 = (1..=ATR_PERIOD)
                .map(|t| true_range(b.high[t], b.low[t], b.close[t - 1]))
                .sum();
            s.atr = window / ATR_PERIOD as f64;
        } else {
            let tr = true_range(b.high[i], b.low[i], b.close[i - 1]);
            let n = ATR_PERIOD as f64;
            s.atr = (s.atr * (n - 1.0) + tr) / n;
        }
    }
    let now = (s.fast_ema, s.slow_ema);
    let stop = s.atr * s.stop_atr;
    let ready = stop.is_finite() && stop > 0.0;
    match position {
        0 if i > 0 && crossed(prev, now, true) && ready => {
            let out = unsafe { sdk::column_mut(s.intent, 3) };
            out[0] = 1.0;
            out[1] = stop;
            out[2] = f64::NAN;
            1
        }
        1 if i > 0 && crossed(prev, now, false) => 3,
        _ => 0,
    }
}
