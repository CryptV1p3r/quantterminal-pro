/**
 * `DataLake`: the canonical tables in DuckDB (DuckDB-WASM + OPFS in the browser, native DuckDB in
 * Node), with validated ingest, filtered reads, exports and imports in Parquet, CSV and Arrow IPC,
 * and subscriptions to stored writes. Same contract as the Python `DataLake`; file conventions in
 * `schemas/INTERCHANGE.md`.
 */

import { decode } from '../decode.ts';
import { PRIMITIVE_TABLES, type NormalizedBar, type PrimitiveName, type PrimitiveTypes } from '../primitives.ts';
import { TABLE_CONTRACTS, createTableSql, type DuckType } from '../schema/columns.ts';
import { validate, type Issue } from '../validation.ts';
import { checkMetadata, toArrowIpc, wireRowsFromArrow } from './arrow.ts';
import { firstValue, toCount, type LakeEngine, type SqlRow } from './engine.ts';
import { COMPRESSIONS, CSV_SUFFIX, DEFAULT_COMPRESSION, EXPORT_FORMATS, MIME, csvCompressionOf, detectFormat, type ExportFormat } from './formats.ts';
import { barSeriesOf, barSeriesSql, barsOfColumns, seriesColumnsSql, type BarSeriesSummary } from './series.ts';
import {
  canonicalProjection,
  columnNames,
  csvColumns,
  csvDecoders,
  insertSql,
  renderFilters,
  selectSql,
  sqlString,
  wireJsonSql,
  wireRowsSql,
  type CsvCheck,
  type Filters,
  type OnConflict,
  type SqlValue,
} from './sql.ts';

export type IngestSource = 'ingest' | ExportFormat;

export interface ExportOptions extends Filters {
  format?: ExportFormat;
  /** Codec: Parquet zstd (default), snappy, gzip, uncompressed; CSV uncompressed (default), gzip, zstd. */
  compression?: string;
}

export interface ExportedFile {
  format: ExportFormat;
  /** Suggested file name, e.g. `normalized_bars.csv.gz`. */
  fileName: string;
  mimeType: string;
  rows: number;
  bytes: Uint8Array;
}

export interface ImportOptions {
  /** Defaults to the suffix of `fileName`. */
  format?: ExportFormat;
  /** Names the file in errors and gives its format and CSV compression by suffix. */
  fileName?: string;
  onConflict?: OnConflict;
  /** Decode and validate every row before storing (default). `false` relies on CHECK constraints. */
  validate?: boolean;
}

export interface IngestEvent<K extends PrimitiveName = PrimitiveName> {
  kind: K;
  /** Rows stored: inserted, or replaced on the primary key (skipped duplicates are not here). */
  rows: PrimitiveTypes[K][];
  source: IngestSource;
  onConflict: OnConflict;
}

export type IngestCallback = (event: IngestEvent) => void;

export interface Subscription {
  readonly active: boolean;
  cancel(): void;
}

/** A row broke a validation rule at a storage boundary; nothing was written. */
export class InvalidRowError extends Error {
  constructor(
    readonly row: number,
    readonly issues: readonly Issue[],
  ) {
    super(`row ${row} failed validation: ${issues.map((i) => `${i.code} at ${i.field}`).join(', ')}`);
    this.name = 'InvalidRowError';
  }
}

/** A CSV field could not be decoded; `row` counts data rows from 0 (`null` when only the file is known). */
export class CsvDecodeError extends Error {
  constructor(
    readonly path: string,
    readonly row: number | null,
    readonly column: string | null,
    readonly value: string | null,
    readonly expected: string,
  ) {
    super(
      row === null
        ? `${path}: ${expected}`
        : `${path}: row ${row}, column ${column ?? ''}: expected ${expected}, got ${JSON.stringify(value)}`,
    );
    this.name = 'CsvDecodeError';
  }
}

/** Complete wire record: every column and nested member present, `null` when absent. */
function wireRecord(type: DuckType, value: unknown): unknown {
  if (value === undefined || value === null) return null;
  switch (type.kind) {
    case 'TIMESTAMP_NS':
      return (value as bigint).toString();
    case 'STRUCT': {
      const source = value as Record<string, unknown>;
      return Object.fromEntries(type.fields.map((f) => [f.name, wireRecord(f.type, source[f.name])]));
    }
    case 'LIST':
      return (value as unknown[]).map((item) => wireRecord(type.item, item));
    default:
      return value;
  }
}

/**
 * Largest JSON array (in UTF-16 code units) sent as one statement's parameter. DuckDB-WASM
 * fails with "memory access out of bounds" on multi-megabyte parameters (about 6,000 bars), so
 * larger batches are written in pieces inside one transaction.
 */
export const INGEST_CHUNK_CHARS = 256 * 1024;

/** Rows as wire JSON arrays of at most `maxChars` (a single larger row gets its own array). */
export function wireChunks<K extends PrimitiveName>(kind: K, rows: readonly PrimitiveTypes[K][], maxChars = INGEST_CHUNK_CHARS): string[] {
  const columns = TABLE_CONTRACTS[kind].columns;
  const chunks: string[] = [];
  let parts: string[] = [];
  let size = 2;
  for (const row of rows) {
    const source = row as unknown as Record<string, unknown>;
    const text = JSON.stringify(Object.fromEntries(columns.map((c) => [c.name, wireRecord(c.type, source[c.name])])));
    if (parts.length > 0 && size + text.length + 1 > maxChars) {
      chunks.push(`[${parts.join(',')}]`);
      parts = [];
      size = 2;
    }
    parts.push(text);
    size += text.length + 1;
  }
  if (parts.length > 0) chunks.push(`[${parts.join(',')}]`);
  return chunks;
}

let scratchCounter = 0;

export class DataLake {
  private readonly subscribers = new Map<number, { kind: PrimitiveName | null; callback: IngestCallback }>();
  private nextToken = 0;
  private writes: Promise<void> = Promise.resolve();

  private constructor(readonly engine: LakeEngine) {}

  /** Creates the canonical tables if needed. */
  static async open(engine: LakeEngine): Promise<DataLake> {
    for (const kind of Object.keys(PRIMITIVE_TABLES) as PrimitiveName[]) {
      await engine.query(createTableSql(kind));
    }
    return new DataLake(engine);
  }

  async close(): Promise<void> {
    await this.engine.close();
  }

  /** Writes the WAL into the database file (call after imports when the lake lives in OPFS). */
  async checkpoint(): Promise<void> {
    await this.engine.query('CHECKPOINT');
  }

  // -- subscriptions ---------------------------------------------------------------------------

  /**
   * Calls `callback` after each write of `kind` (or of every kind) that stored at least one row.
   * If callbacks throw, the rest still run and the write then rejects with an `AggregateError`;
   * the rows stay stored.
   */
  subscribe(callback: IngestCallback, kind?: PrimitiveName): Subscription {
    const token = this.nextToken++;
    this.subscribers.set(token, { kind: kind ?? null, callback });
    const subscribers = this.subscribers;
    return {
      get active() {
        return subscribers.has(token);
      },
      cancel() {
        subscribers.delete(token);
      },
    };
  }

  private listeners(kind: PrimitiveName): IngestCallback[] {
    return [...this.subscribers.values()].filter((s) => s.kind === null || s.kind === kind).map((s) => s.callback);
  }

  private notify(event: IngestEvent): void {
    if (event.rows.length === 0) return;
    const errors: unknown[] = [];
    for (const callback of this.listeners(event.kind)) {
      try {
        callback(event);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        `${errors.length} ingest subscriber(s) failed after ${event.rows.length} ${PRIMITIVE_TABLES[event.kind]} rows were stored`,
      );
    }
  }

  // -- writes ----------------------------------------------------------------------------------

  /** Runs lake writes one at a time, so a multi-statement write's transaction holds only its own. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.writes.then(work, work);
    this.writes = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async insert<K extends PrimitiveName>(
    kind: K,
    select: string,
    params: readonly SqlValue[],
    onConflict: OnConflict,
    source: IngestSource,
  ): Promise<number> {
    return this.insertAll(kind, [{ select, params }], onConflict, source);
  }

  /**
   * Runs one INSERT per part: a single statement, or several inside one transaction that is
   * rolled back if any fails, so the batch is stored whole or not at all. Subscribers hear of
   * the stored rows once, after the commit.
   */
  private insertAll<K extends PrimitiveName>(
    kind: K,
    parts: readonly { select: string; params: readonly SqlValue[] }[],
    onConflict: OnConflict,
    source: IngestSource,
  ): Promise<number> {
    return this.exclusive(async () => {
      const returning = this.listeners(kind).length > 0;
      const stored: PrimitiveTypes[K][] = [];
      let count = 0;
      const several = parts.length > 1;
      if (several) await this.engine.query('BEGIN TRANSACTION');
      try {
        for (const part of parts) {
          const rows = await this.engine.query(insertSql(kind, part.select, onConflict, returning), part.params);
          if (returning) stored.push(...rows.map((r) => decode(kind, JSON.parse(String(r.row)))));
          else count += toCount(firstValue(rows));
        }
        if (several) await this.engine.query('COMMIT');
      } catch (error) {
        if (several) await this.engine.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      if (!returning) return count;
      this.notify({ kind, rows: stored, source, onConflict });
      return stored.length;
    });
  }

  /** Writes validated rows as wire JSON, in pieces DuckDB-WASM can take. */
  private insertRows<K extends PrimitiveName>(kind: K, rows: readonly PrimitiveTypes[K][], onConflict: OnConflict, source: IngestSource): Promise<number> {
    const select = wireRowsSql(kind);
    return this.insertAll(
      kind,
      wireChunks(kind, rows).map((chunk) => ({ select, params: [chunk] })),
      onConflict,
      source,
    );
  }

  /**
   * Validates then writes rows of one primitive in a single statement. `replace` upserts on the
   * primary key, `ignore` keeps existing rows, `error` rejects duplicates. Returns rows stored.
   */
  async ingest<K extends PrimitiveName>(kind: K, rows: readonly PrimitiveTypes[K][], options: { onConflict?: OnConflict } = {}): Promise<number> {
    return this.store(kind, rows, options.onConflict ?? 'replace', 'ingest');
  }

  private async store<K extends PrimitiveName>(
    kind: K,
    rows: readonly PrimitiveTypes[K][],
    onConflict: OnConflict,
    source: IngestSource,
  ): Promise<number> {
    if (rows.length === 0) return 0;
    rows.forEach((row, i) => {
      const issues = validate(kind, row);
      if (issues.length > 0) throw new InvalidRowError(i, issues);
    });
    return this.insertRows(kind, rows, onConflict, source);
  }

  // -- reads -----------------------------------------------------------------------------------

  /** Number of rows passing the filters. */
  async count(kind: PrimitiveName, filters: Filters = {}): Promise<number> {
    const { predicate, params } = renderFilters(kind, filters);
    const where = predicate ? ` WHERE ${predicate}` : '';
    return toCount(firstValue(await this.engine.query(`SELECT count(*) AS n FROM ${PRIMITIVE_TABLES[kind]}${where}`, params)));
  }

  /** Rows passing the filters, ordered by primary key. */
  async fetch<K extends PrimitiveName>(kind: K, filters: Filters = {}): Promise<PrimitiveTypes[K][]> {
    const { predicate, params } = renderFilters(kind, filters);
    const rows = await this.engine.query(selectSql(kind, predicate, `${wireJsonSql(kind)} AS row`), params);
    return rows.map((r) => decode(kind, JSON.parse(String(r.row))));
  }

  /** Every bar series passing the filters with its span and last day, without loading its bars. */
  async barSeries(filters: Filters = {}): Promise<BarSeriesSummary[]> {
    const { predicate, params } = renderFilters('NormalizedBar', filters);
    return (await this.engine.query(barSeriesSql(predicate), params)).map(barSeriesOf);
  }

  /** The bars of one series, as `fetch` returns them but read column by column (several times faster). */
  async fetchBars(symbol: string, venue: string, timeframe: string, range: Pick<Filters, 'startMs' | 'endMs'> = {}): Promise<NormalizedBar[]> {
    const { predicate, params } = renderFilters('NormalizedBar', { ...range, symbols: [symbol], venues: [venue], where: 'timeframe = ?', params: [timeframe] });
    return barsOfColumns({ symbol, venue, timeframe }, await this.engine.query(seriesColumnsSql(predicate), params));
  }

  // -- export ----------------------------------------------------------------------------------

  /** One file of a primitive's rows (filtered, primary-key order) in Parquet, CSV or Arrow IPC. */
  async export(kind: PrimitiveName, options: ExportOptions = {}): Promise<ExportedFile> {
    const format = options.format ?? 'parquet';
    if (!EXPORT_FORMATS.includes(format)) throw new RangeError(`unknown format ${String(format)}`);
    const compression = options.compression ?? DEFAULT_COMPRESSION[format];
    if (!COMPRESSIONS[format].includes(compression)) {
      throw new RangeError(`${format} does not support compression '${compression}'; expected one of ${COMPRESSIONS[format].join(', ')}`);
    }
    const table = PRIMITIVE_TABLES[kind];
    if (format === 'arrow') {
      const rows = await this.fetch(kind, options);
      return { format, fileName: `${table}.arrow`, mimeType: MIME.arrow, rows: rows.length, bytes: toArrowIpc(kind, rows) };
    }
    const { predicate, params } = renderFilters(kind, options);
    const columns = format === 'csv' ? csvColumns(kind).join(', ') : columnNames(kind).join(', ');
    const fileName = format === 'csv' ? `${table}${CSV_SUFFIX[compression] ?? '.csv'}` : `${table}.parquet`;
    const path = this.engine.scratchPath(`export-${scratchCounter++}-${fileName}`);
    const copyOptions =
      format === 'parquet'
        ? `FORMAT parquet, COMPRESSION ${compression}, KV_METADATA {"quantterminal.primitive": ${sqlString(kind)}, "quantterminal.schema_version": '1'}`
        : `FORMAT csv, HEADER true, DELIMITER ',', QUOTE '"', ESCAPE '"', NULLSTR '', COMPRESSION ${compression === 'uncompressed' ? 'none' : compression}`;
    try {
      const counted = await this.engine.query(`COPY (${selectSql(kind, predicate, columns)}) TO ${sqlString(path)} (${copyOptions})`, params);
      const bytes = await this.engine.readFile(path);
      const mimeType = format === 'csv' && compression !== 'uncompressed' ? 'application/octet-stream' : MIME[format];
      return { format, fileName, mimeType, rows: toCount(firstValue(counted)), bytes };
    } finally {
      await this.engine.removeFile(path);
    }
  }

  // -- import ----------------------------------------------------------------------------------

  /**
   * Loads one Parquet, CSV or Arrow IPC file written by any engine. Columns are matched by name,
   * extra columns ignored, absent nullable columns NULL; files stamped as another primitive are
   * refused. Returns rows stored.
   */
  async importFile(kind: PrimitiveName, bytes: Uint8Array, options: ImportOptions = {}): Promise<number> {
    const onConflict = options.onConflict ?? 'replace';
    const { format, origin } = this.resolve(options);
    if (format === 'arrow') {
      const rows = wireRowsFromArrow(kind, bytes, origin).map((wire) => decode(kind, wire));
      if (options.validate === false) {
        return this.insertRows(kind, rows, onConflict, 'arrow');
      }
      return this.store(kind, rows, onConflict, 'arrow');
    }
    return this.withSource(kind, bytes, format, origin, async (select, params) => {
      if (options.validate === false) return this.insert(kind, select, params, onConflict, format);
      const rows = await this.decodeRows(kind, select, params);
      return this.store(kind, rows, onConflict, format);
    });
  }

  /** Decodes one Parquet, CSV or Arrow IPC file as rows without storing it. */
  async readFile<K extends PrimitiveName>(kind: K, bytes: Uint8Array, options: Omit<ImportOptions, 'onConflict' | 'validate'> = {}): Promise<PrimitiveTypes[K][]> {
    const { format, origin } = this.resolve(options);
    if (format === 'arrow') return wireRowsFromArrow(kind, bytes, origin).map((wire) => decode(kind, wire));
    return this.withSource(kind, bytes, format, origin, (select, params) => this.decodeRows(kind, select, params));
  }

  private resolve(options: Pick<ImportOptions, 'format' | 'fileName'>): { format: ExportFormat; origin: string } {
    const origin = options.fileName ?? 'file';
    if (options.format !== undefined) {
      if (!EXPORT_FORMATS.includes(options.format)) throw new RangeError(`unknown format ${String(options.format)}`);
      return { format: options.format, origin };
    }
    if (options.fileName === undefined) throw new RangeError('pass format or fileName so the format is known');
    return { format: detectFormat(options.fileName), origin };
  }

  private async decodeRows<K extends PrimitiveName>(kind: K, select: string, params: readonly SqlValue[]): Promise<PrimitiveTypes[K][]> {
    const rows = await this.engine.query(`SELECT ${wireJsonSql(kind, 'f')} AS row FROM (${select}) AS f`, params);
    return rows.map((r) => decode(kind, JSON.parse(String(r.row))));
  }

  /** Runs `use` with a select yielding the file's rows as canonical columns and types. */
  private async withSource<T>(
    kind: PrimitiveName,
    bytes: Uint8Array,
    format: 'parquet' | 'csv',
    origin: string,
    use: (select: string, params: readonly SqlValue[]) => Promise<T>,
  ): Promise<T> {
    const suffix = format === 'parquet' ? '.parquet' : CSV_SUFFIX[csvCompressionOf(origin)];
    const path = this.engine.scratchPath(`import-${scratchCounter++}${suffix ?? '.csv'}`);
    await this.engine.writeFile(path, bytes);
    try {
      if (format === 'parquet') {
        const metadata = await this.engine.query(
          `SELECT CAST(decode(key) AS VARCHAR) AS k, CAST(decode(value) AS VARCHAR) AS v FROM parquet_kv_metadata(${sqlString(path)})`,
        );
        checkMetadata(kind, origin, new Map(metadata.map((m) => [String(m.k), String(m.v)])));
        const scan = `read_parquet(${sqlString(path)})`;
        const available = await this.columnsOf(`SELECT * FROM ${scan}`);
        return await use(`SELECT ${canonicalProjection(kind, available, origin)} FROM ${scan}`, []);
      }
      return await this.withCsvTable(kind, path, origin, use);
    } finally {
      await this.engine.removeFile(path);
    }
  }

  private async columnsOf(select: string): Promise<Set<string>> {
    const described = await this.engine.query(`DESCRIBE ${select}`);
    return new Set(described.map((d) => String(d.column_name)));
  }

  private async withCsvTable<T>(
    kind: PrimitiveName,
    path: string,
    origin: string,
    use: (select: string, params: readonly SqlValue[]) => Promise<T>,
  ): Promise<T> {
    const table = `_qt_csv_${scratchCounter++}`;
    await this.engine.query(
      `CREATE TEMP TABLE ${table} AS SELECT * FROM read_csv(${sqlString(path)}, header = true, all_varchar = true, ` +
        `allow_quoted_nulls = false, delim = ',', quote = '"', escape = '"')`,
    );
    try {
      const available = await this.columnsOf(`SELECT * FROM ${table}`);
      const { projection, checks } = csvDecoders(kind, available, origin);
      await this.raiseFirstCsvError(table, checks, origin);
      try {
        return await use(`SELECT ${projection} FROM ${table} ORDER BY rowid`, []);
      } catch (error) {
        if (error instanceof Error && /Conversion Error/i.test(error.message)) {
          throw new CsvDecodeError(origin, null, null, null, error.message);
        }
        throw error;
      }
    } finally {
      await this.engine.query(`DROP TABLE IF EXISTS ${table}`);
    }
  }

  private async raiseFirstCsvError(table: string, checks: readonly CsvCheck[], origin: string): Promise<void> {
    if (checks.length === 0) return;
    const probes = checks
      .map(
        (check, order) =>
          `SELECT rowid AS r, ${order} AS o, ${sqlString(check.column)} AS c, CAST(${check.column} AS VARCHAR) AS v, ` +
          `${sqlString(check.expected)} AS e FROM ${table} WHERE ${check.condition}`,
      )
      .join(' UNION ALL ');
    const found: SqlRow[] = await this.engine.query(`SELECT r, c, v, e FROM (${probes}) ORDER BY r, o LIMIT 1`);
    const hit = found[0];
    if (hit === undefined) return;
    const value = hit.v === null || hit.v === undefined ? null : String(hit.v);
    throw new CsvDecodeError(origin, toCount(hit.r), String(hit.c), value, String(hit.e));
  }
}
