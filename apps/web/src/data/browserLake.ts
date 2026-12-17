/**
 * Opens the browser data lake: DuckDB-WASM in a worker, persisted in the Origin Private File
 * System, with the json/parquet extensions served by this app (see
 * `scripts/fetch-duckdb-extensions.sh`) so it works offline. Where the WebView has no OPFS at
 * all (WebKitGTK in the Linux desktop shell), the lake runs in memory and is saved to IndexedDB
 * snapshots instead (`snapshot.ts`).
 */

import * as duckdb from '@duckdb/duckdb-wasm';
import wasmUrl from '@duckdb/duckdb-wasm/dist/duckdb-base.wasm?url';
import workerUrl from '@duckdb/duckdb-wasm/dist/duckdb-browser-base.worker.js?url';
import { DataLake } from '@quantterminal/sdk';
import { wasmEngine } from '@quantterminal/sdk/duckdb-wasm';

import { indexedDbAvailable, restoreSnapshot, snapshotting } from './snapshot.ts';

export const LAKE_PATH = 'opfs://quantterminal.duckdb';

export interface BrowserLake {
  lake: DataLake;
  /** False when the lake lives in memory (no OPFS, or another tab holds the database file). */
  persistent: boolean;
  /** Why the lake is not persistent. */
  notice: string | null;
}

/** How long to keep retrying the OPFS file before settling for memory (a reloading tab may still hold it). */
const OPFS_RETRY_MS = [100, 300, 800];

let shared: Promise<BrowserLake> | null = null;

/**
 * The page's lake, opened once and shared: OPFS allows a single handle per file, so a second
 * open from the same page (React StrictMode re-running effects in development) would otherwise
 * fall back to memory.
 */
export function openBrowserLake(): Promise<BrowserLake> {
  shared ??= open().catch((error: unknown) => {
    shared = null;
    throw error;
  });
  return shared;
}

async function open(): Promise<BrowserLake> {
  const bundle = await duckdb.selectBundle({ base: { mainModule: wasmUrl, mainWorker: workerUrl } });
  const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), new Worker(bundle.mainWorker ?? workerUrl));
  await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
  const notice = await openFile(db);
  if (notice !== null) await db.open({});
  const extensionRepository = new URL(`${import.meta.env.BASE_URL}duckdb-extensions`, window.location.origin).href;
  const engine = await wasmEngine(db, { extensionRepository });
  if (notice !== null && !opfsAvailable() && indexedDbAvailable()) {
    // No OPFS in this WebView (not merely a file held by another tab): IndexedDB snapshots.
    await restoreSnapshot(engine);
    const saved = await snapshotting(db, engine, (error) => console.error('lake snapshot failed', error));
    return { lake: await DataLake.open(saved.engine), persistent: true, notice: 'saved as IndexedDB snapshots: this WebView has no Origin Private File System' };
  }
  const lake = await DataLake.open(engine);
  return { lake, persistent: notice === null, notice };
}

function opfsAvailable(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.storage?.getDirectory === 'function';
}

/** Opens the OPFS database file; returns why it could not be opened, or null. */
async function openFile(db: duckdb.AsyncDuckDB): Promise<string | null> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await db.open({ path: LAKE_PATH, accessMode: duckdb.DuckDBAccessMode.READ_WRITE });
      return null;
    } catch (error) {
      const delay = OPFS_RETRY_MS[attempt];
      // No OPFS, or another tab holds the file: OPFS allows one access handle per file.
      if (delay === undefined) return error instanceof Error ? error.message : String(error);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
