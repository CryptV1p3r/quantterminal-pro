import { summarizeBars, type BarSeriesSummary, type NormalizedBar } from '@quantterminal/sdk';
import { describe, expect, it } from 'vitest';

import { LakeSeries } from './lakeSeries.ts';

function bars(symbol: string, count: number, close = 100): NormalizedBar[] {
  return Array.from({ length: count }, (_, i) => ({
    symbol,
    venue: 'binance',
    asset_class: 'CRYPTO' as const,
    timeframe: '1m',
    ts_open: Date.UTC(2026, 0, 5) + i * 60_000,
    open: close,
    high: close + 1,
    low: close - 1,
    close,
    volume: 1,
    quote_volume: close,
    trades_count: 1,
  }));
}

const keyOf = (symbol: string) => `${symbol}@binance 1m`;

/** A lake whose reads finish when the test says so. */
function fakeLake(data: Record<string, NormalizedBar[]>) {
  const reads: string[] = [];
  const waiting: { symbol: string; finish: (error?: Error) => void }[] = [];
  return {
    data,
    reads,
    /** Answers the reads waiting now, with `error` when given. */
    async answer(error?: Error) {
      for (const r of waiting.splice(0)) r.finish(error);
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    barSeries: async () => Object.values(data).map((b) => summarizeBars(b) as BarSeriesSummary),
    fetchBars: (symbol: string) => {
      reads.push(symbol);
      const now = data[symbol] ?? [];
      return new Promise<NormalizedBar[]>((resolve, reject) => {
        waiting.push({ symbol, finish: (error) => (error === undefined ? resolve(now) : reject(error)) });
      });
    },
  };
}

const loadedKeys = (series: LakeSeries) =>
  series
    .snapshot()
    .filter((s) => s.bars !== null)
    .map((s) => s.key);

describe('lake series', () => {
  it('lists every series and reads only the wanted ones, once', async () => {
    const lake = fakeLake({ BTCUSDT: bars('BTCUSDT', 3), AAVE: bars('AAVE', 2) });
    const series = new LakeSeries(lake);
    let changes = 0;
    series.subscribe(() => (changes += 1));
    await series.refresh();
    expect(series.snapshot().map((s) => [s.key, s.summary.bars, s.bars])).toEqual([
      [keyOf('AAVE'), 2, null],
      [keyOf('BTCUSDT'), 3, null],
    ]);
    expect(lake.reads).toEqual([]);

    series.want([keyOf('BTCUSDT'), 'NOPE@binance 1m']);
    series.want([keyOf('BTCUSDT')]);
    expect(lake.reads).toEqual(['BTCUSDT']);
    const listed = series.snapshot();
    await lake.answer();
    expect(loadedKeys(series)).toEqual([keyOf('BTCUSDT')]);
    expect(series.snapshot()[1]?.bars).toHaveLength(3);
    // The series that did not change is still the same object.
    expect(series.snapshot()[0]).toBe(listed[0]);
    expect(changes).toBe(2);
  });

  it('keeps series that are no longer shown until they hold too many bars', async () => {
    const lake = fakeLake({ A: bars('A', 4), B: bars('B', 4), C: bars('C', 4) });
    const series = new LakeSeries(lake, 5);
    await series.refresh();
    for (const symbol of ['A', 'B', 'C']) {
      series.want([keyOf(symbol)]);
      await lake.answer();
    }
    // A was unused for longest; B still fits.
    expect(loadedKeys(series)).toEqual([keyOf('B'), keyOf('C')]);
    series.want([keyOf('B')]);
    expect(lake.reads).toEqual(['A', 'B', 'C']);
    // However many bars are in use, they stay.
    series.want(['A', 'B', 'C'].map(keyOf));
    await lake.answer();
    expect(loadedKeys(series)).toHaveLength(3);
  });

  it('reads wanted series again after a write and shows the old bars meanwhile', async () => {
    const lake = fakeLake({ A: bars('A', 2), B: bars('B', 2) });
    const series = new LakeSeries(lake);
    await series.refresh();
    series.want([keyOf('A'), keyOf('B')]);
    await lake.answer();
    series.want([keyOf('A')]);
    lake.data.A = bars('A', 5, 200);
    await series.refresh();
    expect(series.snapshot().map((s) => [s.summary.bars, s.bars?.length ?? null])).toEqual([
      [5, 2],
      [2, null],
    ]);
    await lake.answer();
    expect(series.snapshot()[0]?.bars?.map((b) => b.close)).toEqual([200, 200, 200, 200, 200]);
  });

  it('ignores a read that a write overtook', async () => {
    const lake = fakeLake({ A: bars('A', 2) });
    const series = new LakeSeries(lake);
    await series.refresh();
    series.want([keyOf('A')]);
    lake.data.A = bars('A', 3);
    await series.refresh();
    expect(lake.reads).toEqual(['A', 'A']);
    await lake.answer();
    expect(series.snapshot()[0]?.bars).toHaveLength(3);
  });

  it('reports a failed read and tries again when the series is asked for afresh', async () => {
    const lake = fakeLake({ A: bars('A', 2) });
    const series = new LakeSeries(lake);
    await series.refresh();
    series.want([keyOf('A')]);
    await lake.answer(new Error('disk gone'));
    expect(series.snapshot()[0]).toMatchObject({ bars: null, error: 'disk gone' });
    series.want([keyOf('A')]);
    expect(lake.reads).toHaveLength(1);
    series.want([]);
    series.want([keyOf('A')]);
    expect(series.snapshot()[0]?.error).toBeNull();
    await lake.answer();
    expect(series.snapshot()[0]?.bars).toHaveLength(2);
  });
});
