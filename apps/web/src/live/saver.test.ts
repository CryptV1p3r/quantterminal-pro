import type { BookUpdateRow, NormalizedBar, NormalizedTick } from '@quantterminal/sdk';
import { InvalidRowError, OrderFlowError } from '@quantterminal/sdk';
import { describe, expect, it } from 'vitest';

import { LiveSaver, type SaverSinks } from './saver.ts';

const bar = (ts_open: number, close = 1) => ({ symbol: 'BTCUSDT', venue: 'binance', timeframe: '1m', ts_open, close }) as NormalizedBar;
const tick = (trade_id: string) => ({ trade_id }) as NormalizedTick;
const book = (seq: number) => ({ seq }) as BookUpdateRow;

/** A lake that records what it stored and fails with the errors queued for a kind of row. */
function sinks() {
  const stored = { bars: [] as NormalizedBar[], ticks: [] as NormalizedTick[], book: [] as BookUpdateRow[] };
  const errors: { [K in keyof typeof stored]: unknown[] } = { bars: [], ticks: [], book: [] };
  const sink =
    <T>(kind: keyof typeof stored) =>
    (rows: T[]): Promise<number> => {
      const error = errors[kind].shift();
      if (error !== undefined) return Promise.reject(error);
      (stored[kind] as T[]).push(...rows);
      return Promise.resolve(rows.length);
    };
  const target: SaverSinks = { bars: sink('bars'), ticks: sink('ticks'), book: sink('book') };
  return { stored, errors, target };
}

describe('LiveSaver', () => {
  it('writes each kind once and has nothing left', async () => {
    const { stored, target } = sinks();
    const saver = new LiveSaver();
    expect(await saver.flush(target)).toBeNull();
    saver.addBar(bar(0, 1));
    saver.addBar(bar(0, 2));
    saver.addTick(tick('a'));
    saver.addBook(book(1));
    expect(await saver.flush(target)).toEqual({ bars: 1, ticks: 1, book: 1, errors: [] });
    expect(stored.bars).toEqual([bar(0, 2)]);
    expect(saver.waiting).toBe(0);
  });

  it('keeps the rows of a failed write for the next flush, in order, and still writes the rest', async () => {
    const { stored, errors, target } = sinks();
    const saver = new LiveSaver();
    saver.addBar(bar(0, 1));
    saver.addBar(bar(60_000, 1));
    saver.addTick(tick('a'));
    saver.addBook(book(1));
    errors.bars.push(new Error('quota exceeded'));
    errors.ticks.push(new Error('quota exceeded'));
    const first = saver.flush(target);
    // While that flush runs, the first bar is corrected and another trade arrives.
    saver.addBar(bar(0, 5));
    saver.addTick(tick('b'));
    expect(await saver.flush(target)).toBeNull();
    expect(await first).toEqual({ bars: 0, ticks: 0, book: 1, errors: ['quota exceeded', 'quota exceeded'] });
    expect(await saver.flush(target)).toEqual({ bars: 2, ticks: 2, book: 0, errors: [] });
    expect(stored.bars).toEqual([bar(0, 5), bar(60_000, 1)]);
    expect(stored.ticks).toEqual([tick('a'), tick('b')]);
  });

  it('drops only the row the lake can never accept', async () => {
    const { stored, errors, target } = sinks();
    const saver = new LiveSaver();
    for (const id of ['a', 'bad', 'c']) saver.addTick(tick(id));
    saver.addBook(book(-1));
    errors.ticks.push(new InvalidRowError(1, [{ code: 'NOT_POSITIVE', field: 'size' }]));
    errors.book.push(new OrderFlowError('book update row 0: seq must be an integer'));
    const saved = await saver.flush(target);
    expect(saved).toMatchObject({ ticks: 2, book: 0 });
    expect(saved?.errors).toHaveLength(2);
    expect(stored.ticks).toEqual([tick('a'), tick('c')]);
    expect(saver.waiting).toBe(0);
  });

  it('keeps only the newest rows when the lake refuses writes for long', async () => {
    const { errors, target } = sinks();
    const saver = new LiveSaver(3);
    for (const id of ['a', 'b', 'c', 'd', 'e']) saver.addTick(tick(id));
    errors.ticks.push(new Error('locked'));
    await saver.flush(target);
    expect(saver.waiting).toBe(3);
  });
});
