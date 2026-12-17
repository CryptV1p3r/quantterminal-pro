import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadQuantCoreSync, strategyInfo, strategySamples } from '@quantterminal/quant-wasm';
import { beforeAll, describe, expect, it } from 'vitest';

import { specToSource } from './codegen.ts';
import { StrategySourceError, compileTypeScript, parseJson } from './compile.ts';

beforeAll(() => {
  const wasm = fileURLToPath(new URL('../../../../packages/quant-wasm/pkg/quant_core_bg.wasm', import.meta.url));
  loadQuantCoreSync(readFileSync(wasm));
});

describe('strategy sources', () => {
  it('round-trips every sample through generated TypeScript to the same hash', () => {
    for (const sample of strategySamples()) {
      const source = specToSource(sample.spec, 'typescript');
      const compiled = strategyInfo(compileTypeScript(source));
      expect(compiled.canonical).toBe(strategyInfo(sample.spec).canonical);
      expect(compiled.strategy_hash).toBe(sample.strategy_hash);
    }
  });

  it('writes Python that uses the helpers', () => {
    const ema = strategySamples().find((s) => s.id === 'ema_cross');
    if (ema === undefined) throw new Error('missing sample');
    const python = specToSource(ema.spec, 'python');
    expect(python).toContain('from quantterminal.strategy import atr, cross_above, cross_below, indicator, lt, param, param_range, strategy');
    expect(python).toContain('"fast": param_range(12, 6, 30, 2, integer=True),');
    expect(python).toContain('"fast_ema": indicator("ema", period=param("fast")),');
    expect(python).toContain('entry_long=cross_above("fast_ema", "slow_ema"),');
    expect(python).toContain('stop=atr(14, param("stop_atr")),');
    const rsi = strategySamples().find((s) => s.id === 'rsi_reversion');
    expect(specToSource(rsi?.spec ?? { name: '' }, 'python')).toContain('entry_long=all_of(\n    cross_below("rsi", param("oversold")),');
  });

  it('reports source errors plainly', () => {
    expect(() => compileTypeScript('export default 42;')).toThrow(StrategySourceError);
    expect(() => compileTypeScript("import fs from 'node:fs'; export default { name: String(fs) };")).toThrow(/only '@quantterminal\/strategy'/);
    expect(() => compileTypeScript('export default strategy({')).toThrow(/TypeScript/);
    expect(() => compileTypeScript("throw new Error('boom')")).toThrow(/boom/);
    expect(compileTypeScript("export const spec = { name: 'X' };")).toEqual({ name: 'X' });
    expect(() => parseJson('[1]')).toThrow(/object/);
    expect(() => parseJson('{')).toThrow(/JSON/);
  });
});
