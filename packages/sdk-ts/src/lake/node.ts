/**
 * `@quantterminal/sdk/node`: the lake on native DuckDB (`@duckdb/node-api`), for scripts,
 * strategy runners and tests. Scratch files live in a private temporary directory.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DuckDBInstance, type DuckDBValue } from '@duckdb/node-api';

import type { LakeEngine, SqlRow } from './engine.ts';
import { DataLake } from './lake.ts';

/** Engine over a DuckDB database file (or `:memory:`), with the session time zone set to UTC. */
export async function nodeEngine(database = ':memory:'): Promise<LakeEngine> {
  const instance = await DuckDBInstance.create(database);
  const connection = await instance.connect();
  await connection.run("SET TimeZone = 'UTC'");
  const scratch = await mkdtemp(join(tmpdir(), 'quantterminal-'));
  return {
    async query(sql, params = []) {
      const reader = await connection.runAndReadAll(sql, params.length > 0 ? (params as DuckDBValue[]) : undefined);
      return reader.getRowObjectsJS() as SqlRow[];
    },
    scratchPath: (name) => join(scratch, name),
    writeFile: (path, bytes) => writeFile(path, bytes),
    readFile: async (path) => new Uint8Array(await readFile(path)),
    removeFile: (path) => rm(path, { force: true }),
    async close() {
      connection.closeSync();
      instance.closeSync();
      await rm(scratch, { recursive: true, force: true });
    },
  };
}

/** Opens (creating if needed) a lake in a DuckDB file, or in memory. */
export async function openNodeLake(database = ':memory:'): Promise<DataLake> {
  return DataLake.open(await nodeEngine(database));
}
