import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadQuantCoreSync, type ChartContext } from '@quantterminal/quant-wasm';
import type { DataLake, NormalizedBar } from '@quantterminal/sdk';
import { generateSigningKey, publicKeyText, sha256Hex, signCertificate, type SignedCertificate } from '@quantterminal/sdk/certificates';
import { beforeAll, describe, expect, it } from 'vitest';

import { importRun, runInBrowser, type RunView } from './pipeline.ts';

const REQUEST = 'fetch BTC 1h data -> find bullish engulfing -> build a strategy with $1,000 capital -> backtest';
const fixture = (path: string) => readFileSync(fileURLToPath(new URL(`../../../../${path}`, import.meta.url)));

let run: RunView;
let own = '';

beforeAll(async () => {
  loadQuantCoreSync(fixture('packages/quant-wasm/pkg/quant_core_bg.wasm'));
  const candles = JSON.parse(fixture('fixtures/indicators/candles.json').toString()) as Record<'open' | 'high' | 'low' | 'close', number[]>;
  const bars = candles.close.slice(0, 700).map((close, i): NormalizedBar => ({
    symbol: 'BTCUSDT', venue: 'binance', asset_class: 'CRYPTO', timeframe: '1h', ts_open: Date.UTC(2026, 0, 1) + i * 3_600_000,
    open: candles.open[i] ?? close, high: candles.high[i] ?? close, low: candles.low[i] ?? close, close, volume: 1, quote_volume: close, trades_count: 1,
  }));
  const lake = {
    engine: { query: async () => [{ symbol: 'BTCUSDT', venue: 'binance', asset_class: 'CRYPTO', timeframes: '1h' }] },
    fetch: async () => bars,
    export: async () => ({ rows: bars.length, bytes: new TextEncoder().encode('snapshot') }),
  } as unknown as DataLake;
  const keys = (await generateSigningKey()) as CryptoKeyPair;
  own = await publicKeyText(keys.publicKey);
  run = await runInBrowser({ request: REQUEST, context: {} as ChartContext, lake, keys, issuedAtMs: Date.UTC(2026, 6, 1) });
}, 60_000);

type Change = (text: string) => string;
/** The run's files as the file picker gives them, some of them changed. */
const files = (changes: Record<string, Change> = {}): File[] =>
  run.files.map((f) => {
    const change = changes[f.name];
    return new File([change === undefined ? new Uint8Array(f.bytes) : change(new TextDecoder().decode(f.bytes))], f.name);
  });
const edit = (change: (value: Record<string, never>) => void): Change => (text) => {
  const value = JSON.parse(text) as Record<string, never>;
  change(value);
  return JSON.stringify(value);
};

describe('a run from files', () => {
  it('shows what its certificate covers, and says whose key signed it', async () => {
    const mine = await importRun(files(), own);
    expect(mine.verification).toMatchObject({ ok: true });
    expect(mine.signer).toBe('own');
    expect(mine.metrics).toEqual(run.metrics);
    expect(mine.data.snapshot_sha256).toBe(await sha256Hex('snapshot'));
    expect(mine.strategy.strategy_hash).toBe(run.strategy.strategy_hash);
    expect(mine.curves.equity[0]).toBe(run.curves.equity[0]);
    expect(mine.curves.equity.at(-1)).toBe(run.curves.equity.at(-1));
    expect(mine.curves.ts.at(-1)).toBe(run.data.last_ts);
    expect((await importRun(files(), null)).signer).toBe('other');
    expect((await importRun(files(), 'another key')).signer).toBe('other');
    expect(run.signer).toBe('own');
  });

  it('does not take figures from files that the certificate does not cover', async () => {
    const better = edit((p: { metrics?: { total_return: number } }) => ((p.metrics as { total_return: number }).total_return = 9));
    const forged = await importRun(files({ 'pipeline.json': better }), own);
    expect(forged.verification).toEqual({ ok: false, error: expect.stringContaining('pipeline.json') });
    expect(forged.metrics.total_return).toBe(run.metrics.total_return);
    for (const change of [
      (p: { data?: { snapshot_sha256: string } }) => ((p.data as { snapshot_sha256: string }).snapshot_sha256 = 'f'.repeat(64)),
      (p: { strategy?: { strategy_hash: string } }) => ((p.strategy as { strategy_hash: string }).strategy_hash = 'f'.repeat(64)),
      (p: { data?: { symbol: string } }) => ((p.data as { symbol: string }).symbol = 'ETHUSDT'),
    ]) {
      expect((await importRun(files({ 'pipeline.json': edit(change) }), own)).verification).toMatchObject({ ok: false });
    }
    // The curve is the one of the signed report, whatever stands between its points in equity.csv.
    const curve = await importRun(files({ 'equity.csv': (text) => text.replace(/,\d+(\.\d+)?,(-?\d+(\.\d+)?)\n$/, ',99999,0\n') }), own);
    expect(curve.curves.equity.at(-1)).toBe(run.curves.equity.at(-1));
    expect(curve.verification).toMatchObject({ ok: false });
  });

  it('has no signer without a certificate that holds', async () => {
    const unsigned = await importRun(files().filter((f) => f.name !== 'certificate.json'), own);
    expect([unsigned.signer, unsigned.verification]).toEqual([null, null]);
    const broken = await importRun(files({ 'validation.json': (text) => `${text} ` }), own);
    expect([broken.signer, broken.verification]).toEqual([null, { ok: false, error: 'validation.json is not the certified report' }]);
  });

  it('is refused with a reason when its files are not shaped as they should be', async () => {
    const refused = (name: string, change: Change) => expect(importRun(files({ [name]: change }), own), name).rejects;
    await refused('pipeline.json', () => '{').toThrow(/pipeline\.json is not JSON/);
    await refused('pipeline.json', () => '[]').toThrow(/pipeline\.json/);
    await refused('pipeline.json', edit((p: { steps?: unknown }) => delete p.steps)).toThrow('pipeline.json: steps must be a list');
    await refused('pipeline.json', edit((p: { plan?: { explain: unknown } }) => ((p.plan as { explain: unknown }).explain = [1]))).toThrow('pipeline.json: plan.explain[0] must be a text');
    await refused('pipeline.json', edit((p: { heatmap?: { sharpe: unknown } }) => ((p.heatmap as { sharpe: unknown }).sharpe = 'x'))).toThrow('pipeline.json: heatmap.sharpe must be a list');
    await refused('validation.json', () => '{"checks":{}}').toThrow(/validation\.json/);
    await refused('validation.json', edit((r: { checks?: { sensitivity: unknown } }) => ((r.checks as { sensitivity: unknown }).sensitivity = { passed: true, points: [{}] }))).toThrow('validation.json: checks.sensitivity.points[0].moves must be');
    await refused('equity.csv', () => 'ts_open,ts_open_ms,equity,drawdown\nx,y,z,w\n').toThrow(/equity\.csv/);
  });

  it('is refused when the signed text itself is nonsense', async () => {
    const keys = await generateSigningKey();
    const payload = JSON.parse((run.certificate as SignedCertificate).payload) as Record<string, unknown>;
    const signed = async (change: Record<string, unknown>) => JSON.stringify(await signCertificate(JSON.stringify({ ...payload, ...change }), keys));
    for (const change of [{ issued_at: 1e300 }, { failed: null }, { data: null }, { strategy: { strategy_hash: 1 } }]) {
      const text = await signed(change);
      expect((await importRun(files({ 'certificate.json': () => text }), own)).verification, JSON.stringify(change)).toMatchObject({ ok: false });
    }
  });

});
