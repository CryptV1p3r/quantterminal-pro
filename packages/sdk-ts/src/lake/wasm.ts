/**
 * `@quantterminal/sdk/duckdb-wasm`: the lake on DuckDB-WASM in the browser. Open the database
 * with an `opfs://` path to persist it in the Origin Private File System. Scratch files are
 * in-memory buffers registered with DuckDB.
 */

import type { AsyncDuckDB } from '@duckdb/duckdb-wasm';

import type { LakeEngine, SqlRow } from './engine.ts';
import type { SqlValue } from './sql.ts';

interface ArrowRows {
  toArray(): Array<{ toJSON(): Record<string, unknown> }>;
}

function rowsOf(table: ArrowRows): SqlRow[] {
  return table.toArray().map((row) => row.toJSON());
}

/** Engine over an instantiated and opened `AsyncDuckDB`. */
export async function wasmEngine(db: AsyncDuckDB): Promise<LakeEngine> {
  const connection = await db.connect();
  return {
    async query(sql: string, params: readonly SqlValue[] = []) {
      if (params.length === 0) return rowsOf(await connection.query(sql));
      const statement = await connection.prepare(sql);
      try {
        return rowsOf(await statement.query(...params));
      } finally {
        await statement.close();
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
      await connection.close();
    },
  };
}
