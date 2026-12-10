/**
 * Cross-language interchange check driven by the Python test suite
 * (`packages/sdk-python/tests/test_cross_language.py`).
 *
 *   node --experimental-transform-types scripts/interchange.ts export <conformance_dir> <out_dir>
 *       Loads every valid conformance row into a lake and writes `<table>.{csv,parquet,arrow}`.
 *   node --experimental-transform-types scripts/interchange.ts read <dir>
 *       Decodes `<table>.{csv,parquet,arrow}` files and prints {kind: {format: wireRows}} as JSON.
 */

import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { EXPORT_FORMATS, PRIMITIVE_NAMES, PRIMITIVE_TABLES, decode, toWire, type PrimitiveName } from '../src/index.ts';
import { openNodeLake } from '../src/lake/node.ts';

const SUITES: Record<PrimitiveName, string> = {
  NormalizedBar: 'bars.json',
  NormalizedTick: 'ticks.json',
  BracketOrder: 'bracket_orders.json',
  PortfolioPosition: 'portfolio_positions.json',
  VerifiedSignal: 'verified_signals.json',
};
const SUFFIX = { parquet: '.parquet', csv: '.csv', arrow: '.arrow' } as const;

async function exportAll(conformance: string, out: string): Promise<void> {
  const lake = await openNodeLake();
  try {
    for (const kind of PRIMITIVE_NAMES) {
      const suite = JSON.parse(await readFile(join(conformance, SUITES[kind]), 'utf8')) as { valid: Array<{ value: unknown }> };
      await lake.ingest(kind, suite.valid.map((c) => decode(kind, c.value)));
      for (const format of EXPORT_FORMATS) {
        const file = await lake.export(kind, { format });
        await writeFile(join(out, `${PRIMITIVE_TABLES[kind]}${SUFFIX[format]}`), file.bytes);
      }
    }
  } finally {
    await lake.close();
  }
}

async function readAll(dir: string): Promise<void> {
  const present = new Set(await readdir(dir));
  const lake = await openNodeLake();
  const result: Record<string, Record<string, unknown[]>> = {};
  try {
    for (const kind of PRIMITIVE_NAMES) {
      for (const format of EXPORT_FORMATS) {
        const fileName = `${PRIMITIVE_TABLES[kind]}${SUFFIX[format]}`;
        if (!present.has(fileName)) continue;
        const rows = await lake.readFile(kind, new Uint8Array(await readFile(join(dir, fileName))), { fileName });
        (result[kind] ??= {})[format] = rows.map(toWire);
      }
    }
  } finally {
    await lake.close();
  }
  process.stdout.write(JSON.stringify(result));
}

const [mode, first, second] = process.argv.slice(2);
if (mode === 'export' && first && second) await exportAll(first, second);
else if (mode === 'read' && first) await readAll(first);
else {
  process.stderr.write('usage: interchange.ts export <conformance_dir> <out_dir> | read <dir>\n');
  process.exit(2);
}
