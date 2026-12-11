/**
 * The native addon's order flow, session analytics and screener compiler return exactly what
 * the WebAssembly build returns (which the WASM tests pin to the independent reference).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import * as wasm from '@quantterminal/quant-wasm';
import { beforeAll, expect, it } from 'vitest';

import {
  absorption,
  bookSnapshots,
  deltaBars,
  footprint,
  icebergs,
  orderflowDefaults,
  prevailingQuotes,
  screenerCompile,
  sessionAnalytics,
  tradeProfile,
} from '../src/index.ts';

const root = new URL('../../../', import.meta.url);
const read = (path: string): any => JSON.parse(readFileSync(fileURLToPath(new URL(path, root)), 'utf8'));
const tape = read('fixtures/orderflow/tape.json');
const expected = read('fixtures/orderflow/expected.json');
const sessions = read('fixtures/orderflow/sessions.json');
const TICK: number = tape.tick_size;
const trades = { tsMs: tape.trades.ts_ms, price: tape.trades.price, size: tape.trades.size, side: tape.trades.side };
const book = { tsMs: tape.book.ts_ms, side: tape.book.side, price: tape.book.price, size: tape.book.size, snapshot: tape.book.snapshot };

beforeAll(() => {
  wasm.loadQuantCoreSync(readFileSync(fileURLToPath(new URL('packages/quant-wasm/pkg/quant_core_bg.wasm', root))));
});

it('order flow equals the reference and the WASM build', () => {
  expect(prevailingQuotes(book, TICK, trades.tsMs)).toEqual(expected.prevailing_quotes);
  const s = expected.book_snapshots;
  expect(bookSnapshots(book, TICK, s.at_ms, s.depth)).toEqual(s.result);
  for (const c of expected.footprint) expect(footprint(trades, TICK, c.config)).toEqual(c.result);
  for (const c of expected.trade_profile) expect(tradeProfile(trades, TICK, c.row_ticks, c.value_area)).toEqual(c.result);
  for (const c of expected.delta_bars) expect(deltaBars(trades, c.timeframe_ms, c.reset_ms)).toEqual(c.result);
  for (const c of expected.icebergs) expect(icebergs(book, trades, TICK, c.config)).toEqual(c.result);
  for (const c of expected.absorption) expect(absorption(trades, TICK, c.config)).toEqual(c.result);
  expect(orderflowDefaults()).toEqual(wasm.orderflowDefaults());
});

it('session analytics are bit-identical to the WASM build', () => {
  const bars = { tsOpenMs: sessions.bars.ts_open_ms, high: sessions.bars.high, low: sessions.bars.low, close: sessions.bars.close, volume: sessions.bars.volume };
  for (const c of sessions.cases) {
    expect(sessionAnalytics(bars, sessions.windows, c.config)).toEqual(wasm.sessionAnalytics(bars, sessions.windows, c.config));
  }
});

it('compiles the same plans as the WASM build', () => {
  for (const query of [
    'coins with volume spike > 3x 30-day average, RSI < 30, and positive funding',
    'US small-caps gapping up > 2% with pre-market volume > 500k',
    'fx pairs where close crosses above ema 50 or atr 14 > 0.01',
  ]) {
    expect(screenerCompile(query)).toEqual(wasm.screenerCompile(query));
  }
  expect(() => screenerCompile('coins with rsi < banana')).toThrow(wasm.ScreenerCompileError);
});
