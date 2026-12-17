/**
 * Compiled screens (quant-node's `screenerCompile`) run on native DuckDB through the SDK runner,
 * checked against values computed independently: quant-core's TA-Lib-pinned RSI, plain
 * arithmetic for relative volume, and hand-placed pre-market prints in New York time.
 */

import { computeIndicator, screenerCompile } from '@quantterminal/quant-node';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { DataLake, ensureScreenTables, runScreen, sessionTimes, type NormalizedBar } from '../src/index.ts';
import { openNodeLake } from '../src/lake/node.ts';

const DAY = 86_400_000;
const LAST_DAY = Date.UTC(2026, 11, 8);
let lake: DataLake;

beforeEach(async () => {
  lake = await openNodeLake();
});
afterEach(async () => {
  await lake.close();
});

/** mulberry32: a small seeded generator. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bar(symbol: string, venue: string, asset: NormalizedBar['asset_class'], timeframe: string, ts: number, close: number, volume: number, extra: Partial<NormalizedBar> = {}): NormalizedBar {
  return { symbol, venue, asset_class: asset, timeframe, ts_open: ts, open: close, high: close, low: close, close, volume, quote_volume: 0, trades_count: 1, ...extra };
}

it('finds crashing coins with a volume spike and positive funding', async () => {
  const bars: NormalizedBar[] = [];
  const expected = new Map<string, { rsi: number; rel: number }>();
  for (let s = 0; s < 32; s++) {
    const random = rng(s + 1);
    const n = s >= 28 ? 12 : 100;
    let price = 100;
    const close: number[] = [];
    const volume: number[] = [];
    for (let k = 0; k < n; k++) {
      price *= s % 4 !== 3 && k >= n - 20 ? 0.975 : 1 + (random() - 0.5) * 0.04;
      close.push(Math.round(price * 1e6) / 1e6);
      volume.push(1000 + Math.round(random() * 500_000) / 1000);
    }
    if (s % 4 < 2) volume[n - 1] = (volume[n - 1] ?? 0) * 6;
    const funding = s % 4 === 0 ? 0.0002 : -0.0001;
    const symbol = `C${String(s).padStart(2, '0')}USDT`;
    for (let k = 0; k < n; k++) {
      bars.push(bar(symbol, 'binance', 'CRYPTO', '1d', LAST_DAY - (n - 1 - k) * DAY, close[k] ?? 0, volume[k] ?? 0, { funding_rate: funding }));
    }
    const rsi = computeIndicator('rsi', { period: 14 }, { open: close, high: close, low: close, close, volume })[0]?.values[n - 1] ?? NaN;
    const previous = volume.slice(-31, -1);
    const rel = n >= 31 ? (volume[n - 1] ?? 0) / (previous.reduce((a, b) => a + b, 0) / previous.length) : NaN;
    if (rel > 3 && rsi < 30 && funding > 0) expected.set(symbol, { rsi, rel });
  }
  // An equity that would match must stay out of a crypto screen.
  bars.push(...bars.slice(0, 100).map((b) => ({ ...b, symbol: 'EQ', venue: 'nasdaq', asset_class: 'EQUITY' as const })));
  await lake.ingest('NormalizedBar', bars);
  const plan = screenerCompile('coins with volume spike > 3x 30-day average, RSI < 30, and positive funding');
  const run = await runScreen(lake.engine, plan);
  expect(expected.size).toBe(7);
  expect(new Set(run.rows.map((r) => r.symbol))).toEqual(new Set(expected.keys()));
  for (const row of run.rows) {
    const want = expected.get(String(row.symbol));
    expect(row.rsi_14 as number).toBeCloseTo(want?.rsi ?? NaN, 9);
    expect((row.rel_volume_30 as number) / (want?.rel ?? NaN)).toBeCloseTo(1, 12);
    expect(row.funding_rate).toBe(0.0002);
  }
  expect(run.params).toEqual(['1d']);
  expect(run.elapsedMs).toBeGreaterThan(0);
  const dollar = run.rows.map((r) => r.dollar_volume as number);
  expect(dollar).toEqual([...dollar].sort((a, b) => b - a));
  expect(plan.columns.slice(-3).map((c) => c.name)).toEqual(['rel_volume_30', 'rsi_14', 'funding_rate']);
});

it('resolves the pre-market session in New York time for small-cap gappers', async () => {
  const prevClose = Date.UTC(2026, 11, 7, 20, 59); // 15:59 New York, Monday
  const premarket = Date.UTC(2026, 11, 8, 9, 0); // 04:00 New York, Tuesday
  const cases: [string, string, number, number, number, number][] = [
    ['AAA', 'nasdaq', 50e6, 20, 21, 600_000], // +5 %, $1.0B: the match
    ['BBB', 'nasdaq', 50e6, 20, 20.2, 900_000],
    ['CCC', 'nyse', 50e6, 20, 21, 300_000],
    ['DDD', 'nasdaq', 250e6, 20, 21, 900_000],
    ['EEE', 'nasdaq', 4e6, 20, 21, 900_000],
    ['FFF', 'lse', 50e6, 20, 21, 900_000],
  ];
  const bars: NormalizedBar[] = [];
  for (const [symbol, venue, , p0, p1, volume] of cases) {
    bars.push(bar(symbol, venue, 'EQUITY', '1d', Date.UTC(2026, 11, 4), p0 * 0.98, 1e6));
    bars.push(bar(symbol, venue, 'EQUITY', '1d', Date.UTC(2026, 11, 7), p0, 1e6));
    const minute = (t: number, price: number, v: number) => bars.push(bar(symbol, venue, 'EQUITY', '1m', t, price, v));
    minute(prevClose, p0, 5_000);
    minute(prevClose + 31 * 60_000, p0 * 1.5, 5_000);
    minute(premarket - 60_000, p1, 10_000_000);
    minute(premarket, (p0 + p1) / 2, volume / 2);
    minute(premarket + 329 * 60_000, p1, volume / 2);
    minute(premarket + 330 * 60_000, p0, 10_000_000);
  }
  await lake.ingest('NormalizedBar', bars);
  await ensureScreenTables(lake.engine, ['fundamentals']);
  for (const [symbol, , shares] of cases) {
    await lake.engine.query(
      "INSERT INTO fundamentals VALUES (?, NULL, 'shares_outstanding', 2026, 'Q', DATE '2026-09-30', ?, 'shares', '10-Q', DATE '2026-10-30', 'sec')",
      [symbol, shares],
    );
  }
  const plan = screenerCompile('US small-caps gapping up > 2% with pre-market volume > 500k');
  const session = plan.sessions[0];
  if (session === undefined) throw new Error('no pre-market session');
  const times = sessionTimes(session, premarket + 330 * 60_000);
  expect(times).toEqual({ start_ms: premarket, end_ms: premarket + 330 * 60_000, previous_close_ms: prevClose + 60_000 });
  const run = await runScreen(lake.engine, plan);
  expect(run.params.slice(2)).toEqual([times.start_ms, times.end_ms, times.previous_close_ms]);
  expect(run.rows.map((r) => r.symbol)).toEqual(['AAA']);
  expect(run.rows[0]?.premarket_change_pct as number).toBeCloseTo(5, 9);
  expect(run.rows[0]?.premarket_volume).toBe(600_000);
  expect(run.rows[0]?.market_cap as number).toBeCloseTo(1e9, 0);
});
