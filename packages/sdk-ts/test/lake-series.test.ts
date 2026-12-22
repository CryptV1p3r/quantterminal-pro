import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { summarizeBars, type BarSeriesSummary, type DataLake, type NormalizedBar } from '../src/index.ts';
import { openNodeLake } from '../src/lake/node.ts';

const T0 = Date.UTC(2026, 0, 5);
const MINUTE = 60_000;
const DAY = 86_400_000;

/** A wandering series; every seventh bar is missing, as after an outage. */
function series(symbol: string, timeframe: string, stepMs: number, count: number, extra: (i: number) => Partial<NormalizedBar> = () => ({})): NormalizedBar[] {
  const out: NormalizedBar[] = [];
  for (let i = 0; i < count; i += 1) {
    if (i % 7 === 6) continue;
    const open = 100 + 10 * Math.sin(i / 9);
    const close = 100 + 10 * Math.sin((i + 1) / 9);
    out.push({
      symbol,
      venue: 'binance',
      asset_class: 'CRYPTO',
      timeframe,
      ts_open: T0 + i * stepMs,
      open,
      high: Math.max(open, close) + (i % 5),
      low: Math.min(open, close) - (i % 3),
      close,
      volume: i % 11,
      quote_volume: i % 4 === 0 ? 0 : i * 10,
      trades_count: i,
      ...extra(i),
    });
  }
  return out;
}

const groups: NormalizedBar[][] = [
  series('BTCUSDT', '1m', MINUTE, 3000),
  series('BTCUSDT', '1d', DAY, 40),
  // Funding on some bars only: a column with gaps comes back with them.
  series('ETHUSDT', '1h', 60 * MINUTE, 10, (i) => (i % 2 === 0 ? { funding_rate: i / 1e4, open_interest: 5 } : {})),
  // Negative prices (spreads) and a single bar.
  [{ ...(series('CL-SPREAD', '5m', 5 * MINUTE, 1)[0] as NormalizedBar), venue: 'cme', asset_class: 'FUTURES', open: -1, high: -0.5, low: -2, close: -1.5 }],
];

let lake: DataLake;
beforeEach(async () => {
  lake = await openNodeLake();
  // Written newest first: nothing may depend on the insertion order.
  await lake.ingest('NormalizedBar', groups.flat().reverse());
});
afterEach(async () => {
  await lake.close();
});

/** Sums differ in the last bits with the order of the additions. */
function expectSame(actual: BarSeriesSummary | undefined, expected: BarSeriesSummary | null) {
  if (actual === undefined || expected === null) throw new Error('missing summary');
  const { day, ...rest } = actual;
  const { day: expectedDay, ...expectedRest } = expected;
  expect(rest).toEqual(expectedRest);
  expect([day.low, day.high, day.referenceClose]).toEqual([expectedDay.low, expectedDay.high, expectedDay.referenceClose]);
  expect(day.volume).toBeCloseTo(expectedDay.volume, 6);
  expect(day.traded).toBeCloseTo(expectedDay.traded, 4);
}

describe('bar series', () => {
  it('summarizes every series like the bars themselves do', async () => {
    const found = await lake.barSeries();
    expect(found.map((s) => `${s.symbol}@${s.venue} ${s.timeframe} ${s.bars}`)).toEqual(['BTCUSDT@binance 1d 35', 'BTCUSDT@binance 1m 2572', 'CL-SPREAD@cme 5m 1', 'ETHUSDT@binance 1h 9']);
    for (const bars of groups) {
      const { symbol, timeframe } = bars[0] as NormalizedBar;
      expectSame(
        found.find((s) => s.symbol === symbol && s.timeframe === timeframe),
        summarizeBars(bars),
      );
    }
    expect((await lake.barSeries({ symbols: ['ETHUSDT'] })).map((s) => s.symbol)).toEqual(['ETHUSDT']);
    expect(summarizeBars([])).toBeNull();
  });

  it('takes the last bar at least a day old as the reference', () => {
    const minutes = groups[0] as NormalizedBar[];
    const last = minutes.at(-1) as NormalizedBar;
    const reference = minutes.filter((b) => b.ts_open <= last.ts_open - DAY).at(-1);
    expect(summarizeBars(minutes)?.day.referenceClose).toBe(reference?.close);
    const days = groups[1] as NormalizedBar[];
    expect(summarizeBars(days)?.day.referenceClose).toBe(days.at(-2)?.close);
    expect(summarizeBars(groups[2] as NormalizedBar[])?.day.referenceClose).toBeNull();
  });

  it('reads one series exactly as fetch does', async () => {
    for (const bars of groups) {
      const { symbol, venue, timeframe } = bars[0] as NormalizedBar;
      const read = await lake.fetchBars(symbol, venue, timeframe);
      expect(read).toEqual(bars);
      expect(read).toEqual(await lake.fetch('NormalizedBar', { symbols: [symbol], venues: [venue], where: 'timeframe = ?', params: [timeframe] }));
    }
    const window = { startMs: T0 + 10 * MINUTE, endMs: T0 + 20 * MINUTE };
    expect(await lake.fetchBars('BTCUSDT', 'binance', '1m', window)).toEqual((groups[0] as NormalizedBar[]).filter((b) => b.ts_open >= window.startMs && b.ts_open < window.endMs));
    expect(await lake.fetchBars('BTCUSDT', 'binance', '15m')).toEqual([]);
  });

  it('keeps bars in time order when a series changes asset class', async () => {
    const bars = (groups[2] as NormalizedBar[]).map((b, i): NormalizedBar => (i % 2 === 0 ? b : { ...b, asset_class: 'OPTIONS' }));
    await lake.ingest('NormalizedBar', bars);
    expect(await lake.fetchBars('ETHUSDT', 'binance', '1h')).toEqual(bars);
  });
});
