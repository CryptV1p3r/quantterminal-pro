/**
 * The portfolio risk report in the WebAssembly build against the NumPy / SciPy reference in
 * fixtures/risk (the numbers the native Rust tests pin): VaR and expected shortfall three ways,
 * component VaR, factor loadings, correlation clusters, drawdown attribution and the four
 * built-in stress scenarios.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { beforeAll, describe, expect, it } from 'vitest';

import { loadQuantCoreSync, riskReport, riskScenarios, type RiskConfig, type RiskInput } from '../src/index.ts';

const root = new URL('../../../', import.meta.url);
const fixture = JSON.parse(readFileSync(fileURLToPath(new URL('fixtures/risk/risk.json', root)), 'utf8')) as {
  input: RiskInput;
  config: RiskConfig;
  expected: {
    ts_first: number;
    ts_last: number;
    observations: number;
    value: number;
    gross: number;
    volatility: number;
    var: Record<string, number | number[]>[];
    factors: { observations: number; holdings: { betas: number[]; r_squared: number }[]; variance_share: number[] };
    correlation: { matrix: number[][]; order: number[]; clusters: number[]; linkage: [number, number, number, number][] };
    drawdown: { peak_ts: number; trough_ts: number; drawdown: number; contributions: number[] };
    stress: { id: string; factor_shocks: number[]; holdings: { method: string; pnl: number }[]; pnl: number }[];
  };
};

function near(actual: number, expected: number, tol: number, what: string): void {
  const scale = Math.max(Math.abs(actual), Math.abs(expected), 1e-12);
  expect(Math.abs(actual - expected) <= tol * scale, `${what}: ${actual} vs ${expected}`).toBe(true);
}

beforeAll(() => {
  loadQuantCoreSync(readFileSync(fileURLToPath(new URL('../pkg/quant_core_bg.wasm', import.meta.url))));
});

describe('riskReport', () => {
  const e = fixture.expected;
  const r = (() => {
    let cached: ReturnType<typeof riskReport> | undefined;
    return () => (cached ??= riskReport(fixture.input, fixture.config));
  })();

  it('values the portfolio over the shared dates', () => {
    expect(r().observations).toBe(e.observations);
    expect([r().ts[0], r().ts.at(-1)]).toEqual([e.ts_first, e.ts_last]);
    near(r().value, e.value, 1e-12, 'value');
    near(r().gross, e.gross, 1e-12, 'gross');
    near(r().volatility, e.volatility, 1e-10, 'volatility');
  });

  it('reproduces VaR and expected shortfall', () => {
    r().var.forEach((v, i) => {
      const ev = e.var[i] ?? {};
      for (const key of ['parametric_var', 'parametric_es', 'historical_var', 'historical_es'] as const) {
        near(v[key], ev[key] as number, 1e-10, `${key} ${v.confidence}`);
      }
      near(v.monte_carlo_var, ev.monte_carlo_var as number, 1e-9, `MC VaR ${v.confidence}`);
      near(v.monte_carlo_es, ev.monte_carlo_es as number, 1e-9, `MC ES ${v.confidence}`);
      v.components.forEach((c, j) => near(c.component, (ev.components as number[])[j] ?? Number.NaN, 1e-10, `component ${j}`));
      expect(v.parametric_es).toBeGreaterThan(v.parametric_var);
    });
  });

  it('reproduces the factor loadings', () => {
    const f = r().factors;
    expect(f?.factors).toEqual(['SPY', 'QQQ', 'BTC']);
    expect(f?.observations).toBe(e.factors.observations);
    f?.holdings.forEach((h, i) => {
      h.betas.forEach((b, j) => near(b, e.factors.holdings[i]?.betas[j] ?? Number.NaN, 1e-9, `${h.name} beta ${j}`));
      near(h.r_squared, e.factors.holdings[i]?.r_squared ?? Number.NaN, 1e-9, `${h.name} R²`);
    });
    f?.variance_share.forEach((s, j) => near(s, e.factors.variance_share[j] ?? Number.NaN, 1e-9, `variance share ${j}`));
  });

  it('reproduces the correlation clusters', () => {
    const c = r().correlation;
    c?.matrix.forEach((row, i) => row.forEach((x, j) => near(x, e.correlation.matrix[i]?.[j] ?? Number.NaN, 1e-12, `rho ${i},${j}`)));
    expect(c?.order).toEqual(e.correlation.order);
    expect(c?.clusters).toEqual(e.correlation.clusters);
    expect(c?.linkage.map((l) => [l.a, l.b, l.size])).toEqual(e.correlation.linkage.map((l) => [l[0], l[1], l[3]]));
  });

  it('attributes the worst drawdown', () => {
    const d = r().drawdown;
    expect([d.peak_ts, d.trough_ts]).toEqual([e.drawdown.peak_ts, e.drawdown.trough_ts]);
    near(d.drawdown, e.drawdown.drawdown, 1e-10, 'drawdown');
    d.contributions.forEach((x, i) => near(x, e.drawdown.contributions[i] ?? Number.NaN, 1e-10, `contribution ${i}`));
    near(
      d.contributions.reduce((a, b) => a + b, 0),
      d.drawdown,
      1e-9,
      'contributions add up',
    );
  });

  it('runs the four stress scenarios', () => {
    expect(r().stress.map((s) => s.id)).toEqual(e.stress.map((s) => s.id));
    r().stress.forEach((s, i) => {
      const es = e.stress[i];
      s.factor_shocks.slice(0, 3).forEach((f, j) => near(f.shock, es?.factor_shocks[j] ?? Number.NaN, 1e-9, `${s.id} shock ${j}`));
      s.holdings.forEach((h, j) => {
        expect(h.method).toBe(es?.holdings[j]?.method);
        near(h.pnl, es?.holdings[j]?.pnl ?? Number.NaN, 1e-9, `${s.id} ${h.symbol}`);
      });
      near(s.pnl, es?.pnl ?? Number.NaN, 1e-9, `${s.id} pnl`);
    });
  });
});

describe('riskScenarios', () => {
  it('lists the built-in four with their sources', () => {
    const listed = Object.fromEntries(riskScenarios().map((s) => [s.id, s]));
    expect(Object.keys(listed).sort()).toEqual(['covid_2020', 'crypto_winter_60', 'gfc_2008', 'rates_up_100bp']);
    expect(listed.crypto_winter_60?.shocks).toEqual({ BTC: -0.6 });
    expect(listed.rates_up_100bp?.rates_bp).toBe(100);
    expect(Object.values(listed).every((s) => (s.source ?? '').length > 0)).toBe(true);
  });
});
