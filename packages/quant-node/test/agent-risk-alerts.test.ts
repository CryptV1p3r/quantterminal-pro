/**
 * The native addon's chart-to-backtest pipeline, alert compiler and risk report return exactly
 * what the WebAssembly build returns (which the WASM tests pin to the Python-signed certificate
 * and the NumPy / SciPy risk reference).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import * as wasm from '@quantterminal/quant-wasm';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  AGENT_STEPS,
  TextSpanError,
  agentPlan,
  agentResolve,
  agentRun,
  alertCompile,
  alertEvaluate,
  riskReport,
  riskScenarios,
  type AgentBars,
  type DataSource,
  type RiskConfig,
  type RiskInput,
} from '../src/index.ts';

const root = new URL('../../../', import.meta.url);
const read = (path: string): string => readFileSync(fileURLToPath(new URL(path, root)), 'utf8');

const candles = JSON.parse(read('fixtures/indicators/candles.json')) as {
  ts_open: number[];
  open: number[];
  high: number[];
  low: number[];
  close: number[];
  volume: number[];
};
const bars: AgentBars = { ...candles, tsOpenMs: candles.ts_open };
const recorded = JSON.parse(read('fixtures/agent/signed-certificate.json')) as {
  request: string;
  issued_at_ms: number;
  certificate: { payload: string };
};
const risk = JSON.parse(read('fixtures/risk/risk.json')) as { input: RiskInput; config: RiskConfig };

beforeAll(() => {
  wasm.loadQuantCoreSync(readFileSync(fileURLToPath(new URL('packages/quant-wasm/pkg/quant_core_bg.wasm', root))));
});

describe('native and WebAssembly builds agree', () => {
  const source: DataSource = {
    symbol: 'BTCUSDT',
    venue: 'binance',
    asset_class: 'CRYPTO',
    timeframe: '1h',
    snapshot_sha256: 'ed96d366dd81d74750ec2da789fa656487c9a373e7be45d88a8973e44fdd857d',
    snapshot_file: 'snapshot.parquet',
  };

  it('on plans and symbol resolution', () => {
    const requests = [
      recorded.request,
      'find hammer -> backtest with $5,000, stop 2 ATR, short only',
      'load ETH 4h from 2025-01-01 to 2025-06-30 -> detect morning star -> build a long and short strategy -> validate',
    ];
    const context = { symbol: 'ETHUSDT', venue: 'binance', timeframe: '4h' };
    for (const request of requests) expect(agentPlan(request, context)).toEqual(wasm.agentPlan(request, context));
    expect(() => agentPlan('fetch BTC 1h -> dance')).toThrow(TextSpanError);
    const listed = [{ symbol: 'BTCUSDT', venue: 'binance', asset_class: 'CRYPTO', timeframes: ['1h'] }];
    expect(agentResolve('btc', listed)).toEqual(wasm.agentResolve('btc', listed));
    expect(AGENT_STEPS).toEqual(wasm.AGENT_STEPS);
  });

  it('on a whole pipeline run, certificate payload included', () => {
    const plan = agentPlan(recorded.request);
    const options = { issued_at_ms: recorded.issued_at_ms };
    const native = agentRun(plan, bars, source, options);
    expect(native).toEqual(wasm.agentRun(plan, bars, source, options));
    expect(native.artifacts.certificate_payload).toBe(recorded.certificate.payload);
  });

  it('on alert rules and their evaluation', () => {
    const rule = alertCompile('alert me if BTC reclaims 68k with volume > 2x 20-bar average and funding is positive');
    expect(rule).toEqual(wasm.alertCompile('alert me if BTC reclaims 68k with volume > 2x 20-bar average and funding is positive'));
    const text = 'RSI(14) crosses below 35, then close crosses above EMA(20) within 12 bars and not funding < 0';
    const sequence = alertCompile(text);
    expect(sequence).toEqual(wasm.alertCompile(text));
    const funding = candles.close.map((_, i) => (i % 7 === 0 ? Number.NaN : Math.sin(i / 50) / 1000));
    const alertBars = { ...bars, funding };
    for (const trigger of ['edge', 'every_bar'] as const) {
      expect(alertEvaluate(sequence, alertBars, trigger)).toEqual(wasm.alertEvaluate(sequence, alertBars, trigger));
    }
    expect(alertEvaluate(rule, bars)).toEqual(wasm.alertEvaluate(rule, bars));
  });

  it('on the risk report and scenarios', () => {
    // quant-core takes every transcendental from libm, so even the Monte Carlo draws agree.
    expect(riskReport(risk.input, risk.config)).toEqual(wasm.riskReport(risk.input, risk.config));
    expect(riskScenarios()).toEqual(wasm.riskScenarios());
  });
});
