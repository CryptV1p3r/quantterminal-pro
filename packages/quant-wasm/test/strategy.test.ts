/**
 * Backtests, the six graduation checks and seasonals in the WebAssembly build against the
 * independent NumPy / SciPy / TA-Lib reference in fixtures/quant (the numbers the native Rust
 * integration tests pin).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { beforeAll, describe, expect, it } from 'vitest';

import {
  CHECK_NAMES,
  backtestStrategy,
  backtestTargets,
  backtestTicks,
  deflatedSharpe,
  loadQuantCoreSync,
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

interface FixtureBars {
  ts_open: number[];
  open: number[];
  high: number[];
  low: number[];
  close: number[];
  volume: number[];
}

const raw = JSON.parse(read('fixtures/quant/bars.json')) as FixtureBars;
const bars: BarColumns = { ...raw, tsOpenMs: raw.ts_open };
const backtestRef = JSON.parse(read('fixtures/quant/backtest.json')) as {
  config: object;
  equity: number[];
  trades: { entry_index: number; exit_index: number; exit_reason: string; pnl: number }[];
  fees: number;
};
const validationRef = JSON.parse(read('fixtures/quant/validation.json')) as Record<string, any>;

function close(actual: number | null | undefined, expected: number, rel = 1e-9): void {
  expect(actual).not.toBeNull();
  expect(actual).not.toBeUndefined();
  expect(Math.abs((actual as number) - expected)).toBeLessThanOrEqual(rel * Math.max(Math.abs(expected), 1e-12));
}

beforeAll(() => {
  loadQuantCoreSync(readFileSync(fileURLToPath(new URL('packages/quant-wasm/pkg/quant_core_bg.wasm', root))));
});

describe('strategies', () => {
  it('ships three samples whose hash matches strategyInfo', () => {
    const samples = strategySamples();
    expect(samples.map((s) => s.id)).toEqual(['ema_cross', 'rsi_reversion', 'donchian_breakout']);
    for (const sample of samples) {
      const info = strategyInfo(sample.spec);
      expect(info.strategy_hash).toBe(sample.strategy_hash);
      expect(info.strategy_hash).toMatch(/^[0-9a-f]{64}$/);
      // Key order and whitespace do not change the hash.
      const reordered = Object.fromEntries(Object.entries(sample.spec).reverse());
      expect(strategyInfo(JSON.stringify(reordered, null, 2)).strategy_hash).toBe(sample.strategy_hash);
    }
  });

  it('rejects an invalid specification with the reason', () => {
    expect(() => strategyInfo({ name: 'x', entry_long: { gt: ['close', 'missing'] } })).toThrow(/missing/);
    expect(() => strategyInfo('{"name": "x", "bogus": 1}')).toThrow(/bogus/);
  });
});

describe('backtests', () => {
  const ema = () => strategySamples()[0]!.spec;

  it('the bar runner matches the reference trade for trade', () => {
    const result = backtestStrategy(ema(), bars, { config: backtestRef.config });
    expect(result.mode).toBe('bars');
    expect(result.equity).toHaveLength(backtestRef.equity.length);
    result.equity.forEach((e, i) => close(e, backtestRef.equity[i]!, 1e-11));
    expect(result.trades).toHaveLength(backtestRef.trades.length);
    result.trades.forEach((t, k) => {
      const r = backtestRef.trades[k]!;
      expect([t.entry_index, t.exit_index, t.exit_reason]).toEqual([r.entry_index, r.exit_index, r.exit_reason]);
      close(t.pnl, r.pnl, 1e-9);
    });
    close(result.metrics.fees, backtestRef.fees, 1e-11);
  });

  it('runs signals vectorized and explicit targets', () => {
    const vec = backtestStrategy(ema(), bars, { mode: 'vectorized', params: { fast: 10 } });
    expect(vec.mode).toBe('vectorized');
    expect(vec.params.fast).toBe(10);
    expect(vec.trades.length).toBeGreaterThan(0);
    // Always long from the first close: one trade from bar 1 to the end.
    const targets = new Float64Array(raw.close.length).fill(1);
    const hold = backtestTargets(bars, targets, { costs: { fee_rate: 0, spread_bps: 0, slippage_bps: 0 } });
    expect(hold.trades).toHaveLength(1);
    close(hold.metrics.final_equity, 10_000 * (raw.close.at(-1)! / raw.open[1]!), 1e-12);
  });

  it('aggregates ticks and runs the tick runner', () => {
    const n = 4000;
    const tsMs = Array.from({ length: n }, (_, i) => 1_699_999_980_000 + i * 15_000);
    const price = Array.from({ length: n }, (_, i) => 100 * Math.exp(0.02 * Math.sin(i / 150) + i * 1e-5));
    const size = new Array<number>(n).fill(1);
    const out = backtestTicks(ema(), { tsMs, price, size }, 60_000, { params: { fast: 6, slow: 20 } });
    expect(out.mode).toBe('ticks');
    expect(out.bars.close).toHaveLength(1000);
    expect(out.equity).toHaveLength(1000);
  });
});

describe('the six checks', () => {
  it('match the reference', () => {
    const report = validateStrategy(strategySamples()[0]!.spec, bars, validationRef.config as ValidationConfigInput);
    expect(report.trials).toBe(validationRef.trials);
    close(report.backtest.total_return, validationRef.backtest.total_return);
    close(report.backtest.sharpe, validationRef.backtest.sharpe);
    const c = report.checks;
    expect(Object.keys(c)).toEqual([...CHECK_NAMES]);
    close(c.walk_forward.efficiency, validationRef.walk_forward.efficiency);
    expect(c.walk_forward.windows?.map((w) => w.trial)).toEqual(
      (validationRef.walk_forward.windows as { trial: number }[]).map((w) => w.trial),
    );
    expect(c.pbo.pbo).toBe(validationRef.pbo.pbo);
    expect(c.pbo.combinations).toBe(validationRef.pbo.combinations);
    for (const key of ['sharpe', 'skewness', 'kurtosis', 'expected_max_sharpe', 'dsr', 'psr', 'deflated_sharpe'] as const) {
      close(c.deflated_sharpe[key] as number, validationRef.deflated_sharpe[key] as number);
    }
    (validationRef.cost_stress as { total_return: number }[]).forEach((s, k) => {
      close(c.cost_stress.scenarios?.[k]?.total_return, s.total_return);
    });
    close(c.sensitivity.worst_drop, validationRef.sensitivity.worst_drop);
    for (const method of ['bootstrap', 'reshuffle'] as const) {
      for (const [key, value] of Object.entries(validationRef.monte_carlo[method] as Record<string, number>)) {
        close((c.monte_carlo[method] as unknown as Record<string, number>)[key], value);
      }
    }
    expect(report.passed).toBe(report.failed.length === 0);
  });

  it('run on their own from plain arrays', () => {
    let s = 0x2545f491;
    const rand = () => {
      s ^= s << 13;
      s ^= s >>> 17;
      s ^= s << 5;
      return (s >>> 0) / 2 ** 32;
    };
    const trials = Array.from({ length: 8 }, () => Array.from({ length: 240 }, () => (rand() - 0.5) * 0.02));
    expect(walkForward(trials, 365).windows.length).toBe(6);
    expect(probabilityOfOverfitting(trials, { partitions: 8 }).combinations).toBe(70);
    const dsr = deflatedSharpe(trials[0]!, 8, 0.01, 365);
    expect(dsr.trials).toBe(8);
    const mc = monteCarlo(
      Array.from({ length: 40 }, () => 0.01 + (rand() - 0.5) * 0.02),
      { paths: 1000 },
    );
    expect(mc.paths).toBe(1000);
    expect(mc.reshuffle.max_drawdown_p99).toBeGreaterThanOrEqual(mc.reshuffle.max_drawdown_p50);
    expect(() => monteCarlo([0.1, 0.2], { seed: 2 ** 60 })).toThrow(/seed/);
  });
});

describe('seasonals', () => {
  it('builds the month matrix from daily closes', () => {
    const s = seasonals(raw.ts_open, raw.close);
    expect(s.days).toBe(raw.close.length);
    expect(s.month_stats).toHaveLength(12);
    expect(s.weekday_stats).toHaveLength(7);
    const first = new Date(raw.ts_open[0]!);
    expect(s.years[0]!.year).toBe(first.getUTCFullYear());
    // Every month with a return is the month-end close over the previous month-end close.
    const monthEnd = new Map<string, number>();
    raw.ts_open.forEach((t, i) => {
      const d = new Date(t);
      monthEnd.set(`${d.getUTCFullYear()}-${d.getUTCMonth()}`, raw.close[i]!);
    });
    const keys = [...monthEnd.keys()];
    const second = keys[1]!.split('-').map(Number) as [number, number];
    const year = s.years.find((y) => y.year === second[0])!;
    close(year.months[second[1]], monthEnd.get(keys[1]!)! / monthEnd.get(keys[0]!)! - 1, 1e-15);
  });
});
