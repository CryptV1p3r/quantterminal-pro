/**
 * The native addon's backtests, graduation checks and seasonals return exactly what the
 * WebAssembly build returns (which the WASM tests pin to the NumPy / SciPy reference).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import * as wasm from '@quantterminal/quant-wasm';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  backtestStrategy,
  backtestTargets,
  backtestTicks,
  monteCarlo,
  probabilityOfOverfitting,
  seasonals,
  strategyInfo,
  strategySamples,
  validateStrategy,
  walkForward,
  type BarColumns,
  type ValidationConfigInput,
} from '../src/index.ts';

const root = new URL('../../../', import.meta.url);
const read = (path: string): string => readFileSync(fileURLToPath(new URL(path, root)), 'utf8');

const raw = JSON.parse(read('fixtures/quant/bars.json')) as {
  ts_open: number[];
  open: number[];
  high: number[];
  low: number[];
  close: number[];
  volume: number[];
};
const bars: BarColumns = { ...raw, tsOpenMs: raw.ts_open };
const reference = JSON.parse(read('fixtures/quant/validation.json')) as { config: ValidationConfigInput; pbo: { pbo: number } };

beforeAll(() => {
  wasm.loadQuantCoreSync(readFileSync(fileURLToPath(new URL('packages/quant-wasm/pkg/quant_core_bg.wasm', root))));
});

describe('native and WebAssembly builds agree', () => {
  it('on the samples and their hashes', () => {
    expect(strategySamples()).toEqual(wasm.strategySamples());
    for (const sample of strategySamples()) {
      expect(strategyInfo(sample.spec)).toEqual(wasm.strategyInfo(sample.spec));
    }
  });

  it('on every runner', () => {
    for (const sample of strategySamples()) {
      for (const mode of ['bars', 'vectorized'] as const) {
        expect(backtestStrategy(sample.spec, bars, { mode })).toEqual(wasm.backtestStrategy(sample.spec, bars, { mode }));
      }
    }
    const targets = raw.close.map((_, i) => Math.sin(i / 25));
    expect(backtestTargets(bars, targets)).toEqual(wasm.backtestTargets(bars, targets));
    const ticks = {
      tsMs: raw.ts_open.flatMap((t) => [t, t + 3_600_000, t + 7_200_000]),
      price: raw.close.flatMap((c, i) => [raw.open[i]!, (raw.high[i]! + raw.low[i]!) / 2, c]),
      size: raw.volume.flatMap((v) => [v / 3, v / 3, v / 3]),
    };
    const spec = strategySamples()[0]!.spec;
    expect(backtestTicks(spec, ticks, 86_400_000)).toEqual(wasm.backtestTicks(spec, ticks, 86_400_000));
  });

  it('on the full validation report (the parallel native build reproduces the WASM numbers)', () => {
    const spec = strategySamples()[0]!.spec;
    const native = validateStrategy(spec, bars, reference.config);
    expect(native).toEqual(wasm.validateStrategy(spec, bars, reference.config));
    expect(native.checks.pbo.pbo).toBe(reference.pbo.pbo);
  });

  it('on the standalone checks and seasonals', () => {
    const trials = Array.from({ length: 6 }, (_, k) => raw.close.slice(1).map((c, i) => c / raw.close[i]! - 1 + k * 1e-5));
    expect(walkForward(trials, 365)).toEqual(wasm.walkForward(trials, 365));
    expect(probabilityOfOverfitting(trials, { partitions: 6 })).toEqual(wasm.probabilityOfOverfitting(trials, { partitions: 6 }));
    const tradeReturns = trials[0]!.slice(0, 50);
    expect(monteCarlo(tradeReturns, { paths: 3000 })).toEqual(wasm.monteCarlo(tradeReturns, { paths: 3000 }));
    expect(seasonals(raw.ts_open, raw.close)).toEqual(wasm.seasonals(raw.ts_open, raw.close));
  });
});
