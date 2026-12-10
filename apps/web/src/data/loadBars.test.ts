import { describe, expect, it } from 'vitest';

import { loadBars } from './loadBars.ts';

const raw = (ts_open: number, symbol = 'BTC-USDT', high = 11) => ({
  symbol,
  venue: 'binance',
  asset_class: 'CRYPTO',
  timeframe: '1m',
  ts_open,
  open: 10,
  high,
  low: 9,
  close: 10.5,
  volume: 1,
  quote_volume: 10,
  trades_count: 1,
});

describe('loadBars', () => {
  it('groups by series and sorts by time', () => {
    const result = loadBars(JSON.stringify([raw(120_000), raw(60_000), raw(60_000, 'ETH-USDT')]));
    expect(result.rejected).toEqual([]);
    expect(result.series.map((s) => s.key)).toEqual(['BTC-USDT@binance 1m', 'ETH-USDT@binance 1m']);
    expect(result.series[0]?.bars.map((b) => b.ts_open)).toEqual([60_000, 120_000]);
  });

  it('reports decode errors, rule violations and duplicates without charting them', () => {
    const result = loadBars(JSON.stringify([raw(60_000), { nope: 1 }, raw(120_000, 'BTC-USDT', 10), raw(60_000)]));
    expect(result.series[0]?.bars).toHaveLength(1);
    expect(result.rejected.map((r) => r.index)).toEqual([1, 2, 3]);
    expect(result.rejected[1]?.reason).toContain('HIGH_BELOW_BODY at high');
    expect(result.rejected[2]?.reason).toContain('duplicate ts_open');
  });

  it('rejects non-array and non-JSON input', () => {
    expect(loadBars('{}').rejected[0]?.reason).toMatch(/JSON array/);
    expect(loadBars('not json').rejected[0]?.reason).toMatch(/not JSON/);
  });
});
