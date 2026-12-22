import type { Footprint } from '@quantterminal/quant-wasm';
import { describe, expect, it } from 'vitest';

import {
  cumulative,
  followCentre,
  footprintItems,
  formatSize,
  inferTickSize,
  ladderRows,
  ladderView,
  lastAtOrBefore,
  parseBookFile,
  parseTicksJson,
  rowTicksFor,
  sizeDecimals,
  snapshotTimes,
  stepDecimals,
  storedStep,
  TapeFileError,
} from './model.ts';

describe('formatSize', () => {
  it('keeps small sizes exact and shortens large ones', () => {
    expect(formatSize(0.125)).toBe('0.125');
    expect(formatSize(12.5)).toBe('12.5');
    expect(formatSize(830)).toBe('830');
    expect(formatSize(12_345)).toBe('12.3k');
    expect(formatSize(3_400_000)).toBe('3.4M');
    expect(formatSize(-2_000_000)).toBe('-2.0M');
  });
});

describe('inferTickSize', () => {
  it('finds the smallest step at the prices’ own decimals', () => {
    expect(inferTickSize([97000.1, 97000.3, 97000.6])).toBe(0.1);
    expect(inferTickSize([6000.25, 6000.75, 6001.5])).toBe(0.25);
    expect(inferTickSize([101, 103, 109])).toBe(2);
    expect(inferTickSize([0.00001234, 0.00001236])).toBeCloseTo(0.00000002, 14);
  });

  it('needs two distinct prices', () => {
    expect(inferTickSize([5, 5, 5])).toBeNull();
    expect(inferTickSize([])).toBeNull();
  });
});

describe('parseBookFile', () => {
  const header = 'symbol,venue,ts_ns,seq,side,price,size,snapshot';

  it('reads CSV with the book_updates columns in any order', () => {
    const rows = parseBookFile('book.csv', `price,${header.replace(',price', '')}\n100.5,BTCUSDT,binance,1767225600000000000,1,BID,2,true\n`);
    expect(rows).toEqual([{ symbol: 'BTCUSDT', venue: 'binance', ts_ns: '1767225600000000000', seq: 1, side: 'BID', price: 100.5, size: 2, snapshot: true }]);
  });

  it('reads JSON rows and keeps ts_ns exact', () => {
    const rows = parseBookFile('book.json', JSON.stringify([{ symbol: 'X', venue: 'v', ts_ns: '1767225600000000001', seq: 2, side: 'ASK', price: 1, size: 0, snapshot: false }]));
    expect(rows[0]?.ts_ns).toBe('1767225600000000001');
    expect(rows[0]?.snapshot).toBe(false);
  });

  it('refuses missing columns, unknown fields and unsafe numeric ts_ns', () => {
    expect(() => parseBookFile('b.csv', 'symbol,venue\nX,v')).toThrow(TapeFileError);
    expect(() => parseBookFile('b.json', JSON.stringify([{ symbol: 'X', venue: 'v', ts_ns: '1', seq: 1, side: 'BID', price: 1, size: 1, snapshot: true, extra: 1 }]))).toThrow(
      /unknown field extra/,
    );
    expect(() => parseBookFile('b.json', JSON.stringify([{ symbol: 'X', venue: 'v', ts_ns: 2 ** 60, seq: 1, side: 'BID', price: 1, size: 1, snapshot: true }]))).toThrow(/decimal string/);
  });
});

describe('parseTicksJson', () => {
  it('decodes ticks strictly', () => {
    const tick = { symbol: 'BTCUSDT', venue: 'binance', ts_ns: '1767225600000000000', price: 97000.1, size: 0.5, aggressor_side: 'BUY', trade_id: 't1' };
    expect(parseTicksJson('t.json', JSON.stringify([tick]))[0]?.ts_ns).toBe(1767225600000000000n);
    expect(() => parseTicksJson('t.json', JSON.stringify([{ ...tick, extra: true }]))).toThrow();
    expect(() => parseTicksJson('t.json', '{}')).toThrow(TapeFileError);
  });
});

describe('time helpers', () => {
  it('lastAtOrBefore finds the last element at or before t', () => {
    const xs = [10, 20, 20, 30];
    expect(lastAtOrBefore(xs, 5)).toBe(-1);
    expect(lastAtOrBefore(xs, 20)).toBe(2);
    expect(lastAtOrBefore(xs, 25)).toBe(2);
    expect(lastAtOrBefore(xs, 99)).toBe(3);
  });

  it('snapshotTimes covers the tape and caps the count', () => {
    expect(snapshotTimes(0, 1000, 250)).toEqual([0, 250, 500, 750, 1000]);
    expect(snapshotTimes(0, 1100, 250)).toEqual([0, 250, 500, 750, 1000, 1100]);
    const capped = snapshotTimes(0, 1_000_000, 1, 100);
    expect(capped.length).toBeLessThanOrEqual(101);
    expect(capped.at(-1)).toBe(1_000_000);
    expect(snapshotTimes(10, 0, 1)).toEqual([]);
  });
});

describe('footprintItems', () => {
  it('maps footprint bars to chart items in seconds with the largest cell', () => {
    const fp = {
      tick_size: 0.5,
      row_size: 1,
      bars: [
        {
          ts_open_ms: 60_000,
          open: 10,
          high: 11,
          low: 9,
          close: 10.5,
          volume: 12,
          delta: 2,
          trades: 4,
          prices: [9, 10, 11],
          bid: [1, 4, 0],
          ask: [0, 6, 1],
          buy_imbalance: [false, true, false],
          sell_imbalance: [false, false, false],
          poc: 10,
          value_area_high: 10,
          value_area_low: 10,
        },
      ],
    } as unknown as Footprint;
    const [item] = footprintItems(fp);
    expect(item?.time).toBe(60);
    expect(item?.maxCell).toBe(6);
    expect(item?.rowSize).toBe(1);
    expect(item?.buyImbalance).toEqual([false, true, false]);
  });
});

describe('ladderView', () => {
  const f64 = (xs: number[]) => Float64Array.from(xs);
  const trades = { tsMs: f64([1000, 1500, 1900, 2500]), price: f64([100, 100.5, 100, 99.5]), size: f64([1, 2, 3, 4]), side: f64([-1, 1, -1, -1]) };
  const base = {
    snapshot: { ts_ms: 2000, bids: [{ price: 100, size: 5 }, { price: 99.5, size: 7 }], asks: [{ price: 100.5, size: 3 }], bid_levels: 2, ask_levels: 1 },
    trades,
    icebergs: [{ side: 'bid' as const, price: 100, start_ts_ms: 900, detected_ts_ms: 1200, end_ts_ms: null, traded: 40, max_displayed: 5, refills: 6 }],
    absorptions: [{ side: 'bid' as const, price: 100, ts_ms: 1900, volume: 30, broken_ts_ms: null }],
    step: 0.5,
    timeMs: 2000,
    windowMs: 1500,
    rows: 5,
    offset: 0,
  };

  it('centres on the mid, sums traded volume in the window and marks icebergs and absorption', () => {
    const view = ladderView(base);
    expect(view.bestBid).toBe(100);
    expect(view.bestAsk).toBe(100.5);
    expect(view.rows.map((r) => r.price)).toEqual([101.5, 101, 100.5, 100, 99.5]);
    const at100 = view.rows.find((r) => r.price === 100);
    expect(at100).toMatchObject({ bid: 5, sold: 4, bought: 0 });
    expect(at100?.iceberg?.refills).toBe(6);
    expect(at100?.absorption?.volume).toBe(30);
    expect(view.rows.find((r) => r.price === 100.5)).toMatchObject({ ask: 3, bought: 2 });
    // The 2500 trade is after the ladder's time and does not count.
    expect(view.rows.find((r) => r.price === 99.5)?.sold).toBe(0);
  });

  it('scrolls by whole rows', () => {
    const view = ladderView({ ...base, offset: -2 });
    expect(view.rows[0]?.price).toBe(100.5);
    expect(view.centre).toBe(99.5);
  });

  it('groups prices: bids and sells round down, asks and buys up', () => {
    const view = ladderView({ ...base, step: 1, rows: 7 });
    expect(view.rows.map((r) => r.price)).toEqual([103, 102, 101, 100, 99, 98, 97]);
    expect(view.rows.find((r) => r.price === 100)).toMatchObject({ bid: 5, ask: 0, sold: 4, best: 'bid' });
    expect(view.rows.find((r) => r.price === 99)).toMatchObject({ bid: 7, best: null });
    expect(view.rows.find((r) => r.price === 101)).toMatchObject({ ask: 3, bought: 2, best: 'ask' });
    // The best prices stay as quoted.
    expect([view.bestBid, view.bestAsk]).toEqual([100, 100.5]);
  });

  it('marks the rows beyond what the venue sends', () => {
    const view = ladderRows({ bids: [{ price: 99, size: 1 }], asks: [{ price: 101, size: 1 }], best: { bid: 99, ask: 101 }, sold: new Map(), bought: new Map(), icebergs: [], absorptions: [], step: 1, centre: 100, rows: 7, reach: { bid: 98.5, ask: null } });
    expect(view.rows.map((r) => [r.price, r.known])).toEqual([[103, true], [102, true], [101, true], [100, true], [99, true], [98, false], [97, false]]);
  });
});

describe('live book helpers', () => {
  it('holds the centre until the price leaves the middle half of the ladder', () => {
    expect(followCentre(null, 500, 40)).toBe(500);
    expect(followCentre(500, 510, 40)).toBe(500);
    expect(followCentre(500, 511, 40)).toBe(511);
    expect(followCentre(500, 489, 40)).toBe(489);
  });

  it('adds up sizes from the best price', () => {
    expect(cumulative([{ price: 10, size: 1 }, { price: 9, size: 2.5 }])).toEqual([{ price: 10, size: 1, total: 1 }, { price: 9, size: 2.5, total: 3.5 }]);
  });

  it('prints steps and sizes with the decimals they need', () => {
    expect([0.01, 0.5, 10, 0.00001].map(stepDecimals)).toEqual([2, 1, 0, 5]);
    expect([0.4, 12, 250, 4_000, 90_000].map(sizeDecimals)).toEqual([5, 3, 2, 1, 0]);
  });

  it('suits the price step of a stored tape to the gaps between its levels', () => {
    const snap = { ts_ms: 0, bids: [10, 9.5, 9, 8.8].map((price) => ({ price, size: 1 })), asks: [10.1, 10.6, 11.1].map((price) => ({ price, size: 1 })), bid_levels: 4, ask_levels: 3 };
    expect(storedStep([snap, snap], [0.1, 0.2, 0.5, 1])).toBe(0.5);
    expect(storedStep([], [0.1, 0.2])).toBe(0.1);
  });

  it('gives footprint bars about two dozen rows', () => {
    const f64 = (xs: number[]) => Float64Array.from(xs);
    // Two one-minute bars, 48.00 and 50.00 from low to high, in one-cent ticks.
    const trades = { tsMs: f64([0, 1_000, 60_000, 61_000]), price: f64([97_000, 97_048, 97_050, 97_000]), size: f64([1, 1, 1, 1]), side: f64([1, 1, -1, -1]) };
    expect(rowTicksFor(trades, 0.01, 60_000)).toBe(500);
    expect(rowTicksFor({ ...trades, price: f64([1, 1, 1, 1]) }, 0.01, 60_000)).toBe(1);
  });
});
