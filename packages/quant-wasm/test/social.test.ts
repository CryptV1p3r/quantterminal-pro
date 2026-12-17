/**
 * The marketplace sandbox and the social module in the WebAssembly build: the sample modules
 * in fixtures/marketplace (a sandboxed EMA cross that must trade exactly like the EMA Cross
 * specification, a z-score indicator), and reputation, the pre-publication screen and track
 * records against the plain-Python reference in fixtures/social.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { beforeAll, describe, expect, it } from 'vitest';

import {
  backtestStrategy,
  loadQuantCoreSync,
  sandboxAuditIndicator,
  sandboxBacktest,
  sandboxIndicator,
  sandboxInspect,
  sandboxValidate,
  socialReputation,
  socialScreen,
  socialSharpeContributions,
  strategySamples,
  trackRecord,
  validateStrategy,
  type PostInput,
  type ResolvedCall,
  type TrackPoint,
} from '../src/index.ts';

const root = new URL('../../../', import.meta.url);
const path = (p: string): string => fileURLToPath(new URL(p, root));
const read = (p: string): string => readFileSync(path(p), 'utf8');
const quantBars = JSON.parse(read('fixtures/quant/bars.json')) as Record<string, number[]>;
const bars = {
  open: quantBars.open!,
  high: quantBars.high!,
  low: quantBars.low!,
  close: quantBars.close!,
  volume: quantBars.volume!,
  tsOpenMs: quantBars.ts_open!,
};
const emaModule = new Uint8Array(readFileSync(path('fixtures/marketplace/qt_ema_cross.wasm')));
const zModule = new Uint8Array(readFileSync(path('fixtures/marketplace/qt_zscore.wasm')));
const social = JSON.parse(read('fixtures/social/social.json')) as {
  reputation: { name: string; calls: ResolvedCall[]; last_activity_ts: number; now_ts: number; config: object; expected: Record<string, number | string> }[];
  sharpe_contributions: { r: number[]; expected: (number | null)[] };
  screen: { config: object; cases: { name: string; post: PostInput; expected: { score: number; verdict: string; codes: string[] } }[] };
  track_records: { name: string; points: TrackPoint[]; expected: Record<string, number | string | boolean> }[];
};

function expectNum(actual: number | null, expected: number | string | boolean | undefined, what: string): void {
  if (expected === 'nan' || expected === 'inf' || expected === '-inf') {
    // Non-finite values cross JSON as null.
    expect(actual, what).toBeNull();
    return;
  }
  const e = expected as number;
  expect(Math.abs((actual as number) - e) <= 1e-12 * Math.max(Math.abs(e), 1), `${what}: ${actual} vs ${e}`).toBe(true);
}

beforeAll(() => {
  loadQuantCoreSync(readFileSync(fileURLToPath(new URL('../pkg/quant_core_bg.wasm', import.meta.url))));
});

describe('marketplace sandbox', () => {
  it('inspects a module: manifest, SHA-256 and exports', async () => {
    const info = sandboxInspect(emaModule);
    expect(info.manifest.kind).toBe('strategy');
    expect(info.manifest.name).toBe('EMA Cross (sandboxed)');
    const digest = Buffer.from(await crypto.subtle.digest('SHA-256', emaModule)).toString('hex');
    expect(info.module_hash).toBe(digest);
    expect(info.bytes).toBe(emaModule.length);
  });

  it('refuses bytes that are not a module', () => {
    expect(() => sandboxInspect(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 7]))).toThrow(/module rejected/);
  });

  it('runs the sandboxed EMA cross exactly like the EMA Cross specification', () => {
    const spec = strategySamples().find((s) => s.id === 'ema_cross')!.spec;
    const params = { fast: 10, slow: 30, stop_atr: 2.5 };
    const native = backtestStrategy(spec, bars, { params });
    const sandboxed = sandboxBacktest(emaModule, bars, { params });
    expect(sandboxed.trades.length).toBeGreaterThan(0);
    expect(sandboxed.trades).toEqual(native.trades);
    expect(sandboxed.equity).toEqual(native.equity);
    expect(sandboxed.metrics).toEqual(native.metrics);
    expect(sandboxed.fuel).toBeGreaterThan(0);
  });

  it('validates a sandboxed strategy exactly like the specification', () => {
    const spec = strategySamples().find((s) => s.id === 'ema_cross')!.spec;
    const config = { max_trials: 12, monte_carlo: { paths: 300 } };
    const native = validateStrategy(spec, bars, config);
    const sandboxed = sandboxValidate(emaModule, bars, { config });
    expect(sandboxed.strategy_hash).toBe(sandboxInspect(emaModule).module_hash);
    expect(sandboxed.checks).toEqual(native.checks);
    expect(sandboxed.passed).toBe(native.passed);
  });

  it('computes the z-score indicator and audits it as non-repainting', () => {
    const out = sandboxIndicator(zModule, bars, { params: { period: 20 } });
    const z = out.outputs.z!;
    expect(z).toHaveLength(bars.close.length);
    expect(z.slice(0, 19).every((v) => v === null)).toBe(true);
    const w = bars.close.slice(80, 100);
    const mean = w.reduce((a, b) => a + b, 0) / 20;
    const sd = Math.sqrt(w.reduce((a, b) => a + (b - mean) * (b - mean), 0) / 20);
    expect(z[99]).toBeCloseTo((bars.close[99]! - mean) / sd, 12);
    const audit = sandboxAuditIndicator(zModule, bars);
    expect(audit.passed).toBe(true);
    expect(audit.repaints).toBe(false);
  });

  it('stops a module that runs out of fuel', () => {
    expect(() => sandboxBacktest(emaModule, bars, { limits: { fuel_per_bar: 50 } })).toThrow(/out of fuel/);
  });
});

describe('social', () => {
  it('scores authors like the reference', () => {
    for (const c of social.reputation) {
      const rep = socialReputation({ calls: c.calls, last_activity_ts: c.last_activity_ts, now_ts: c.now_ts }, c.config);
      expectNum(rep.score, c.expected.score, `${c.name}.score`);
      expectNum(rep.sortino, c.expected.sortino, `${c.name}.sortino`);
      expectNum(rep.calmar, c.expected.calmar, `${c.name}.calmar`);
      expectNum(rep.decay, c.expected.decay, `${c.name}.decay`);
      expect(rep.calls).toBe(c.expected.calls);
    }
  });

  it('computes leave-one-out Sharpe contributions', () => {
    const got = socialSharpeContributions(social.sharpe_contributions.r);
    social.sharpe_contributions.expected.forEach((e, k) => expectNum(got[k]!, e!, `r[${k}]`));
  });

  it('screens calls like the reference', () => {
    for (const c of social.screen.cases) {
      const report = socialScreen(c.post, social.screen.config);
      expectNum(report.score, c.expected.score, `${c.name}.score`);
      expect(report.verdict, c.name).toBe(c.expected.verdict);
      expect(report.findings.map((f) => f.code), c.name).toEqual(c.expected.codes);
    }
  });

  it('measures track records like the reference', () => {
    for (const c of social.track_records) {
      const t = trackRecord(c.points);
      for (const field of ['sharpe', 'sortino', 'max_drawdown', 'calmar', 'cagr', 'total_return'] as const) {
        expectNum(t[field], c.expected[field], `${c.name}.${field}`);
      }
      expect(t.pnl_based).toBe(c.expected.pnl_based);
    }
  });
});
