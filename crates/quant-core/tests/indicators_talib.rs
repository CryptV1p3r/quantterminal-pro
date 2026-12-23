//! Compares every TA-Lib-family indicator with TA-Lib 0.8.4 itself, computed by the `ta-lib`
//! crate, at every period from 2 to 40 (fewer for SAR and the penetration patterns) and on
//! random short series. The fixtures pin one or a few parameter sets on two series; this adds
//! the other periods, price levels down to a micro-priced coin, flat stretches and body-less
//! candles. A value matches when both sides are NaN or `|a - b| <= 1e-9 * (|b| + level) +
//! floor`, `level` being the mean magnitude of that output and `floor` the rounding left where
//! the exact value is 0 (`1e-11`, scaled down to the level of an output in price units, plus
//! `1e-13` of the price level, squared for the variance).
//!
//! [`differs`] lists where quant-core differs from TA-Lib 0.8.4: a flat start (RSI) or a window
//! of body-less candles (IMI) reads 0 where TA-Lib reads its neutral 50, and where rounding
//! leaves residue in a flat window (CCI, the stochastic of RSI, MFI's typical prices), TA-Lib
//! reads a difference within `1e-14` of the values compared as zero, and (CORREL) a window
//! flat to rounding as constant.

use quant_core::indicators::registry::{self, Reference};
use quant_core::indicators::{BarInput, beta, correl};
use serde_json::{Map, Value, json};
use ta_lib::{Core, MAType, OutRange, RetCode};

const TOLERANCE: f64 = 1e-9;

/// Outputs bounded by 1 or 100 whatever the price level.
const BOUNDED: &[&str] = &[
    "rsi", "stoch", "stochrsi", "willr", "cmo", "mfi", "imi", "aroon", "aroonosc", "adx", "adxr",
    "dmi", "dx", "plus_di", "minus_di", "ultosc", "bop", "correl",
];

#[derive(Debug)]
struct Bars {
    open: Vec<f64>,
    high: Vec<f64>,
    low: Vec<f64>,
    close: Vec<f64>,
    volume: Vec<f64>,
    benchmark: Vec<f64>,
    ts_open: Vec<i64>,
}

impl Bars {
    fn input(&self) -> BarInput<'_> {
        BarInput {
            open: &self.open,
            high: &self.high,
            low: &self.low,
            close: &self.close,
            volume: &self.volume,
            ts_open_ms: Some(&self.ts_open),
        }
    }
}

/// xorshift64, so the series never depend on a random number crate.
struct Rng(u64);

impl Rng {
    fn unit(&mut self) -> f64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 11) as f64 / (1u64 << 53) as f64
    }

    fn below(&mut self, n: usize) -> usize {
        (self.unit() * n as f64) as usize
    }
}

/// `n` bars on a `tick` grid from `start`: 10% repeat the previous close on all four prices,
/// 20% carry no volume, and the bars in `flat` repeat it too, the benchmark included.
fn walk(rng: &mut Rng, n: usize, start: f64, tick: f64, flat: &[std::ops::Range<usize>]) -> Bars {
    let on_tick = |x: f64| (x / tick).round() * tick;
    let mut b = Bars {
        open: vec![],
        high: vec![],
        low: vec![],
        close: vec![],
        volume: vec![],
        benchmark: vec![],
        ts_open: vec![],
    };
    let (mut price, mut bench) = (start, start / 2.0);
    for i in 0..n {
        let flat_bar = flat.iter().any(|r| r.contains(&i));
        let repeat = rng.unit() < 0.1 || flat_bar;
        let (o, h, l, c) = if repeat {
            (price, price, price, price)
        } else {
            let o = on_tick(price * (1.0 + (rng.unit() - 0.5) * 0.004));
            let c = on_tick(o * (1.0 + (rng.unit() - 0.5) * 0.03));
            let h = on_tick(o.max(c) * (1.0 + rng.unit() * 0.01)).max(o.max(c));
            let l = on_tick(o.min(c) * (1.0 - rng.unit() * 0.01)).min(o.min(c));
            (o, h, l, c)
        };
        price = c;
        if !flat_bar {
            bench = on_tick(bench * (1.0 + (rng.unit() - 0.5) * 0.02));
        }
        b.open.push(o);
        b.high.push(h);
        b.low.push(l);
        b.close.push(c);
        b.benchmark.push(bench);
        b.volume.push(if rng.unit() < 0.2 {
            0.0
        } else {
            (rng.unit() * 1000.0).round()
        });
        b.ts_open.push(1_733_011_200_000 + i as i64 * 3_600_000);
    }
    b
}

/// The bars of a fixture file; `candles.json` has no benchmark, so its opens stand in.
fn fixture(name: &str) -> Bars {
    let path = format!(
        "{}/../../fixtures/indicators/{name}",
        env!("CARGO_MANIFEST_DIR")
    );
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{path}: {e}"));
    let d: Value = serde_json::from_str(&text).unwrap_or_else(|e| panic!("{path}: {e}"));
    let f = |k: &str| -> Vec<f64> {
        d[k].as_array()
            .expect("array")
            .iter()
            .map(|x| x.as_f64().expect("number"))
            .collect()
    };
    Bars {
        open: f("open"),
        high: f("high"),
        low: f("low"),
        close: f("close"),
        volume: f("volume"),
        benchmark: f(if d.get("benchmark").is_some() {
            "benchmark"
        } else {
            "open"
        }),
        ts_open: d["ts_open"]
            .as_array()
            .expect("array")
            .iter()
            .map(|x| x.as_i64().expect("integer"))
            .collect(),
    }
}

/// Runs a TA-Lib call over the whole series and lays its outputs out as quant-core does:
/// as long as the input, NaN before the first value. `None` when TA-Lib refuses.
fn talib<const K: usize>(
    n: usize,
    call: impl FnOnce(usize, [&mut [f64]; K]) -> Result<OutRange, RetCode>,
) -> Option<Vec<Vec<f64>>> {
    let mut buffers = [(); K].map(|_| vec![0.0; n]);
    let range = call(n - 1, buffers.each_mut().map(Vec::as_mut_slice)).ok()?;
    Some(
        buffers
            .iter()
            .map(|b| {
                let mut out = vec![f64::NAN; n];
                out[range.beg_idx..range.beg_idx + range.count].copy_from_slice(&b[..range.count]);
                out
            })
            .collect(),
    )
}

/// [`talib`] for the candlestick patterns' integer output.
fn talib_pattern(
    n: usize,
    call: impl FnOnce(usize, &mut [i32]) -> Result<OutRange, RetCode>,
) -> Option<Vec<Vec<f64>>> {
    let mut buffer = vec![0; n];
    let range = call(n - 1, &mut buffer).ok()?;
    let mut out = vec![f64::NAN; n];
    for (o, &v) in out[range.beg_idx..].iter_mut().zip(&buffer[..range.count]) {
        *o = f64::from(v);
    }
    Some(vec![out])
}

fn int(m: &Map<String, Value>, k: &str) -> i32 {
    i32::try_from(m[k].as_i64().expect("integer parameter")).expect("fits i32")
}

fn float(m: &Map<String, Value>, k: &str) -> f64 {
    m[k].as_f64().expect("number parameter")
}

fn ma_type(m: &Map<String, Value>) -> MAType {
    match m["ma_type"].as_str() {
        Some("sma") => MAType::SMA,
        _ => MAType::EMA,
    }
}

/// TA-Lib's outputs for `id` with parameters `m`, in the registry's output order.
fn reference(id: &str, m: &Map<String, Value>, d: &Bars) -> Option<Vec<Vec<f64>>> {
    let n = d.close.len();
    let k = Core::new();
    let (o, h, l, c, v) = (
        &d.open[..],
        &d.high[..],
        &d.low[..],
        &d.close[..],
        &d.volume[..],
    );
    let p = || int(m, "period");
    match id {
        "sma" => talib(n, |e, [x]| k.sma(0, e, c, p(), x)),
        "ema" => talib(n, |e, [x]| k.ema(0, e, c, p(), x)),
        "wma" => talib(n, |e, [x]| k.wma(0, e, c, p(), x)),
        "dema" => talib(n, |e, [x]| k.dema(0, e, c, p(), x)),
        "tema" => talib(n, |e, [x]| k.tema(0, e, c, p(), x)),
        "trima" => talib(n, |e, [x]| k.trima(0, e, c, p(), x)),
        "kama" => talib(n, |e, [x]| k.kama(0, e, c, p(), x)),
        "t3" => talib(n, |e, [x]| k.t3(0, e, c, p(), float(m, "v_factor"), x)),
        "bbands" => {
            let dev = float(m, "multiplier");
            talib(n, |e, [u, mid, lo]| {
                k.bbands(0, e, c, p(), dev, dev, MAType::SMA, u, mid, lo)
            })
        }
        "midpoint" => talib(n, |e, [x]| k.midpoint(0, e, c, p(), x)),
        "midprice" => talib(n, |e, [x]| k.midprice(0, e, h, l, p(), x)),
        "accbands" => talib(n, |e, [u, mid, lo]| {
            k.accbands(0, e, h, l, c, p(), u, mid, lo)
        }),
        "sar" => talib(n, |e, [x]| {
            k.sar(0, e, h, l, float(m, "acceleration"), float(m, "maximum"), x)
        }),
        "rsi" => talib(n, |e, [x]| k.rsi(0, e, c, p(), x)),
        "macd" => talib(n, |e, [a, b, hist]| {
            let (f, s, g) = (
                int(m, "fast_period"),
                int(m, "slow_period"),
                int(m, "signal_period"),
            );
            k.macd(0, e, c, f, s, g, a, b, hist)
        }),
        "stoch" => {
            let (kp, ks, dp) = (
                int(m, "k_period"),
                int(m, "k_smoothing"),
                int(m, "d_period"),
            );
            if ks == 1 {
                talib(n, |e, [a, b]| {
                    k.stochf(0, e, h, l, c, kp, dp, MAType::SMA, a, b)
                })
            } else {
                talib(n, |e, [a, b]| {
                    k.stoch(0, e, h, l, c, kp, ks, MAType::SMA, dp, MAType::SMA, a, b)
                })
            }
        }
        "stochrsi" => {
            let (rp, sp) = (int(m, "rsi_period"), int(m, "stoch_period"));
            let (ks, dp) = (int(m, "k_smoothing"), int(m, "d_period"));
            if ks == 1 {
                return talib(n, |e, [a, b]| {
                    k.stochrsi(0, e, c, rp, sp, dp, MAType::SMA, a, b)
                });
            }
            // TA-Lib's STOCHRSI has no %K smoothing: STOCH over its RSI instead.
            let rsi = talib(n, |e, [x]| k.rsi(0, e, c, rp, x))?.remove(0);
            let Some(first) = rsi.iter().position(|x| !x.is_nan()) else {
                return Some(vec![rsi.clone(), rsi]);
            };
            let r = &rsi[first..];
            let tail = talib(r.len(), |e, [a, b]| {
                k.stoch(0, e, r, r, r, sp, ks, MAType::SMA, dp, MAType::SMA, a, b)
            })?;
            Some(
                tail.into_iter()
                    .map(|t| [vec![f64::NAN; first], t].concat())
                    .collect(),
            )
        }
        "adx" => talib(n, |e, [x]| k.adx(0, e, h, l, c, p(), x)),
        "adxr" => talib(n, |e, [x]| k.adxr(0, e, h, l, c, p(), x)),
        "dmi" => {
            let mut lines = talib(n, |e, [x]| k.plus_di(0, e, h, l, c, p(), x))?;
            lines.extend(talib(n, |e, [x]| k.minus_di(0, e, h, l, c, p(), x))?);
            lines.extend(talib(n, |e, [x]| k.adx(0, e, h, l, c, p(), x))?);
            Some(lines)
        }
        "dx" => talib(n, |e, [x]| k.dx(0, e, h, l, c, p(), x)),
        "plus_di" => talib(n, |e, [x]| k.plus_di(0, e, h, l, c, p(), x)),
        "minus_di" => talib(n, |e, [x]| k.minus_di(0, e, h, l, c, p(), x)),
        "plus_dm" => talib(n, |e, [x]| k.plus_dm(0, e, h, l, p(), x)),
        "minus_dm" => talib(n, |e, [x]| k.minus_dm(0, e, h, l, p(), x)),
        "cci" => talib(n, |e, [x]| k.cci(0, e, h, l, c, p(), x)),
        "cmo" => talib(n, |e, [x]| k.cmo(0, e, c, p(), x)),
        "mom" => talib(n, |e, [x]| k.mom(0, e, c, p(), x)),
        "roc" => talib(n, |e, [x]| k.roc(0, e, c, p(), x)),
        "rocp" => talib(n, |e, [x]| k.rocp(0, e, c, p(), x)),
        "rocr" => talib(n, |e, [x]| k.rocr(0, e, c, p(), x)),
        "rocr100" => talib(n, |e, [x]| k.rocr100(0, e, c, p(), x)),
        "willr" => talib(n, |e, [x]| k.willr(0, e, h, l, c, p(), x)),
        "mfi" => talib(n, |e, [x]| k.mfi(0, e, h, l, c, v, p(), x)),
        "aroon" => {
            let mut down_up = talib(n, |e, [dn, up]| k.aroon(0, e, h, l, p(), dn, up))?;
            down_up.reverse();
            Some(down_up)
        }
        "aroonosc" => talib(n, |e, [x]| k.aroonosc(0, e, h, l, p(), x)),
        "bop" => talib(n, |e, [x]| k.bop(0, e, o, h, l, c, x)),
        "ppo" => talib(n, |e, [x]| {
            k.ppo(
                0,
                e,
                c,
                int(m, "fast_period"),
                int(m, "slow_period"),
                ma_type(m),
                x,
            )
        }),
        "apo" => talib(n, |e, [x]| {
            k.apo(
                0,
                e,
                c,
                int(m, "fast_period"),
                int(m, "slow_period"),
                ma_type(m),
                x,
            )
        }),
        "trix" => talib(n, |e, [x]| k.trix(0, e, c, p(), x)),
        "ultosc" => talib(n, |e, [x]| {
            let (a, b, cc) = (int(m, "period_1"), int(m, "period_2"), int(m, "period_3"));
            k.ultosc(0, e, h, l, c, a, b, cc, x)
        }),
        "imi" => talib(n, |e, [x]| k.imi(0, e, o, c, p(), x)),
        "atr" => talib(n, |e, [x]| k.atr(0, e, h, l, c, p(), x)),
        "natr" => talib(n, |e, [x]| k.natr(0, e, h, l, c, p(), x)),
        "trange" => talib(n, |e, [x]| k.trange(0, e, h, l, c, x)),
        "stddev" => talib(n, |e, [x]| {
            k.stddev(0, e, c, p(), float(m, "multiplier"), x)
        }),
        "var" => talib(n, |e, [x]| k.var(0, e, c, p(), 1.0, x)),
        "avgdev" => talib(n, |e, [x]| k.avgdev(0, e, c, p(), x)),
        "obv" => talib(n, |e, [x]| k.obv(0, e, c, v, x)),
        "ad" => talib(n, |e, [x]| k.ad(0, e, h, l, c, v, x)),
        "adosc" => talib(n, |e, [x]| {
            k.adosc(
                0,
                e,
                h,
                l,
                c,
                v,
                int(m, "fast_period"),
                int(m, "slow_period"),
                x,
            )
        }),
        "linearreg" => talib(n, |e, [x]| k.linearreg(0, e, c, p(), x)),
        "linearreg_slope" => talib(n, |e, [x]| k.linearreg_slope(0, e, c, p(), x)),
        "linearreg_intercept" => talib(n, |e, [x]| k.linearreg_intercept(0, e, c, p(), x)),
        "linearreg_angle" => talib(n, |e, [x]| k.linearreg_angle(0, e, c, p(), x)),
        "tsf" => talib(n, |e, [x]| k.tsf(0, e, c, p(), x)),
        "highest" => talib(n, |e, [x]| k.max(0, e, h, p(), x)),
        "lowest" => talib(n, |e, [x]| k.min(0, e, l, p(), x)),
        "avgprice" => talib(n, |e, [x]| k.avgprice(0, e, o, h, l, c, x)),
        "medprice" => talib(n, |e, [x]| k.medprice(0, e, h, l, x)),
        "typprice" => talib(n, |e, [x]| k.typprice(0, e, h, l, c, x)),
        "wclprice" => talib(n, |e, [x]| k.wclprice(0, e, h, l, c, x)),
        "cdl_engulfing" => talib_pattern(n, |e, x| k.cdlengulfing(0, e, o, h, l, c, x)),
        "cdl_hammer" => talib_pattern(n, |e, x| k.cdlhammer(0, e, o, h, l, c, x)),
        "cdl_hanging_man" => talib_pattern(n, |e, x| k.cdlhangingman(0, e, o, h, l, c, x)),
        "cdl_inverted_hammer" => talib_pattern(n, |e, x| k.cdlinvertedhammer(0, e, o, h, l, c, x)),
        "cdl_shooting_star" => talib_pattern(n, |e, x| k.cdlshootingstar(0, e, o, h, l, c, x)),
        "cdl_doji" => talib_pattern(n, |e, x| k.cdldoji(0, e, o, h, l, c, x)),
        "cdl_morning_star" => talib_pattern(n, |e, x| {
            k.cdlmorningstar(0, e, o, h, l, c, float(m, "penetration"), x)
        }),
        "cdl_evening_star" => talib_pattern(n, |e, x| {
            k.cdleveningstar(0, e, o, h, l, c, float(m, "penetration"), x)
        }),
        "cdl_harami" => talib_pattern(n, |e, x| k.cdlharami(0, e, o, h, l, c, x)),
        "cdl_piercing" => talib_pattern(n, |e, x| k.cdlpiercing(0, e, o, h, l, c, x)),
        "cdl_dark_cloud_cover" => talib_pattern(n, |e, x| {
            k.cdldarkcloudcover(0, e, o, h, l, c, float(m, "penetration"), x)
        }),
        "beta" => talib(n, |e, [x]| k.beta(0, e, &d.benchmark, c, p(), x)),
        "correl" => talib(n, |e, [x]| k.correl(0, e, c, &d.benchmark, p(), x)),
        _ => panic!("{id} is a TA-Lib-family indicator: give it a TA-Lib call here"),
    }
}

fn ours(id: &str, m: &Map<String, Value>, d: &Bars) -> Result<Vec<Vec<f64>>, String> {
    let period = || usize::try_from(int(m, "period")).expect("positive period");
    let result = match id {
        "beta" => beta(&d.close, &d.benchmark, period()).map(|x| vec![x]),
        "correl" => correl(&d.close, &d.benchmark, period()).map(|x| vec![x]),
        _ => registry::compute(id, m, &d.input())
            .map(|outputs| outputs.into_iter().map(|o| o.values).collect()),
    };
    result.map_err(|e| e.to_string())
}

/// The parameter sets checked for `id` at period `p`; ids without a period run once.
fn parameter_sets(id: &str, p: i64) -> Vec<Map<String, Value>> {
    let set = |v: Value| v.as_object().expect("object").clone();
    let once = |v: Value| if p == 2 { vec![set(v)] } else { vec![] };
    match id {
        "bop" | "trange" | "obv" | "ad" | "avgprice" | "medprice" | "typprice" | "wclprice" => {
            once(json!({}))
        }
        "cdl_morning_star" | "cdl_evening_star" | "cdl_dark_cloud_cover" if p <= 6 => {
            vec![set(json!({"penetration": (p - 2) as f64 * 0.15}))]
        }
        _ if id.starts_with("cdl_") => once(json!({})),
        "t3" => vec![
            set(json!({"period": p, "v_factor": 0.7})),
            set(json!({"period": p, "v_factor": 0.3})),
        ],
        "bbands" => vec![set(json!({"period": p, "multiplier": 2.0}))],
        "stddev" => vec![set(json!({"period": p, "multiplier": 1.5}))],
        "sar" if p <= 11 => vec![set(
            json!({"acceleration": 0.01 * (p - 1) as f64, "maximum": 0.2}),
        )],
        "sar" => vec![],
        "macd" => vec![set(
            json!({"fast_period": p, "slow_period": p + p / 2 + 1, "signal_period": p % 9 + 1}),
        )],
        "ppo" | "apo" => ["sma", "ema"]
            .map(|t| set(json!({"fast_period": p, "slow_period": 2 * p, "ma_type": t})))
            .to_vec(),
        "stoch" => vec![
            set(json!({"k_period": p, "k_smoothing": 1, "d_period": 3})),
            set(json!({"k_period": p, "k_smoothing": 3, "d_period": p % 5 + 1})),
        ],
        "stochrsi" => vec![
            set(
                json!({"rsi_period": p, "stoch_period": p % 13 + 2, "k_smoothing": 1, "d_period": 3}),
            ),
            set(json!({"rsi_period": p, "stoch_period": p, "k_smoothing": 3, "d_period": 3})),
        ],
        "ultosc" => vec![set(
            json!({"period_1": p, "period_2": 2 * p, "period_3": 4 * p}),
        )],
        "adosc" => vec![set(json!({"fast_period": 2 + p / 4, "slow_period": p + 1}))],
        _ => vec![set(json!({"period": p}))],
    }
}

fn talib_ids() -> Vec<&'static str> {
    let mut ids: Vec<&str> = registry::catalog()
        .iter()
        .filter(|s| s.reference == Reference::Talib)
        .map(|s| s.id)
        .collect();
    ids.extend(["beta", "correl"]);
    ids
}

/// How a bar is compared where quant-core's convention differs from TA-Lib's.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Differs {
    /// quant-core's documented value, then TA-Lib's.
    Expect(f64, f64),
    /// TA-Lib reads a difference within its band as zero; quant-core divides it.
    Skip,
}

/// TA-Lib's zero test: `a - b` within `1e-14` of the values compared.
fn within_band(a: f64, b: f64) -> bool {
    (a - b).abs() <= 1e-14 * (a.abs() + b.abs())
}

/// Per bar, where `id`'s outputs differ from TA-Lib by quant-core's convention.
fn differs(id: &str, m: &Map<String, Value>, d: &Bars) -> Vec<Option<Differs>> {
    let n = d.close.len();
    let mut out = vec![None; n];
    let window = |t: usize, len: usize| (t + 1).saturating_sub(len)..=t;
    // RSI: no movement since the first bar reads 0 (TA-Lib 50).
    let still = |t: usize| d.close[..=t].iter().all(|&c| c == d.close[0]);
    let typical: Vec<f64> = (0..n)
        .map(|i| (d.high[i] + d.low[i] + d.close[i]) / 3.0)
        .collect();
    match id {
        "rsi" => {
            for (t, o) in out.iter_mut().enumerate() {
                if still(t) {
                    *o = Some(Differs::Expect(0.0, 50.0));
                }
            }
        }
        // IMI: a window of body-less candles reads 0 (TA-Lib 50).
        "imi" => {
            let p = usize::try_from(int(m, "period")).expect("period");
            for (t, o) in out.iter_mut().enumerate().skip(p - 1) {
                if window(t, p).all(|i| d.open[i] == d.close[i]) {
                    *o = Some(Differs::Expect(0.0, 50.0));
                }
            }
        }
        "cci" => {
            let p = usize::try_from(int(m, "period")).expect("period");
            for (t, o) in out.iter_mut().enumerate().skip(p - 1) {
                let w = &typical[t + 1 - p..=t];
                let avg = w.iter().sum::<f64>() / p as f64;
                let dev = w.iter().map(|x| (x - avg).abs()).sum::<f64>() / p as f64;
                let band = 1e-14 * avg.abs();
                if (w[p - 1] - avg).abs() <= band || dev <= band {
                    *o = Some(Differs::Skip);
                }
            }
        }
        "mfi" => {
            let p = usize::try_from(int(m, "period")).expect("period");
            for (t, o) in out.iter_mut().enumerate().skip(p) {
                if window(t, p).any(|i| {
                    typical[i] != typical[i - 1] && within_band(typical[i], typical[i - 1])
                }) {
                    *o = Some(Differs::Skip);
                }
            }
        }
        // CORREL: TA-Lib reads a window whose squared deviations are within `1e-14` of its
        // squares about a value in the window as constant.
        "correl" => {
            let p = usize::try_from(int(m, "period")).expect("period");
            let constant = |x: &[f64]| {
                let c = x[x.len() - 1];
                let (s, s2) = x.iter().fold((0.0, 0.0), |(s, s2), v| {
                    (s + (v - c), s2 + (v - c) * (v - c))
                });
                s2 - s * s / x.len() as f64 <= 1e-14 * s2
            };
            for (t, o) in out.iter_mut().enumerate().skip(p - 1) {
                if constant(&d.close[t + 1 - p..=t]) || constant(&d.benchmark[t + 1 - p..=t]) {
                    *o = Some(Differs::Skip);
                }
            }
        }
        "stochrsi" => {
            let k = Core::new();
            let rp = int(m, "rsi_period");
            let Some(rsi) = talib(n, |e, [x]| k.rsi(0, e, &d.close, rp, x)) else {
                return out;
            };
            let rsi = &rsi[0];
            let sp = usize::try_from(int(m, "stoch_period")).expect("period");
            let ks = usize::try_from(int(m, "k_smoothing")).expect("period");
            let dp = usize::try_from(int(m, "d_period")).expect("period");
            let flat_k = |u: usize| {
                let w = &rsi[window(u, sp)];
                let hi = w.iter().copied().fold(f64::MIN, f64::max);
                let lo = w.iter().copied().fold(f64::MAX, f64::min);
                within_band(hi, lo)
            };
            for (t, o) in out.iter_mut().enumerate() {
                let raw = window(t, ks + dp - 1);
                let rsi_bars = window(t, ks + dp + sp - 2);
                if raw.clone().any(flat_k) || rsi_bars.clone().any(still) {
                    *o = Some(Differs::Skip);
                }
            }
        }
        _ => {}
    }
    out
}

/// What one indicator run compared.
#[derive(Debug, Default)]
struct Checked {
    /// Bars where both sides have a value.
    values: usize,
    /// Of those, bars where TA-Lib's value is not 0 (a candlestick pattern fired).
    nonzero: usize,
    problems: Vec<String>,
}

/// Compares one indicator run.
fn check(label: &str, id: &str, m: &Map<String, Value>, d: &Bars) -> Checked {
    let fail = |p: String| Checked {
        problems: vec![p],
        ..Checked::default()
    };
    let (mine, theirs) = match (ours(id, m, d), reference(id, m, d)) {
        (Ok(a), Some(b)) => (a, b),
        (Err(_), None) => return Checked::default(),
        (Err(e), Some(_)) => return fail(format!("{label}: refused ({e}), TA-Lib computes")),
        (Ok(_), None) => return fail(format!("{label}: TA-Lib refuses")),
    };
    let tolerance = match id {
        // BETA divides by the benchmark's return variance, which a short window can make tiny.
        "beta" => 1e-6,
        // TA-Lib keeps CCI's mean as a running sum; `tp - mean` can cancel most of its digits.
        "cci" => 1e-7,
        // TA-Lib keeps CORREL's sums of squares as running sums.
        "correl" => 1e-8,
        _ => TOLERANCE,
    };
    let price = d.close.iter().fold(0.0_f64, |a, x| a.max(x.abs()));
    // Where the exact slope is 0, TA-Lib's regression sums leave about 1e-13 of the price level.
    let slope = match id {
        "linearreg_slope" => 1e-12 * price,
        "linearreg_angle" => (1e-12 * price).to_degrees(),
        _ => 0.0,
    };
    let rules = differs(id, m, d);
    let mut checked = Checked::default();
    for (j, (a, b)) in mine.iter().zip(&theirs).enumerate() {
        let finite: Vec<f64> = b.iter().filter(|x| !x.is_nan()).map(|x| x.abs()).collect();
        let level = finite.iter().sum::<f64>() / finite.len().max(1) as f64;
        // Rounding left where the exact value is 0: at most 1e-11, and below the output's own
        // level unless it is an oscillator (bounded by 1 or 100 whatever the prices).
        let unit = if BOUNDED.contains(&id) || level == 0.0 {
            1.0
        } else {
            level.min(1.0)
        };
        let scale = if id == "var" { price * price } else { price };
        let floor = 1e-11 * unit + 1e-13 * scale + slope;
        for (i, (&x, &y)) in a.iter().zip(b).enumerate() {
            let ok = match rules[i] {
                _ if x.is_nan() || y.is_nan() => {
                    if x.is_nan() && y.is_nan() {
                        continue;
                    }
                    false
                }
                Some(Differs::Skip) => continue,
                Some(Differs::Expect(v, w)) => x == v && y == w,
                None => (x - y).abs() <= tolerance * (y.abs() + level) + floor,
            };
            checked.values += 1;
            checked.nonzero += usize::from(y != 0.0);
            if !ok {
                checked
                    .problems
                    .push(format!("{label} output {j} [{i}]: {x}, TA-Lib {y}"));
            }
        }
    }
    checked
}

#[test]
fn agrees_with_talib_at_every_period() {
    let mut rng = Rng(0x9E37_79B9_7F4A_7C15);
    let series = [
        ("ohlcv.json", fixture("ohlcv.json")),
        ("candles.json", fixture("candles.json")),
        ("walk at 100", walk(&mut rng, 2000, 100.0, 0.01, &[])),
        ("walk at 20,000", walk(&mut rng, 2000, 20_000.0, 0.05, &[])),
        ("micro-priced walk", walk(&mut rng, 2000, 2e-6, 1e-10, &[])),
        (
            "flat stretches",
            walk(&mut rng, 1500, 50.0, 0.01, &[0..60, 700..800]),
        ),
    ];
    let mut problems = vec![];
    for id in talib_ids() {
        let (mut values, mut nonzero) = (0, 0);
        for (name, d) in &series {
            // `candles.json` has the gaps and long bodies the patterns need.
            if *name == "candles.json" && !id.starts_with("cdl_") {
                continue;
            }
            for p in 2..=40 {
                for m in parameter_sets(id, p) {
                    let label = format!("{id} {} on {name}", Value::Object(m.clone()));
                    let checked = check(&label, id, &m, d);
                    values += checked.values;
                    nonzero += checked.nonzero;
                    problems.extend(checked.problems);
                }
            }
        }
        assert!(values > 7_000, "{id}: only {values} values compared");
        assert!(nonzero >= 10, "{id}: TA-Lib is 0 on all but {nonzero} bars");
    }
    assert!(
        problems.is_empty(),
        "{} mismatches, e.g.:\n{}",
        problems.len(),
        problems[..problems.len().min(20)].join("\n")
    );
}

#[test]
fn agrees_with_talib_on_random_series() {
    let mut rng = Rng(20_261_217);
    let ids = talib_ids();
    let mut problems = vec![];
    for case in 0..200 {
        let n = 1 + rng.below(600);
        let (start, tick) = [
            (100.0, 0.01),
            (20_000.0, 0.05),
            (2e-6, 1e-10),
            (1.0, 0.0001),
        ][case % 4];
        let flat_start = rng.below(n);
        let flat = flat_start..flat_start + rng.below(40);
        let d = walk(&mut rng, n, start, tick, &[flat]);
        for id in &ids {
            let p = 2 + rng.below(29) as i64;
            let sets = if parameter_sets(id, 3).is_empty() {
                parameter_sets(id, 2)
            } else {
                parameter_sets(id, p)
            };
            for m in sets {
                let label = format!(
                    "{id} {} on random series {case} ({n} bars)",
                    Value::Object(m.clone())
                );
                problems.extend(check(&label, id, &m, &d).problems);
            }
        }
    }
    assert!(
        problems.is_empty(),
        "{} mismatches, e.g.:\n{}",
        problems.len(),
        problems[..problems.len().min(20)].join("\n")
    );
}
