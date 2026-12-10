/**
 * Prints the six-check validation report of a sample strategy as JSON, computed by the native
 * addon, so the Python tests can require the exact report the PyO3 build produces.
 *
 *   node --experimental-transform-types scripts/quant-report.ts <bars.json> <sample id> [config JSON]
 *
 * `bars.json` holds `ts_open`, `open`, `high`, `low`, `close` and `volume` arrays.
 */

import { readFileSync } from 'node:fs';

import { strategySamples, validateStrategy, type ValidationConfigInput } from '../src/index.ts';

const [barsPath, sampleId, configJson] = process.argv.slice(2);
if (barsPath === undefined || sampleId === undefined) {
  process.stderr.write('usage: quant-report.ts <bars.json> <sample id> [config JSON]\n');
  process.exit(2);
}
const raw = JSON.parse(readFileSync(barsPath, 'utf8')) as {
  ts_open: number[];
  open: number[];
  high: number[];
  low: number[];
  close: number[];
  volume: number[];
};
const sample = strategySamples().find((s) => s.id === sampleId);
if (sample === undefined) {
  process.stderr.write(`no sample strategy ${sampleId}\n`);
  process.exit(2);
}
const config = configJson === undefined ? undefined : (JSON.parse(configJson) as ValidationConfigInput);
const report = validateStrategy(sample.spec, { ...raw, tsOpenMs: raw.ts_open }, config);
process.stdout.write(JSON.stringify(report));
