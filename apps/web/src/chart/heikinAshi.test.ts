import type { NormalizedBar } from '@quantterminal/sdk';
import { describe, expect, it } from 'vitest';

import { heikinAshi, heikinAshiNext } from './heikinAshi.ts';

const bar = (ts: number, open: number, high: number, low: number, close: number): NormalizedBar => ({
  symbol: 'X',
  venue: 'sim',
  asset_class: 'CRYPTO',
  timeframe: '1m',
  ts_open: ts,
  open,
  high,
  low,
  close,
  volume: 1,
  quote_volume: 1,
  trades_count: 1,
});

describe('heikin ashi', () => {
  it('follows the textbook recurrence', () => {
    const ha = heikinAshi([bar(0, 10, 12, 9, 11), bar(60_000, 11, 15, 10, 14), bar(120_000, 14, 14, 8, 9)]);
    expect(ha[0]).toEqual({ ts_open: 0, open: 10.5, close: 10.5, high: 12, low: 9 });
    expect(ha[1]?.open).toBe(10.5);
    expect(ha[1]?.close).toBe(12.5);
    expect(ha[1]?.high).toBe(15);
    expect(ha[2]?.open).toBe(11.5);
    expect(ha[2]?.close).toBe(11.25);
    expect(ha[2]?.low).toBe(8);
    // A forming bar recomputed from the previous candle gives the same as a full pass.
    expect(heikinAshiNext(bar(120_000, 14, 14, 8, 9), ha[1])).toEqual(ha[2]);
  });
});
