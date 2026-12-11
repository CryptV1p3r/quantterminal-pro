/**
 * `@quantterminal/sdk/duckdb-wasm`: the lake on DuckDB-WASM in the browser. Open the database
 * with an `opfs://` path to persist it in the Origin Private File System. Scratch files are
 * in-memory buffers registered with DuckDB.
 *
 * DuckDB-WASM does not compile in the `json` and `parquet` extensions the lake uses; it fetches
 * them on first use. Pass `extensionRepository` to load them from your own origin (the web app
 * serves the files `scripts/fetch-duckdb-extensions.sh` pins), so the lake works offline.
 */

import type { AsyncDuckDB, AsyncPreparedStatement } from '@duckdb/duckdb-wasm';

import type { LakeEngine, SqlRow } from './engine.ts';
import { sqlString, type SqlValue } from './sql.ts';

export interface WasmEngineOptions {
  /**
   * Base URL holding `<duckdb version>/<platform>/<name>.duckdb_extension.wasm`. When set, the
   * engine loads `json` and `parquet` from it before the lake opens, so failures surface early.
   */
  extensionRepository?: string;
}

interface ArrowRows {
  toArray(): Array<{ toJSON(): Record<string, unknown> }>;
}

function rowsOf(table: ArrowRows): SqlRow[] {
  return table.toArray().map((row) => row.toJSON());
}

/** Prepared statements kept per connection: a statement run again (a screener alert's scan,
 * the lake's insert of each batch) skips parsing and planning and two worker round trips. */
const STATEMENT_CACHE = 32;

/** Engine over an instantiated and opened `AsyncDuckDB`. */
export async function wasmEngine(db: AsyncDuckDB, options: WasmEngineOptions = {}): Promise<LakeEngine> {
  const connection = await db.connect();
  if (options.extensionRepository !== undefined) {
    await connection.query(`SET custom_extension_repository = ${sqlString(options.extensionRepository)}`);
    await connection.query('LOAD json');
    await connection.query('LOAD parquet');
  }
  // Least recently used first (Map keeps insertion order).
  const statements = new Map<string, Promise<AsyncPreparedStatement>>();
  const forget = (sql: string, statement: Promise<AsyncPreparedStatement>) => {
    if (statements.get(sql) === statement) statements.delete(sql);
    void statement.then((s) => s.close()).catch(() => undefined);
  };
  return {
    async query(sql: string, params: readonly SqlValue[] = []) {
      if (params.length === 0) return rowsOf(await connection.query(sql));
      let statement = statements.get(sql);
      if (statement === undefined) {
        statement = connection.prepare(sql);
        if (statements.size >= STATEMENT_CACHE) {
          const [oldest, prepared] = statements.entries().next().value as [string, Promise<AsyncPreparedStatement>];
          forget(oldest, prepared);
        }
      } else {
        statements.delete(sql);
      }
      statements.set(sql, statement);
      try {
        return rowsOf(await (await statement).query(...params));
      } catch (error) {
        // A statement that failed to prepare or run is prepared afresh next time.
        forget(sql, statement);
        throw error;
      }
    },
    scratchPath: (name) => `quantterminal-scratch/${name}`,
    // registerFileBuffer transfers the buffer to the worker; hand it a copy.
    writeFile: (path, bytes) => db.registerFileBuffer(path, bytes.slice()),
    readFile: (path) => db.copyFileToBuffer(path),
    async removeFile(path) {
      await db.dropFile(path);
    },
    async close() {
      const open = [...statements.values()];
      statements.clear();
      await Promise.all(open.map((s) => s.then((x) => x.close()).catch(() => undefined)));
      await connection.close();
    },
  };
}
