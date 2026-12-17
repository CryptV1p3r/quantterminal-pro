/** Shared E2E fixtures: a deterministic NormalizedBar series. */
export function bars(count: number, startMs = Date.UTC(2026, 0, 2, 14, 30)) {
  let price = 100;
  return Array.from({ length: count }, (_, i) => {
    const open = price;
    const close = open + Math.sin(i / 5) * 0.8;
    price = close;
    return {
      symbol: 'ESZ6',
      venue: 'cme',
      asset_class: 'FUTURES',
      timeframe: '1m',
      ts_open: startMs + i * 60_000,
      open,
      high: Math.max(open, close) + 0.25,
      low: Math.min(open, close) - 0.25,
      close,
      volume: 100 + i,
      quote_volume: (100 + i) * close,
      trades_count: 10 + i,
    };
  });
}

/** A small deterministic PRNG (mulberry32), so fixtures are the same on every run. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface WalkOptions {
  symbol: string;
  venue: string;
  assetClass?: string;
  timeframe?: string;
  stepMs?: number;
  count: number;
  start?: number;
  price: number;
  /** Per-bar volatility as a fraction of price. */
  vol?: number;
  /** Per-bar drift as a fraction of price. */
  drift?: number;
  /** Bars per regime: the drift flips sign every `cycle` bars, so trends come and go. */
  cycle?: number;
  seed: number;
}

/** A trending random walk of NormalizedBar rows. */
export function walk(o: WalkOptions) {
  const random = rng(o.seed);
  const stepMs = o.stepMs ?? 60_000;
  const start = o.start ?? Date.UTC(2026, 0, 5);
  const vol = o.vol ?? 0.002;
  const cycle = o.cycle ?? 120;
  let price = o.price;
  return Array.from({ length: o.count }, (_, i) => {
    const drift = (o.drift ?? 0.0004) * (Math.floor(i / cycle) % 2 === 0 ? 1 : -1);
    const shock = (random() + random() + random() - 1.5) * vol * 1.4;
    const open = price;
    const close = Math.max(open * (1 + drift + shock), 0.01);
    const wick = open * vol * random();
    const high = Math.max(open, close) + wick;
    const low = Math.max(Math.min(open, close) - open * vol * random(), 0.001);
    price = close;
    const volume = Math.round(500 + random() * 1500);
    const round = (x: number) => Math.round(x * 100) / 100;
    return {
      symbol: o.symbol,
      venue: o.venue,
      asset_class: o.assetClass ?? 'CRYPTO',
      timeframe: o.timeframe ?? '1m',
      ts_open: start + i * stepMs,
      open: round(open),
      high: round(Math.max(high, open, close)),
      low: round(Math.min(low, open, close)),
      close: round(close),
      volume,
      quote_volume: round(volume * close),
      trades_count: Math.round(volume / 7),
    };
  });
}

/** Four instruments of minute bars for the multi-chart tests. */
export function market(count = 600) {
  return [
    ...walk({ symbol: 'BTCUSDT', venue: 'binance', count, price: 97_000, seed: 1 }),
    ...walk({ symbol: 'ETHUSDT', venue: 'binance', count, price: 3_400, seed: 2, cycle: 90 }),
    ...walk({ symbol: 'SOLUSDT', venue: 'binance', count, price: 190, seed: 3, vol: 0.003 }),
    ...walk({ symbol: 'ESZ6', venue: 'cme', assetClass: 'FUTURES', count, price: 6_100, seed: 4, vol: 0.001, cycle: 150 }),
  ];
}

/** Where E2E screenshots go (`QT_SCREENSHOT_DIR`, default `e2e/screenshots`). */
export const SCREENSHOT_DIR = process.env.QT_SCREENSHOT_DIR ?? 'e2e/screenshots';

/**
 * Daily bars with alternating 40-day up and down swings (a trend follower's market), like the
 * OMS graduation tests use: an EMA cross searched near its live parameters passes all six checks.
 */
export function swingDaily(count = 1500, seed = 42) {
  const random = rng(seed);
  const start = Date.UTC(2021, 0, 4);
  let price = 100;
  return Array.from({ length: count }, (_, i) => {
    const swing = Math.floor(i / 40) % 2 === 0 ? 0.004 : -0.0015;
    const open = price;
    price *= 1 + swing + (random() + random() + random() - 1.5) * 0.012;
    const wick = () => 1 + random() * 0.006;
    return {
      symbol: 'SWING',
      venue: 'sim',
      asset_class: 'EQUITY',
      timeframe: '1d',
      ts_open: start + i * 86_400_000,
      open,
      high: Math.max(open, price) * wick(),
      low: Math.min(open, price) / wick(),
      close: price,
      volume: 1000,
      quote_volume: 1000 * price,
      trades_count: 100,
    };
  });
}
