/**
 * What the lake needs from a DuckDB connection. Implemented for `@duckdb/node-api`
 * (`@quantterminal/sdk/node`) and `@duckdb/duckdb-wasm` (`@quantterminal/sdk/duckdb-wasm`).
 */

import type { SqlValue } from './sql.ts';

export type SqlRow = Record<string, unknown>;

export interface LakeEngine {
  /** Runs one statement with `?` parameters and returns every row as a plain object. */
  query(sql: string, params?: readonly SqlValue[]): Promise<SqlRow[]>;
  /** A path SQL can read and write for a scratch file; `name` keeps its suffix. */
  scratchPath(name: string): string;
  /** Makes `bytes` readable by SQL at `path`. */
  writeFile(path: string, bytes: Uint8Array): Promise<void>;
  /** Bytes SQL wrote to `path` (for example with `COPY ... TO`). */
  readFile(path: string): Promise<Uint8Array>;
  /** Forgets a scratch file; missing files are ignored. */
  removeFile(path: string): Promise<void>;
  close(): Promise<void>;
}

/** Throws unless `value` is an integer count (DuckDB returns BIGINT counts as bigint or number). */
export function toCount(value: unknown): number {
  const count = typeof value === 'bigint' ? Number(value) : value;
  if (typeof count !== 'number' || !Number.isSafeInteger(count)) throw new TypeError(`expected a row count, got ${String(value)}`);
  return count;
}

/** First column of the first row. */
export function firstValue(rows: readonly SqlRow[]): unknown {
  const row = rows[0];
  if (row === undefined) throw new Error('query returned no rows');
  return Object.values(row)[0];
}
