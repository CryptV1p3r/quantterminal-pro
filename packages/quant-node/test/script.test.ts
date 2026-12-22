/** Chart scripts in the native addon give exactly what the WebAssembly build gives. */

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import * as wasm from '@quantterminal/quant-wasm';
import { beforeAll, describe, expect, it } from 'vitest';

import { scriptCheck, scriptReference, scriptRun } from '../src/index.ts';

const path = (p: string): string => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const q = JSON.parse(readFileSync(path('fixtures/quant/bars.json'), 'utf8')) as Record<string, number[]>;
const bars = { tsOpenMs: q.ts_open!, open: q.open!, high: q.high!, low: q.low!, close: q.close!, volume: q.volume! };

beforeAll(() => {
  wasm.loadQuantCoreSync(readFileSync(path('packages/quant-wasm/pkg/quant_core_bg.wasm')));
});

describe('native chart scripts equal the WebAssembly build', () => {
  it.each(readdirSync(path('schemas/scripts')))('%s', (file) => {
    const source = readFileSync(path(`schemas/scripts/${file}`), 'utf8');
    const options = { symbol: 'BTCUSDT', venue: 'binance', now: q.ts_open!.at(-1)! + 1 };
    expect(scriptCheck(source)).toEqual(wasm.scriptCheck(source));
    expect(scriptRun(source, bars, options)).toEqual(wasm.scriptRun(source, bars, options));
  });

  it('knows the same language', () => {
    expect(scriptReference()).toEqual(wasm.scriptReference());
  });
});
