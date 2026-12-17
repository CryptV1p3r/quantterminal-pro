/**
 * Order flow, sessions and the screener compiler in the WebAssembly build against the
 * independent pure-Python reference in fixtures/orderflow (the values the native Rust
 * integration tests pin).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { beforeAll, describe, expect, it } from 'vitest';

import {
  ScreenerCompileError,
  absorption,
  bookSnapshots,
  classifyTrades,
  deltaBars,
  footprint,
  icebergs,
  loadQuantCoreSync,
  orderflowDefaults,
  prevailingQuotes,
  screenerCompile,
  sessionAnalytics,
  tradeProfile,
  type BookArrays,
  type TradeArrays,
} from '../src/index.ts';

const root = new URL('../../../', import.meta.url);
const read = (path: string): any => JSON.parse(readFileSync(fileURLToPath(new URL(path, root)), 'utf8'));

const tape = read('fixtures/orderflow/tape.json');
const expected = read('fixtures/orderflow/expected.json');
const sessions = read('fixtures/orderflow/sessions.json');
const TICK: number = tape.tick_size;
const trades: TradeArrays = { tsMs: tape.trades.ts_ms, price: tape.trades.price, size: tape.trades.size, side: tape.trades.side };
const book: BookArrays = { tsMs: tape.book.ts_ms, side: tape.book.side, price: tape.book.price, size: tape.book.size, snapshot: tape.book.snapshot };

/** Deep equality with a relative tolerance on numbers (JSON `null` stands for NaN). */
function expectClose(actual: unknown, want: unknown, rel: number, path = '$'): void {
  if (typeof want === 'number' && typeof actual === 'number') {
    const scale = Math.max(Math.abs(want), Math.abs(actual), 1e-300);
    if (Math.abs(actual - want) > rel * scale) throw new Error(`${path}: ${actual} != ${want}`);
    return;
  }
  if (Array.isArray(want)) {
    if (!Array.isArray(actual) || actual.length !== want.length) throw new Error(`${path}: length differs`);
    want.forEach((w, i) => expectClose(actual[i], w, rel, `${path}[${i}]`));
    return;
  }
  if (want !== null && typeof want === 'object') {
    if (actual === null || typeof actual !== 'object') throw new Error(`${path}: not an object`);
    expect(Object.keys(actual).sort(), path).toEqual(Object.keys(want).sort());
    for (const [k, w] of Object.entries(want)) expectClose((actual as Record<string, unknown>)[k], w, rel, `${path}.${k}`);
    return;
  }
  expect(actual, path).toEqual(want);
}

beforeAll(() => {
  loadQuantCoreSync(readFileSync(fileURLToPath(new URL('packages/quant-wasm/pkg/quant_core_bg.wasm', root))));
});

describe('order flow equals the reference exactly', () => {
  it('quotes and aggressor classification', () => {
    const quotes = prevailingQuotes(book, TICK, trades.tsMs);
    expect(quotes).toEqual(expected.prevailing_quotes);
    const nan = (xs: (number | null)[]) => xs.map((x) => x ?? NaN);
    expect(classifyTrades(trades.price, { bid: nan(quotes.bid), ask: nan(quotes.ask) })).toEqual(expected.classify);
    expect(classifyTrades([1, 1, 1.5, 1.5, 1.25])).toEqual({ side: [0, 0, 1, 1, -1], rule: ['none', 'none', 'tick', 'tick', 'tick'] });
  });

  it('book snapshots', () => {
    const s = expected.book_snapshots;
    expect(bookSnapshots(book, TICK, s.at_ms, s.depth)).toEqual(s.result);
  });

  it('footprints, profiles and delta bars', () => {
    for (const c of expected.footprint) expect(footprint(trades, TICK, c.config)).toEqual(c.result);
    for (const c of expected.trade_profile) expect(tradeProfile(trades, TICK, c.row_ticks, c.value_area)).toEqual(c.result);
    for (const c of expected.delta_bars) expect(deltaBars(trades, c.timeframe_ms, c.reset_ms)).toEqual(c.result);
  });

  it('icebergs and absorption', () => {
    for (const c of expected.icebergs) expect(icebergs(book, trades, TICK, c.config)).toEqual(c.result);
    for (const c of expected.absorption) expect(absorption(trades, TICK, c.config)).toEqual(c.result);
  });

  it('rejects bad settings and unsorted tapes', () => {
    expect(orderflowDefaults().footprint.imbalance_ratio).toBe(3);
    expect(() => footprint(trades, TICK, { stacked_rows: 1 })).toThrow(/stacked_rows/);
    expect(() => footprint({ ...trades, tsMs: [...tape.trades.ts_ms].reverse() }, TICK)).toThrow(/must not decrease/);
  });
});

it('session analytics equal the reference', () => {
  const bars = { tsOpenMs: sessions.bars.ts_open_ms, high: sessions.bars.high, low: sessions.bars.low, close: sessions.bars.close, volume: sessions.bars.volume };
  for (const c of sessions.cases) expectClose(sessionAnalytics(bars, sessions.windows, c.config), c.result, 1e-12);
});

it('compiles English to parameterized SQL and points at words it cannot read', () => {
  const plan = screenerCompile('coins with volume spike > 3x 30-day average, RSI < 30, and positive funding');
  expect(plan.tables).toContain('normalized_bars');
  expect(plan.params).toEqual([{ kind: 'text', name: 'timeframe', value: '1d' }]);
  expect(plan.sql).not.toContain('1d');
  const query = 'coins with rsi < banana';
  try {
    screenerCompile(query);
    throw new Error('expected a compile error');
  } catch (error) {
    expect(error).toBeInstanceOf(ScreenerCompileError);
    const e = error as ScreenerCompileError;
    expect(query.slice(e.start, e.end)).toBe('banana');
  }
});
