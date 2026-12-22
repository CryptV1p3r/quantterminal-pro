/**
 * What the live feed still has to write to the browser lake: closed bars, trades as ticks and
 * sampled book rows. A write that fails (the disk quota, a lake another tab is using) keeps its
 * rows for the next flush, so a passing fault costs nothing; a row the lake can never accept is
 * dropped and reported, so it does not hold back the rows around it.
 */

import type { BookUpdateRow, NormalizedBar, NormalizedTick } from '@quantterminal/sdk';

export interface SaverSinks {
  bars(rows: NormalizedBar[]): Promise<number>;
  ticks(rows: NormalizedTick[]): Promise<number>;
  book(rows: BookUpdateRow[]): Promise<number>;
}

export interface SaveResult {
  bars: number;
  ticks: number;
  book: number;
  /** One message per kind of row that could not be written. */
  errors: string[];
}

/** Most ticks, and most book rows, kept while the lake refuses writes (the oldest go first). */
export const MAX_WAITING_ROWS = 200_000;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const barKey = (bar: NormalizedBar) => `${bar.symbol}@${bar.venue} ${bar.timeframe} ${bar.ts_open}`;

/**
 * The index of the row the lake's validation refused, or `null` for any other error. Read by name:
 * importing the `InvalidRowError` class would pull the whole lake into the main chunk.
 */
function refusedRow(error: unknown): number | null {
  const { name, row } = error as { name?: unknown; row?: unknown };
  return name === 'InvalidRowError' && typeof row === 'number' ? row : null;
}

export class LiveSaver {
  private bars = new Map<string, NormalizedBar>();
  private ticks: NormalizedTick[] = [];
  private book: BookUpdateRow[] = [];
  private busy = false;
  private readonly maxRows: number;

  constructor(maxRows = MAX_WAITING_ROWS) {
    this.maxRows = maxRows;
  }

  /** Rows waiting to be written. */
  get waiting(): number {
    return this.bars.size + this.ticks.length + this.book.length;
  }

  addBar(bar: NormalizedBar): void {
    this.bars.set(barKey(bar), bar);
  }

  addTick(tick: NormalizedTick): void {
    this.ticks.push(tick);
  }

  addBook(row: BookUpdateRow): void {
    this.book.push(row);
  }

  /** Writes everything waiting; `null` when there is nothing to do or a flush is still running. */
  async flush(sinks: SaverSinks): Promise<SaveResult | null> {
    if (this.busy || this.waiting === 0) return null;
    this.busy = true;
    const { bars, ticks, book } = this;
    this.bars = new Map();
    this.ticks = [];
    this.book = [];
    const result: SaveResult = { bars: 0, ticks: 0, book: 0, errors: [] };
    try {
      const savedBars = await this.write([...bars.values()], sinks.bars, result.errors);
      result.bars = savedBars.written;
      // A newer version of a bar that arrived meanwhile wins over the one that failed.
      for (const bar of savedBars.failed) if (!this.bars.has(barKey(bar))) this.bars.set(barKey(bar), bar);
      const savedTicks = await this.write(ticks, sinks.ticks, result.errors);
      result.ticks = savedTicks.written;
      this.ticks = this.requeue(savedTicks.failed, this.ticks);
      const savedBook = await this.write(book, sinks.book, result.errors);
      result.book = savedBook.written;
      this.book = this.requeue(savedBook.failed, this.book);
    } finally {
      this.busy = false;
    }
    return result;
  }

  private requeue<T>(failed: T[], arrived: T[]): T[] {
    return failed.length === 0 ? arrived : [...failed, ...arrived].slice(-this.maxRows);
  }

  private async write<T>(rows: T[], sink: (rows: T[]) => Promise<number>, errors: string[]): Promise<{ written: number; failed: T[] }> {
    let left = rows;
    while (left.length > 0) {
      try {
        return { written: await sink(left), failed: [] };
      } catch (error) {
        errors.push(message(error));
        // The order flow table names no row it refuses, so the whole batch goes.
        if ((error as { name?: unknown }).name === 'OrderFlowError') return { written: 0, failed: [] };
        const bad = refusedRow(error);
        if (bad === null) return { written: 0, failed: left };
        left = left.filter((_, i) => i !== bad);
      }
    }
    return { written: 0, failed: [] };
  }
}
