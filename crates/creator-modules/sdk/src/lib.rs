//! Helpers for QuantTerminal marketplace modules, ABI version 1.
//!
//! A module is a WebAssembly binary with **no imports** that exports `memory`, `qt_alloc` and
//! either an indicator or a strategy entry point, and carries its manifest (JSON) in a custom
//! section named `qt.manifest`. The host runs it in an interpreter with a fuel budget and a
//! memory cap; the module cannot reach anything outside its own memory.
//!
//! * `qt_alloc(bytes: i32) -> i32`: zeroed, 8-byte aligned memory for the host to fill.
//! * Indicator: `qt_indicator(n, params, bars, out) -> i32` reads `n` bars and writes one
//!   column of `n` values per declared output; `0` means success.
//! * Strategy: `qt_init(params, bars, capacity, intent) -> i32`, then
//!   `qt_on_bar(index, position) -> i32` once per bar in order from bar 0. The host writes bar
//!   `index` into the columns just before the call, so later bars are not there to read.
//!   `position` is `0` flat, `1` long, `-1` short. The answer is `0` (nothing), `1` (go long),
//!   `2` (go short) or `3` (close); for `1` and `2` the module writes
//!   `[fraction, stop distance, target distance]` to `intent` (`NaN` for no stop or target).
//!
//! Parameters arrive as `f64`s in the lexicographic order of their names. Bars are five
//! contiguous `f64` columns of `capacity` values: open, high, low, close, volume.
#![no_std]

use core::arch::wasm32;

/// Wasm page size.
const PAGE: usize = 65_536;

/// Hands out `bytes` of fresh, zeroed memory by growing the linear memory (never freed: a
/// module instance lives for one indicator call or one backtest). `0` when the host's memory
/// cap refuses the growth.
pub fn alloc(bytes: usize) -> usize {
    let pages = bytes.div_ceil(PAGE).max(1);
    let previous = wasm32::memory_grow(0, pages);
    if previous == usize::MAX {
        0
    } else {
        previous * PAGE
    }
}

/// `len` values of a column the host wrote at `ptr`.
///
/// # Safety
/// `ptr` must address `len` initialized `f64`s inside the module's memory.
pub unsafe fn column<'a>(ptr: usize, len: usize) -> &'a [f64] {
    unsafe { core::slice::from_raw_parts(ptr as *const f64, len) }
}

/// A writable column of `len` values at `ptr`.
///
/// # Safety
/// `ptr` must address `len` `f64`s of the module's memory that nothing else borrows.
pub unsafe fn column_mut<'a>(ptr: usize, len: usize) -> &'a mut [f64] {
    unsafe { core::slice::from_raw_parts_mut(ptr as *mut f64, len) }
}

/// The five bar columns of a buffer of `capacity` bars at `ptr`, each cut to `len` values.
pub struct Bars<'a> {
    pub open: &'a [f64],
    pub high: &'a [f64],
    pub low: &'a [f64],
    pub close: &'a [f64],
    pub volume: &'a [f64],
}

/// The first `len` bars of the bar buffer at `ptr`.
///
/// # Safety
/// `ptr` must be the bar buffer the host filled, `len <= capacity`.
pub unsafe fn bars<'a>(ptr: usize, capacity: usize, len: usize) -> Bars<'a> {
    let col = |k: usize| unsafe { column(ptr + k * capacity * 8, len) };
    Bars {
        open: col(0),
        high: col(1),
        low: col(2),
        close: col(3),
        volume: col(4),
    }
}

/// Square root, correctly rounded (IEEE 754), like the host's.
pub fn sqrt(x: f64) -> f64 {
    libm::sqrt(x)
}

/// Embeds the module's manifest (a byte string of JSON) in the `qt.manifest` custom section.
#[macro_export]
macro_rules! manifest {
    ($json:literal) => {
        #[unsafe(link_section = "qt.manifest")]
        #[used]
        static QT_MANIFEST: [u8; $json.len()] = *$json;
    };
}

#[panic_handler]
fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
    wasm32::unreachable()
}
