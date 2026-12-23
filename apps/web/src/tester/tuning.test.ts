import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadQuantCoreSync, strategyInfo, strategySamples } from '@quantterminal/quant-wasm';
import type { StrategySpec } from '@quantterminal/quant-wasm/strategy';
import { beforeAll, describe, expect, it } from 'vitest';

import { tune } from './tuning.tsx';

let spec: StrategySpec;
beforeAll(() => {
  const wasm = fileURLToPath(new URL('../../../../packages/quant-wasm/pkg/quant_core_bg.wasm', import.meta.url));
  loadQuantCoreSync(readFileSync(wasm));
  const ema = strategySamples().find((s) => s.id === 'ema_cross');
  if (ema === undefined) throw new Error('missing sample');
  spec = ema.spec;
});

describe('tune', () => {
  it('gives the strategy itself back when nothing moved', () => {
    expect(tune(spec, {})).toBe(spec);
    expect(tune(spec, { fast: spec.params?.fast?.default ?? 0 })).toBe(spec);
    // A slider left over from another strategy.
    expect(tune(spec, { lookback: 20 })).toBe(spec);
  });

  it('moves a parameter and keeps its range and the strategy it came from', () => {
    const before = structuredClone(spec);
    const moved = tune(spec, { fast: 14 });
    expect(moved.params?.fast).toEqual({ ...before.params?.fast, default: 14 });
    expect(moved.params?.slow).toEqual(before.params?.slow);
    expect(spec).toEqual(before);
    // Another strategy to the engine, which has to be validated on its own.
    expect(strategyInfo(moved).strategy_hash).not.toBe(strategyInfo(spec).strategy_hash);
  });
});
