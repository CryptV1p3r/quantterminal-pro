import { gunzipSync } from 'node:zlib';

import { Table, TimestampMicrosecond, makeData, makeVector, tableFromIPC, tableToIPC, type Vector } from 'apache-arrow';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  CsvDecodeError,
  DataLake,
  EXPORT_FORMATS,
  InvalidRowError,
  MissingColumnsError,
  PRIMITIVE_METADATA_KEY,
  PRIMITIVE_NAMES,
  SCHEMA_VERSION_METADATA_KEY,
  arrowSchema,
  decode,
  detectFormat,
  toArrowTable,
  toWire,
  wireChunks,
  type ExportFormat,
  type IngestEvent,
  type NormalizedBar,
  type PrimitiveName,
  type PrimitiveTypes,
} from '../src/index.ts';
import { openNodeLake } from '../src/lake/node.ts';
import { loadSuite } from './fixtures.ts';

const DEC_09_MS = 1_733_702_400_000;
const SUFFIX: Record<ExportFormat, string> = { parquet: '.parquet', csv: '.csv', arrow: '.arrow' };
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const bytesOf = (value: string) => new TextEncoder().encode(value);

function validRows<K extends PrimitiveName>(kind: K): PrimitiveTypes[K][] {
  return loadSuite(kind).valid.map((c) => decode(kind, c.value));
}

function keys(rows: readonly PrimitiveTypes[PrimitiveName][]): string[] {
  return rows.map((row) => JSON.stringify(toWire(row))).sort();
}

const bars = () => validRows('NormalizedBar');

let lake: DataLake;
beforeEach(async () => {
  lake = await openNodeLake();
});
afterEach(async () => {
  await lake.close();
});

async function fullLake(): Promise<DataLake> {
  for (const kind of PRIMITIVE_NAMES) await lake.ingest(kind, validRows(kind));
  return lake;
}

/** Rewrites one field of a CSV that has no quoted fields; `null` drops the column. */
function replaceField(csv: string, row: number, column: string, value: string | null): string {
  const table = csv.trimEnd().split('\n').map((line) => line.split(','));
  const index = (table[0] as string[]).indexOf(column);
  const rewritten =
    value === null ? table.map((cells) => cells.filter((_, i) => i !== index)) : table.map((cells, r) => (r === row + 1 ? cells.map((c, i) => (i === index ? value : c)) : cells));
  return `${rewritten.map((cells) => cells.join(',')).join('\n')}\n`;
}

describe('round trips', () => {
  it.each(PRIMITIVE_NAMES.flatMap((kind) => EXPORT_FORMATS.map((format) => [kind, format] as const)))(
    '%s as %s',
    async (kind, format) => {
      await fullLake();
      const file = await lake.export(kind, { format });
      expect(file.rows).toBe(validRows(kind).length);
      expect(file.fileName.endsWith(SUFFIX[format])).toBe(true);
      expect(detectFormat(file.fileName)).toBe(format);
      const other = await openNodeLake();
      try {
        expect(keys(await other.readFile(kind, file.bytes, { fileName: file.fileName }))).toEqual(keys(validRows(kind)));
        expect(await other.importFile(kind, file.bytes, { fileName: file.fileName })).toBe(validRows(kind).length);
        expect(keys(await other.fetch(kind))).toEqual(keys(validRows(kind)));
        expect(await other.importFile(kind, file.bytes, { format, validate: false })).toBe(validRows(kind).length);
      } finally {
        await other.close();
      }
    },
  );

  it('keeps nanosecond tick times and nested legs', async () => {
    await fullLake();
    const ticks = await lake.fetch('NormalizedTick', { symbols: ['ESZ6'] });
    expect(ticks.map((t) => t.ts_ns)).toEqual([1_733_702_400_987_654_321n]);
    expect(ticks[0]?.level2_delta).toEqual({ bid_depth_change: -12, ask_depth_change: 3 });
    const [order] = await lake.fetch('BracketOrder', { where: 'order_id = ?', params: ['ord-0001'] });
    expect(order?.take_profit_legs.map((l) => l.leg_id)).toEqual(['tp-1', 'tp-2']);
    expect(order?.stop_loss_leg.trailing_config).toEqual({ trail_type: 'PERCENT', trail_value: 1.5, activation_price: 99000 });
  });
});

describe('CSV conventions (identical to the Python SDK)', () => {
  it('writes timestamps, floats, NULLs and nested JSON the same way', async () => {
    await fullLake();
    const barsCsv = text((await lake.export('NormalizedBar', { format: 'csv' })).bytes);
    expect(barsCsv.split('\n').slice(0, 3)).toEqual([
      'symbol,venue,asset_class,timeframe,ts_open,open,high,low,close,volume,quote_volume,trades_count,funding_rate,open_interest',
      'AAPL,nasdaq,EQUITY,1d,2024-12-09T00:00:00.000Z,242.91,247.24,241.75,246.75,44649232.0,10978512000.5,612345,,',
      'BTC-USDT-PERP,binance,CRYPTO,1m,2024-12-09T00:00:00.000Z,97250.5,97310.0,97201.25,97288.0,152.341,14817234.55,4821,0.0001,81234.5',
    ]);
    const ticksCsv = text((await lake.export('NormalizedTick', { format: 'csv' })).bytes);
    expect(ticksCsv.split('\n').slice(1, 3)).toEqual([
      'BTC-USDT-PERP,binance,2024-12-09T00:00:00.123456789Z,97251.0,0.015,BUY,4382910021,',
      'ESZ6,cme,2024-12-09T00:00:00.987654321Z,6051.25,3.0,SELL,cme-77120931,"{""bid_depth_change"":-12.0,""ask_depth_change"":3.0}"',
    ]);
  });

  it('accepts other writers: column order, extra and absent nullable columns, epochs, spellings', async () => {
    const csv = [
      'ts_open,symbol,venue,note,asset_class,timeframe,open,high,low,close,volume,quote_volume,trades_count',
      '1733702400000,BTC-USDT,binance,from api,CRYPTO,1m,1,2,0.5,1.5,10,15,3',
      '2024-12-09 00:01:00,BTC-USDT,binance,,CRYPTO,1m,1.5,2,1,1,4,6,1',
      '2024-12-09T00:02:00Z,BTC-USDT,binance,,CRYPTO,1m,1,1,1,1,0,0,0',
      '2024-12-09T00:03:00.250,BTC-USDT,binance,,CRYPTO,1m,1,1,1,1,0,0,0',
    ].join('\n');
    expect(await lake.importFile('NormalizedBar', bytesOf(csv), { fileName: 'binance.csv' })).toBe(4);
    const stored = await lake.fetch('NormalizedBar');
    expect(stored.map((b) => b.ts_open)).toEqual([DEC_09_MS, DEC_09_MS + 60_000, DEC_09_MS + 120_000, DEC_09_MS + 180_250]);
    expect(stored.every((b) => b.funding_rate === undefined && b.open_interest === undefined)).toBe(true);
  });

  it.each([
    ['close', 'abc', 'a number'],
    ['trades_count', '1.5', 'an integer'],
    ['ts_open', '2024-13-45T00:00:00Z', 'an ISO-8601 UTC timestamp or epoch milliseconds'],
    ['ts_open', '2024-12-09T00:00:00.0005Z', 'millisecond precision'],
    ['symbol', '', 'a value'],
  ])('reports %s = %j as row 2, expected %s', async (column, value, expected) => {
    await lake.ingest('NormalizedBar', bars());
    const csv = replaceField(text((await lake.export('NormalizedBar', { format: 'csv' })).bytes), 2, column, value);
    const target = await openNodeLake();
    try {
      const error = await target.importFile('NormalizedBar', bytesOf(csv), { fileName: 'bars.csv' }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CsvDecodeError);
      const decodeError = error as CsvDecodeError;
      expect([decodeError.row, decodeError.column, decodeError.expected, decodeError.value]).toEqual([2, column, expected, value || null]);
      expect(await target.count('NormalizedBar')).toBe(0);
    } finally {
      await target.close();
    }
  });

  it('names missing required columns and rejects unknown nested keys', async () => {
    await fullLake();
    const csv = replaceField(text((await lake.export('NormalizedBar', { format: 'csv' })).bytes), 0, 'close', null);
    await expect(lake.readFile('NormalizedBar', bytesOf(csv), { fileName: 'bars.csv' })).rejects.toThrow(MissingColumnsError);
    const orders = text((await lake.export('BracketOrder', { format: 'csv' })).bytes);
    const extra = orders.replace('""status"":""PENDING""}"', '""status"":""PENDING"",""x"":1}"');
    const error = await lake.readFile('BracketOrder', bytesOf(extra), { fileName: 'orders.csv' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CsvDecodeError);
    expect((error as CsvDecodeError).row).toBeNull();
    expect((error as CsvDecodeError).message).toMatch(/unknown key/);
  });

  it('validates rules on import, and CHECK constraints guard the unvalidated path', async () => {
    await lake.ingest('NormalizedBar', bars());
    const csv = replaceField(text((await lake.export('NormalizedBar', { format: 'csv' })).bytes), 3, 'high', '0.5');
    const target = await openNodeLake();
    try {
      const error = await target.importFile('NormalizedBar', bytesOf(csv), { fileName: 'bars.csv' }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(InvalidRowError);
      expect((error as InvalidRowError).row).toBe(3);
      expect((error as InvalidRowError).issues.map((i) => i.code)).toContain('HIGH_BELOW_BODY');
      await expect(target.importFile('NormalizedBar', bytesOf(csv), { fileName: 'bars.csv', validate: false })).rejects.toThrow(/CHECK constraint/i);
      expect(await target.count('NormalizedBar')).toBe(0);
    } finally {
      await target.close();
    }
  });

  it('compresses by request and reads compressed files by suffix', async () => {
    await lake.ingest('NormalizedBar', bars());
    const packed = await lake.export('NormalizedBar', { format: 'csv', compression: 'gzip' });
    expect(packed.fileName).toBe('normalized_bars.csv.gz');
    expect(text(gunzipSync(packed.bytes)).startsWith('symbol,venue,')).toBe(true);
    expect(await lake.readFile('NormalizedBar', packed.bytes, { fileName: packed.fileName })).toHaveLength(4);
    await expect(lake.export('NormalizedBar', { format: 'arrow', compression: 'zstd' })).rejects.toThrow(/does not support compression/);
  });
});

describe('Arrow and Parquet', () => {
  it('writes the canonical Arrow schema with primitive metadata', async () => {
    await fullLake();
    const table = tableFromIPC((await lake.export('NormalizedTick', { format: 'arrow' })).bytes);
    expect(table.schema.fields.map((f) => `${f.name}:${String(f.type)}:${f.nullable}`)).toEqual(
      arrowSchema('NormalizedTick').fields.map((f) => `${f.name}:${String(f.type)}:${f.nullable}`),
    );
    expect(table.schema.metadata.get(PRIMITIVE_METADATA_KEY)).toBe('NormalizedTick');
    expect(table.schema.metadata.get(SCHEMA_VERSION_METADATA_KEY)).toBe('1');
  });

  it('refuses files stamped as another primitive', async () => {
    await fullLake();
    for (const format of ['parquet', 'arrow'] as const) {
      const file = await lake.export('NormalizedBar', { format });
      await expect(lake.importFile('NormalizedTick', file.bytes, { format })).rejects.toThrow(/holds NormalizedBar rows, not NormalizedTick/);
    }
  });

  it('reads Arrow streams and other time units, refusing sub-millisecond times', async () => {
    const base = toArrowTable('NormalizedBar', bars());
    const stream = tableToIPC(base, 'stream');
    expect(keys(await lake.readFile('NormalizedBar', stream, { format: 'arrow' }))).toEqual(keys(bars()));
    const withMicros = (extra: bigint) => {
      const data = BigInt64Array.from(bars().map((b) => BigInt(b.ts_open) * 1000n + extra));
      const micros = makeVector(makeData({ type: new TimestampMicrosecond(), length: data.length, nullCount: 0, data }));
      const columns: Record<string, Vector> = {};
      for (const field of base.schema.fields) columns[field.name] = field.name === 'ts_open' ? micros : (base.getChild(field.name) as Vector);
      return tableToIPC(new Table(columns), 'file');
    };
    expect(keys(await lake.readFile('NormalizedBar', withMicros(0n), { format: 'arrow' }))).toEqual(keys(bars()));
    await expect(lake.readFile('NormalizedBar', withMicros(1n), { format: 'arrow' })).rejects.toThrow(/row 0, column ts_open: sub-millisecond/);
  });
});

describe('filters', () => {
  it('select rows by symbol, venue, time and predicate', async () => {
    await fullLake();
    expect(await lake.count('NormalizedBar')).toBe(4);
    expect(await lake.count('NormalizedBar', { symbols: ['AAPL', 'EURUSD'] })).toBe(2);
    expect(await lake.count('NormalizedBar', { venues: ['binance'] })).toBe(1);
    expect(await lake.count('NormalizedBar', { symbols: [] })).toBe(0);
    expect(await lake.count('NormalizedBar', { startMs: DEC_09_MS })).toBe(2);
    expect(await lake.count('NormalizedBar', { endMs: DEC_09_MS })).toBe(2);
    expect(await lake.count('NormalizedBar', { venues: ['binance', 'nasdaq'], where: 'close > ?', params: [1000] })).toBe(1);
    expect(await lake.count('NormalizedTick', { startMs: DEC_09_MS })).toBe(2);
    expect((await lake.fetch('NormalizedBar', { startMs: 0, endMs: DEC_09_MS })).map((b) => b.symbol)).toEqual(['CLK0', 'EURUSD']);
    const crude = await lake.export('NormalizedBar', { format: 'csv', symbols: ['CLK0'] });
    expect(crude.rows).toBe(1);
    expect(text(crude.bytes).split('\n')[1]?.startsWith('CLK0,nymex,FUTURES,1d,2020-04-20T00:00:00.000Z,')).toBe(true);
  });

  it.each([
    ['VerifiedSignal', { venues: ['binance'] }, /no venue column/],
    ['PortfolioPosition', { startMs: 0 }, /no time column/],
    ['NormalizedBar', { startMs: 2, endMs: 1 }, /after endMs/],
    ['NormalizedBar', { startMs: 1.5 }, /integer epoch milliseconds/],
    ['NormalizedBar', { params: [1] }, /without a where clause/],
  ] as const)('refuses bad filters on %s', async (kind, filters, message) => {
    await expect(lake.count(kind, filters)).rejects.toThrow(message);
  });
});

describe('ingest and subscriptions', () => {
  /** `n` valid bars one minute apart. */
  const manyBars = (n: number): NormalizedBar[] => {
    const base = bars()[0] as NormalizedBar;
    return Array.from({ length: n }, (_, i) => ({ ...base, ts_open: DEC_09_MS + i * 60_000 }));
  };

  it('splits large batches into JSON pieces under the size limit', () => {
    const rows = manyBars(500);
    const chunks = wireChunks('NormalizedBar', rows, 10_000);
    expect(chunks.length).toBeGreaterThan(5);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(10_000);
    const parsed = chunks.flatMap((c) => JSON.parse(c) as unknown[]);
    expect(parsed).toHaveLength(500);
    expect(parsed).toEqual(JSON.parse(wireChunks('NormalizedBar', rows, Number.POSITIVE_INFINITY)[0] as string));
    expect(wireChunks('NormalizedBar', [])).toEqual([]);
  });

  it('stores large batches whole in one transaction and tells subscribers once', async () => {
    const rows = manyBars(4_000);
    expect(wireChunks('NormalizedBar', rows).length).toBeGreaterThan(2);
    const events: IngestEvent[] = [];
    const sub = lake.subscribe((e) => events.push(e));
    expect(await lake.ingest('NormalizedBar', rows)).toBe(4_000);
    sub.cancel();
    expect(events).toHaveLength(1);
    expect(events[0]?.rows).toHaveLength(4_000);
    expect(await lake.count('NormalizedBar')).toBe(4_000);
    // A duplicate in the last piece rolls back the pieces before it.
    const more = [...manyBars(8_000).slice(4_000), rows[0] as NormalizedBar];
    await expect(lake.ingest('NormalizedBar', more, { onConflict: 'error' })).rejects.toThrow(/Constraint Error|PRIMARY KEY|Duplicate key/i);
    expect(await lake.count('NormalizedBar')).toBe(4_000);
    // Concurrent writes queue behind each other.
    const [a, b] = await Promise.all([lake.ingest('NormalizedBar', manyBars(6_000).slice(4_000)), lake.ingest('NormalizedBar', manyBars(9_000).slice(6_000))]);
    expect([a, b]).toEqual([2_000, 3_000]);
    expect(await lake.count('NormalizedBar')).toBe(9_000);
  });

  it('counts only stored rows and refuses invalid batches whole', async () => {
    expect(await lake.ingest('NormalizedBar', bars())).toBe(4);
    expect(await lake.ingest('NormalizedBar', bars(), { onConflict: 'ignore' })).toBe(0);
    expect(await lake.ingest('NormalizedBar', bars())).toBe(4);
    const broken = { ...(bars()[1] as NormalizedBar), high: 0 };
    await expect(lake.ingest('NormalizedBar', [bars()[0] as NormalizedBar, broken])).rejects.toThrow(InvalidRowError);
    await expect(lake.ingest('NormalizedBar', bars(), { onConflict: 'error' })).rejects.toThrow(/Constraint Error|PRIMARY KEY|Duplicate key/i);
  });

  it('delivers stored rows to subscribers by kind until cancelled', async () => {
    const all: IngestEvent[] = [];
    const ticks: IngestEvent[] = [];
    const everything = lake.subscribe((e) => all.push(e));
    const tickOnly = lake.subscribe((e) => ticks.push(e), 'NormalizedTick');
    await lake.ingest('NormalizedBar', bars().slice(0, 2));
    await lake.ingest('NormalizedBar', bars().slice(0, 3), { onConflict: 'ignore' });
    await lake.ingest('NormalizedBar', bars().slice(0, 3), { onConflict: 'ignore' });
    await lake.ingest('NormalizedTick', validRows('NormalizedTick'));
    tickOnly.cancel();
    expect(tickOnly.active).toBe(false);
    expect(everything.active).toBe(true);
    await lake.ingest('NormalizedTick', validRows('NormalizedTick'));
    expect(all.map((e) => [e.kind, e.source, e.onConflict, e.rows.length])).toEqual([
      ['NormalizedBar', 'ingest', 'replace', 2],
      ['NormalizedBar', 'ingest', 'ignore', 1],
      ['NormalizedTick', 'ingest', 'replace', 3],
      ['NormalizedTick', 'ingest', 'replace', 3],
    ]);
    expect(keys(all[1]?.rows ?? [])).toEqual(keys([bars()[2] as NormalizedBar]));
    expect(ticks).toHaveLength(1);
  });

  it('tags imports with their format', async () => {
    await lake.ingest('NormalizedBar', bars());
    for (const format of EXPORT_FORMATS) {
      const file = await lake.export('NormalizedBar', { format });
      const target = await openNodeLake();
      const events: IngestEvent[] = [];
      target.subscribe((e) => events.push(e));
      await target.importFile('NormalizedBar', file.bytes, { format });
      await target.importFile('NormalizedBar', file.bytes, { format, validate: false, onConflict: 'replace' });
      expect(events.map((e) => [e.source, e.rows.length])).toEqual([
        [format, 4],
        [format, 4],
      ]);
      await target.close();
    }
  });

  it('runs every subscriber, then reports failures together with the rows kept', async () => {
    const calls: string[] = [];
    const broken = (event: IngestEvent) => {
      calls.push('broken');
      throw new Error(`cannot handle ${event.rows.length} rows`);
    };
    lake.subscribe(broken);
    lake.subscribe(() => calls.push('healthy'));
    lake.subscribe(broken);
    const error = await lake.ingest('NormalizedBar', bars()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors.map((e: Error) => e.message)).toEqual(['cannot handle 4 rows', 'cannot handle 4 rows']);
    expect((error as AggregateError).message).toMatch(/after 4 normalized_bars rows were stored/);
    expect(calls).toEqual(['broken', 'healthy', 'broken']);
    expect(await lake.count('NormalizedBar')).toBe(4);
  });
});

describe('format detection', () => {
  it('reads the suffix', () => {
    expect(['a.parquet', 'a.CSV', 'a.csv.gz', 'a.csv.zst', 'a.arrow', 'a.feather', 'a.arrows'].map(detectFormat)).toEqual([
      'parquet',
      'csv',
      'csv',
      'csv',
      'arrow',
      'arrow',
      'arrow',
    ]);
    expect(() => detectFormat('a.json')).toThrow(/cannot tell the format/);
  });

  it('needs a format or a file name to import', async () => {
    await expect(lake.importFile('NormalizedBar', new Uint8Array())).rejects.toThrow(/pass format or fileName/);
  });
});
