/**
 * The order flow store on native DuckDB: the DDL contract, book and tick round trips, and the
 * core's order flow (through `@quantterminal/quant-node`) over stored data, checked against
 * the independent reference in `fixtures/orderflow`.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { absorption, footprint, icebergs } from '@quantterminal/quant-node';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { DataLake, ORDERFLOW_DDL, OrderFlowError, OrderFlowStore, type BookUpdateRow, type NormalizedTick } from '../src/index.ts';
import { openNodeLake } from '../src/lake/node.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const fixture = (name: string) => JSON.parse(readFileSync(join(ROOT, 'fixtures', 'orderflow', name), 'utf8'));
interface Tape {
  tick_size: number;
  trades: { ts_ms: number[]; price: number[]; size: number[]; side: number[] };
  book: { ts_ms: number[]; side: number[]; price: number[]; size: number[]; snapshot: number[] };
}
const TAPE: Tape = fixture('tape.json');
const EXPECTED = fixture('expected.json');
const TICK = TAPE.tick_size;

let lake: DataLake;
let store: OrderFlowStore;

beforeEach(async () => {
  lake = await openNodeLake();
  store = await OrderFlowStore.open(lake.engine);
});
afterEach(async () => {
  await lake.close();
});

const bookRows = (): BookUpdateRow[] =>
  TAPE.book.ts_ms.map((t, i) => ({
    symbol: 'BTC-USDT',
    venue: 'binance',
    ts_ns: BigInt(t) * 1_000_000n,
    seq: i,
    side: TAPE.book.side[i] === 1 ? 'BID' : 'ASK',
    price: TAPE.book.price[i] ?? NaN,
    size: TAPE.book.size[i] ?? NaN,
    snapshot: TAPE.book.snapshot[i] === 1,
  }));

async function storeTape(): Promise<void> {
  const ticks: NormalizedTick[] = TAPE.trades.ts_ms.map((t, i) => ({
    symbol: 'BTC-USDT',
    venue: 'binance',
    ts_ns: BigInt(t) * 1_000_000n,
    price: TAPE.trades.price[i] ?? NaN,
    size: TAPE.trades.size[i] ?? NaN,
    aggressor_side: TAPE.trades.side[i] === 1 ? 'BUY' : 'SELL',
    trade_id: String(i).padStart(6, '0'),
  }));
  await lake.ingest('NormalizedTick', ticks);
  expect(await store.ingestBook(bookRows())).toBe(TAPE.book.ts_ms.length);
}

it('uses the statements of the canonical schema file, like the Python SDK', () => {
  const canonical = readFileSync(join(ROOT, 'schemas', 'duckdb', '003_orderflow.sql'), 'utf8');
  expect(canonical).toContain(ORDERFLOW_DDL.trim());
  const python = readFileSync(join(ROOT, 'packages', 'sdk-python', 'src', 'quantterminal', 'orderflow.py'), 'utf8');
  expect(python).toContain(ORDERFLOW_DDL.trim());
});

it('reads back the columns the core takes, and the core output equals the reference', async () => {
  await storeTape();
  const trades = await store.trades('BTC-USDT', 'binance');
  expect(Array.from(trades.tsMs)).toEqual(TAPE.trades.ts_ms);
  expect(Array.from(trades.price)).toEqual(TAPE.trades.price);
  expect(Array.from(trades.side)).toEqual(TAPE.trades.side);
  const book = await store.book('BTC-USDT', 'binance');
  expect(Array.from(book.tsMs)).toEqual(TAPE.book.ts_ms);
  expect(Array.from(book.snapshot)).toEqual(TAPE.book.snapshot);
  expect(Array.from(book.size)).toEqual(TAPE.book.size);

  const fp = EXPECTED.footprint[0];
  expect(footprint(trades, TICK, fp.config)).toEqual(fp.result);
  expect(icebergs(book, trades, TICK, EXPECTED.icebergs[0].config)).toEqual(EXPECTED.icebergs[0].result);
  expect(absorption(trades, TICK, EXPECTED.absorption[0].config)).toEqual(EXPECTED.absorption[0].result);

  // A window keeps start <= t < end.
  const [start, end] = [TAPE.trades.ts_ms[100] ?? 0, TAPE.trades.ts_ms[200] ?? 0];
  const window = await store.trades('BTC-USDT', 'binance', start, end);
  expect(window.tsMs.length).toBeGreaterThan(0);
  expect(Array.from(window.tsMs).every((t) => t >= start && t < end)).toBe(true);
});

it('upserts footprint cells without duplicates', async () => {
  await storeTape();
  const reference = EXPECTED.footprint[0].result as { row_size: number; bars: { ts_open_ms: number; prices: number[]; bid: number[]; ask: number[]; buy_volume: number; sell_volume: number }[] };
  const nonzero = reference.bars.reduce((n, b) => n + b.bid.filter((v, j) => v > 0 || (b.ask[j] ?? 0) > 0).length, 0);
  expect(await store.upsertFootprint('BTC-USDT', 'binance', '1m', reference.row_size, reference.bars)).toBe(nonzero);
  expect(await store.upsertFootprint('BTC-USDT', 'binance', '1m', reference.row_size, reference.bars)).toBe(nonzero);
  const cells = await store.footprintCells('BTC-USDT', 'binance', '1m');
  expect(cells).toHaveLength(nonzero);
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  expect(sum(cells.map((c) => c.bid_volume))).toBe(sum(reference.bars.map((b) => b.sell_volume)));
  expect(sum(cells.map((c) => c.ask_volume))).toBe(sum(reference.bars.map((b) => b.buy_volume)));
  expect(cells[0]?.ts_open_ms).toBe(reference.bars[0]?.ts_open_ms);
});

it.each([
  [{ side: 'MID' }, /side/],
  [{ venue: 'Binance' }, /venue/],
  [{ symbol: 'BTC USDT' }, /symbol/],
  [{ size: -1 }, /size/],
  [{ price: Infinity }, /price/],
  [{ ts_ns: '1.5' }, /ts_ns/],
])('refuses the whole batch on one bad row (%o)', async (change, message) => {
  const good: BookUpdateRow = { symbol: 'ES', venue: 'cme', ts_ns: 1_796_713_200_000_000_000n, seq: 0, side: 'BID', price: 6000.25, size: 3, snapshot: true };
  const bad = { ...good, seq: 1, ...change } as BookUpdateRow;
  await expect(store.ingestBook([good, bad])).rejects.toThrow(OrderFlowError);
  await expect(store.ingestBook([good, bad])).rejects.toThrow(message);
  expect((await store.book('ES', 'cme')).tsMs.length).toBe(0);
  expect(await store.ingestBook([good])).toBe(1);
  expect(await store.ingestBook([])).toBe(0);
  const back = await store.book('ES', 'cme');
  expect([back.tsMs[0], back.side[0], back.price[0], back.size[0], back.snapshot[0]]).toEqual([1_796_713_200_000, 1, 6000.25, 3, 1]);
});
