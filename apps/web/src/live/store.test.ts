import type { NormalizedBar } from '@quantterminal/sdk';
import { describe, expect, it } from 'vitest';

import { LiveSeriesStore } from './store.ts';

const KEY = 'BTCUSDT@binance 1m';
const T0 = 1_797_541_000_000 - (1_797_541_000_000 % 60_000);

function bar(i: number, close: number): NormalizedBar {
  return {
    symbol: 'BTCUSDT',
    venue: 'binance',
    asset_class: 'CRYPTO',
    timeframe: '1m',
    ts_open: T0 + i * 60_000,
    open: 100,
    high: Math.max(100, close),
    low: Math.min(100, close),
    close,
    volume: 1,
    quote_volume: close,
    trades_count: 1,
  };
}

describe('LiveSeriesStore', () => {
  it('merges history, ticks and closes, and reports what to persist', () => {
    const store = new LiveSeriesStore();
    let heard = 0;
    store.subscribe(KEY, () => heard++);
    const h = store.history(KEY, { reason: 'initial', bars: [bar(0, 101), bar(1, 102), bar(2, 103)], forming: T0 + 2 * 60_000 });
    expect(h.closed.map((b) => b.ts_open)).toEqual([T0, T0 + 60_000]);
    expect(store.forming(KEY)).toBe(T0 + 2 * 60_000);
    const tick = store.updates(KEY, [{ bar: bar(2, 104), final: false }]);
    expect(tick).toEqual({ closed: [], structural: false });
    expect(store.latest(KEY)?.close).toBe(104);
    const roll = store.updates(KEY, [
      { bar: bar(2, 105), final: true },
      { bar: bar(3, 99), final: false },
    ]);
    expect(roll.closed.map((b) => b.close)).toEqual([105]);
    expect(roll.structural).toBe(true);
    expect(store.forming(KEY)).toBe(T0 + 3 * 60_000);
    // A late final for an older bar replaces it in place.
    store.updates(KEY, [{ bar: bar(2, 106), final: true }]);
    expect(store.bars(KEY).map((b) => b.close)).toEqual([101, 102, 106, 99]);
    expect(heard).toBe(4);
  });

  it('keeps cached lake bars under the feed and recopies only changed series', () => {
    const store = new LiveSeriesStore();
    store.history(KEY, { reason: 'initial', bars: [bar(5, 110), bar(6, 111)], forming: T0 + 6 * 60_000 });
    store.seed(KEY, [bar(3, 1), bar(4, 2), bar(5, 3)]);
    expect(store.bars(KEY).map((b) => b.close)).toEqual([1, 2, 110, 111]);
    expect(store.oldest(KEY)).toBe(T0 + 3 * 60_000);
    store.history('ETHUSDT@binance 1m', { reason: 'initial', bars: [{ ...bar(0, 5), symbol: 'ETHUSDT' }], forming: null });
    const first = store.snapshot();
    const second = store.snapshot();
    expect(second[0]?.bars).toBe(first[0]?.bars);
    store.updates(KEY, [{ bar: bar(6, 112), final: false }]);
    const third = store.snapshot();
    expect(third.find((s) => s.key === KEY)?.bars).not.toBe(first.find((s) => s.key === KEY)?.bars);
    expect(third.find((s) => s.key !== KEY)?.bars).toBe(first.find((s) => s.key !== KEY)?.bars);
    // The bars before the forming one keep their objects, so a chart pane appends instead of reloading.
    const before = first.find((s) => s.key === KEY)?.bars ?? [];
    const after = third.find((s) => s.key === KEY)?.bars ?? [];
    expect(after[after.length - 2]).toBe(before[before.length - 2]);
  });

  it('pages older history in front', () => {
    const store = new LiveSeriesStore();
    store.history(KEY, { reason: 'initial', bars: [bar(10, 1), bar(11, 2)], forming: T0 + 11 * 60_000 });
    store.history(KEY, { reason: 'older', bars: [bar(8, 3), bar(9, 4)], forming: null });
    expect(store.bars(KEY).map((b) => b.ts_open - T0)).toEqual([8, 9, 10, 11].map((i) => i * 60_000));
    expect(store.forming(KEY)).toBe(T0 + 11 * 60_000);
  });

  it('starts over from the newest page after a gap too long to fill', () => {
    const store = new LiveSeriesStore();
    store.history(KEY, { reason: 'initial', bars: [bar(0, 1), bar(1, 2)], forming: T0 + 60_000 });
    store.history(KEY, { reason: 'reset', bars: [bar(900, 3), bar(901, 4)], forming: T0 + 901 * 60_000 });
    expect(store.bars(KEY).map((b) => b.close)).toEqual([3, 4]);
    expect(store.forming(KEY)).toBe(T0 + 901 * 60_000);
  });
});
