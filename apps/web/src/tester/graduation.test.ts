import type { NormalizedBar } from '@quantterminal/sdk';
import { describe, expect, test } from 'vitest';

import { graduationRequest } from './graduation.ts';

const bar = (ts_open: number, close: number): NormalizedBar => ({
  symbol: 'BTCUSDT',
  venue: 'binance',
  asset_class: 'CRYPTO',
  timeframe: '1h',
  ts_open,
  open: 1,
  high: 3,
  low: 0.5,
  close,
  volume: 10,
  quote_volume: 20,
  trades_count: 2,
});
const bars = [bar(1000, 2), bar(2000, 2.5)];
const spec = { name: 'EMA Cross' };

describe('what is sent to the graduation lock', () => {
  test('the administrator sends the bars of the chart', () => {
    expect(graduationRequest(spec, bars, true)).toEqual({
      spec,
      bars: { ts_open: [1000, 2000], open: [1, 1], high: [3, 3], low: [0.5, 0.5], close: [2, 2.5], volume: [10, 10] },
      symbol: 'BTCUSDT',
      venue: 'binance',
      timeframe: '1h',
    });
  });

  test("a user names the same stretch of the server's lake", () => {
    expect(graduationRequest(spec, bars, false)).toEqual({
      spec,
      // The end is exclusive.
      lake: { symbol: 'BTCUSDT', venue: 'binance', timeframe: '1h', start_ms: 1000, end_ms: 2001 },
    });
  });

  test('without bars there is nothing to send', () => {
    expect(graduationRequest(spec, [], true)).toBeNull();
  });
});
