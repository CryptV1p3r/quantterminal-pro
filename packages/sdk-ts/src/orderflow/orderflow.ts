/**
 * Order flow storage in the lake (`schemas/duckdb/003_orderflow.sql`): level-2 book updates and
 * materialized footprint cells, beside the trades of `normalized_ticks`. Reads return the
 * column arrays the core's order flow functions take (`@quantterminal/quant-wasm` `footprint`,
 * `bookSnapshots`, `icebergs`, ...). The Python SDK (`quantterminal.orderflow`) writes and reads
 * the same tables.
 */

import { firstValue, toCount, type LakeEngine } from '../lake/engine.ts';
import { sqlString, type SqlValue } from '../lake/sql.ts';

export const ORDERFLOW_DDL = `
CREATE TABLE IF NOT EXISTS book_updates (
    symbol   VARCHAR      NOT NULL,
    venue    VARCHAR      NOT NULL,
    ts_ns    TIMESTAMP_NS NOT NULL,
    seq      BIGINT       NOT NULL,
    side     VARCHAR      NOT NULL CHECK (side IN ('BID', 'ASK')),
    price    DOUBLE       NOT NULL,
    size     DOUBLE       NOT NULL CHECK (size >= 0),
    snapshot BOOLEAN      NOT NULL
);

CREATE TABLE IF NOT EXISTS footprint_cells (
    symbol     VARCHAR      NOT NULL,
    venue      VARCHAR      NOT NULL,
    timeframe  VARCHAR      NOT NULL,
    row_size   DOUBLE       NOT NULL CHECK (row_size > 0),
    ts_open    TIMESTAMP_MS NOT NULL,
    price      DOUBLE       NOT NULL,
    bid_volume DOUBLE       NOT NULL CHECK (bid_volume >= 0),
    ask_volume DOUBLE       NOT NULL CHECK (ask_volume >= 0),
    PRIMARY KEY (symbol, venue, timeframe, row_size, ts_open, price)
);
`;

/** One level-2 update: the resting size at a level after the update (0 removes it). */
export interface BookUpdateRow {
  symbol: string;
  venue: string;
  /** Epoch nanoseconds (bigint, or a decimal string). */
  ts_ns: bigint | string;
  /** Order within the feed. */
  seq: number;
  side: 'BID' | 'ASK';
  price: number;
  size: number;
  snapshot: boolean;
}

/** Trades as the core takes them. */
export interface TradeColumns {
  tsMs: Float64Array;
  price: Float64Array;
  size: Float64Array;
  side: Float64Array;
}

/** Book updates as the core takes them. */
export interface BookColumns {
  tsMs: Float64Array;
  side: Float64Array;
  price: Float64Array;
  size: Float64Array;
  snapshot: Float64Array;
}

export class OrderFlowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrderFlowError';
  }
}

const VENUE = /^[a-z0-9][a-z0-9_.-]*$/;
// Whole milliseconds stay exact; nanoseconds as a double would round past 2^53.
const TS_MS = '(epoch_ns(ts_ns) // 1000000)::DOUBLE + (epoch_ns(ts_ns) % 1000000) / 1e6';
let scratchCounter = 0;

function checkRow(r: BookUpdateRow, i: number): void {
  let problem: string | null = null;
  if (!VENUE.test(r.venue)) problem = `venue ${JSON.stringify(r.venue)} is not a lowercase slug`;
  else if (r.symbol === '' || /\s/.test(r.symbol)) problem = `symbol ${JSON.stringify(r.symbol)} is empty or contains whitespace`;
  else if (!/^-?\d+$/.test(String(r.ts_ns))) problem = 'ts_ns must be integer epoch nanoseconds';
  else if (!Number.isSafeInteger(r.seq)) problem = 'seq must be an integer';
  else if (r.side !== 'BID' && r.side !== 'ASK') problem = `side ${JSON.stringify(r.side)} is not BID or ASK`;
  else if (!Number.isFinite(r.price)) problem = 'price must be finite';
  else if (!(Number.isFinite(r.size) && r.size >= 0)) problem = 'size must be finite and zero or positive';
  else if (typeof r.snapshot !== 'boolean') problem = 'snapshot must be true or false';
  if (problem !== null) throw new OrderFlowError(`book update row ${i}: ${problem}; no rows were written`);
}

function floats(rows: readonly Record<string, unknown>[], key: string): Float64Array {
  return Float64Array.from(rows, (r) => Number(r[key]));
}

export class OrderFlowStore {
  private constructor(readonly engine: LakeEngine) {}

  /** Creates the tables if needed. */
  static async open(engine: LakeEngine): Promise<OrderFlowStore> {
    for (const statement of ORDERFLOW_DDL.split(';')) {
      if (statement.trim() !== '') await engine.query(statement);
    }
    return new OrderFlowStore(engine);
  }

  /** Validates then appends updates; one bad row refuses the whole batch. */
  async ingestBook(rows: readonly BookUpdateRow[]): Promise<number> {
    rows.forEach(checkRow);
    if (rows.length === 0) return 0;
    const path = this.engine.scratchPath(`book-${scratchCounter++}.json`);
    const json = JSON.stringify(rows.map((r) => ({ ...r, ts_ns: String(r.ts_ns) })));
    await this.engine.writeFile(path, new TextEncoder().encode(json));
    try {
      const scan = `read_json(${sqlString(path)}, format = 'array', columns = {symbol: 'VARCHAR', venue: 'VARCHAR', ts_ns: 'VARCHAR', seq: 'BIGINT', side: 'VARCHAR', price: 'DOUBLE', size: 'DOUBLE', snapshot: 'BOOLEAN'})`;
      const result = await this.engine.query(
        `INSERT INTO book_updates SELECT symbol, venue, make_timestamp_ns(ts_ns::BIGINT), seq, side, price, size, snapshot FROM ${scan}`,
      );
      return toCount(firstValue(result));
    } finally {
      await this.engine.removeFile(path);
    }
  }

  private window(column: string, startMs?: number, endMs?: number): { clause: string; params: SqlValue[] } {
    let clause = '';
    const params: SqlValue[] = [];
    if (startMs !== undefined) {
      clause += ` AND ${column} >= make_timestamp(?::BIGINT * 1000)`;
      params.push(startMs);
    }
    if (endMs !== undefined) {
      clause += ` AND ${column} < make_timestamp(?::BIGINT * 1000)`;
      params.push(endMs);
    }
    return { clause, params };
  }

  /** Book updates of one market in feed order. */
  async book(symbol: string, venue: string, startMs?: number, endMs?: number): Promise<BookColumns> {
    const w = this.window('ts_ns', startMs, endMs);
    const rows = await this.engine.query(
      `SELECT ${TS_MS} AS ts_ms, (CASE side WHEN 'BID' THEN 1 ELSE -1 END)::DOUBLE AS side, price, size, snapshot::INTEGER::DOUBLE AS snapshot FROM book_updates WHERE symbol = ? AND venue = ?${w.clause} ORDER BY ts_ns, seq`,
      [symbol, venue, ...w.params],
    );
    return { tsMs: floats(rows, 'ts_ms'), side: floats(rows, 'side'), price: floats(rows, 'price'), size: floats(rows, 'size'), snapshot: floats(rows, 'snapshot') };
  }

  /** Ticks of one market, oldest first. */
  async trades(symbol: string, venue: string, startMs?: number, endMs?: number): Promise<TradeColumns> {
    const w = this.window('ts_ns', startMs, endMs);
    const rows = await this.engine.query(
      `SELECT ${TS_MS} AS ts_ms, price, size, (CASE aggressor_side WHEN 'BUY' THEN 1 ELSE -1 END)::DOUBLE AS side FROM normalized_ticks WHERE symbol = ? AND venue = ?${w.clause} ORDER BY ts_ns, trade_id`,
      [symbol, venue, ...w.params],
    );
    return { tsMs: floats(rows, 'ts_ms'), price: floats(rows, 'price'), size: floats(rows, 'size'), side: floats(rows, 'side') };
  }

  /** Upserts the non-empty cells of footprint bars (`prices`, `bid`, `ask` per bar, as the
   * core's `footprint` returns them). Returns the cells written. */
  async upsertFootprint(
    symbol: string,
    venue: string,
    timeframe: string,
    rowSize: number,
    bars: readonly { ts_open_ms: number; prices: number[]; bid: number[]; ask: number[] }[],
  ): Promise<number> {
    const cells = bars.flatMap((b) =>
      b.prices
        .map((price, j) => ({ symbol, venue, timeframe, row_size: rowSize, ts_open: b.ts_open_ms, price, bid_volume: b.bid[j] ?? 0, ask_volume: b.ask[j] ?? 0 }))
        .filter((c) => c.bid_volume > 0 || c.ask_volume > 0),
    );
    if (cells.length === 0) return 0;
    const path = this.engine.scratchPath(`cells-${scratchCounter++}.json`);
    await this.engine.writeFile(path, new TextEncoder().encode(JSON.stringify(cells)));
    try {
      const scan = `read_json(${sqlString(path)}, format = 'array', columns = {symbol: 'VARCHAR', venue: 'VARCHAR', timeframe: 'VARCHAR', row_size: 'DOUBLE', ts_open: 'BIGINT', price: 'DOUBLE', bid_volume: 'DOUBLE', ask_volume: 'DOUBLE'})`;
      const result = await this.engine.query(
        `INSERT OR REPLACE INTO footprint_cells SELECT symbol, venue, timeframe, row_size, make_timestamp(ts_open * 1000)::TIMESTAMP_MS, price, bid_volume, ask_volume FROM ${scan}`,
      );
      return toCount(firstValue(result));
    } finally {
      await this.engine.removeFile(path);
    }
  }

  /** Footprint cells of one market and timeframe, by bar then price. */
  async footprintCells(symbol: string, venue: string, timeframe: string): Promise<{ ts_open_ms: number; price: number; bid_volume: number; ask_volume: number; row_size: number }[]> {
    const rows = await this.engine.query(
      `SELECT epoch_ms(ts_open::TIMESTAMP) AS ts_open_ms, price, bid_volume, ask_volume, row_size FROM footprint_cells WHERE symbol = ? AND venue = ? AND timeframe = ? ORDER BY ts_open, price`,
      [symbol, venue, timeframe],
    );
    return rows.map((r) => ({ ts_open_ms: Number(r.ts_open_ms), price: Number(r.price), bid_volume: Number(r.bid_volume), ask_volume: Number(r.ask_volume), row_size: Number(r.row_size) }));
  }
}
