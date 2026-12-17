/**
 * Lake persistence for WebViews without the Origin Private File System (WebKitGTK, which runs
 * the Linux desktop shell, has no `navigator.storage`): the lake runs in memory and every
 * change is saved to IndexedDB as a snapshot, each table's `CREATE TABLE` statement and its rows
 * as Parquet, written in one IndexedDB transaction so a snapshot is whole or absent. The
 * snapshot is read on a second connection inside one transaction, so it holds committed rows
 * only and every table as of the same moment. It is restored before the lake opens.
 */

import type { AsyncDuckDB } from '@duckdb/duckdb-wasm';
import type { wasmEngine } from '@quantterminal/sdk/duckdb-wasm';

type Engine = Awaited<ReturnType<typeof wasmEngine>>;

interface TableSnapshot {
  name: string;
  sql: string;
  parquet: Uint8Array;
}

interface Snapshot {
  version: 1;
  saved_at: number;
  tables: TableSnapshot[];
}

const DB_NAME = 'quantterminal-lake-snapshot';
const STORE = 'snapshot';
const KEY = 'lake';
const DEBOUNCE_MS = 400;

/** Statements that never change the database. Everything else marks the snapshot stale. */
const READ_ONLY = /^\s*(select|with|from|describe|show|pragma|explain|summarize|set|load|install|values)\b/i;

export function indexedDbAvailable(): boolean {
  return typeof indexedDB !== 'undefined';
}

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IndexedDB request failed'));
  });
}

async function database(): Promise<IDBDatabase> {
  const open = indexedDB.open(DB_NAME, 1);
  open.onupgradeneeded = () => open.result.createObjectStore(STORE);
  return request(open);
}

async function readSnapshot(): Promise<Snapshot | null> {
  const db = await database();
  try {
    const value = (await request(db.transaction(STORE, 'readonly').objectStore(STORE).get(KEY))) as Snapshot | undefined;
    return value?.version === 1 ? value : null;
  } finally {
    db.close();
  }
}

async function writeSnapshot(snapshot: Snapshot): Promise<void> {
  const db = await database();
  try {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(snapshot, KEY);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB write failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write aborted'));
    });
  } finally {
    db.close();
  }
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Recreates the saved tables (with their constraints) and their rows; returns the row count. */
export async function restoreSnapshot(engine: Engine): Promise<number> {
  const snapshot = await readSnapshot();
  if (snapshot === null) return 0;
  let rows = 0;
  for (const table of snapshot.tables) {
    const path = engine.scratchPath(`restore-${table.name}.parquet`);
    await engine.query(table.sql);
    await engine.writeFile(path, table.parquet);
    try {
      await engine.query(`INSERT INTO ${quote(table.name)} SELECT * FROM read_parquet('${path.replaceAll("'", "''")}')`);
      const [count] = await engine.query(`SELECT count(*) AS n FROM ${quote(table.name)}`);
      rows += Number(count?.n ?? 0);
    } finally {
      await engine.removeFile(path);
    }
  }
  return rows;
}

/**
 * Wraps the lake's engine so that each change schedules a snapshot. Returns the wrapped engine
 * and a `flush` that saves any pending change now.
 */
export async function snapshotting(db: AsyncDuckDB, engine: Engine, onError: (error: unknown) => void): Promise<{ engine: Engine; flush: () => Promise<void> }> {
  const reader = await db.connect();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> = Promise.resolve();

  const save = async () => {
    await reader.query('BEGIN TRANSACTION');
    try {
      const listed = (await reader.query("SELECT table_name, sql FROM duckdb_tables() WHERE schema_name = 'main' AND NOT temporary AND NOT internal ORDER BY table_name")).toArray();
      const tables: TableSnapshot[] = [];
      for (const row of listed) {
        const { table_name: name, sql } = row.toJSON() as { table_name: string; sql: string };
        const path = `quantterminal-scratch/snapshot-${name}.parquet`;
        await reader.query(`COPY ${quote(name)} TO '${path.replaceAll("'", "''")}' (FORMAT parquet)`);
        tables.push({ name, sql, parquet: await db.copyFileToBuffer(path) });
        await db.dropFile(path);
      }
      await reader.query('COMMIT');
      await writeSnapshot({ version: 1, saved_at: Date.now(), tables });
    } catch (error) {
      await reader.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  };

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    running = running.then(save, save).catch((error: unknown) => onError(error));
    return running;
  };

  const schedule = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, DEBOUNCE_MS);
  };

  const wrapped: Engine = {
    ...engine,
    async query(sql, params) {
      const rows = await engine.query(sql, params);
      if (!READ_ONLY.test(sql)) schedule();
      return rows;
    },
    async close() {
      if (timer !== null) await flush();
      await reader.close();
      await engine.close();
    },
  };
  return { engine: wrapped, flush };
}
