/**
 * The chart-to-backtest pipeline in the WebAssembly build: request parsing with error spans,
 * symbol resolution, the six steps on the candle fixture, and the certificate payload, which
 * must equal byte for byte the one the Python SDK signed (fixtures/agent).
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { beforeAll, describe, expect, it } from 'vitest';

import {
  AGENT_STEPS,
  TextSpanError,
  agentPlan,
  agentResolve,
  agentRun,
  loadQuantCoreSync,
  pipelineValidation,
  strategyInfo,
  type AgentBars,
  type CertificatePayload,
  type DataSource,
} from '../src/index.ts';

const root = new URL('../../../', import.meta.url);
const read = (path: string): string => readFileSync(fileURLToPath(new URL(path, root)), 'utf8');

const REQUEST = 'fetch BTC 1h data -> find bullish engulfing -> build a strategy with $1,000 capital -> backtest';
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
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const slice = (text: string, start: number, end: number): string => Array.from(text).slice(start, end).join('');

beforeAll(() => {
  loadQuantCoreSync(readFileSync(fileURLToPath(new URL('../pkg/quant_core_bg.wasm', import.meta.url))));
});

describe('agentPlan', () => {
  it('decomposes the example request', () => {
    const plan = agentPlan(REQUEST);
    expect([plan.symbol, plan.timeframe, plan.pattern, plan.direction, plan.capital]).toEqual([
      'BTC',
      '1h',
      'cdl_engulfing',
      'long',
      1000,
    ]);
    expect(plan.requested).toEqual(['extract_chart_context', 'detect_pattern', 'compile_strategy', 'run_backtest']);
    expect(plan.explain.length).toBeGreaterThan(0);
  });

  it('fills what the request leaves out from the chart', () => {
    const plan = agentPlan('find hammer -> backtest with $5,000, stop 2 ATR, short only', {
      symbol: 'ETHUSDT',
      venue: 'binance',
      timeframe: '4h',
    });
    expect([plan.symbol, plan.venue, plan.timeframe, plan.pattern]).toEqual(['ETHUSDT', 'binance', '4h', 'cdl_hammer']);
    expect([plan.capital, plan.stop_atr, plan.direction]).toEqual([5000, 2, 'short']);
  });

  it('points at the words it cannot use', () => {
    const text = 'fetch BTC 1h data → find a unicorn';
    let error: unknown;
    try {
      agentPlan(text);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(TextSpanError);
    const span = error as TextSpanError;
    expect(slice(text, span.start, span.end)).toBe('find a unicorn');
    expect(span.message).not.toMatch(/\(at \d+/);
  });
});

describe('agentResolve', () => {
  const listed = [
    { symbol: 'BTCUSDT', venue: 'binance', asset_class: 'CRYPTO', timeframes: ['1h', '1d'] },
    { symbol: 'ETHUSDT', venue: 'binance', asset_class: 'CRYPTO', timeframes: ['1d'] },
    { symbol: 'AAPL', venue: 'nasdaq', asset_class: 'EQUITY', timeframes: ['1d'] },
  ];

  it('maps a written symbol to the lake series', () => {
    expect(agentResolve('BTC', listed, { timeframe: '1h' })?.symbol).toBe('BTCUSDT');
    expect(agentResolve('aapl', listed)?.venue).toBe('nasdaq');
    expect(agentResolve('SOL', listed)).toBeNull();
  });
});

describe('agentRun', () => {
  const source: DataSource = {
    symbol: 'BTCUSDT',
    venue: 'binance',
    asset_class: 'CRYPTO',
    timeframe: '1h',
    snapshot_sha256: 'ed96d366dd81d74750ec2da789fa656487c9a373e7be45d88a8973e44fdd857d',
    snapshot_file: 'snapshot.parquet',
  };

  it('runs all six steps and emits every artifact', () => {
    const result = agentRun(agentPlan(REQUEST), bars, source, { issued_at_ms: recorded.issued_at_ms });
    expect(result.steps.map((s) => s.name)).toEqual([...AGENT_STEPS]);
    expect(result.steps.filter((s) => s.requested).map((s) => s.name)).toEqual(agentPlan(REQUEST).requested);
    expect(result.data).toMatchObject({ bars: 3000, first_ts: candles.ts_open[0], last_ts: candles.ts_open.at(-1) });
    expect(result.detection.occurrences.length).toBeGreaterThan(0);
    expect(result.detection.occurrences.every((o) => o.direction === 'bullish')).toBe(true);

    const { artifacts } = result;
    expect(artifacts.ts.length).toBe(artifacts.equity.length);
    expect(artifacts.drawdown.length).toBe(artifacts.equity.length);
    expect(artifacts.drawdown.every((d) => d <= 0)).toBe(true);
    expect(artifacts.equity[0]).toBe(1000);
    expect(artifacts.heatmap?.sharpe.length).toBe(artifacts.heatmap?.y_values.length);
    expect(artifacts.files).toContain('certificate.json');

    expect(strategyInfo(result.strategy.spec_json).strategy_hash).toBe(result.strategy.strategy_hash);
    expect(result.strategy.python).toContain(result.strategy.strategy_hash);

    const payloadText = artifacts.certificate_payload ?? '';
    const payload = JSON.parse(payloadText) as CertificatePayload;
    const report = pipelineValidation(result);
    expect(report).not.toBeNull();
    expect(payload.passed).toBe(report?.passed);
    expect(payload.failed).toEqual(report?.failed);
    expect(payload.report_sha256).toBe(sha256(artifacts.validation_json ?? ''));
    expect(payload.data.snapshot_sha256).toBe(source.snapshot_sha256);
    expect(payload.strategy.initial_equity).toBe(1000);
  });

  it('writes the payload the Python SDK signed, byte for byte', () => {
    const result = agentRun(agentPlan(recorded.request), bars, source, { issued_at_ms: recorded.issued_at_ms });
    expect(result.artifacts.certificate_payload).toBe(recorded.certificate.payload);
  });

  it('skips the checks on request', () => {
    const result = agentRun(agentPlan(REQUEST), bars, source, { skip_checks: true });
    expect(result.artifacts.certificate_payload).toBeNull();
    expect(result.artifacts.validation_json).toBeNull();
    expect(result.artifacts.heatmap).toBeNull();
    expect(result.backtest.metrics.trade_count).toBeGreaterThan(0);
  });
});
