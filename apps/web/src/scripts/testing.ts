/** What the tests of the scripts share: the WebAssembly core and bars for a script to run on. */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadQuantCoreSync, scriptCheck, scriptRun, type ScriptInfo, type ScriptRun } from '@quantterminal/quant-wasm';
import type { NormalizedBar } from '@quantterminal/sdk';

import { toBarArrays } from '../indicators/series.ts';
import type { UserScript } from './model.ts';

export function loadCore(): void {
  loadQuantCoreSync(readFileSync(fileURLToPath(new URL('../../../../packages/quant-wasm/pkg/quant_core_bg.wasm', import.meta.url))));
}

export const MINUTE = 60_000;
export const START = Date.UTC(2026, 10, 2);

/** Minute bars on two waves: `close` is `100 + 10 sin(i / 9) + 2 sin(i / 2)`, opened at the close before. */
export function waves(count: number, start = START): NormalizedBar[] {
  const at = (i: number) => 100 + 10 * Math.sin(i / 9) + 2 * Math.sin(i / 2);
  return Array.from({ length: count }, (_, i) => {
    const [open, close] = [at(i - 1), at(i)];
    return { symbol: 'BTCUSDT', venue: 'binance', asset_class: 'CRYPTO', timeframe: '1m', ts_open: start + i * MINUTE, open, high: Math.max(open, close) + 0.5, low: Math.min(open, close) - 0.5, close, volume: 10 + (i % 7), quote_volume: 1000, trades_count: 5 };
  });
}

/** Runs `body` under an indicator declaration with `options`. */
export function runOn(bars: readonly NormalizedBar[], body: string, options = 'overlay = true'): { source: string; info: ScriptInfo; run: ScriptRun } {
  const source = `//@version=6\nindicator("Test", ${options})\n${body}\n`;
  const info = scriptCheck(source);
  const mistake = info.diagnostics.find((d) => d.severity === 'error');
  if (mistake !== undefined) throw new Error(`line ${mistake.line}: ${mistake.message}`);
  const { tsOpenMs = new Float64Array(), open, high, low, close, volume } = toBarArrays(bars);
  return { source, info, run: scriptRun(source, { tsOpenMs, open, high, low, close, volume }, { timeframe: '1m' }) };
}

export const userScript = (id: string, source: string, name = 'Test'): UserScript => ({ id, name, source, savedAt: 0 });
